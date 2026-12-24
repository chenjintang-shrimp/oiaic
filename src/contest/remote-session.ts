/**
 * Model-free contest session for Inverted Tool Gateway / MCP remote seats.
 *
 * Exposes the exact same 12 contest tools, rate-limited FIFO HidQueue,
 * private in-memory Notepad, AsyncEventHub, and HarnessBus as
 * `createContestAgent()`, without constructing an LLM loop or SnapCompact.
 * External runners perform inference on their own hardware / keys and call
 * these tools over MCP (Streamable HTTP) while OIAIC stays authoritative over
 * the VM, timing, input pacing, broadcasts, and submission sealing.
 */
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { DisplayHidClient } from "../display-hid.js";
import { InputShaper } from "../input.js";
import { HidQueue } from "../hid-queue.js";
import { ContestNotepad } from "./notepad.js";
import {
  AsyncEventHub,
  formatAsyncEvents,
  type ContestAsyncEvent,
} from "./async-events.js";
import { createContestTools } from "./tools.js";
import { renderPrompt } from "./prompt.js";
import { optionalObserver, type HarnessBus } from "../events.js";
import type { McpToolContent, McpToolDefinition } from "../proctor/protocol.js";

export interface RemoteContestSessionOptions {
  rfb: DisplayHidClient;
  input?: InputShaper;
  contestantId: string;
  bus?: HarnessBus;
  notepadMaxChars?: number;
  onAsyncEvent?: (event: ContestAsyncEvent) => void;
  onSuspend?: (note?: string) => void;
}

export interface RemoteContestSession {
  input: InputShaper;
  hidQueue: HidQueue;
  notepad: ContestNotepad;
  events: AsyncEventHub;
  toolDefinitions: McpToolDefinition[];
  callTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ content: McpToolContent[]; isError?: boolean }>;
  emitTrace(trace: { thinking?: string; text?: string; at?: number }): void;
  dispose(): void;
}

function extractResultText(content: McpToolContent[]): string {
  const parts: string[] = [];
  for (const item of content) {
    if (item.type === "text") {
      parts.push(item.text);
    } else if (item.type === "image") {
      parts.push(`[image ${item.mimeType}]`);
    }
  }
  return parts.join("\n");
}

function toMcpContent(raw: unknown): McpToolContent[] {
  if (!Array.isArray(raw)) return [];
  const out: McpToolContent[] = [];
  for (const block of raw) {
    if (!block || typeof block !== "object") continue;
    const rec = block as Record<string, unknown>;
    if (rec.type === "text" && typeof rec.text === "string") {
      out.push({ type: "text", text: rec.text });
    } else if (
      rec.type === "image" &&
      typeof rec.data === "string" &&
      typeof rec.mimeType === "string"
    ) {
      out.push({ type: "image", data: rec.data, mimeType: rec.mimeType });
    }
  }
  return out;
}

export function createRemoteContestSession(
  options: RemoteContestSessionOptions,
): RemoteContestSession {
  const observe = optionalObserver(options.bus);
  const input = options.input ?? new InputShaper(options.rfb, undefined, observe);
  const events = new AsyncEventHub(observe, options.onAsyncEvent);
  const hidQueue = new HidQueue(options.rfb, input, {
    observe,
    onDrain: (summary) => {
      events.emit({ kind: "hid_done", summary, firedAt: Date.now() });
    },
    onError: (error, action) => {
      events.emit({
        kind: "hid_error",
        action,
        message: error.message,
        firedAt: Date.now(),
      });
    },
  });
  const notepad = new ContestNotepad(options.notepadMaxChars, observe);

  const tools = createContestTools({
    rfb: options.rfb,
    hidQueue,
    notepad,
    events,
    observe,
    onSuspend: options.onSuspend,
  });

  const toolMap = new Map<string, AgentTool<any>>();
  const toolDefinitions: McpToolDefinition[] = tools.map((tool) => {
    toolMap.set(tool.name, tool);
    return {
      name: tool.name,
      description: tool.description,
      inputSchema: tool.parameters as Record<string, unknown>,
    };
  });

  let callSeq = 1;

  return {
    input,
    hidQueue,
    notepad,
    events,
    toolDefinitions,
    async callTool(name, args) {
      const tool = toolMap.get(name);
      if (!tool) {
        return {
          content: [{ type: "text", text: `unknown tool: ${name}` }],
          isError: true,
        };
      }
      const toolCallId = `mcp-${callSeq++}`;
      const startedAt = Date.now();
      observe?.({
        type: "agent.tool.start",
        toolCallId,
        toolName: name,
        args,
        at: startedAt,
      });

      let content: McpToolContent[] = [];
      let isError = false;
      try {
        const result = await tool.execute(toolCallId, args);
        content = toMcpContent(result?.content);
      } catch (err) {
        isError = true;
        content = [
          {
            type: "text",
            text: err instanceof Error ? err.message : String(err),
          },
        ];
      }

      // Flush any unconsumed async notifications (broadcasts, timers, HID drain)
      // on the tool reply so external MCP runners never miss proctor messages.
      if (name !== "wait" && name !== "suspend" && events.hasPending()) {
        const drained = events.drainPending();
        if (drained.length > 0) {
          content.push({
            type: "text",
            text: renderPrompt("async-events.md", {
              events: formatAsyncEvents(drained),
            }),
          });
        }
      }

      observe?.({
        type: "agent.tool.end",
        toolCallId,
        toolName: name,
        isError,
        resultText: extractResultText(content),
        durationMs: Date.now() - startedAt,
        at: Date.now(),
      });

      return isError ? { content, isError: true } : { content };
    },
    emitTrace(trace) {
      const at = trace.at ?? Date.now();
      if (typeof trace.thinking === "string" && trace.thinking.length > 0) {
        observe?.({ type: "agent.thinking", thinking: trace.thinking, at });
      }
      if (typeof trace.text === "string" && trace.text.length > 0) {
        observe?.({ type: "agent.text", text: trace.text, at });
      }
    },
    dispose() {
      hidQueue.cancel();
      events.dispose();
    },
  };
}
