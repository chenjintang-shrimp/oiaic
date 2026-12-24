/**
 * Asynchronous HID queue layered over InputShaper.
 *
 * The physical speed limits live in InputShaper (token-bucketed keystrokes,
 * interpolated pointer motion, paced scroll wheel) and are never relaxed.
 * What changes here is the tool boundary: every HID action validates up front,
 * enters a single FIFO queue, and returns immediately with the remaining queue
 * depth and estimated time to drain.
 *
 * That gives the contestant human-like concurrency without weakening physics:
 * while a long piece of code is being typed at 80 WPM, the model can still
 * `look` at the screen, jot notes in its notepad, set a timer, or cancel the
 * entire queue immediately if focus was wrong.
 */
import type { DisplayHidClient } from "./display-hid.js";
import type { InputShaper, MouseButton } from "./input.js";
import { decomposeChar, resolveKeyStroke, XK_SHIFT_L } from "./keysyms.js";
import { isAbortError } from "./ratelimit.js";
import type { HarnessObserver } from "./events.js";
import type { HidLeaseGuard } from "./contest/hid-lease.js";

export interface HidQueueSnapshot {
  /** Number of pending actions (including the one currently executing). */
  remainingActions: number;
  /** Remaining logical keystrokes (characters in type + repetitions in press). */
  remainingKeys: number;
  /** Remaining raw keyboard HID events (keydown/keyup units, including Shift). */
  remainingHidEvents: number;
  /** Estimated milliseconds until the entire queue finishes draining. */
  estimatedRemainingMs: number;
  /** Summary of the currently executing action, if any. */
  activeAction?: string;
}

export interface HidEnqueueResult extends HidQueueSnapshot {
  /** Summary of the action that was just enqueued. */
  queued: string;
}

export interface HidCancelResult {
  hadPendingWork: boolean;
  cancelledActions: number;
  cancelledKeys: number;
  completedKeysBeforeCancel: number;
  keysReleased: number;
  buttonsReleased: boolean;
}

export interface HidDrainSummary {
  completedActions: number;
  completedKeys: number;
  durationMs: number;
  lastActionSummary: string;
}

export interface HidQueueOptions {
  observe?: HarnessObserver;
  /** Called once whenever a non-empty queue finishes draining cleanly (never on cancel). */
  onDrain?: (summary: HidDrainSummary) => void;
  /** Called if a queued item fails unexpectedly (e.g. socket closed). */
  onError?: (error: Error, summary: string) => void;
  /** Optional cooperative HID lease guard (used in ICPC shared-VM mode). */
  leaseGuard?: HidLeaseGuard;
}

type QueueAction =
  | {
      kind: "type";
      summary: string;
      text: string;
      totalKeys: number;
      completedKeys: number;
      remainingHidEvents: number;
    }
  | {
      kind: "press";
      summary: string;
      keys: string[];
      count: number;
      hidEventsPerStroke: number;
      totalKeys: number;
      completedKeys: number;
      remainingHidEvents: number;
    }
  | {
      kind: "click";
      summary: string;
      x: number;
      y: number;
      button: MouseButton;
      count: number;
      totalKeys: 0;
      completedKeys: 0;
      remainingHidEvents: 0;
    }
  | {
      kind: "scroll";
      summary: string;
      direction: "up" | "down";
      clicks: number;
      x?: number;
      y?: number;
      totalKeys: 0;
      completedKeys: 0;
      remainingHidEvents: 0;
    }
  | {
      kind: "drag";
      summary: string;
      fromX: number;
      fromY: number;
      toX: number;
      toY: number;
      button: MouseButton;
      totalKeys: 0;
      completedKeys: 0;
      remainingHidEvents: 0;
    };

function countTextHidEvents(text: string): number {
  let events = 0;
  for (const char of text) {
    if (char === "\n" || char === "\t") {
      events += 2;
      continue;
    }
    const stroke = decomposeChar(char);
    if (!stroke) {
      throw new Error(`cannot type non-ASCII character ${JSON.stringify(char)} yet`);
    }
    events += stroke.shift ? 4 : 2;
  }
  return events;
}

function countPressHidEventsPerStroke(keys: string[]): number {
  const strokes = keys.map((name) => resolveKeyStroke(name));
  if (strokes.length === 1) {
    return strokes[0].shift ? 4 : 2;
  }
  const modifierKeysyms = strokes.slice(0, -1).map((s) => s.keysym);
  const main = strokes[strokes.length - 1];
  const implicitShift = main.shift && !modifierKeysyms.includes(XK_SHIFT_L) ? 1 : 0;
  const totalModifiers = modifierKeysyms.length + implicitShift;
  // Each modifier pressed + released (2) plus main tap (2).
  return totalModifiers * 2 + 2;
}

export class HidQueue {
  private queue: QueueAction[] = [];
  private active: QueueAction | null = null;
  private activeAbort: AbortController | null = null;
  private pumping = false;
  private generation = 0;
  private idleWaiters: (() => void)[] = [];

  // Batch stats tracked from idle -> drain so the drain notification can report
  // everything completed since the queue last became active.
  private batchStartMs = 0;
  private batchCompletedActions = 0;
  private batchCompletedKeys = 0;
  private batchLastSummary = "";

  private observe?: HarnessObserver;
  private onDrain?: (summary: HidDrainSummary) => void;
  private onError?: (error: Error, summary: string) => void;
  private leaseGuard?: HidLeaseGuard;

  constructor(
    private readonly rfb: DisplayHidClient,
    public readonly input: InputShaper,
    options: HidQueueOptions = {},
  ) {
    this.observe = options.observe;
    this.onDrain = options.onDrain;
    this.onError = options.onError;
    this.leaseGuard = options.leaseGuard;
  }

  /** Attach or replace the cooperative HID lease guard (ICPC shared-VM mode). */
  setLeaseGuard(guard: HidLeaseGuard | undefined): void {
    this.leaseGuard = guard;
  }

  /** Attach or replace the drain callback (useful during runtime wiring). */
  setDrainHandler(handler: ((summary: HidDrainSummary) => void) | undefined): void {
    this.onDrain = handler;
  }

  enqueueType(text: string): HidEnqueueResult {
    const hidEvents = countTextHidEvents(text);
    const summary = `type ${text.length} char${text.length === 1 ? "" : "s"}`;
    const action: QueueAction = {
      kind: "type",
      summary,
      text,
      totalKeys: text.length,
      completedKeys: 0,
      remainingHidEvents: hidEvents,
    };
    return this.push(action);
  }

  enqueuePress(keys: string[], count = 1): HidEnqueueResult {
    if (keys.length === 0) {
      throw new Error("press requires at least one key");
    }
    const hidEventsPerStroke = countPressHidEventsPerStroke(keys);
    const label = keys.join("+");
    const summary = count === 1 ? `press ${label}` : `press ${label} × ${count}`;
    const action: QueueAction = {
      kind: "press",
      summary,
      keys: [...keys],
      count,
      hidEventsPerStroke,
      totalKeys: count,
      completedKeys: 0,
      remainingHidEvents: hidEventsPerStroke * count,
    };
    return this.push(action);
  }

  enqueueClick(x: number, y: number, button: MouseButton = "left", count = 1): HidEnqueueResult {
    this.assertInBounds(x, y);
    const summary =
      count === 1 ? `click ${button} (${x}, ${y})` : `click ${button} ×${count} (${x}, ${y})`;
    const action: QueueAction = {
      kind: "click",
      summary,
      x,
      y,
      button,
      count,
      totalKeys: 0,
      completedKeys: 0,
      remainingHidEvents: 0,
    };
    return this.push(action);
  }

  enqueueScroll(
    direction: "up" | "down",
    clicks = 1,
    x?: number,
    y?: number,
  ): HidEnqueueResult {
    if (x !== undefined || y !== undefined) {
      if (x === undefined || y === undefined) {
        throw new Error("x and y must be given together");
      }
      this.assertInBounds(x, y);
    }
    const summary = `scroll ${direction} × ${clicks}`;
    const action: QueueAction = {
      kind: "scroll",
      summary,
      direction,
      clicks,
      x,
      y,
      totalKeys: 0,
      completedKeys: 0,
      remainingHidEvents: 0,
    };
    return this.push(action);
  }

  enqueueDrag(
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    button: MouseButton = "left",
  ): HidEnqueueResult {
    this.assertInBounds(fromX, fromY);
    this.assertInBounds(toX, toY);
    const summary = `drag ${button} (${fromX}, ${fromY}) → (${toX}, ${toY})`;
    const action: QueueAction = {
      kind: "drag",
      summary,
      fromX,
      fromY,
      toX,
      toY,
      button,
      totalKeys: 0,
      completedKeys: 0,
      remainingHidEvents: 0,
    };
    return this.push(action);
  }

  /**
   * Immediately abort the active action, drop everything queued, and release
   * any held modifier keys or mouse buttons. Never fires `onDrain`.
   */
  cancel(): HidCancelResult {
    this.leaseGuard?.assertCanMutate("cancel_input");
    const hadPendingWork = this.active !== null || this.queue.length > 0;
    let cancelledActions = this.queue.length;
    let cancelledKeys = 0;
    let completedKeysBeforeCancel = this.batchCompletedKeys;

    if (this.active) {
      cancelledActions += 1;
      cancelledKeys += Math.max(0, this.active.totalKeys - this.active.completedKeys);
      completedKeysBeforeCancel += this.active.completedKeys;
    }
    for (const item of this.queue) {
      cancelledKeys += Math.max(0, item.totalKeys - item.completedKeys);
    }

    this.generation += 1;
    this.queue = [];
    const abort = this.activeAbort;
    this.activeAbort = null;
    this.active = null;
    this.resetBatch();

    abort?.abort();
    const { keysReleased, buttonsReleased } = this.input.releaseAllHeld();

    this.observe?.({
      type: "hid.queue",
      action: "cancel",
      summary: hadPendingWork
        ? `cancelled ${cancelledActions} action(s), ${cancelledKeys} key(s)`
        : "cancel (queue already empty)",
      detail: {
        hadPendingWork,
        cancelledActions,
        cancelledKeys,
        completedKeysBeforeCancel,
        keysReleased,
        buttonsReleased,
      },
      at: Date.now(),
    });

    this.notifyIdleWaiters();
    return {
      hadPendingWork,
      cancelledActions,
      cancelledKeys,
      completedKeysBeforeCancel,
      keysReleased,
      buttonsReleased,
    };
  }

  status(): HidQueueSnapshot {
    const all: QueueAction[] = [];
    if (this.active) all.push(this.active);
    all.push(...this.queue);

    let remainingKeys = 0;
    let remainingHidEvents = 0;
    let pointerMs = 0;
    let simX = this.input.cursorX;
    let simY = this.input.cursorY;

    const { mousePixelsPerSecond, mouseEmitHz, scrollClicksPerSecond, keyboardEventsPerSecond } =
      this.input.limits;
    const frameMs = 1000 / mouseEmitHz;
    const perFrame = mousePixelsPerSecond / mouseEmitHz;

    const estimateMoveMs = (tx: number, ty: number): number => {
      const dist = Math.hypot(tx - simX, ty - simY);
      simX = tx;
      simY = ty;
      if (dist <= perFrame) return 0;
      const frames = Math.ceil(dist / perFrame);
      return (frames - 1) * frameMs;
    };

    for (const item of all) {
      remainingKeys += Math.max(0, item.totalKeys - item.completedKeys);
      remainingHidEvents += Math.max(0, item.remainingHidEvents);

      switch (item.kind) {
        case "click":
          pointerMs += estimateMoveMs(item.x, item.y);
          if (item.count > 1) pointerMs += (item.count - 1) * 120;
          break;
        case "scroll":
          if (item.x !== undefined && item.y !== undefined) {
            pointerMs += estimateMoveMs(item.x, item.y);
          }
          if (item.clicks > 1) {
            pointerMs += ((item.clicks - 1) * 1000) / scrollClicksPerSecond;
          }
          break;
        case "drag":
          pointerMs += estimateMoveMs(item.fromX, item.fromY);
          pointerMs += estimateMoveMs(item.toX, item.toY);
          break;
      }
    }

    const burst = this.input.availableKeyboardTokens();
    const unbufferedEvents = Math.max(0, remainingHidEvents - burst);
    const keyboardMs =
      unbufferedEvents > 0 ? (unbufferedEvents / keyboardEventsPerSecond) * 1000 : 0;

    return {
      remainingActions: all.length,
      remainingKeys,
      remainingHidEvents,
      estimatedRemainingMs: Math.round(keyboardMs + pointerMs),
      ...(this.active ? { activeAction: this.active.summary } : {}),
    };
  }

  get isIdle(): boolean {
    return this.active === null && this.queue.length === 0;
  }

  /** Resolves once the queue is idle (either drained or cancelled). */
  whenIdle(): Promise<void> {
    if (this.isIdle && !this.pumping) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  /** Dispose cancels any in-flight HID work cleanly (bypasses lease guard). */
  dispose(): void {
    this.leaseGuard = undefined;
    if (!this.isIdle) this.cancel();
  }

  private assertInBounds(x: number, y: number): void {
    if (x < 0 || y < 0 || x >= this.rfb.width || y >= this.rfb.height) {
      throw new Error(`coordinate (${x}, ${y}) is outside the screen`);
    }
  }

  private push(action: QueueAction): HidEnqueueResult {
    this.leaseGuard?.assertCanMutate(action.summary);
    if (this.batchStartMs === 0) {
      this.batchStartMs = performance.now();
    }
    this.queue.push(action);
    const snap = this.status();
    this.observe?.({
      type: "hid.queue",
      action: "enqueue",
      summary: action.summary,
      detail: {
        queued: action.summary,
        remainingActions: snap.remainingActions,
        remainingKeys: snap.remainingKeys,
        remainingHidEvents: snap.remainingHidEvents,
        estimatedRemainingMs: snap.estimatedRemainingMs,
      },
      at: Date.now(),
    });
    if (!this.pumping) {
      void this.pump();
    }
    return { queued: action.summary, ...snap };
  }

  private resetBatch(): void {
    this.batchStartMs = 0;
    this.batchCompletedActions = 0;
    this.batchCompletedKeys = 0;
    this.batchLastSummary = "";
  }

  private notifyIdleWaiters(): void {
    if (!this.isIdle) return;
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.queue.length > 0) {
        const myGen = this.generation;
        const item = this.queue.shift()!;
        const abort = new AbortController();
        this.active = item;
        this.activeAbort = abort;

        try {
          await this.executeItem(item, abort.signal);
        } catch (err) {
          if (isAbortError(err) || myGen !== this.generation) {
            // Cancelled cleanly: never advance batch counters or fire onDrain.
            continue;
          }
          const error = err instanceof Error ? err : new Error(String(err));
          this.onError?.(error, item.summary);
        } finally {
          if (myGen === this.generation) {
            this.active = null;
            this.activeAbort = null;
          }
        }

        if (myGen !== this.generation) {
          continue;
        }

        this.batchCompletedActions += 1;
        this.batchCompletedKeys += item.totalKeys;
        this.batchLastSummary = item.summary;

        if (this.queue.length === 0) {
          const summary: HidDrainSummary = {
            completedActions: this.batchCompletedActions,
            completedKeys: this.batchCompletedKeys,
            durationMs: Math.round(performance.now() - this.batchStartMs),
            lastActionSummary: this.batchLastSummary,
          };
          this.resetBatch();
          this.observe?.({
            type: "hid.queue",
            action: "drain",
            summary: `queue drained (${summary.completedActions} action(s), ${summary.completedKeys} key(s))`,
            detail: { ...summary },
            at: Date.now(),
          });
          this.onDrain?.(summary);
        }
      }
    } finally {
      this.pumping = false;
      this.notifyIdleWaiters();
      // If something was enqueued during the final callback tick, start pumping again.
      if (this.queue.length > 0) {
        void this.pump();
      }
    }
  }

  private async executeItem(item: QueueAction, signal: AbortSignal): Promise<void> {
    switch (item.kind) {
      case "type":
        await this.input.type(item.text, {
          signal,
          onCharTyped: (completedChars, hidEventsSpent) => {
            item.completedKeys = completedChars;
            item.remainingHidEvents = Math.max(0, item.remainingHidEvents - hidEventsSpent);
          },
        });
        item.completedKeys = item.totalKeys;
        item.remainingHidEvents = 0;
        break;
      case "press":
        for (let i = 0; i < item.count; i++) {
          if (item.keys.length === 1) {
            await this.input.key(item.keys[0], signal);
          } else {
            await this.input.keyCombo(item.keys, signal);
          }
          item.completedKeys = i + 1;
          item.remainingHidEvents = Math.max(
            0,
            item.remainingHidEvents - item.hidEventsPerStroke,
          );
        }
        break;
      case "click":
        await this.input.clickAt(item.x, item.y, item.button, item.count, signal);
        break;
      case "scroll":
        if (item.x !== undefined && item.y !== undefined) {
          await this.input.moveTo(item.x, item.y, signal);
        }
        await this.input.scroll(item.direction, item.clicks, signal);
        break;
      case "drag":
        await this.input.drag(item.fromX, item.fromY, item.toX, item.toY, item.button, signal);
        break;
    }
  }
}

export function formatEta(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const mins = Math.floor(seconds / 60);
  const rem = (seconds % 60).toFixed(0);
  return `${mins}m${rem}s`;
}
