/**
 * Extracts run telemetry (`duration`, `toolCalls`, `snapCompacts`, `notepadChars`,
 * `finalCtxPct`) from a seat's `transcript.jsonl` (or harness JSONL log).
 */
import { existsSync, readFileSync } from "node:fs";
import type { RunMetrics } from "./types.js";

function formatDuration(sec: number): string {
  const clamped = Math.max(0, Math.round(sec));
  const h = Math.floor(clamped / 3600);
  const m = Math.floor((clamped % 3600) / 60);
  const s = clamped % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function extractRunMetricsFromTranscript(transcriptPath: string): RunMetrics | undefined {
  if (!existsSync(transcriptPath)) return undefined;

  const text = readFileSync(transcriptPath, "utf8");
  const lines = text.split(/\r?\n/);

  let firstTs: number | undefined;
  let lastTs: number | undefined;
  let toolCalls = 0;
  let snapCompacts = 0;
  let lastCompactDetail: string | undefined;
  let notepadChars: number | undefined;
  let finalCtxPct: number | undefined;

  for (const line of lines) {
    if (!line.trim()) continue;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const tsRaw = ev.ts ?? ev.timestamp ?? ev.time;
    const ts =
      typeof tsRaw === "number"
        ? tsRaw > 1e12
          ? tsRaw / 1000
          : tsRaw
        : typeof tsRaw === "string"
          ? Date.parse(tsRaw) / 1000
          : undefined;
    if (ts !== undefined && Number.isFinite(ts)) {
      if (firstTs === undefined || ts < firstTs) firstTs = ts;
      if (lastTs === undefined || ts > lastTs) lastTs = ts;
    }

    const type = String(ev.type ?? ev.event ?? "");

    if (
      type === "tool.call" ||
      type === "tool_execution_start" ||
      type === "contest.tool"
    ) {
      toolCalls++;
    }

    if (type === "compaction" || type === "contest.compaction" || type === "snapcompact") {
      snapCompacts++;
      const before = ev.beforePct ?? ev.before_pct;
      const after = ev.afterPct ?? ev.after_pct;
      if (typeof before === "number" && typeof after === "number") {
        lastCompactDetail = `${before.toFixed(1)}% -> ${after.toFixed(0)}%`;
      }
    }

    if (typeof ev.notepadChars === "number") {
      notepadChars = ev.notepadChars;
    } else if (typeof ev.notepad === "string") {
      notepadChars = ev.notepad.length;
    }

    const ctxPct = ev.contextPct ?? ev.ctxPct ?? ev.contextUsagePct;
    if (typeof ctxPct === "number" && Number.isFinite(ctxPct)) {
      finalCtxPct = Math.round(ctxPct);
    } else if (
      typeof ev.contextTokens === "number" &&
      typeof ev.contextWindow === "number" &&
      ev.contextWindow > 0
    ) {
      finalCtxPct = Math.round((ev.contextTokens / ev.contextWindow) * 100);
    }
  }

  const metrics: RunMetrics = {};
  if (firstTs !== undefined && lastTs !== undefined && lastTs >= firstTs) {
    metrics.durationSec = Math.round(lastTs - firstTs);
    metrics.duration = formatDuration(metrics.durationSec);
  }
  if (toolCalls > 0) metrics.toolCalls = toolCalls;
  if (snapCompacts > 0) {
    metrics.snapCompacts = snapCompacts;
    if (lastCompactDetail) metrics.snapCompactDetail = lastCompactDetail;
  }
  if (notepadChars !== undefined) metrics.notepadChars = notepadChars;
  if (finalCtxPct !== undefined) metrics.finalCtxPct = finalCtxPct;

  return Object.keys(metrics).length > 0 ? metrics : undefined;
}
