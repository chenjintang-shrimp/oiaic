/**
 * Context-window budget guard + SnapCompact archival for the contest agent.
 *
 * Policy:
 * - >= 80% of context window (warnThreshold): inject a one-shot warning
 *   before the next turn informing the contestant that compaction is imminent.
 * - >= 90% of context window (compactThreshold): force a local, deterministic
 *   SnapCompact pass via `@oh-my-pi/snapcompact` — older history is serialized
 *   and rasterized into dense pixel-font PNG frames that the vision model
 *   reads back directly, with zero secondary LLM calls.
 *
 * Subsequent compactions unfold the prior SnapCompact archive text so history
 * stays coherent across multiple cycles.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  AssistantMessage,
  ImageContent,
  Model,
  TextContent,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import {
  compact as runSnapcompact,
  createFileOps,
  getPreservedArchive,
  historyBlocks,
  type Shape,
} from "@oh-my-pi/snapcompact";
import type { HarnessObserver } from "../events.js";
import { renderPrompt } from "./prompt.js";

export interface CompactionOptions {
  /** Whether automatic warning + compaction is enabled (default true). */
  enabled?: boolean;
  /** Override model.contextWindow (useful when a provider reports 0 or in tests). */
  contextWindow?: number;
  /** Fraction of context window that triggers the pre-compaction warning (default 0.8). */
  warnThreshold?: number;
  /** Fraction of context window that forces SnapCompact (default 0.9). */
  compactThreshold?: number;
  /** Number of recent non-system turn groups to keep verbatim after compaction (default 2). */
  keepRecentGroups?: number;
  /** Maximum PNG frames produced by SnapCompact (default 12). */
  maxFrames?: number;
  /** Optional explicit SnapCompact frame shape override. */
  shape?: Shape;
  /** Optional explicit SnapCompact frame edge override in pixels. */
  frameSize?: number;
  /** Optional custom token estimator (defaults to usage-anchored heuristic). */
  estimateTokens?: (messages: AgentMessage[]) => number;
}

export interface CompactionCheckResult {
  action: "none" | "warned" | "compacted";
  tokensBefore: number;
  contextWindow: number;
  ratio: number;
  /** Replacement transcript when compacted. */
  messages?: AgentMessage[];
  /** Warning message to append when warned. */
  warningMessage?: UserMessage;
  /** Number of rendered SnapCompact image frames (when compacted). */
  frameCount?: number;
  /** Compacted short summary string (when compacted). */
  shortSummary?: string;
}

const DEFAULT_CONTEXT_WINDOW = 200_000;
const ESTIMATED_IMAGE_TOKENS = 1200;

function estimateBlockTokens(block: unknown): number {
  if (!block || typeof block !== "object") return 0;
  const b = block as Record<string, unknown>;
  if (b.type === "text" && typeof b.text === "string") {
    return Math.ceil(b.text.length / 4);
  }
  if (b.type === "thinking" && typeof b.thinking === "string") {
    return Math.ceil(b.thinking.length / 4);
  }
  if (b.type === "image") {
    return ESTIMATED_IMAGE_TOKENS;
  }
  if (b.type === "toolCall") {
    const name = typeof b.name === "string" ? b.name : "";
    const args = b.arguments !== undefined ? JSON.stringify(b.arguments) : "";
    return Math.ceil((name.length + args.length) / 4) + 12;
  }
  return 0;
}

function estimateSingleMessageTokens(message: AgentMessage): number {
  const m = message as {
    role?: string;
    content?: string | unknown[];
    toolsAdded?: unknown[];
  };
  let tokens = 8; // per-message framing overhead
  if (typeof m.content === "string") {
    tokens += Math.ceil(m.content.length / 4);
  } else if (Array.isArray(m.content)) {
    for (const block of m.content) {
      tokens += estimateBlockTokens(block);
    }
  }
  if (Array.isArray(m.toolsAdded) && m.toolsAdded.length > 0) {
    tokens += Math.ceil(JSON.stringify(m.toolsAdded).length / 4);
  }
  return tokens;
}

/**
 * Estimate current context token usage. Anchors on the latest assistant
 * message that carries real provider `usage` numbers, then adds heuristic
 * estimates for any subsequent messages (tool results, notifications, etc.).
 */
export function estimateContextTokens(messages: AgentMessage[]): number {
  let anchorIndex = -1;
  let anchorTokens = 0;

  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== "assistant") continue;
    const usage = (msg as AssistantMessage).usage;
    if (!usage) continue;
    const billed =
      usage.totalTokens ||
      (usage.input ?? 0) +
        (usage.cacheRead ?? 0) +
        (usage.cacheWrite ?? 0) +
        (usage.output ?? 0);
    if (billed > 0) {
      anchorIndex = i;
      anchorTokens = billed;
      break;
    }
  }

  let total = anchorTokens;
  for (let i = anchorIndex + 1; i < messages.length; i++) {
    total += estimateSingleMessageTokens(messages[i]);
  }
  return total;
}

/**
 * Partition non-system messages into atomic turn groups so compaction never
 * splits an assistant tool-call message from its matching tool-result messages.
 */
function groupTurnMessages(messages: AgentMessage[]): AgentMessage[][] {
  const groups: AgentMessage[][] = [];
  let i = 0;
  while (i < messages.length) {
    const msg = messages[i];
    if (msg.role === "assistant") {
      const group: AgentMessage[] = [msg];
      i++;
      while (i < messages.length && messages[i].role === "toolResult") {
        group.push(messages[i]);
        i++;
      }
      groups.push(group);
    } else {
      groups.push([msg]);
      i++;
    }
  }
  return groups;
}

/**
 * Convert upstream `@earendil-works/pi-ai` messages into the plain LLM message
 * shape that `@oh-my-pi/snapcompact`'s serializer expects, replacing raw base64
 * screenshots with short textual placeholders so frames archive conversation
 * history rather than re-encoding screenshot blobs as text.
 */
function toSnapcompactMessages(messages: AgentMessage[]): unknown[] {
  const out: unknown[] = [];
  for (const msg of messages) {
    if (msg.role === "user") {
      const user = msg as UserMessage;
      if (typeof user.content === "string") {
        out.push({ role: "user", content: user.content, timestamp: user.timestamp });
      } else {
        const blocks = user.content.map((b) =>
          b.type === "image"
            ? { type: "text", text: "[archived image omitted]" }
            : { type: "text", text: b.text },
        );
        out.push({ role: "user", content: blocks, timestamp: user.timestamp });
      }
    } else if (msg.role === "assistant") {
      const asst = msg as AssistantMessage;
      out.push({
        role: "assistant",
        content: asst.content,
        api: asst.api,
        provider: asst.provider,
        model: asst.model,
        usage: asst.usage,
        stopReason: asst.stopReason,
        timestamp: asst.timestamp,
      });
    } else if (msg.role === "toolResult") {
      const tr = msg as ToolResultMessage;
      const blocks = tr.content.map((b) =>
        b.type === "image"
          ? { type: "text", text: "[screenshot image]" }
          : { type: "text", text: b.text },
      );
      out.push({
        role: "toolResult",
        toolCallId: tr.toolCallId,
        toolName: tr.toolName,
        content: blocks,
        isError: tr.isError,
        timestamp: tr.timestamp,
      });
    }
  }
  return out;
}

export class ContextCompactor {
  private readonly enabled: boolean;
  private readonly warnThreshold: number;
  private readonly compactThreshold: number;
  private readonly keepRecentGroups: number;
  private readonly maxFrames: number;
  private readonly overrideContextWindow?: number;
  private readonly shape?: Shape;
  private readonly frameSize?: number;
  private readonly estimator: (messages: AgentMessage[]) => number;

  private warnedInCycle = false;
  private compactionCount = 0;
  private previousSummary?: string;
  private previousPreserveData?: Record<string, unknown>;

  constructor(
    private readonly options: CompactionOptions = {},
    private readonly observe?: HarnessObserver,
  ) {
    this.enabled = options.enabled ?? true;
    this.warnThreshold = options.warnThreshold ?? 0.8;
    this.compactThreshold = options.compactThreshold ?? 0.9;
    this.keepRecentGroups = options.keepRecentGroups ?? 2;
    this.maxFrames = options.maxFrames ?? 12;
    this.overrideContextWindow = options.contextWindow;
    this.shape = options.shape;
    this.frameSize = options.frameSize;
    this.estimator = options.estimateTokens ?? estimateContextTokens;
  }

  get compactionsRun(): number {
    return this.compactionCount;
  }

  get hasWarned(): boolean {
    return this.warnedInCycle;
  }

  resolveContextWindow(model: Model<any>): number {
    if (this.overrideContextWindow && this.overrideContextWindow > 0) {
      return this.overrideContextWindow;
    }
    return model.contextWindow && model.contextWindow > 0
      ? model.contextWindow
      : DEFAULT_CONTEXT_WINDOW;
  }

  async checkAndCompact(
    messages: AgentMessage[],
    model: Model<any>,
  ): Promise<CompactionCheckResult> {
    const contextWindow = this.resolveContextWindow(model);
    const tokensBefore = this.estimator(messages);
    const ratio = contextWindow > 0 ? tokensBefore / contextWindow : 0;

    if (!this.enabled) {
      return { action: "none", tokensBefore, contextWindow, ratio };
    }

    if (ratio >= this.compactThreshold) {
      return await this.forceCompact(messages, model, tokensBefore, contextWindow, ratio);
    }

    if (ratio >= this.warnThreshold && !this.warnedInCycle) {
      this.warnedInCycle = true;
      const pct = Math.round(ratio * 100);
      const hardPct = Math.round(this.compactThreshold * 100);
      const warningText = renderPrompt("context-warning.md", {
        pct,
        tokensBefore: tokensBefore.toLocaleString(),
        contextWindow: contextWindow.toLocaleString(),
        hardPct,
      });

      this.observe?.({
        type: "contest.context",
        action: "warning",
        tokensBefore,
        contextWindow,
        ratio,
        at: Date.now(),
      });

      const warningMessage: UserMessage = {
        role: "user",
        content: [{ type: "text", text: warningText }],
        timestamp: Date.now(),
      };
      return {
        action: "warned",
        tokensBefore,
        contextWindow,
        ratio,
        warningMessage,
      };
    }

    return { action: "none", tokensBefore, contextWindow, ratio };
  }

  private async forceCompact(
    messages: AgentMessage[],
    model: Model<any>,
    tokensBefore: number,
    contextWindow: number,
    ratio: number,
  ): Promise<CompactionCheckResult> {
    // Keep leading system messages (system prompt + tool declarations) verbatim.
    let prefixEnd = 0;
    while (prefixEnd < messages.length && messages[prefixEnd].role === "system") {
      prefixEnd++;
    }
    const systemPrefix = messages.slice(0, prefixEnd);
    const rest = messages.slice(prefixEnd);
    const groups = groupTurnMessages(rest);

    if (groups.length === 0) {
      return { action: "none", tokensBefore, contextWindow, ratio };
    }

    // Keep up to `keepRecentGroups` recent atomic groups as long as at least
    // one older group is archived; if there is only one group, archive it too.
    const keepCount =
      groups.length > 1 ? Math.min(this.keepRecentGroups, groups.length - 1) : 0;
    const splitGroupIndex = groups.length - keepCount;
    const toArchive = groups.slice(0, splitGroupIndex).flat();
    const keptTail = groups.slice(splitGroupIndex).flat();

    if (toArchive.length === 0) {
      return { action: "none", tokensBefore, contextWindow, ratio };
    }

    const preparation = {
      firstKeptEntryId: "keep",
      messagesToSummarize: toSnapcompactMessages(toArchive),
      turnPrefixMessages: [] as unknown[],
      tokensBefore,
      previousSummary: this.previousSummary,
      previousPreserveData: this.previousPreserveData,
      fileOps: createFileOps(),
    };

    const snapModel = {
      api: model.api,
      id: model.id,
      provider: model.provider,
    } as any;

    const result = await runSnapcompact(preparation as any, {
      model: snapModel,
      maxFrames: this.maxFrames,
      ...(this.shape ? { shape: this.shape } : {}),
      ...(this.frameSize ? { frameSize: this.frameSize } : {}),
    });

    this.previousSummary = result.summary;
    this.previousPreserveData = result.preserveData;
    this.compactionCount += 1;
    this.warnedInCycle = false;

    const archive = getPreservedArchive(result.preserveData);
    const contentBlocks: (TextContent | ImageContent)[] = [
      {
        type: "text",
        text: renderPrompt("context-compacted.md", {
          compactionCount: this.compactionCount,
          pct: Math.round(ratio * 100),
          summary: result.summary,
        }),
      },
    ];

    if (archive) {
      const blocks = historyBlocks(archive);
      for (const block of blocks) {
        if (block.type === "image") {
          contentBlocks.push({
            type: "image",
            data: block.data,
            mimeType: block.mimeType,
          });
        } else {
          contentBlocks.push({
            type: "text",
            text: block.text,
          });
        }
      }
    }

    const archiveMessage: UserMessage = {
      role: "user",
      content: contentBlocks,
      timestamp: Date.now(),
    };

    // Strip provider `usage` from assistant messages surviving in the kept
    // tail: those numbers were billed against the pre-compaction context and
    // no longer describe this rebuilt transcript. `estimateContextTokens`
    // anchors on the newest usage it finds, so keeping them would re-anchor
    // every subsequent estimate at ~the pre-compaction size and forceCompact
    // would re-fire on the very next turn in a loop. Per-event cost/token
    // accounting is unaffected — the worker tallies usage when each message
    // is emitted, not from the transcript. With no anchor left the estimator
    // re-tallies the compacted transcript from content until the next turn
    // bills fresh usage against the small context.
    const refreshedTail = keptTail.map((msg) => {
      if (msg.role === "assistant" && (msg as AssistantMessage).usage) {
        // Usage is required on AssistantMessage; a compacted-survivor message
        // intentionally violates that invariant because its billing no longer
        // describes any transcript. Destructure it away and assert the shape
        // once here rather than lying at every read site.
        const { usage: _staleUsage, ...rest } = msg as AssistantMessage;
        return rest as AssistantMessage as AgentMessage;
      }
      return msg;
    });

    const nextMessages: AgentMessage[] = [...systemPrefix, archiveMessage, ...refreshedTail];
    const frameCount = archive?.frames.length ?? 0;

    this.observe?.({
      type: "contest.context",
      action: "compact",
      tokensBefore,
      contextWindow,
      ratio,
      detail: {
        compactionCount: this.compactionCount,
        archivedMessages: toArchive.length,
        keptMessages: keptTail.length,
        frameCount,
        shortSummary: result.shortSummary,
      },
      at: Date.now(),
    });

    return {
      action: "compacted",
      tokensBefore,
      contextWindow,
      ratio,
      messages: nextMessages,
      frameCount,
      shortSummary: result.shortSummary,
    };
  }
}
