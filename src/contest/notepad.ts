/**
 * Contestant's scratchpad: a single in-memory plain-text notepad.
 *
 * Mirrors the physical scratch paper handed out at an NOI/NOIP contest:
 * - lives strictly in harness memory (no host filesystem, no VM bridge)
 * - cannot copy/paste into the VM (code still enters through HID only)
 * - survives context compaction intact, giving the contestant a durable
 *   place to persist formulas, problem notes, plans, and progress before
 *   SnapCompact archives older turns
 */
import type { HarnessObserver } from "../events.js";

export const DEFAULT_NOTEPAD_MAX_CHARS = 64_000;

export class ContestNotepad {
  private content = "";

  constructor(
    public readonly maxChars: number = DEFAULT_NOTEPAD_MAX_CHARS,
    private readonly observe?: HarnessObserver,
  ) {}

  get length(): number {
    return this.content.length;
  }

  get isEmpty(): boolean {
    return this.content.length === 0;
  }

  read(): string {
    this.observe?.({
      type: "contest.notepad",
      action: "read",
      length: this.content.length,
      at: Date.now(),
    });
    return this.content;
  }

  /** Peek without emitting a spectator event (for internal prompts/warnings). */
  peek(): string {
    return this.content;
  }

  write(text: string): number {
    if (text.length > this.maxChars) {
      throw new Error(
        `notepad content exceeds limit (${text.length} > ${this.maxChars} characters)`,
      );
    }
    this.content = text;
    this.observe?.({
      type: "contest.notepad",
      action: "write",
      length: this.content.length,
      at: Date.now(),
    });
    return this.content.length;
  }

  append(text: string): number {
    const next = this.content + text;
    if (next.length > this.maxChars) {
      throw new Error(
        `notepad content would exceed limit (${next.length} > ${this.maxChars} characters)`,
      );
    }
    this.content = next;
    this.observe?.({
      type: "contest.notepad",
      action: "append",
      length: this.content.length,
      at: Date.now(),
    });
    return this.content.length;
  }

  replace(oldText: string, newText: string): number {
    if (!oldText) {
      throw new Error("old_text must be non-empty");
    }
    const idx = this.content.indexOf(oldText);
    if (idx < 0) {
      throw new Error("old_text not found in notepad");
    }
    const next =
      this.content.slice(0, idx) + newText + this.content.slice(idx + oldText.length);
    if (next.length > this.maxChars) {
      throw new Error(
        `notepad content would exceed limit (${next.length} > ${this.maxChars} characters)`,
      );
    }
    this.content = next;
    this.observe?.({
      type: "contest.notepad",
      action: "replace",
      length: this.content.length,
      at: Date.now(),
    });
    return this.content.length;
  }

  clear(): void {
    this.content = "";
    this.observe?.({
      type: "contest.notepad",
      action: "clear",
      length: 0,
      at: Date.now(),
    });
  }
}
