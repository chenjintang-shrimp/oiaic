/**
 * Contest tools exposed to the participant model.
 *
 * Perception & VM effectors:
 *   - look: screenshot of the live framebuffer (+ current HID queue status)
 *   - type / click / press / scroll / drag: validate upfront, enqueue into the
 *     rate-limited FIFO HidQueue, and return immediately with remaining keys
 *     and ETA so the contestant can keep thinking, looking, or taking notes
 *   - cancel_input: immediately abort & clear the entire HID queue and safely
 *     release any held modifiers or mouse buttons
 *
 * Contestant cognition & scheduling aids (strictly isolated from VM & host FS):
 *   - notepad: single in-memory scratchpad that survives context compaction
 *   - timer: async alarms that notify the contestant when time elapses
 *   - wait: idle suspension that wakes immediately on any async event (timer
 *     fired, HID queue drained) or optional timeout
 */
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { arr, int, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { DisplayHidClient } from "../display-hid.js";
import type { HarnessObserver } from "../events.js";
import { formatEta, type HidEnqueueResult, type HidQueue } from "../hid-queue.js";
import type { ContestNotepad } from "./notepad.js";
import type { ContestReference } from "./reference.js";
import type { HidLeaseManager } from "./hid-lease.js";
import type { TeamIrcHub } from "./team-irc.js";
import { formatAsyncEvents, type AsyncEventHub } from "./async-events.js";
import { loadPrompt } from "./prompt.js";

const TOOL_PROMPTS = {
  look: loadPrompt("tools/look.md"),
  type: loadPrompt("tools/type.md"),
  click: loadPrompt("tools/click.md"),
  press: loadPrompt("tools/press.md"),
  scroll: loadPrompt("tools/scroll.md"),
  drag: loadPrompt("tools/drag.md"),
  cancel_input: loadPrompt("tools/cancel_input.md"),
  notepad: loadPrompt("tools/notepad.md"),
  timer: loadPrompt("tools/timer.md"),
  wait: loadPrompt("tools/wait.md"),
  raise_hand: loadPrompt("tools/raise_hand.md"),
  suspend: loadPrompt("tools/suspend.md"),
} as const;

function textResult(text: string): AgentToolResult<undefined> {
  return {
    content: [{ type: "text", text }],
    details: undefined,
    isError: false,
  };
}

function errorResult(text: string): AgentToolResult<undefined> {
  return {
    content: [{ type: "text", text }],
    details: undefined,
    isError: true,
  };
}

function formatQueueEnqueue(res: HidEnqueueResult): string {
  const eta = formatEta(res.estimatedRemainingMs);
  return (
    `queued ${res.queued}; queue: ${res.remainingKeys} key(s) remaining ` +
    `(${res.remainingActions} action(s), est ${eta})`
  );
}

const LookParameters = obj({
  reason: opt(str({ description: "Why you are looking, for your own bookkeeping" })),
});

export function createLookTool(
  rfb: DisplayHidClient,
  hidQueue: HidQueue,
): AgentTool<typeof LookParameters> {
  return {
    name: "look",
    label: "Look at the screen",
    description: TOOL_PROMPTS.look,
    parameters: LookParameters,
    execute: async () => {
      const png = await rfb.screenshot();
      const q = hidQueue.status();
      const queueNote =
        q.remainingActions > 0
          ? ` | HID queue: ${q.remainingKeys} key(s) remaining (${q.remainingActions} action(s), est ${formatEta(q.estimatedRemainingMs)})`
          : " | HID queue: idle";
      return {
        content: [
          {
            type: "image",
            data: png.toString("base64"),
            mimeType: "image/png",
          },
          {
            type: "text",
            text: `screen ${rfb.width}x${rfb.height} pixels${queueNote}`,
          },
        ],
        details: undefined,
        isError: false,
      };
    },
  };
}

const TypeParameters = obj({
  text: str({
    description:
      "Literal ASCII text to type on the US Linux virtual keyboard (\\n for Enter, \\t for Tab). " +
      "Special keys (including super) are sent via press.",
  }),
});

export function createTypeTool(hidQueue: HidQueue): AgentTool<typeof TypeParameters> {
  return {
    name: "type",
    label: "Enqueue text typing",
    description: TOOL_PROMPTS.type,
    parameters: TypeParameters,
    execute: async (_toolCallId, params) => {
      try {
        const res = hidQueue.enqueueType(params.text);
        return textResult(formatQueueEnqueue(res));
      } catch (err) {
        return errorResult(`typing failed: ${(err as Error).message}`);
      }
    },
  };
}

const ClickParameters = obj({
  x: int({ description: "horizontal pixel coordinate on the screen", minimum: 0 }),
  y: int({ description: "vertical pixel coordinate on the screen", minimum: 0 }),
  button: opt(
    oneOf(["left", "middle", "right"] as const, {
      description: "mouse button, default left",
    }),
  ),
  count: opt(
    oneOf([1, 2, 3] as const, {
      description: "1 = single click (default), 2 = double-click, 3 = triple-click",
    }),
  ),
});

export function createClickTool(hidQueue: HidQueue): AgentTool<typeof ClickParameters> {
  return {
    name: "click",
    label: "Enqueue pointer move and click",
    description: TOOL_PROMPTS.click,
    parameters: ClickParameters,
    execute: async (_toolCallId, params) => {
      try {
        const res = hidQueue.enqueueClick(
          params.x,
          params.y,
          params.button ?? "left",
          params.count ?? 1,
        );
        return textResult(formatQueueEnqueue(res));
      } catch (err) {
        return errorResult((err as Error).message);
      }
    },
  };
}

const KEY_NAME_SCHEMA = str({
  minLength: 1,
  description:
    'US Linux key name: arrows ("up"/"down"/"left"/"right"), "enter", "tab", "space", "backspace", ' +
    '"delete", "home", "end", "pageup"/"pagedown", "escape", "insert", "f1".."f12", ' +
    'modifiers ("ctrl", "shift", "alt", "super" for the Linux OS/meta key), or one printable ASCII character.',
});

const PressParameters = obj({
  key: arr(KEY_NAME_SCHEMA, {
    minItems: 1,
    maxItems: 4,
    description:
      "One or more key names. A single name taps that key; multiple names form a combo pressed in order and released in reverse.",
  }),
  count: opt(
    int({
      minimum: 1,
      maximum: 200,
      description: "Number of repetitions (default 1).",
    }),
  ),
});

export function createPressTool(hidQueue: HidQueue): AgentTool<typeof PressParameters> {
  return {
    name: "press",
    label: "Enqueue key press",
    description: TOOL_PROMPTS.press,
    parameters: PressParameters,
    execute: async (_toolCallId, params) => {
      try {
        const res = hidQueue.enqueuePress(params.key, params.count ?? 1);
        return textResult(formatQueueEnqueue(res));
      } catch (err) {
        return errorResult(`press failed: ${(err as Error).message}`);
      }
    },
  };
}

const ScrollParameters = obj({
  direction: oneOf(["up", "down"] as const, { description: "wheel direction" }),
  clicks: opt(
    int({
      minimum: 1,
      maximum: 100,
      description: "wheel clicks, each scrolling a few lines; default 1",
    }),
  ),
  x: opt(int({ minimum: 0, description: "move pointer here first — scroll follows the pointer" })),
  y: opt(int({ minimum: 0, description: "move pointer here first — scroll follows the pointer" })),
});

export function createScrollTool(hidQueue: HidQueue): AgentTool<typeof ScrollParameters> {
  return {
    name: "scroll",
    label: "Enqueue mouse wheel scroll",
    description: TOOL_PROMPTS.scroll,
    parameters: ScrollParameters,
    execute: async (_toolCallId, params) => {
      try {
        const res = hidQueue.enqueueScroll(
          params.direction,
          params.clicks ?? 1,
          params.x,
          params.y,
        );
        return textResult(formatQueueEnqueue(res));
      } catch (err) {
        return errorResult((err as Error).message);
      }
    },
  };
}

const DragParameters = obj({
  fromX: int({ minimum: 0, description: "drag start horizontal pixel" }),
  fromY: int({ minimum: 0, description: "drag start vertical pixel" }),
  toX: int({ minimum: 0, description: "drag end horizontal pixel" }),
  toY: int({ minimum: 0, description: "drag end vertical pixel" }),
  button: opt(
    oneOf(["left", "middle", "right"] as const, {
      description: "mouse button held during the drag, default left",
    }),
  ),
});

export function createDragTool(hidQueue: HidQueue): AgentTool<typeof DragParameters> {
  return {
    name: "drag",
    label: "Enqueue mouse drag",
    description: TOOL_PROMPTS.drag,
    parameters: DragParameters,
    execute: async (_toolCallId, params) => {
      try {
        const res = hidQueue.enqueueDrag(
          params.fromX,
          params.fromY,
          params.toX,
          params.toY,
          params.button ?? "left",
        );
        return textResult(formatQueueEnqueue(res));
      } catch (err) {
        return errorResult((err as Error).message);
      }
    },
  };
}

const CancelInputParameters = obj({});

export function createCancelInputTool(
  hidQueue: HidQueue,
): AgentTool<typeof CancelInputParameters> {
  return {
    name: "cancel_input",
    label: "Cancel HID input queue",
    description: TOOL_PROMPTS.cancel_input,
    parameters: CancelInputParameters,
    execute: async () => {
      const res = hidQueue.cancel();
      if (!res.hadPendingWork) {
        return textResult("HID queue was already empty (nothing cancelled)");
      }
      const released: string[] = [];
      if (res.keysReleased > 0) released.push(`${res.keysReleased} held key(s) released`);
      if (res.buttonsReleased) released.push("held mouse button released");
      const releaseNote = released.length > 0 ? `; ${released.join(", ")}` : "";
      return textResult(
        `cancelled ${res.cancelledActions} queued action(s) (${res.cancelledKeys} remaining key(s) dropped, ` +
          `${res.completedKeysBeforeCancel} key(s) already sent)${releaseNote}`,
      );
    },
  };
}

const NotepadParameters = obj({
  action: oneOf(["read", "write", "append", "replace", "clear"] as const, {
    description:
      "read: view the whole scratchpad; write: overwrite; append: add to end; " +
      "replace: replace first occurrence of old_text with new_text; clear: empty it",
  }),
  content: opt(
    str({
      description: "Text to write or append (required for action='write' and action='append')",
    }),
  ),
  old_text: opt(
    str({
      description: "Exact substring to find (required for action='replace')",
    }),
  ),
  new_text: opt(
    str({
      description: "Replacement text (required for action='replace')",
    }),
  ),
});

export function createNotepadTool(
  notepad: ContestNotepad,
): AgentTool<typeof NotepadParameters> {
  return {
    name: "notepad",
    label: "Scratchpad notepad",
    description: TOOL_PROMPTS.notepad,
    parameters: NotepadParameters,
    execute: async (_toolCallId, params) => {
      try {
        switch (params.action) {
          case "read": {
            const text = notepad.read();
            return textResult(
              text.length === 0
                ? "(notepad is empty)"
                : `[notepad: ${text.length} chars]\n${text}`,
            );
          }
          case "write": {
            if (params.content === undefined) {
              return errorResult("write requires content");
            }
            const len = notepad.write(params.content);
            return textResult(`notepad updated (${len} chars)`);
          }
          case "append": {
            if (params.content === undefined) {
              return errorResult("append requires content");
            }
            const len = notepad.append(params.content);
            return textResult(`appended to notepad (${len} chars total)`);
          }
          case "replace": {
            if (params.old_text === undefined || params.new_text === undefined) {
              return errorResult("replace requires both old_text and new_text");
            }
            const len = notepad.replace(params.old_text, params.new_text);
            return textResult(`notepad replaced (${len} chars total)`);
          }
          case "clear": {
            notepad.clear();
            return textResult("notepad cleared");
          }
        }
      } catch (err) {
        return errorResult(`notepad failed: ${(err as Error).message}`);
      }
    },
  };
}

const TimerParameters = obj({
  action: oneOf(["set", "cancel", "list"] as const, {
    description: "set: schedule a timer; cancel: cancel by id; list: inspect active timers",
  }),
  seconds: opt(
    num({
      exclusiveMinimum: 0,
      maximum: 21_600,
      description: "Delay in seconds until the timer fires (required for action='set')",
    }),
  ),
  label: opt(
    str({
      description: "Optional reminder text included when the timer fires",
    }),
  ),
  id: opt(
    str({
      description: "Timer id to cancel (required for action='cancel')",
    }),
  ),
});

export function createTimerTool(events: AsyncEventHub): AgentTool<typeof TimerParameters> {
  return {
    name: "timer",
    label: "Contest timer",
    description: TOOL_PROMPTS.timer,
    parameters: TimerParameters,
    execute: async (_toolCallId, params) => {
      try {
        switch (params.action) {
          case "set": {
            if (params.seconds === undefined) {
              return errorResult("timer set requires seconds");
            }
            const info = events.setTimer(params.seconds, params.label);
            const tag = info.label ? ` "${info.label}"` : "";
            return textResult(
              `timer ${info.id} set for ${info.delaySeconds}s${tag}`,
            );
          }
          case "cancel": {
            if (!params.id) {
              return errorResult("timer cancel requires id");
            }
            const ok = events.cancelTimer(params.id);
            return ok
              ? textResult(`timer ${params.id} cancelled`)
              : errorResult(`timer ${params.id} not found`);
          }
          case "list": {
            const list = events.listTimers();
            if (list.length === 0) {
              return textResult("no active timers");
            }
            const lines = list.map((t) => {
              const tag = t.label ? ` "${t.label}"` : "";
              return `- ${t.id}: ${formatEta(t.remainingMs)} remaining (set for ${t.delaySeconds}s)${tag}`;
            });
            return textResult(lines.join("\n"));
          }
        }
      } catch (err) {
        return errorResult(`timer failed: ${(err as Error).message}`);
      }
    },
  };
}

const WaitParameters = obj({
  seconds: opt(
    num({
      exclusiveMinimum: 0,
      maximum: 600,
      description:
        "Optional maximum time to wait in seconds. Returns earlier as soon as any " +
        "async event arrives (HID queue drains or a timer fires).",
    }),
  ),
});

export function createWaitTool(
  hidQueue: HidQueue,
  events: AsyncEventHub,
): AgentTool<typeof WaitParameters> {
  return {
    name: "wait",
    label: "Wait for async event",
    description: TOOL_PROMPTS.wait,
    parameters: WaitParameters,
    execute: async (_toolCallId, params, signal) => {
      if (
        !events.hasPending() &&
        hidQueue.isIdle &&
        events.activeTimerCount === 0 &&
        params.seconds === undefined
      ) {
        return textResult(
          "nothing pending (HID queue is idle and no timers are active); pass seconds to idle explicitly",
        );
      }

      const timeoutMs =
        params.seconds !== undefined ? params.seconds * 1000 : undefined;
      const result = await events.waitForEvent({ timeoutMs, signal });

      if (result.events.length > 0) {
        const q = hidQueue.status();
        const queueLine =
          q.remainingActions > 0
            ? `\nHID queue: ${q.remainingKeys} key(s) still remaining (est ${formatEta(q.estimatedRemainingMs)})`
            : "";
        return textResult(
          `woke after ${formatEta(result.waitedMs)}:\n${formatAsyncEvents(result.events)}${queueLine}`,
        );
      }
      if (result.aborted) {
        return textResult(`wait aborted after ${formatEta(result.waitedMs)}`);
      }
      const q = hidQueue.status();
      const queueNote =
        q.remainingActions > 0
          ? `; HID queue: ${q.remainingKeys} key(s) remaining (est ${formatEta(q.estimatedRemainingMs)})`
          : "; HID queue: idle";
      return textResult(
        `waited ${formatEta(result.waitedMs)} with no async events${queueNote}`,
      );
    },
  };
}

const RaiseHandParameters = obj({
  message: str({
    minLength: 1,
    description: "Message to send to the external proctor.",
  }),
});

export function createRaiseHandTool(
  observe?: HarnessObserver,
): AgentTool<typeof RaiseHandParameters> {
  return {
    name: "raise_hand",
    label: "Raise hand to proctor",
    description: TOOL_PROMPTS.raise_hand,
    parameters: RaiseHandParameters,
    execute: async (_toolCallId, params) => {
      const message = params.message.trim();
      if (!message) {
        return errorResult("raise_hand requires a non-empty message");
      }
      observe?.({
        type: "contest.raise_hand",
        message,
        at: Date.now(),
      });
      const preview = message.length > 160 ? `${message.slice(0, 157)}...` : message;
      return textResult(`raised hand to proctor: ${JSON.stringify(preview)}`);
    },
  };
}

const SuspendParameters = obj({
  note: opt(
    str({
      description: "Optional short note recorded with the early suspension.",
    }),
  ),
});

export function createSuspendTool(
  hidQueue: HidQueue,
  events: AsyncEventHub,
  observe?: HarnessObserver,
  onSuspend?: (note?: string) => void,
): AgentTool<typeof SuspendParameters> {
  return {
    name: "suspend",
    label: "Suspend contest session",
    description: TOOL_PROMPTS.suspend,
    parameters: SuspendParameters,
    execute: async (_toolCallId, params) => {
      const note = params.note?.trim() || undefined;
      hidQueue.cancel();
      events.dispose();
      observe?.({
        type: "contest.suspend",
        ...(note ? { note } : {}),
        at: Date.now(),
      });
      onSuspend?.(note);
      return textResult(
        note ? `contest session suspended (${note})` : "contest session suspended",
      );
    },
  };
}

export interface IcpcToolsExtension {
  contestantId?: string;
  teamId?: string;
  reference?: ContestReference;
  hidLease?: HidLeaseManager;
  irc?: TeamIrcHub;
  /** Pre-contest web search hook (available only during the `prep` phase). */
  webSearch?: (query: string) => Promise<string>;
}

export interface ContestToolsDeps {
  rfb: DisplayHidClient;
  hidQueue: HidQueue;
  notepad: ContestNotepad;
  events: AsyncEventHub;
  observe?: HarnessObserver;
  onSuspend?: (note?: string) => void;
  /** Optional ICPC-mode extension hooks (omitted in OI mode). */
  icpc?: IcpcToolsExtension;
}

export function createContestTools(deps: ContestToolsDeps): AgentTool<any>[] {
  return [
    createLookTool(deps.rfb, deps.hidQueue),
    createTypeTool(deps.hidQueue),
    createClickTool(deps.hidQueue),
    createPressTool(deps.hidQueue),
    createScrollTool(deps.hidQueue),
    createDragTool(deps.hidQueue),
    createCancelInputTool(deps.hidQueue),
    createNotepadTool(deps.notepad),
    createTimerTool(deps.events),
    createWaitTool(deps.hidQueue, deps.events),
    createRaiseHandTool(deps.observe),
    createSuspendTool(deps.hidQueue, deps.events, deps.observe, deps.onSuspend),
  ];
}
