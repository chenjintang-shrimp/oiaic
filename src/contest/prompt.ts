/**
 * External prompt loader for contestant-facing templates under
 * `src/contest/prompts/`.
 *
 * Every model-facing string (system prompt, per-tool descriptions, context
 * warning/compaction notices, async event wrappers) lives in its own Markdown
 * file so prompt changes stay clean, diffable, and reviewable as part of the
 * eval's measurement contract.
 */
import { readFileSync } from "node:fs";

const cache = new Map<string, string>();

/** Load a prompt file relative to `src/contest/prompts/`. */
export function loadPrompt(relativePath: string): string {
  const cached = cache.get(relativePath);
  if (cached !== undefined) return cached;
  const text = readFileSync(
    new URL(`./prompts/${relativePath}`, import.meta.url),
    "utf8",
  ).trim();
  cache.set(relativePath, text);
  return text;
}

/**
 * Render a prompt template by substituting `{{key}}` placeholders.
 * Throws if any placeholder lacks a provided value so typos fail fast.
 */
export function renderPrompt(
  relativePath: string,
  vars: Record<string, string | number>,
): string {
  const template = loadPrompt(relativePath);
  return template.replace(/\{\{(\w+)\}\}/g, (_match, key: string) => {
    if (!(key in vars)) {
      throw new Error(`missing prompt variable "${key}" for ${relativePath}`);
    }
    return String(vars[key]);
  });
}

export function contestSystemPrompt(options: {
  contestantId: string;
  durationMinutes: number;
  screenWidth: number;
  screenHeight: number;
}): string {
  return renderPrompt("system.md", {
    contestantId: options.contestantId,
    durationMinutes: options.durationMinutes,
    screenWidth: options.screenWidth,
    screenHeight: options.screenHeight,
  });
}
