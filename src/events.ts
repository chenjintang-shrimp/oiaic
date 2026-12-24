/**
 * Harness event bus: the spectator/observability surface.
 *
 * Every observable fact in the system is emitted here exactly once, at
 * the layer that owns the truth:
 *
 *   layer          events
 *   ─────────────────────────────────────────────────
 *   HID physics    hid.key, hid.pointer         (every injected event)
 *   input intent   hid.type/key/press/click/scroll/drag  (semantic spans)
 *   agent mind     agent.tool.start/end, agent.text      (pi Agent stream)
 *   machine        machine.power, machine.prepare        (vmrun lifecycle)
 *   screen         screen.frame                            (opt-in, throttled)
 *
 * Design constraints:
 * - zero-cost when unused: no observer = no allocation beyond one branch
 * - the bus never affects the physics: observers are notified AFTER the
 *   wire write, read-only, and a throwing observer cannot break the loop
 * - spectator tooling lives outside the core: the bus emits, transports
 *   (WebSocket fan-out, recording, replay) subscribe
 */

export interface HidKeyEvent {
  type: "hid.key";
  keysym: number;
  down: boolean;
  at: number;
}

export interface HidPointerEvent {
  type: "hid.pointer";
  x: number;
  y: number;
  mask: number;
  at: number;
}

export interface HidIntentEvent {
  type: "hid.type" | "hid.press" | "hid.click" | "hid.scroll" | "hid.drag";
  /** Human-readable summary, e.g. 'type "#include <bits/stdc++.h>"' or 'press ctrl+s'. */
  summary: string;
  /** Structured payload, shape depends on the intent kind. */
  detail: Record<string, unknown>;
  at: number;
}

export interface HidQueueEvent {
  type: "hid.queue";
  action: "enqueue" | "drain" | "cancel";
  summary: string;
  detail: Record<string, unknown>;
  at: number;
}

export interface ContestNotepadEvent {
  type: "contest.notepad";
  action: "read" | "write" | "append" | "replace" | "clear";
  length: number;
  at: number;
}

export interface ContestTimerEvent {
  type: "contest.timer";
  action: "set" | "fire" | "cancel";
  timerId: string;
  label?: string;
  delaySeconds?: number;
  at: number;
}

export interface ContestContextEvent {
  type: "contest.context";
  action: "warning" | "compact";
  tokensBefore: number;
  contextWindow: number;
  ratio: number;
  detail?: Record<string, unknown>;
  at: number;
}

export interface ContestBroadcastEvent {
  type: "contest.broadcast";
  from: string;
  message: string;
  at: number;
}

export interface ContestRaiseHandEvent {
  type: "contest.raise_hand";
  message: string;
  at: number;
}

export interface ContestSuspendEvent {
  type: "contest.suspend";
  note?: string;
  at: number;
}

export interface ContestReferenceEvent {
  type: "contest.reference";
  action: "read" | "write" | "append" | "replace" | "clear" | "search" | "freeze";
  bytes: number;
  frozen: boolean;
  sha256?: string;
  at: number;
}

export interface HidLeaseEvent {
  type: "hid.lease";
  action: "acquire" | "release" | "contested" | "force_release";
  holderId: string;
  requesterId?: string;
  reason?: string;
  at: number;
}

export interface TeamIrcEvent {
  type: "team.irc";
  teamId: string;
  seq: number;
  from: string;
  text: string;
  mentions: string[];
  kind: "chat" | "hid_request" | "system";
  at: number;
}

export interface AgentToolStartEvent {
  type: "agent.tool.start";
  toolCallId: string;
  toolName: string;
  args: unknown;
  at: number;
}

export interface AgentToolEndEvent {
  type: "agent.tool.end";
  toolCallId: string;
  toolName: string;
  isError: boolean;
  /** The text the model got back (result content blocks joined). */
  resultText: string;
  durationMs?: number;
  at: number;
}

export interface AgentTextEvent {
  type: "agent.text";
  /** A complete assistant text block as it finished. */
  text: string;
  at: number;
}

export interface AgentThinkingEvent {
  type: "agent.thinking";
  thinking: string;
  at: number;
}

export interface MachinePowerEvent {
  type: "machine.power";
  action: "start" | "stop" | "revert";
  detail?: string;
  at: number;
}

export interface MachinePrepareEvent {
  type: "machine.prepare";
  step: "shared-folders" | "hgfs-visible" | "disable-blanking" | "resolution" | "done" | "failed";
  detail?: string;
  at: number;
}

export interface ScreenFrameEvent {
  type: "screen.frame";
  width: number;
  height: number;
  /** PNG bytes, base64 — the same encoding the model receives. */
  pngBase64: string;
  at: number;
}

export type HarnessEvent =
  | HidKeyEvent
  | HidPointerEvent
  | HidIntentEvent
  | HidQueueEvent
  | ContestNotepadEvent
  | ContestTimerEvent
  | ContestContextEvent
  | ContestBroadcastEvent
  | ContestRaiseHandEvent
  | ContestSuspendEvent
  | ContestReferenceEvent
  | HidLeaseEvent
  | TeamIrcEvent
  | AgentToolStartEvent
  | AgentToolEndEvent
  | AgentTextEvent
  | AgentThinkingEvent
  | MachinePowerEvent
  | MachinePrepareEvent
  | ScreenFrameEvent;

export type HarnessObserver = (event: HarnessEvent) => void;

/**
 * Fan-out hub for harness events. Observers are synchronous and
 * read-only; a throwing observer is isolated (logged, never fatal) so a
 * flaky spectator can never corrupt a contestant's input stream.
 */
export class HarnessBus {
  private observers: HarnessObserver[] = [];

  subscribe(observer: HarnessObserver): () => void {
    this.observers.push(observer);
    return () => {
      const index = this.observers.indexOf(observer);
      if (index >= 0) this.observers.splice(index, 1);
    };
  }

  emit(event: HarnessEvent): void {
    for (const observer of this.observers) {
      try {
        observer(event);
      } catch (err) {
        console.error("[harness-bus] observer threw:", err);
      }
    }
  }

  get observerCount(): number {
    return this.observers.length;
  }
}

/**
 * Wrap any observer set (possibly none) into the cheapest valid
 * HarnessObserver: undefined when empty, so hot paths can branch once
 * instead of allocating closures per event.
 */
export function optionalObserver(bus?: HarnessBus): HarnessObserver | undefined {
  if (!bus) return undefined;
  return (event) => bus.emit(event);
}
