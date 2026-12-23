/**
 * Input shaping layer: turns high-level intents (type this text, move
 * there, click) into rate-limited, human-plausible RFB event streams.
 *
 * This is where the eval's physical constants live:
 *   - keyboard: token bucket over HID events (keydown and keyup each cost
 *     one; Shift choreography honestly costs its extra events)
 *   - mouse: absolute-position tablet emulation means the harness owns
 *     the motion path, so speed is capped by interpolating intermediate
 *     positions at a fixed emission cadence
 *
 * VMware quirk honoured here: a click without pointer motion soon after
 * a move is dropped — always emit a small motion first.
 */
import type { DisplayHidClient } from "./display-hid.js";
import { TokenBucket, makeAbortError, sleepAbortable } from "./ratelimit.js";
import { decomposeChar, resolveKeyStroke, XK_SHIFT_L } from "./keysyms.js";
import type { HarnessObserver } from "./events.js";

export interface InputLimits {
  /** sustained keyboard events per second (keydown/keyup each = 1) */
  keyboardEventsPerSecond: number;
  /** keyboard burst capacity in events */
  keyboardBurst: number;
  /** mouse cursor speed cap in screen pixels per second */
  mousePixelsPerSecond: number;
  /** mouse motion emission cadence in Hz */
  mouseEmitHz: number;
  /** sustained mouse-wheel clicks per second */
  scrollClicksPerSecond: number;
}

/**
 * Defaults at the locked-in eval constants: 80 WPM ≈ 20 HID events/s
 * sustained (counting keydown+keyup and shift choreography), mouse at
 * 6000 px/s (≈ the 100 IPS mid-tier-CS2 cap transposed to typical
 * desktop pointer speeds at 1080p; physical-DPI truth lands on the
 * guest OS anyway — pixels are what the harness can observe).
 */
export const DEFAULT_LIMITS: InputLimits = {
  keyboardEventsPerSecond: 20,
  keyboardBurst: 40,
  mousePixelsPerSecond: 6000,
  mouseEmitHz: 60,
  scrollClicksPerSecond: 20,
};

const BUTTON_BITS = { left: 1, middle: 2, right: 4 } as const;
export type MouseButton = keyof typeof BUTTON_BITS;

export class InputShaper {
  private keyboardBucket: TokenBucket;
  private heldMask = 0;
  private heldKeys: number[] = [];
  private x: number;
  private y: number;

  constructor(
    private rfb: DisplayHidClient,
    public limits: InputLimits = DEFAULT_LIMITS,
    /** Spectator tap: notified after every wire write, never before. */
    private observe?: HarnessObserver,
  ) {
    this.keyboardBucket = new TokenBucket(
      limits.keyboardEventsPerSecond,
      limits.keyboardBurst,
    );
    this.x = rfb.cursorX;
    this.y = rfb.cursorY;
  }

  get cursorX(): number {
    return this.x;
  }

  get cursorY(): number {
    return this.y;
  }

  availableKeyboardTokens(): number {
    return this.keyboardBucket.availableTokens();
  }

  /**
   * Immediately release every currently held key and mouse button without
   * waiting on rate-limit pacing — used on queue cancellation so an aborted
   * Shift/Ctrl chord or drag never leaves stuck hardware state in the guest.
   */
  releaseAllHeld(): { keysReleased: number; buttonsReleased: boolean } {
    let keysReleased = 0;
    while (this.heldKeys.length > 0) {
      const keysym = this.heldKeys.pop()!;
      this.rfb.sendKeyEvent(keysym, false);
      this.observe?.({ type: "hid.key", keysym, down: false, at: Date.now() });
      keysReleased++;
    }
    let buttonsReleased = false;
    if (this.heldMask !== 0) {
      this.heldMask = 0;
      this.pointer(this.x, this.y, 0);
      buttonsReleased = true;
    }
    return { keysReleased, buttonsReleased };
  }

  /** One HID event unit: key down or key up. */
  private async keyEvent(keysym: number, press: boolean, signal?: AbortSignal) {
    await this.keyboardBucket.acquire(1, signal);
    if (signal?.aborted) throw makeAbortError();
    this.rfb.sendKeyEvent(keysym, press);
    if (press) {
      this.heldKeys.push(keysym);
    } else {
      const idx = this.heldKeys.lastIndexOf(keysym);
      if (idx >= 0) this.heldKeys.splice(idx, 1);
    }
    this.observe?.({ type: "hid.key", keysym, down: press, at: Date.now() });
  }

  /** Every pointer write funnels here so spectators see the raw stream. */
  private pointer(x: number, y: number, mask: number) {
    this.rfb.sendPointerEvent(x, y, mask);
    this.observe?.({ type: "hid.pointer", x, y, mask, at: Date.now() });
  }

  /** Press and release one keysym (honest cost: 2 events). */
  async tapKeysym(keysym: number, signal?: AbortSignal) {
    await this.keyEvent(keysym, true, signal);
    await this.keyEvent(keysym, false, signal);
  }

  /**
   * Type text through the virtual HID. Shift-needed characters cost 4
   * events (shift down, key down, key up, shift up) — the human pays
   * that too, so the contestant pays it here.
   */
  async type(
    text: string,
    options?: { signal?: AbortSignal; onCharTyped?: (completedChars: number, hidEventsSpent: number) => void },
  ) {
    const signal = options?.signal;
    if (signal?.aborted) throw makeAbortError();
    this.observe?.({
      type: "hid.type",
      summary: `type ${JSON.stringify(text.length > 80 ? text.slice(0, 77) + "..." : text)}`,
      detail: { text, length: text.length },
      at: Date.now(),
    });
    let completedChars = 0;
    for (const char of text) {
      if (signal?.aborted) throw makeAbortError();
      if (char === "\n") {
        await this.tapKeysym(0xff0d, signal);
        completedChars++;
        options?.onCharTyped?.(completedChars, 2);
        continue;
      }
      if (char === "\t") {
        await this.tapKeysym(0xff09, signal);
        completedChars++;
        options?.onCharTyped?.(completedChars, 2);
        continue;
      }
      const stroke = decomposeChar(char);
      if (!stroke) {
        throw new Error(`cannot type non-ASCII character ${JSON.stringify(char)} yet`);
      }
      if (stroke.shift) {
        await this.keyEvent(0xffe1, true, signal); // Shift_L down
        await this.keyEvent(stroke.keysym, true, signal);
        await this.keyEvent(stroke.keysym, false, signal);
        await this.keyEvent(0xffe1, false, signal);
        completedChars++;
        options?.onCharTyped?.(completedChars, 4);
      } else {
        await this.keyEvent(stroke.keysym, true, signal);
        await this.keyEvent(stroke.keysym, false, signal);
        completedChars++;
        options?.onCharTyped?.(completedChars, 2);
      }
    }
  }

  /**
   * Tap one key by name: "enter", "f5", "left", or one printable
   * character. Shift-needing characters get the honest choreography —
   * same cost as typing them, because it is the same physical act.
   */
  async key(name: string, signal?: AbortSignal) {
    if (signal?.aborted) throw makeAbortError();
    this.observe?.({
      type: "hid.press",
      summary: `press ${name}`,
      detail: { keys: [name] },
      at: Date.now(),
    });
    const stroke = resolveKeyStroke(name);
    if (!stroke.shift) {
      await this.tapKeysym(stroke.keysym, signal);
      return;
    }
    await this.keyEvent(XK_SHIFT_L, true, signal);
    await this.keyEvent(stroke.keysym, true, signal);
    await this.keyEvent(stroke.keysym, false, signal);
    await this.keyEvent(XK_SHIFT_L, false, signal);
  }

  /**
   * Key combo, e.g. keyCombo(["ctrl","s"]) — modifiers press in order,
   * release reversed. Shift-needing characters anywhere in the combo
   * implicitly hold Shift for the whole chord (["ctrl","+"] is physically
   * Ctrl+Shift+=); an explicit "shift" is never doubled.
   */
  async keyCombo(names: string[], signal?: AbortSignal) {
    if (signal?.aborted) throw makeAbortError();
    this.observe?.({
      type: "hid.press",
      summary: `press ${names.join("+")}`,
      detail: { keys: names },
      at: Date.now(),
    });
    const strokes = names.map((name) => resolveKeyStroke(name));
    const modifierKeysyms = strokes.slice(0, -1).map((s) => s.keysym);
    const main = strokes[strokes.length - 1];
    if (main.shift && !modifierKeysyms.includes(XK_SHIFT_L)) {
      // A shift-needing main key physically means Shift is part of the
      // chord — hold it with the other modifiers, never double it.
      modifierKeysyms.unshift(XK_SHIFT_L);
    }
    for (const keysym of modifierKeysyms) await this.keyEvent(keysym, true, signal);
    await this.tapKeysym(main.keysym, signal);
    for (const keysym of [...modifierKeysyms].reverse()) await this.keyEvent(keysym, false, signal);
  }

  /**
   * Move the cursor along a speed-capped interpolated path. Emits at a
   * fixed cadence like a real mouse's report rate; the cursor visibly
   * sweeps instead of teleporting — which is both human-plausible and
   * the point of the physical constraint.
   */
  async moveTo(targetX: number, targetY: number, signal?: AbortSignal) {
    if (signal?.aborted) throw makeAbortError();
    const startX = this.x;
    const startY = this.y;
    const dx = targetX - startX;
    const dy = targetY - startY;
    const distance = Math.hypot(dx, dy);
    const frameMs = 1000 / this.limits.mouseEmitHz;
    const perFrame = this.limits.mousePixelsPerSecond / this.limits.mouseEmitHz;

    if (distance <= perFrame) {
      this.x = targetX;
      this.y = targetY;
      this.pointer(targetX, targetY, this.heldMask);
      return;
    }

    const frames = Math.ceil(distance / perFrame);
    for (let frame = 1; frame <= frames; frame++) {
      if (signal?.aborted) throw makeAbortError();
      const t = frame / frames;
      const x = Math.round(startX + dx * t);
      const y = Math.round(startY + dy * t);
      this.x = x;
      this.y = y;
      this.pointer(x, y, this.heldMask);
      if (frame < frames) {
        await sleepAbortable(frameMs, signal);
      }
    }
    this.x = targetX;
    this.y = targetY;
  }

  /**
   * Click at the current position. VMware drops clicks that don't see a
   * motion event nearby, so we re-assert the current position first
   * (zero-distance motion still counts as motion).
   *
   * count 2/3 = double/triple-click, paced ~120ms apart — inside the
   * typical X11 multi-click window, the way a hand actually does it.
   */
  async click(button: MouseButton = "left", count = 1, signal?: AbortSignal) {
    if (signal?.aborted) throw makeAbortError();
    const bit = BUTTON_BITS[button];
    for (let i = 0; i < count; i++) {
      if (signal?.aborted) throw makeAbortError();
      this.pointer(this.x, this.y, this.heldMask);
      this.heldMask |= bit;
      this.pointer(this.x, this.y, this.heldMask);
      this.heldMask &= ~bit;
      this.pointer(this.x, this.y, this.heldMask);
      if (i + 1 < count) {
        await sleepAbortable(120, signal);
      }
    }
  }

  /** Move, then click — the common case. */
  async clickAt(
    targetX: number,
    targetY: number,
    button: MouseButton = "left",
    count = 1,
    signal?: AbortSignal,
  ) {
    if (signal?.aborted) throw makeAbortError();
    this.observe?.({
      type: "hid.click",
      summary: `${count === 1 ? "click" : `click ×${count}`} ${button} at (${targetX}, ${targetY})`,
      detail: { x: targetX, y: targetY, button, count },
      at: Date.now(),
    });
    await this.moveTo(targetX, targetY, signal);
    await this.click(button, count, signal);
  }

  /**
   * Drag from one position to another with a button held: press at the
   * start, sweep the speed-capped path with the button held, release at
   * the end. Text selection, drag-and-drop, window moves.
   */
  async drag(
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    button: MouseButton = "left",
    signal?: AbortSignal,
  ) {
    if (signal?.aborted) throw makeAbortError();
    this.observe?.({
      type: "hid.drag",
      summary: `drag ${button} (${fromX}, ${fromY}) → (${toX}, ${toY})`,
      detail: { fromX, fromY, toX, toY, button },
      at: Date.now(),
    });
    await this.moveTo(fromX, fromY, signal);
    if (signal?.aborted) throw makeAbortError();
    const bit = BUTTON_BITS[button];
    this.heldMask |= bit;
    this.pointer(this.x, this.y, this.heldMask);
    try {
      await this.moveTo(toX, toY, signal);
    } finally {
      if ((this.heldMask & bit) !== 0) {
        this.heldMask &= ~bit;
        this.pointer(this.x, this.y, this.heldMask);
      }
    }
  }

  /**
   * Mouse-wheel scrolling. Uses native `sendScrollEvent` when provided by the
   * transport (e.g. Hyper-V Msvm_SyntheticMouse), otherwise encodes RFB button
   * bit 3 (up) / 4 (down) press-release pairs. Rate-limited for plausibility.
   */
  async scroll(direction: "up" | "down", clicks = 1, signal?: AbortSignal) {
    if (signal?.aborted) throw makeAbortError();
    this.observe?.({
      type: "hid.scroll",
      summary: `scroll ${direction} × ${clicks}`,
      detail: { direction, clicks, x: this.x, y: this.y },
      at: Date.now(),
    });
    const bit = direction === "up" ? 8 : 16;
    const gapMs = 1000 / this.limits.scrollClicksPerSecond;
    for (let i = 0; i < clicks; i++) {
      if (signal?.aborted) throw makeAbortError();
      if (this.rfb.sendScrollEvent) {
        await this.rfb.sendScrollEvent(direction);
      } else {
        this.pointer(this.x, this.y, this.heldMask | bit);
        this.pointer(this.x, this.y, this.heldMask);
      }
      if (i + 1 < clicks) {
        await sleepAbortable(gapMs, signal);
      }
    }
  }
}
