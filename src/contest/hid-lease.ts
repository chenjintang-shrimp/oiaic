/**
 * Cooperative shared-VM HID lease manager for ICPC team mode.
 *
 * In ICPC mode, teammates share a single VM:
 * - `look` (screenshots) is read-only and always concurrent without a lease.
 * - Mutating HID actions (`type`, `click`, `press`, `scroll`, `drag`,
 *   `cancel_input`) require holding the exclusive HID lease via `acquire`.
 * - If another teammate currently holds the lease, `acquire` returns a clean
 *   contested result and invokes `onContested`, which the ICPC runtime wires
 *   to auto-`@mention` the current holder in the team's IRC channel.
 */
import type { HarnessObserver } from "../events.js";

/**
 * Minimal guard interface consumed by `HidQueue`.
 * When omitted (OI mode), `HidQueue` imposes zero locking overhead.
 */
export interface HidLeaseGuard {
  assertCanMutate(actionSummary: string): void;
}

export interface HidLeaseHolder {
  holderId: string;
  acquiredAt: number;
  reason?: string;
}

export type HidLeaseAcquireResult =
  | {
      ok: true;
      holderId: string;
      acquiredAt: number;
      reentrant: boolean;
      reason?: string;
    }
  | {
      ok: false;
      holderId: string;
      heldSince: number;
      holderReason?: string;
    };

export interface HidLeaseContentionEvent {
  requesterId: string;
  holderId: string;
  reason?: string;
  heldSince: number;
  at: number;
}

export interface HidLeaseManagerOptions {
  observe?: HarnessObserver;
  onContested?: (event: HidLeaseContentionEvent) => void;
}

export class HidLeaseManager {
  private current: HidLeaseHolder | null = null;
  private readonly observe?: HarnessObserver;
  private contentionHandlers = new Set<(event: HidLeaseContentionEvent) => void>();

  constructor(options: HidLeaseManagerOptions = {}) {
    this.observe = options.observe;
    if (options.onContested) {
      this.contentionHandlers.add(options.onContested);
    }
  }

  /** Subscribe to contested acquire attempts (e.g. to auto-`@mention` in Team IRC). */
  onContested(handler: (event: HidLeaseContentionEvent) => void): () => void {
    this.contentionHandlers.add(handler);
    return () => this.contentionHandlers.delete(handler);
  }

  holder(): HidLeaseHolder | null {
    return this.current ? { ...this.current } : null;
  }

  isHeldBy(holderId: string): boolean {
    return this.current?.holderId === holderId;
  }

  acquire(holderId: string, reason?: string): HidLeaseAcquireResult {
    const id = holderId.trim();
    if (!id) {
      throw new Error("holderId is required to acquire HID lease");
    }
    const cleanReason = reason?.trim() || undefined;
    const now = Date.now();

    if (this.current === null) {
      this.current = { holderId: id, acquiredAt: now, ...(cleanReason ? { reason: cleanReason } : {}) };
      this.observe?.({
        type: "hid.lease",
        action: "acquire",
        holderId: id,
        ...(cleanReason ? { reason: cleanReason } : {}),
        at: now,
      });
      return {
        ok: true,
        holderId: id,
        acquiredAt: now,
        reentrant: false,
        ...(cleanReason ? { reason: cleanReason } : {}),
      };
    }

    if (this.current.holderId === id) {
      if (cleanReason !== undefined) {
        this.current.reason = cleanReason;
      }
      return {
        ok: true,
        holderId: id,
        acquiredAt: this.current.acquiredAt,
        reentrant: true,
        ...(this.current.reason ? { reason: this.current.reason } : {}),
      };
    }

    const contention: HidLeaseContentionEvent = {
      requesterId: id,
      holderId: this.current.holderId,
      ...(cleanReason ? { reason: cleanReason } : {}),
      heldSince: this.current.acquiredAt,
      at: now,
    };
    this.observe?.({
      type: "hid.lease",
      action: "contested",
      holderId: this.current.holderId,
      requesterId: id,
      ...(cleanReason ? { reason: cleanReason } : {}),
      at: now,
    });
    for (const handler of this.contentionHandlers) {
      try {
        handler(contention);
      } catch (err) {
        console.error("[hid-lease] onContested handler threw:", err);
      }
    }
    return {
      ok: false,
      holderId: this.current.holderId,
      heldSince: this.current.acquiredAt,
      ...(this.current.reason ? { holderReason: this.current.reason } : {}),
    };
  }

  release(holderId: string): boolean {
    if (!this.current || this.current.holderId !== holderId) {
      return false;
    }
    const released = this.current;
    this.current = null;
    this.observe?.({
      type: "hid.lease",
      action: "release",
      holderId: released.holderId,
      at: Date.now(),
    });
    return true;
  }

  /** Force-release any active lease (e.g. on cutoff, abort, or teammate crash). */
  forceRelease(reason?: string): HidLeaseHolder | null {
    if (!this.current) return null;
    const released = this.current;
    this.current = null;
    this.observe?.({
      type: "hid.lease",
      action: "force_release",
      holderId: released.holderId,
      ...(reason ? { reason } : {}),
      at: Date.now(),
    });
    return released;
  }

  assertHeldBy(holderId: string, actionSummary?: string): void {
    if (this.current?.holderId === holderId) return;
    const actionLabel = actionSummary ? ` for ${actionSummary}` : "";
    if (!this.current) {
      throw new Error(
        `HID lease required${actionLabel}: no agent holds the keyboard/mouse; call acquire first`,
      );
    }
    throw new Error(
      `HID lease required${actionLabel}: currently held by ${this.current.holderId}`,
    );
  }

  /** Build a `HidLeaseGuard` bound to a specific teammate's `holderId`. */
  createGuardFor(holderId: string): HidLeaseGuard {
    return {
      assertCanMutate: (actionSummary: string) => {
        this.assertHeldBy(holderId, actionSummary);
      },
    };
  }
}
