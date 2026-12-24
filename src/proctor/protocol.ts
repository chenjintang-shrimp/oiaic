/**
 * Line-delimited JSON (NDJSON) IPC protocol between the proctor master process
 * and each isolated contestant seat worker subprocess.
 *
 * Design goals:
 * - Zero external dependencies, 100% reliable on Windows + Linux via stdio.
 * - Strict memory hygiene: raw high-frequency HID events and large screenshot
 *   frames never stream continuously over IPC. Screenshots are fetched on
 *   demand per request and discarded after delivery; long text fields are
 *   bounded before leaving the worker process.
 */
import type { ThinkingLevel } from "@earendil-works/pi-ai";
import type { InputLimits } from "../input.js";
import type { HarnessEvent } from "../events.js";
import type { SeatTransportConfig } from "../hypervisor/types.js";
import type { AgentBenchmarkProfile } from "../contest/icpc-profile.js";
import type { MagpieWireApi } from "./magpie.js";

export type SeatLifecycleState =
  | "spawning"
  | "ready"
  | "running"
  | "idle"
  | "suspended"
  | "finished"
  | "aborted"
  | "error";

export type WorkerDriverConfig =
  | {
      /** Local Magpie (`yetone/magpie`) gateway — recommended default backend. */
      kind: "magpie";
      model: string;
      baseUrl?: string;
      apiKey?: string;
      api?: MagpieWireApi;
      contextWindow?: number;
      maxTokens?: number;
      reasoning?: boolean;
    }
  | {
      /** Built-in `@earendil-works/pi-ai` provider/model lookup. */
      kind: "pi-ai";
      provider: string;
      modelId: string;
      apiKey?: string;
    }
  | {
      /**
       * Inverted Tool Gateway (standard MCP Streamable HTTP): external runner
       * performs inference on its own hardware/keys and invokes contest tools.
       */
      kind: "remote";
      /** Optional pre-shared bearer token (auto-generated when omitted). */
      token?: string;
      /** Optional display label shown in the dashboard/OBS overlay. */
      label?: string;
      /**
       * Optional strict client allowlist. Setting `"tinadec-core"` rejects any
       * MCP client other than the official `oiaic-tinadec-core-harness` after
       * challenge-response HMAC attestation.
       */
      clientLock?: "tinadec-core";
      /** Shared HMAC secret for `clientLock` attestation (auto-generated when omitted). */
      harnessSecret?: string;
    }
  | {
      /**
       * Dynamic ESM/TS module exporting `createDriver(options)` returning
       * `{ model, streamFn }`. Used for custom providers and subprocess E2E tests.
       */
      kind: "module";
      modulePath: string;
      options?: Record<string, unknown>;
    };

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export type McpToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface WorkerInitConfig {
  contestantId: string;
  /** Optional team identifier for ICPC team mode (multiple seats sharing one VM). */
  teamId?: string;
  /** Optional Artificial Analysis benchmark profile injected pre-contest in ICPC mode. */
  aaProfile?: AgentBenchmarkProfile;
  durationMinutes: number;
  rfb: {
    host: string;
    port: number;
    password: string;
  };
  /** Optional explicit display/HID transport (defaults to RFB using `rfb` above). */
  transport?: SeatTransportConfig;
  /** Optional seat VM metadata (indicates worker should retry connect during VM cold boot). */
  vm?: { hypervisor: string; seatVmId: string };
  driver: WorkerDriverConfig;
  thinkingLevel?: ThinkingLevel;
  inputLimits?: InputLimits;
  systemPrompt?: string;
  notepadMaxChars?: number;
  compaction?: {
    enabled?: boolean;
    contextWindow?: number;
    warnThreshold?: number;
    compactThreshold?: number;
    keepRecentGroups?: number;
    maxFrames?: number;
    frameSize?: number;
  };
  /** Optional local JSONL file written directly inside the worker for full fidelity. */
  recordJsonlPath?: string;
  /** Interval for memory + runtime metrics heartbeats (default 5000ms). */
  metricsIntervalMs?: number;
  /** Forward raw hid.key / hid.pointer events over IPC (default false to save memory/bandwidth). */
  forwardRawHid?: boolean;
}

export interface SeatMetrics {
  rssBytes: number;
  heapUsedBytes: number;
  heapTotalBytes: number;
  externalBytes: number;
  hidRemainingKeys: number;
  hidRemainingActions: number;
  hidEstimatedRemainingMs: number;
  activeTimers: number;
  notepadChars: number;
  toolCalls: number;
  compactions: number;
  contextTokens: number;
  contextWindow: number;
  contextRatio: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCost: number;
  at: number;
}

export type MasterCommand =
  | { type: "init"; config: WorkerInitConfig }
  | { type: "start"; prompt: string; startedAt: number; endsAt: number }
  | { type: "broadcast"; from: string; message: string; sentAt: number }
  | { type: "cancel_input" }
  | { type: "screenshot"; requestId: string }
  | { type: "list_tools"; requestId: string }
  | { type: "call_tool"; requestId: string; name: string; args: Record<string, unknown> }
  | { type: "trace"; thinking?: string; text?: string; at: number }
  | { type: "stop"; reason: string };

export type WorkerMessage =
  | {
      type: "ready";
      contestantId: string;
      pid: number;
      screenWidth: number;
      screenHeight: number;
      metrics: SeatMetrics;
      at: number;
    }
  | {
      type: "state";
      contestantId: string;
      state: SeatLifecycleState;
      reason?: string;
      at: number;
    }
  | {
      type: "metrics";
      contestantId: string;
      metrics: SeatMetrics;
    }
  | {
      type: "event";
      contestantId: string;
      event: HarnessEvent;
    }
  | {
      type: "screenshot";
      contestantId: string;
      requestId: string;
      pngBase64?: string;
      width?: number;
      height?: number;
      error?: string;
      at: number;
    }
  | {
      type: "tools";
      contestantId: string;
      requestId: string;
      tools: McpToolDefinition[];
      at: number;
    }
  | {
      type: "tool_result";
      contestantId: string;
      requestId: string;
      content: McpToolContent[];
      isError?: boolean;
      error?: string;
      at: number;
    }
  | {
      type: "stopped";
      contestantId: string;
      reason: string;
      at: number;
    }
  | {
      type: "fatal";
      contestantId?: string;
      error: string;
      at: number;
    };

export const IPC_MAX_TEXT_CHARS = 4096;

function clip(text: string, max = IPC_MAX_TEXT_CHARS): string {
  return text.length <= max ? text : `${text.slice(0, max - 12)}…[truncated]`;
}

/**
 * Filter and bound a HarnessEvent before sending it across IPC to the proctor
 * master so large base64 frames or huge tool outputs never bloat master memory.
 * Returns null when the event should not cross IPC.
 */
export function sanitizeEventForIpc(
  event: HarnessEvent,
  options: { forwardRawHid?: boolean } = {},
): HarnessEvent | null {
  if (event.type === "screen.frame") return null;
  if (!options.forwardRawHid && (event.type === "hid.key" || event.type === "hid.pointer")) {
    return null;
  }
  switch (event.type) {
    case "agent.text":
    case "agent.thinking":
      // Preserve full untruncated reasoning and assistant text for live transcript inspection.
      return event;
    case "agent.tool.start": {
      if (event.args && typeof event.args === "object") {
        const safeArgs: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(event.args as Record<string, unknown>)) {
          safeArgs[k] = typeof v === "string" ? clip(v) : v;
        }
        return { ...event, args: safeArgs };
      }
      return event;
    }
    case "agent.tool.end":
      return { ...event, resultText: clip(event.resultText) };
    case "contest.raise_hand":
      return { ...event, message: clip(event.message) };
    case "contest.suspend":
      return event.note ? { ...event, note: clip(event.note) } : event;
    case "hid.type":
      return {
        ...event,
        summary: clip(event.summary, 200),
        detail: {
          length: event.detail.length,
          preview:
            typeof event.detail.text === "string" ? clip(event.detail.text, 120) : undefined,
        },
      };
    default:
      return event;
  }
}

export function encodeNdjson(msg: MasterCommand | WorkerMessage): string {
  return `${JSON.stringify(msg)}\n`;
}

/**
 * Incrementally parse newline-delimited JSON chunks from a ReadableStream.
 * Keeps no history; each line is parsed and immediately dispatched.
 */
export async function readNdjsonStream<T>(
  stream: ReadableStream<Uint8Array>,
  onMessage: (msg: T) => void | Promise<void>,
  onMalformed?: (line: string, err: Error) => void,
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf("\n");
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line.length > 0) {
          try {
            const parsed = JSON.parse(line) as T;
            await onMessage(parsed);
          } catch (err) {
            onMalformed?.(line, err instanceof Error ? err : new Error(String(err)));
          }
        }
        nl = buffer.indexOf("\n");
      }
    }
    const tail = buffer.trim();
    if (tail.length > 0) {
      try {
        await onMessage(JSON.parse(tail) as T);
      } catch (err) {
        onMalformed?.(tail, err instanceof Error ? err : new Error(String(err)));
      }
    }
  } finally {
    reader.releaseLock();
  }
}
