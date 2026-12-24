/**
 * Per-agent 128 KiB Reference buffer for ICPC mode.
 *
 * Lifecycle:
 * - During the pre-contest `prep` window (e.g. 15 minutes with web search
 *   before problems are released), each agent may read and edit its own
 *   Reference buffer up to a strict UTF-8 byte cap (default 128 KiB).
 * - At contest start (`prep -> running`), the harness/proctor calls `freeze()`.
 *   From that point on, every mutating operation fails with a read-only error,
 *   while `read`, `slice`, and `search` remain available throughout the contest.
 */
import { createHash } from "node:crypto";
import type { HarnessObserver } from "../events.js";

export const DEFAULT_REFERENCE_MAX_BYTES = 128 * 1024; // 128 KiB

export interface ReferenceFreezeSnapshot {
  bytes: number;
  chars: number;
  sha256: string;
  frozenAt: number;
}

export interface ReferenceSearchMatch {
  line: number;
  column: number;
  excerpt: string;
}

export class ContestReference {
  private content = "";
  private frozenSnapshot: ReferenceFreezeSnapshot | null = null;

  constructor(
    public readonly maxBytes: number = DEFAULT_REFERENCE_MAX_BYTES,
    private readonly observe?: HarnessObserver,
  ) {
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
      throw new Error("reference maxBytes must be positive");
    }
  }

  get bytes(): number {
    return Buffer.byteLength(this.content, "utf8");
  }

  get length(): number {
    return this.content.length;
  }

  get isEmpty(): boolean {
    return this.content.length === 0;
  }

  get isFrozen(): boolean {
    return this.frozenSnapshot !== null;
  }

  get freezeInfo(): ReferenceFreezeSnapshot | null {
    return this.frozenSnapshot ? { ...this.frozenSnapshot } : null;
  }

  /** Peek without emitting an observability event. */
  peek(): string {
    return this.content;
  }

  read(): string {
    this.observe?.({
      type: "contest.reference",
      action: "read",
      bytes: this.bytes,
      frozen: this.isFrozen,
      at: Date.now(),
    });
    return this.content;
  }

  /**
   * Read a UTF-8 byte window of the reference (safe for large 128 KiB notes).
   */
  slice(offsetChars = 0, maxChars = 16_000): { text: string; totalChars: number; truncated: boolean } {
    const start = Math.max(0, Math.floor(offsetChars));
    const limit = Math.max(1, Math.floor(maxChars));
    const text = this.content.slice(start, start + limit);
    this.observe?.({
      type: "contest.reference",
      action: "read",
      bytes: Buffer.byteLength(text, "utf8"),
      frozen: this.isFrozen,
      at: Date.now(),
    });
    return {
      text,
      totalChars: this.content.length,
      truncated: start + limit < this.content.length,
    };
  }

  /**
   * Case-insensitive substring search across lines of the reference buffer.
   */
  search(query: string, maxMatches = 20): ReferenceSearchMatch[] {
    if (!query) {
      throw new Error("search query must be non-empty");
    }
    const needle = query.toLowerCase();
    const lines = this.content.split("\n");
    const matches: ReferenceSearchMatch[] = [];
    for (let i = 0; i < lines.length && matches.length < maxMatches; i++) {
      const col = lines[i].toLowerCase().indexOf(needle);
      if (col >= 0) {
        matches.push({
          line: i + 1,
          column: col + 1,
          excerpt: lines[i].slice(0, 200),
        });
      }
    }
    this.observe?.({
      type: "contest.reference",
      action: "search",
      bytes: this.bytes,
      frozen: this.isFrozen,
      at: Date.now(),
    });
    return matches;
  }

  write(text: string): number {
    this.assertWritable();
    const nextBytes = Buffer.byteLength(text, "utf8");
    if (nextBytes > this.maxBytes) {
      throw new Error(
        `reference content exceeds limit (${nextBytes} > ${this.maxBytes} bytes)`,
      );
    }
    this.content = text;
    this.observe?.({
      type: "contest.reference",
      action: "write",
      bytes: nextBytes,
      frozen: false,
      at: Date.now(),
    });
    return nextBytes;
  }

  append(text: string): number {
    this.assertWritable();
    const next = this.content + text;
    const nextBytes = Buffer.byteLength(next, "utf8");
    if (nextBytes > this.maxBytes) {
      throw new Error(
        `reference content would exceed limit (${nextBytes} > ${this.maxBytes} bytes)`,
      );
    }
    this.content = next;
    this.observe?.({
      type: "contest.reference",
      action: "append",
      bytes: nextBytes,
      frozen: false,
      at: Date.now(),
    });
    return nextBytes;
  }

  replace(oldText: string, newText: string): number {
    this.assertWritable();
    if (!oldText) {
      throw new Error("old_text must be non-empty");
    }
    const idx = this.content.indexOf(oldText);
    if (idx < 0) {
      throw new Error("old_text not found in reference");
    }
    const next =
      this.content.slice(0, idx) + newText + this.content.slice(idx + oldText.length);
    const nextBytes = Buffer.byteLength(next, "utf8");
    if (nextBytes > this.maxBytes) {
      throw new Error(
        `reference content would exceed limit (${nextBytes} > ${this.maxBytes} bytes)`,
      );
    }
    this.content = next;
    this.observe?.({
      type: "contest.reference",
      action: "replace",
      bytes: nextBytes,
      frozen: false,
      at: Date.now(),
    });
    return nextBytes;
  }

  clear(): void {
    this.assertWritable();
    this.content = "";
    this.observe?.({
      type: "contest.reference",
      action: "clear",
      bytes: 0,
      frozen: false,
      at: Date.now(),
    });
  }

  /**
   * Permanently lock the reference buffer read-only (idempotent).
   * Called at the `prep -> running` transition before problems are released.
   */
  freeze(): ReferenceFreezeSnapshot {
    if (this.frozenSnapshot) {
      return { ...this.frozenSnapshot };
    }
    const buf = Buffer.from(this.content, "utf8");
    const snapshot: ReferenceFreezeSnapshot = {
      bytes: buf.length,
      chars: this.content.length,
      sha256: createHash("sha256").update(buf).digest("hex"),
      frozenAt: Date.now(),
    };
    this.frozenSnapshot = snapshot;
    this.observe?.({
      type: "contest.reference",
      action: "freeze",
      bytes: snapshot.bytes,
      frozen: true,
      sha256: snapshot.sha256,
      at: snapshot.frozenAt,
    });
    return { ...snapshot };
  }

  private assertWritable(): void {
    if (this.frozenSnapshot) {
      throw new Error("reference is frozen (read-only after contest start)");
    }
  }
}
