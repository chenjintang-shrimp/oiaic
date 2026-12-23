/**
 * Token-bucket rate limiter for HID events.
 *
 * The whole eval-validity argument rests on this being a physical hard
 * constraint, not a policy: events that exceed the budget are *delayed*
 * (the queue drains at human speed), never dropped — dropping keystrokes
 * would silently corrupt the contestant's intent, which is worse than
 * letting them type fast. Waiting is exactly what a human hand does when
 * it runs out of speed: nothing happens until the hand catches up.
 */
export class TokenBucket {
  private tokens: number;
  private lastRefill: number;

  constructor(
    /** sustained rate in tokens (events) per second */
    public readonly ratePerSecond: number,
    /** burst capacity in tokens */
    public readonly capacity: number,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.tokens = capacity;
    this.lastRefill = now();
  }

  private refill() {
    const t = this.now();
    const elapsed = (t - this.lastRefill) / 1000;
    if (elapsed > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.ratePerSecond);
      this.lastRefill = t;
    }
  }

  /** Current available tokens after refilling up to now. */
  availableTokens(): number {
    this.refill();
    return Math.max(0, this.tokens);
  }

  /**
   * Milliseconds until `cost` tokens are available (0 = available now).
   * Does not consume.
   */
  waitTime(cost: number): number {
    this.refill();
    if (this.tokens >= cost) return 0;
    return ((cost - this.tokens) / this.ratePerSecond) * 1000;
  }

  /** Consume `cost` tokens; caller must have waited for availability. */
  consume(cost: number) {
    this.refill();
    this.tokens -= cost;
    // Tokens may go slightly negative if a caller skips waiting; the
    // bucket then needs time to recover, which is the correct physics.
  }

  /** Wait until `cost` tokens are available, then consume them. */
  async acquire(cost: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw makeAbortError();
    }
    const waitMs = this.waitTime(cost);
    if (waitMs > 0) {
      await sleepAbortable(waitMs, signal);
    }
    if (signal?.aborted) {
      throw makeAbortError();
    }
    this.consume(cost);
  }
}

export function makeAbortError(): Error {
  const err = new Error("Operation aborted");
  err.name = "AbortError";
  return err;
}

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(makeAbortError());
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
