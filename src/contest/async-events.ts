/**
 * Unified async event hub for the contest agent: timers + HID queue completions
 * + the `wait` idle-suspension primitive.
 *
 * Delivery is strictly once-only without race conditions:
 * - If the model is currently suspended inside `wait`, an arriving event wakes
 *   `wait` immediately and returns inside its tool result (never duplicated as
 *   a follow-up notification).
 * - Otherwise the event queues in `pending`; if the model subsequently calls
 *   `wait`, it immediately drains `pending`, and if the model moves to the next
 *   turn without calling `wait`, `prepareNextTurnWithContext` drains `pending`
 *   into a notification message before the next LLM request.
 */
import type { HarnessObserver } from "../events.js";
import type { HidDrainSummary } from "../hid-queue.js";
import { formatEta } from "../hid-queue.js";
import { renderPrompt } from "./prompt.js";

export type ContestAsyncEvent =
  | {
      kind: "timer";
      timerId: string;
      label?: string;
      delaySeconds: number;
      firedAt: number;
    }
  | {
      kind: "hid_done";
      summary: HidDrainSummary;
      firedAt: number;
    }
  | {
      kind: "hid_error";
      action: string;
      message: string;
      firedAt: number;
    }
  | {
      kind: "broadcast";
      from: string;
      message: string;
      sentAt: number;
    }
  | {
      kind: "irc";
      teamId: string;
      seq: number;
      from: string;
      text: string;
      mentions: string[];
      messageKind: "chat" | "hid_request" | "system";
      sentAt: number;
    }
  | {
      kind: "phase";
      phase: string;
      message?: string;
      at: number;
    };

export interface TimerInfo {
  id: string;
  label?: string;
  delaySeconds: number;
  remainingMs: number;
  firesAt: number;
}

interface ActiveTimer {
  id: string;
  label?: string;
  delaySeconds: number;
  firesAt: number;
  handle: ReturnType<typeof setTimeout>;
}

export interface WaitResult {
  events: ContestAsyncEvent[];
  timedOut: boolean;
  aborted: boolean;
  waitedMs: number;
}

export class AsyncEventHub {
  private nextTimerSeq = 1;
  private timers = new Map<string, ActiveTimer>();
  private pending: ContestAsyncEvent[] = [];
  private waiter: ((event: ContestAsyncEvent | null, reason?: "timeout" | "abort") => void) | null =
    null;
  private disposed = false;

  constructor(
    private readonly observe?: HarnessObserver,
    private readonly onEvent?: (event: ContestAsyncEvent) => void,
  ) {}

  setTimer(delaySeconds: number, label?: string): TimerInfo {
    if (!Number.isFinite(delaySeconds) || delaySeconds <= 0) {
      throw new Error("timer seconds must be a positive number");
    }
    const id = `t${this.nextTimerSeq++}`;
    const delayMs = Math.max(1, Math.round(delaySeconds * 1000));
    const firesAt = Date.now() + delayMs;
    const trimmedLabel = label?.trim() || undefined;

    const handle = setTimeout(() => {
      this.timers.delete(id);
      if (this.disposed) return;
      const firedAt = Date.now();
      this.observe?.({
        type: "contest.timer",
        action: "fire",
        timerId: id,
        label: trimmedLabel,
        delaySeconds,
        at: firedAt,
      });
      this.emit({
        kind: "timer",
        timerId: id,
        label: trimmedLabel,
        delaySeconds,
        firedAt,
      });
    }, delayMs);

    this.timers.set(id, {
      id,
      label: trimmedLabel,
      delaySeconds,
      firesAt,
      handle,
    });

    this.observe?.({
      type: "contest.timer",
      action: "set",
      timerId: id,
      label: trimmedLabel,
      delaySeconds,
      at: Date.now(),
    });

    return {
      id,
      label: trimmedLabel,
      delaySeconds,
      remainingMs: delayMs,
      firesAt,
    };
  }

  cancelTimer(id: string): boolean {
    const entry = this.timers.get(id);
    if (!entry) return false;
    clearTimeout(entry.handle);
    this.timers.delete(id);
    this.observe?.({
      type: "contest.timer",
      action: "cancel",
      timerId: id,
      label: entry.label,
      delaySeconds: entry.delaySeconds,
      at: Date.now(),
    });
    return true;
  }

  listTimers(): TimerInfo[] {
    const now = Date.now();
    return [...this.timers.values()]
      .map((entry) => ({
        id: entry.id,
        label: entry.label,
        delaySeconds: entry.delaySeconds,
        remainingMs: Math.max(0, entry.firesAt - now),
        firesAt: entry.firesAt,
      }))
      .sort((a, b) => a.firesAt - b.firesAt);
  }

  get activeTimerCount(): number {
    return this.timers.size;
  }

  /** Emit an async completion event (timer fired, HID drained, HID error). */
  emit(event: ContestAsyncEvent): void {
    if (this.disposed) return;
    if (this.waiter) {
      const wake = this.waiter;
      this.waiter = null;
      wake(event);
    } else {
      this.pending.push(event);
    }
    this.onEvent?.(event);
  }

  hasPending(): boolean {
    return this.pending.length > 0;
  }

  drainPending(): ContestAsyncEvent[] {
    if (this.pending.length === 0) return [];
    const out = this.pending;
    this.pending = [];
    return out;
  }

  /**
   * Suspend until any async event arrives, or until `timeoutMs` elapses,
   * or `signal` aborts. If events are already queued, drains and returns
   * immediately without sleeping.
   */
  waitForEvent(options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<WaitResult> {
    if (this.pending.length > 0) {
      return Promise.resolve({
        events: this.drainPending(),
        timedOut: false,
        aborted: false,
        waitedMs: 0,
      });
    }
    if (options.signal?.aborted || this.disposed) {
      return Promise.resolve({
        events: [],
        timedOut: false,
        aborted: true,
        waitedMs: 0,
      });
    }

    const started = performance.now();
    return new Promise<WaitResult>((resolve) => {
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      let settled = false;

      const finish = (
        event: ContestAsyncEvent | null,
        reason?: "timeout" | "abort",
      ) => {
        if (settled) return;
        settled = true;
        if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
        options.signal?.removeEventListener("abort", onAbort);
        if (this.waiter === finish) this.waiter = null;

        const waitedMs = Math.round(performance.now() - started);
        const events = event ? [event, ...this.drainPending()] : this.drainPending();
        resolve({
          events,
          timedOut: reason === "timeout" && events.length === 0,
          aborted: reason === "abort" && events.length === 0,
          waitedMs,
        });
      };

      const onAbort = () => finish(null, "abort");
      options.signal?.addEventListener("abort", onAbort, { once: true });

      if (options.timeoutMs !== undefined) {
        const ms = Math.max(0, Math.round(options.timeoutMs));
        timeoutHandle = setTimeout(() => finish(null, "timeout"), ms);
      }

      this.waiter = finish;
    });
  }

  dispose(): void {
    this.disposed = true;
    for (const entry of this.timers.values()) {
      clearTimeout(entry.handle);
    }
    this.timers.clear();
    if (this.waiter) {
      const wake = this.waiter;
      this.waiter = null;
      wake(null, "abort");
    }
    this.pending = [];
  }
}

export function formatAsyncEvent(event: ContestAsyncEvent): string {
  switch (event.kind) {
    case "timer": {
      const tag = event.label ? ` "${event.label}"` : "";
      return `[timer ${event.timerId} fired after ${event.delaySeconds}s]${tag}`;
    }
    case "hid_done": {
      const s = event.summary;
      const keyPart = s.completedKeys > 0 ? `, ${s.completedKeys} key(s)` : "";
      return `[hid queue idle] completed ${s.completedActions} action(s)${keyPart} in ${formatEta(s.durationMs)} (last: ${s.lastActionSummary})`;
    }
    case "hid_error":
      return `[hid error] ${event.action}: ${event.message}`;
    case "broadcast":
      return renderPrompt("proctor/broadcast.md", {
        from: event.from,
        message: event.message,
      });
    case "irc": {
      const tag = event.messageKind === "hid_request" ? "IRC/HID" : "IRC";
      return `[${tag} #${event.teamId} #${event.seq} from ${event.from}] ${event.text}`;
    }
    case "phase":
      return event.message
        ? `[phase -> ${event.phase}] ${event.message}`
        : `[phase -> ${event.phase}]`;
  }
}

export function formatAsyncEvents(events: ContestAsyncEvent[]): string {
  return events.map(formatAsyncEvent).join("\n");
}
