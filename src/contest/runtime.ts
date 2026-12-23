/**
 * Contest runtime: assembles pi's upstream Agent into a participant.
 *
 * The cheating boundary is structural, not policy — pi's built-in
 * bash/read/write/edit tools are never constructed, so there is nothing
 * to smuggle. The agent's world is strictly the contest tool surface
 * (screen perception, queued virtual HID, private in-memory notepad,
 * timers, and wait) plus whatever the screen shows.
 *
 * HID actions execute through a single FIFO HidQueue backed by InputShaper:
 * calls validate upfront and return immediately with remaining keys + ETA,
 * while physical rate limits drain in order in the background. Async
 * completions (timer fires, HID queue drains) wake `wait` immediately or are
 * delivered before the next turn via `prepareNextTurnWithContext`.
 *
 * Context budget is monitored before every next turn: >= 80% injects a
 * one-shot compaction warning, and >= 90% forces a local SnapCompact pass.
 */
import { Agent, type StreamFn } from "@earendil-works/pi-agent-core";
import type { Model, ThinkingLevel, UserMessage } from "@earendil-works/pi-ai";
import type { DisplayHidClient } from "../display-hid.js";
import { InputShaper } from "../input.js";
import { HidQueue } from "../hid-queue.js";
import { createContestTools } from "./tools.js";
import { contestSystemPrompt, renderPrompt } from "./prompt.js";
import { ContestNotepad } from "./notepad.js";
import {
  AsyncEventHub,
  formatAsyncEvents,
  type ContestAsyncEvent,
} from "./async-events.js";
import { ContextCompactor, type CompactionOptions } from "./compaction.js";
import { optionalObserver, type HarnessBus } from "../events.js";

export interface ContestAgentOptions {
  rfb: DisplayHidClient;
  input?: InputShaper;
  model: Model<any>;
  streamFn: StreamFn;
  contestantId: string;
  durationMinutes?: number;
  thinkingLevel?: ThinkingLevel;
  /** Override the system prompt (tests, prompt experiments). */
  systemPrompt?: string;
  /** Spectator bus: tool calls, assistant text, thinking, HID & contest events fan out here. */
  bus?: HarnessBus;
  /** Maximum characters allowed in the contestant's notepad (default 64,000). */
  notepadMaxChars?: number;
  /** Context warning (80%) & SnapCompact (90%) policy overrides. */
  compaction?: CompactionOptions;
  /** Optional hook notified whenever any async contest event fires (timer / HID drain). */
  onAsyncEvent?: (event: ContestAsyncEvent) => void;
  /** Optional hook notified when the contestant calls `suspend` to end early. */
  onSuspend?: (note?: string) => void;
}

export interface ContestAgent {
  agent: Agent;
  input: InputShaper;
  hidQueue: HidQueue;
  notepad: ContestNotepad;
  events: AsyncEventHub;
  compactor: ContextCompactor;
  /** Cancel pending HID work and clear all active timers. */
  dispose(): void;
}

/** Tool names the contestant is allowed to call, ever. */
const ALLOWED_TOOLS: Record<string, true> = {
  look: true,
  type: true,
  click: true,
  press: true,
  scroll: true,
  drag: true,
  cancel_input: true,
  notepad: true,
  timer: true,
  wait: true,
  raise_hand: true,
  suspend: true,
};

export function createContestAgent(options: ContestAgentOptions): ContestAgent {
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
  const compactor = new ContextCompactor(options.compaction, observe);

  const tools = createContestTools({
    rfb: options.rfb,
    hidQueue,
    notepad,
    events,
    observe,
    onSuspend: options.onSuspend,
  });

  const agent = new Agent({
    initialState: {
      systemPrompt:
        options.systemPrompt ??
        contestSystemPrompt({
          contestantId: options.contestantId,
          durationMinutes: options.durationMinutes ?? 240,
          screenWidth: options.rfb.width,
          screenHeight: options.rfb.height,
        }),
      tools,
      model: options.model,
      thinkingLevel: options.thinkingLevel ?? "high",
    },
    streamFn: options.streamFn,
    toolExecution: "sequential",
    steeringMode: "all",
    followUpMode: "all",
    // Defense in depth: even if a future refactor widens the tool array
    // (say, a harness-control tool for orchestration), the contestant
    // model never gets to invoke anything outside the contest surface.
    beforeToolCall: async ({ toolCall }) => {
      if (!ALLOWED_TOOLS[toolCall.name]) {
        return {
          block: true,
          reason: `tool ${toolCall.name} does not exist in this contest`,
        };
      }
      return undefined;
    },
    // If the model stopped calling tools right as an async event landed,
    // keep the loop going for one more turn so it sees the notification.
    finishTurn: async () => {
      if (events.hasPending()) {
        return { action: "continue" };
      }
      return undefined;
    },
    prepareNextTurnWithContext: async (turn) => {
      const injected: UserMessage[] = [];

      // 1. Drain any async notifications (timer fires, HID queue drains)
      //    that arrived while the model wasn't suspended inside `wait`.
      const pending = events.drainPending();
      if (pending.length > 0) {
        injected.push({
          role: "user",
          content: [
            {
              type: "text",
              text: renderPrompt("async-events.md", {
                events: formatAsyncEvents(pending),
              }),
            },
          ],
          timestamp: Date.now(),
        });
      }

      // 2. Enforce context window policy: 80% warning, 90% SnapCompact.
      const check = await compactor.checkAndCompact(
        turn.context.messages,
        agent.state.model,
      );

      if (check.action === "compacted" && check.messages) {
        // Keep agent.state.messages synchronized with the compacted transcript
        // (prepareNextTurn replaces loop context, while processEvents only appends).
        agent.state.messages = check.messages;
        return {
          context: { ...turn.context, messages: check.messages },
          ...(injected.length > 0 ? { messages: injected } : {}),
        };
      }

      if (check.action === "warned" && check.warningMessage) {
        injected.push(check.warningMessage);
      }

      if (injected.length > 0) {
        return { messages: injected };
      }
      return undefined;
    },
  });

  if (options.bus) {
    const bus = options.bus;
    agent.subscribe((event) => {
      switch (event.type) {
        case "tool_execution_start":
          bus.emit({
            type: "agent.tool.start",
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            args: event.args,
            at: Date.now(),
          });
          break;
        case "tool_execution_end": {
          // pi types event.result as any; binding it once to the result
          // content shape makes the discriminated narrowing below real.
          const blocks: { type: string; text?: string }[] = event.result?.content ?? [];
          const resultText = blocks
            .filter((block) => block.type === "text")
            .map((block) => block.text ?? "")
            .join("\n");
          bus.emit({
            type: "agent.tool.end",
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            isError: event.isError,
            resultText,
            durationMs: event.durationMs,
            at: Date.now(),
          });
          break;
        }
        case "message_end": {
          if (event.message.role !== "assistant") break;
          // role discrimination narrows AgentMessage to AssistantMessage,
          // whose content blocks carry typed text/thinking fields.
          for (const block of event.message.content) {
            if (block.type === "text" && block.text) {
              bus.emit({ type: "agent.text", text: block.text, at: Date.now() });
            } else if (block.type === "thinking" && block.thinking) {
              bus.emit({ type: "agent.thinking", thinking: block.thinking, at: Date.now() });
            }
          }
          break;
        }
      }
    });
  }

  return {
    agent,
    input,
    hidQueue,
    notepad,
    events,
    compactor,
    dispose() {
      hidQueue.dispose();
      events.dispose();
    },
  };
}
