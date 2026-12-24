/**
 * OIAIC Website-Style (Windows 10 Fluent / Modern UI soft) Scorecard HTML Templates.
 *
 * Matches the exact visual tokens of `site/public/style.css` (`oiaic.lincube.top`):
 *   - Soft light canvas `#f7f9fc`, chrome `#e8eef5`, soft pastel Fluent tiles
 *   - HarmonyOS Sans SC / Segoe UI Light typography + Cascadia Mono data
 *   - Supports both single-seat detailed scorecards (`renderSeatScorecardHtml`)
 *     and multi-model contest leaderboards (`renderContestBoardHtml`).
 */
import type {
  JudgeResult,
  JudgeVerdict,
  ProblemJudgeResult,
  TestCaseResult,
} from "../judge/types.js";
import { getBrandFaviconDataUri, resolveModelAvatarDataUri } from "./avatars.js";

export interface SeatScorecardOptions {
  /** Force full test-point timing tiles even when there are 7+ problems. */
  detailed?: boolean;
}

/**
 * Partition `n` problems into balanced rows so no row ever has an orphan gap.
 * Examples: 4 -> [2,2], 5 -> [3,2], 6 -> [3,3], 7 -> [4,3], 8 -> [4,4],
 *           9 -> [3,3,3], 10 -> [5,5], 11 -> [4,4,3], 12 -> [4,4,4], 13 -> [5,4,4].
 */
export function partitionProblemRows<T>(items: T[]): T[][] {
  const n = items.length;
  if (n <= 0) return [];
  if (n <= 3) return [items];
  if (n === 4) return [items.slice(0, 2), items.slice(2, 4)];
  if (n === 5) return [items.slice(0, 3), items.slice(3, 5)];
  if (n === 6) return [items.slice(0, 3), items.slice(3, 6)];
  if (n === 7) return [items.slice(0, 4), items.slice(4, 7)];
  if (n === 8) return [items.slice(0, 4), items.slice(4, 8)];
  if (n === 9) return [items.slice(0, 3), items.slice(3, 6), items.slice(6, 9)];
  if (n === 10) return [items.slice(0, 5), items.slice(5, 10)];

  const maxCols = n <= 12 ? 4 : 5;
  const rowCount = Math.ceil(n / maxCols);
  const base = Math.floor(n / rowCount);
  const extra = n % rowCount;
  const rows: T[][] = [];
  let offset = 0;
  for (let r = 0; r < rowCount; r++) {
    const len = base + (r < extra ? 1 : 0);
    rows.push(items.slice(offset, offset + len));
    offset += len;
  }
  return rows;
}

export interface ContestBoardEntry {
  rank: number;
  model: string;
  org?: string;
  seat?: string;
  duration?: string;
  toolCalls?: number;
  note?: string;
  totalScore: number;
  maxScore: number;
  scores: Record<string, { score: number; max?: number; detail?: string }>;
}

export interface ContestBoardData {
  contestId: string;
  contestName: string;
  contestSubtitle?: string;
  date?: string;
  status: "live" | "final" | "upcoming";
  maxScore: number;
  problems: { id: string; label?: string; max: number }[];
  entries: ContestBoardEntry[];
}

const esc = (v: unknown): string =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function fmtTime(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  return `${Math.round(ms)}ms`;
}

function fmtBytes(bytes?: number): string {
  if (bytes === undefined) return "";
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function verdictClass(v: JudgeVerdict): string {
  switch (v) {
    case "AC":
      return "v-ac";
    case "PC":
      return "v-pc";
    case "TLE":
      return "v-tle";
    case "MLE":
    case "RE":
      return "v-re";
    case "WA":
    case "CE":
    case "SE":
      return "v-wa";
    default:
      return "v-skip";
  }
}

const FLUENT_CSS = `
:root {
  --text: #1f2937;
  --muted: #627084;
  --accent: #0f6cbd;
  --accent-strong: #1ba1e2;
  --chrome: #e8eef5;
  --bg: #f7f9fc;
  --panel: #f3f3f3;
  --panel-soft: #f0f4f8;
  --panel-blue: #e8f0f8;
  --tile-cyan: #dceef8;
  --tile-blue: #e2ebf9;
  --tile-green: #e2f1e7;
  --tile-amber: #fff4da;
  --tile-purple: #efe8f9;
  --tile-red: #fce7e7;
  --tile-teal: #dff2f4;
  --tile-steel: #e6edf5;
  --shadow: 0 2px 7px rgba(15, 31, 51, 0.10);
  --radius: 4px;
  --sans: "HarmonyOS Sans SC", "HarmonyOS Sans", "Segoe UI", "Microsoft YaHei UI", "PingFang SC", system-ui, sans-serif;
  --mono: "Cascadia Mono", Consolas, "JetBrains Mono", ui-monospace, monospace;
}
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body {
  background: var(--bg);
  color: var(--text);
  font-family: var(--sans);
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
}
.mono { font-family: var(--mono); }
.canvas {
  width: 1440px;
  background: var(--bg);
  display: flex;
  flex-direction: column;
}

/* Top Fluent Chrome Bar */
.chrome {
  height: 54px;
  background: var(--chrome);
  border-bottom: 1px solid rgba(15, 31, 51, 0.06);
  padding: 0 40px;
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.chrome-left { display: flex; align-items: center; gap: 12px; }
.brand-icon { width: 22px; height: 22px; border-radius: 2px; }
.brand-name { font-weight: 600; font-size: 16px; letter-spacing: 0.3px; }
.chrome-sep { color: rgba(15, 31, 51, 0.22); font-size: 14px; }
.chrome-contest { font-size: 14px; font-weight: 400; color: var(--text); }
.chrome-sub { font-size: 12px; font-weight: 300; color: var(--muted); margin-left: 6px; }
.chrome-right { display: flex; align-items: center; gap: 12px; }
.pill {
  display: inline-flex; align-items: center; gap: 6px;
  font-size: 11px; font-weight: 600; letter-spacing: 0.8px;
  padding: 4px 10px; border-radius: 2px;
  background: var(--tile-cyan); color: var(--accent);
}
.pill.live { background: var(--tile-green); color: #2b6e35; }
.pill.upcoming { background: var(--tile-amber); color: #9a6700; }
.pill::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.chrome-date { font-size: 12px; color: var(--muted); }

/* Main Container */
.wrap { padding: 28px 40px 24px; display: flex; flex-direction: column; gap: 18px; }

/* Hero / Seat Header Block (matches site /models/ & .contest-block) */
.hero-card {
  background: #f0f4f8;
  border-radius: var(--radius);
  box-shadow: var(--shadow);
  padding: 24px 28px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 24px;
}
.hero-left { display: flex; align-items: center; gap: 18px; min-width: 0; }
.avatar-box {
  width: 64px; height: 64px; border-radius: var(--radius);
  background: #ffffff;
  box-shadow: var(--shadow);
  display: flex; align-items: center; justify-content: center;
  flex-shrink: 0;
}
.avatar-box img { width: 38px; height: 38px; object-fit: contain; }
.avatar-fallback { font-size: 26px; font-weight: 300; color: var(--accent); }
.hero-title-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.hero-model { font-family: var(--mono); font-size: 30px; font-weight: 400; line-height: 1.15; }
.tag {
  font-size: 11px; font-weight: 500; padding: 3px 9px; border-radius: 2px;
  background: var(--tile-cyan); color: var(--accent);
}
.tag.purple { background: var(--tile-purple); color: #6b21a8; }
.tag.steel { background: #ffffff; color: var(--muted); }
.hero-meta { margin-top: 6px; font-size: 13px; font-weight: 300; color: var(--muted); }
.hero-right { text-align: right; min-width: 220px; flex-shrink: 0; }
.hero-score { font-size: 46px; font-weight: 300; line-height: 1; letter-spacing: -0.5px; }
.hero-score small { font-size: 20px; color: var(--muted); font-weight: 300; }
.bar { height: 4px; background: #dde4ee; border-radius: 1px; margin-top: 10px; overflow: hidden; }
.bar i { display: block; height: 100%; background: var(--accent-strong); }
.hero-pass { margin-top: 7px; font-size: 12px; font-weight: 300; color: var(--muted); }

/* Fluent KPI Strip */
.kpi-strip { display: grid; gap: 10px; }
.kpi-tile {
  border-radius: var(--radius);
  padding: 13px 16px 14px;
  box-shadow: var(--shadow);
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  min-height: 82px;
}
.c-cyan { background: var(--tile-cyan); }
.c-blue { background: var(--tile-blue); }
.c-green { background: var(--tile-green); }
.c-amber { background: var(--tile-amber); }
.c-purple { background: var(--tile-purple); }
.c-teal { background: var(--tile-teal); }
.c-steel { background: var(--tile-steel); }
.kpi-cap { font-size: 10.5px; font-weight: 500; letter-spacing: 0.7px; color: var(--muted); text-transform: uppercase; }
.kpi-val { font-size: 26px; font-weight: 300; line-height: 1.15; margin-top: 6px; color: var(--text); }
.kpi-val.sm { font-size: 15px; font-weight: 500; line-height: 1.3; }
.kpi-val small { font-size: 12px; color: var(--muted); margin-left: 5px; font-weight: 400; }
.kpi-sub { font-size: 11px; font-weight: 300; color: var(--muted); margin-top: 3px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

/* Problem Cards (row-partitioned so 5/7/10/11/13 problems never leave orphan holes) */
.prob-rows { display: flex; flex-direction: column; gap: 14px; }
.prob-row { display: grid; gap: 14px; }

.prob-card {
  background: #ffffff;
  border-radius: var(--radius);
  box-shadow: var(--shadow);
  padding: 20px 22px;
  display: flex;
  flex-direction: column;
}
.prob-card.compact { padding: 15px 16px; }
.prob-card.full { background: #f8fcf9; }
.prob-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.prob-k { font-size: 11px; font-weight: 300; color: var(--muted); letter-spacing: 0.4px; }
.prob-name { font-family: var(--mono); font-size: 19px; font-weight: 400; margin-top: 5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.prob-card.compact .prob-name { font-size: 16px; margin-top: 4px; }
.prob-score-row { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; margin-top: 10px; }
.prob-card.compact .prob-score-row { margin-top: 8px; }
.prob-score { font-size: 40px; font-weight: 300; line-height: 1; }
.prob-card.compact .prob-score { font-size: 30px; }
.prob-score small { font-size: 17px; color: var(--muted); }
.prob-card.compact .prob-score small { font-size: 14px; }
.prob-summary { font-size: 12px; font-weight: 300; color: var(--muted); white-space: nowrap; }
.prob-card.compact .prob-summary { font-size: 11px; }
.prob-bar { height: 4px; background: #e2e5ea; margin: 12px 0 14px; display: flex; overflow: hidden; border-radius: 1px; }
.prob-card.compact .prob-bar { margin: 9px 0 11px; }
.prob-bar .seg-ac { background: var(--accent-strong); }
.prob-bar .seg-pc { background: #38bdf8; }
.prob-bar .seg-tle { background: #e5a93c; }

/* Test case grid */
.case-section-lbl { font-size: 10.5px; font-weight: 500; letter-spacing: 0.7px; color: var(--muted); text-transform: uppercase; margin-bottom: 8px; }
.case-grid { display: grid; grid-template-columns: repeat(5, 1fr); gap: 6px; }
.case-grid.cols-10 { grid-template-columns: repeat(10, 1fr); }
.case-cell {
  border-radius: 3px;
  padding: 6px 7px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.case-top { display: flex; justify-content: space-between; align-items: center; font-size: 10.5px; font-weight: 600; }
.case-time { font-size: 9.5px; opacity: 0.82; }

/* Compact micro-matrix for 7+ problem scorecards */
.case-micro-grid { display: grid; gap: 4px; }
.case-micro {
  border-radius: 2px;
  height: 20px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 9.5px;
  font-weight: 600;
}

/* Test case rows (interactive / few points) */
.case-rows { display: flex; flex-direction: column; gap: 7px; }
.case-row {
  border-radius: 3px;
  padding: 9px 12px;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.prob-card.compact .case-row { padding: 6px 9px; }
.case-row-top { display: flex; justify-content: space-between; align-items: center; font-size: 12px; font-weight: 600; gap: 8px; }
.prob-card.compact .case-row-top { font-size: 11px; }
.case-row-sub { font-size: 11px; opacity: 0.85; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.prob-card.compact .case-row-sub { font-size: 10px; }

/* Verdict soft Fluent colors */
.v-ac { background: var(--tile-green); color: #1f5c2a; }
.v-pc { background: var(--tile-cyan); color: #0f548c; }
.v-tle { background: var(--tile-amber); color: #8a5600; }
.v-re { background: var(--tile-purple); color: #5b21b6; }
.v-wa { background: var(--tile-red); color: #a61d14; }
.v-skip { background: var(--tile-steel); color: var(--muted); }

.prob-note {
  margin-top: auto;
  padding-top: 12px;
}
.prob-note-inner {
  background: var(--panel-soft);
  border-left: 3px solid var(--accent);
  border-radius: 2px;
  padding: 7px 10px;
  font-size: 11px;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.prob-note-inner.err { background: #fdf2f2; border-left-color: #d13438; color: #991b1b; }

/* Optional Autopsy Strip */
.autopsy {
  background: #ffffff;
  border-radius: var(--radius);
  box-shadow: var(--shadow);
  padding: 18px 22px;
  border-top: 3px solid var(--accent);
}
.autopsy-title { font-size: 11px; font-weight: 600; letter-spacing: 0.8px; color: var(--accent); text-transform: uppercase; margin-bottom: 12px; }
.autopsy-grid { display: grid; grid-template-columns: 1fr 1fr 280px; gap: 12px; }
.autopsy-item {
  background: var(--panel-soft);
  border-left: 3px solid var(--accent-strong);
  border-radius: 3px;
  padding: 12px 14px;
}
.autopsy-item.purple { border-left-color: #7c3aed; }
.autopsy-item.teal { border-left-color: #0d9488; }
.autopsy-item-head { font-size: 12.5px; font-weight: 600; margin-bottom: 6px; }
.diff-del { font-size: 11.5px; color: #b42318; }
.diff-add { font-size: 11.5px; color: #2b6e35; }
.autopsy-delta { margin-top: 8px; font-size: 12px; font-weight: 600; }
.autopsy-summary {
  background: var(--tile-green);
  border-radius: 3px;
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
}

/* Contest Board Rows (matches site /rankings/ and .contest-block for 6+ problems) */
.board-list { display: flex; flex-direction: column; gap: 10px; }
.rank-row { display: grid; grid-template-columns: 88px 1fr; gap: 8px; }
.rank-badge {
  display: flex; align-items: center; justify-content: center;
  background: #b3b3b3; color: #ffffff;
  font-size: 38px; font-weight: 300;
  border-radius: var(--radius);
}
.rank-row.first .rank-badge { background: var(--accent-strong); }
.rank-body {
  background: #ffffff;
  border-radius: var(--radius);
  box-shadow: var(--shadow);
  padding: 16px 24px;
  display: grid;
  grid-template-columns: minmax(250px, 1.15fr) minmax(320px, 2.2fr) 165px;
  align-items: center;
  gap: 18px;
}
.rank-row.stacked .rank-body {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 14px;
  padding: 16px 22px;
}
.rb-top {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 20px;
}
.rb-model { display: flex; align-items: center; gap: 10px; font-family: var(--mono); font-size: 18px; font-weight: 500; }
.rb-model img { width: 22px; height: 22px; object-fit: contain; }
.rb-meta { font-size: 12px; font-weight: 300; color: var(--muted); margin-top: 5px; }
.rb-probs { display: flex; gap: 8px; }
.rb-probs-grid { display: grid; gap: 8px; }
.rb-prob {
  flex: 1;
  min-width: 0;
  background: var(--panel);
  border-radius: 3px;
  padding: 8px 10px;
}
.rb-prob.full { background: var(--tile-green); }
.rb-prob-id { font-size: 10.5px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.rb-prob-val { font-size: 20px; font-weight: 300; margin-top: 2px; white-space: nowrap; }
.rb-prob-val small { font-size: 11px; color: var(--muted); }
.rb-total { text-align: right; min-width: 165px; }
.rb-total-num { font-size: 32px; font-weight: 300; line-height: 1; }
.rb-total-num small { font-size: 14px; color: var(--muted); }

/* Footer */
.foot {
  padding: 12px 40px 18px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 11.5px;
  color: var(--muted);
  border-top: 1px solid rgba(15, 31, 51, 0.06);
}
`;

function renderProblemCard(
  prob: ProblemJudgeResult,
  index: number,
  totalProblems: number,
  compact: boolean,
): string {
  const pct = prob.maxScore > 0 ? Math.min(100, (prob.score / prob.maxScore) * 100) : 0;
  const acPct = prob.totalCases > 0 ? (prob.cases.filter((c) => c.verdict === "AC").length / prob.totalCases) * 100 : 0;
  const pcPct = prob.totalCases > 0 ? (prob.cases.filter((c) => c.verdict === "PC").length / prob.totalCases) * 100 : 0;
  const tlePct = prob.totalCases > 0 ? (prob.cases.filter((c) => c.verdict === "TLE").length / prob.totalCases) * 100 : 0;

  const cardState = prob.score >= prob.maxScore && prob.maxScore > 0 ? "full" : prob.score === 0 ? "zero" : "";
  const mode = prob.displayMode ?? (prob.cases.length <= 6 ? "rows" : "grid");
  const gridColsClass = totalProblems === 1 && prob.cases.length >= 10 ? "cols-10" : "";

  let casesHtml: string;
  if (mode === "rows") {
    casesHtml = `<div class="case-rows">${prob.cases
      .map(
        (c: TestCaseResult) => `
          <div class="case-row ${verdictClass(c.verdict)}">
            <div class="case-row-top mono">
              <span>#${esc(c.id)} ${esc(c.verdict)}${c.label ? ` · ${esc(c.label)}` : ""}</span>
              <span>${esc(c.score)} / ${esc(c.maxScore)} pts · ${esc(fmtTime(c.timeMs))}</span>
            </div>
            ${c.message ? `<div class="case-row-sub mono">${esc(c.message)}</div>` : ""}
          </div>`,
      )
      .join("")}</div>`;
  } else if (compact) {
    const microCols = prob.cases.length <= 5 ? Math.max(1, prob.cases.length) : prob.cases.length <= 10 ? 5 : 10;
    casesHtml = `<div class="case-micro-grid" style="grid-template-columns: repeat(${microCols}, minmax(0, 1fr))">${prob.cases
      .map(
        (c: TestCaseResult) =>
          `<div class="case-micro mono ${verdictClass(c.verdict)}">${esc(c.id)}</div>`,
      )
      .join("")}</div>`;
  } else {
    casesHtml = `<div class="case-grid ${gridColsClass}">${prob.cases
      .map(
        (c: TestCaseResult) => `
          <div class="case-cell ${verdictClass(c.verdict)}">
            <div class="case-top mono"><span>#${esc(c.id)}</span><span>${esc(c.verdict)}</span></div>
            <div class="case-time mono">${esc(fmtTime(c.timeMs))}</div>
          </div>`,
      )
      .join("")}</div>`;
  }

  const noteText =
    prob.note ??
    (!prob.compileOk && prob.compileLog
      ? `CE: ${prob.compileLog.split(/\r?\n/)[0]}`
      : undefined);

  return `
  <section class="prob-card${compact ? " compact" : ""} ${cardState}">
    <div class="prob-head">
      <div class="prob-k">T${index + 1}${prob.type ? ` · ${esc(prob.type)}` : ""}</div>
      <div class="prob-k mono">${prob.passedCases} / ${prob.totalCases} AC</div>
    </div>
    <div class="prob-name">${esc(prob.label ?? prob.id)}</div>
    <div class="prob-score-row">
      <div class="prob-score">${esc(prob.score)}<small> / ${esc(prob.maxScore)}</small></div>
      <div class="prob-summary">${esc(prob.summary)}</div>
    </div>
    <div class="prob-bar">
      ${acPct > 0 ? `<i class="seg-ac" style="width:${acPct.toFixed(1)}%"></i>` : ""}
      ${pcPct > 0 ? `<i class="seg-pc" style="width:${pcPct.toFixed(1)}%"></i>` : ""}
      ${tlePct > 0 ? `<i class="seg-tle" style="width:${tlePct.toFixed(1)}%"></i>` : ""}
      ${acPct === 0 && pcPct === 0 && tlePct === 0 && pct > 0 ? `<i class="seg-pc" style="width:${pct.toFixed(1)}%"></i>` : ""}
    </div>
    ${casesHtml}
    ${
      noteText
        ? `<div class="prob-note"><div class="prob-note-inner mono${!prob.compileOk ? " err" : ""}">${esc(noteText)}</div></div>`
        : ""
    }
  </section>`;
}

const MEASURE_HEIGHT_SCRIPT = `<script>
(() => {
  const el = document.getElementById("scorecard-root");
  if (el) document.documentElement.setAttribute("data-scorecard-height", String(Math.ceil(el.getBoundingClientRect().height)));
})();
</script>`;

export function renderSeatScorecardHtml(result: JudgeResult, options?: SeatScorecardOptions): string {
  const brandIcon = getBrandFaviconDataUri();
  const modelAvatar = resolveModelAvatarDataUri(result.model, result.org);
  const totalPct = result.maxScore > 0 ? Math.min(100, (result.totalScore / result.maxScore) * 100) : 0;

  // Only show KPI tiles for actual contestant run metrics (no compiler/hostname clutter)
  const kpis: { color: string; cap: string; val: string; sub?: string }[] = [];
  const m = result.runMetrics;
  if (m?.duration) kpis.push({ color: "c-cyan", cap: "用时", val: m.duration });
  if (m?.toolCalls !== undefined) kpis.push({ color: "c-teal", cap: "工具调用", val: String(m.toolCalls) });
  if (m?.snapCompacts !== undefined) {
    kpis.push({
      color: "c-purple",
      cap: "SnapCompact",
      val: `×${m.snapCompacts}`,
      sub: m.snapCompactDetail,
    });
  }
  if (m?.notepadChars !== undefined) {
    kpis.push({ color: "c-green", cap: "记事本", val: `${m.notepadChars}<small>chars</small>` });
  }
  if (m?.finalCtxPct !== undefined) {
    kpis.push({ color: "c-amber", cap: "最终上下文", val: `${m.finalCtxPct}%` });
  }

  const compact = !options?.detailed && result.problems.length >= 7;
  const indexedProblems = result.problems.map((p, idx) => ({ prob: p, idx }));
  const problemRows = partitionProblemRows(indexedProblems);

  const autopsyHtml = result.autopsy
    ? `
    <section class="autopsy">
      <div class="autopsy-title mono">${esc(result.autopsy.title ?? "POST-MATCH AUTOPSY (NOT IN OFFICIAL SCORE)")}</div>
      <div class="autopsy-grid">
        ${result.autopsy.items
          .map(
            (it) => `
          <div class="autopsy-item ${esc(it.accent ?? "")}">
            <div class="autopsy-item-head mono">${esc(it.problem)} · ${esc(it.title)}</div>
            ${it.before ? `<div class="diff-del mono">- ${esc(it.before)}</div>` : ""}
            ${it.after ? `<div class="diff-add mono">+ ${esc(it.after)}</div>` : ""}
            <div class="autopsy-delta mono">${esc(it.deltaText)}</div>
          </div>`,
          )
          .join("")}
        ${
          result.autopsy.deltaSummary
            ? `
          <div class="autopsy-summary">
            <div class="kpi-cap">${esc(result.autopsy.deltaSummary.label ?? "SCORE DELTA")}</div>
            <div class="kpi-val">${esc(result.autopsy.deltaSummary.fromScore)} → <strong style="color:#1f5c2a;font-weight:500">${esc(result.autopsy.deltaSummary.toScore)}</strong><small>/ ${esc(result.autopsy.deltaSummary.maxScore)}</small></div>
            ${result.autopsy.deltaSummary.footnote ? `<div class="kpi-sub mono">${esc(result.autopsy.deltaSummary.footnote)}</div>` : ""}
          </div>`
            : ""
        }
      </div>
    </section>`
    : "";

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>OIAIC Scorecard — ${esc(result.contestName)} / ${esc(result.seatId)}</title>
<style>${FLUENT_CSS}</style>
</head>
<body>
<div class="canvas" id="scorecard-root">
  <header class="chrome">
    <div class="chrome-left">
      ${brandIcon ? `<img class="brand-icon" src="${brandIcon}" alt="OIAIC" />` : ""}
      <span class="brand-name">OIAIC</span>
      <span class="chrome-sep">/</span>
      <span class="chrome-contest">${esc(result.contestName)}</span>
    </div>
    <div class="chrome-right">
      <span class="pill ${result.status === "live" ? "live" : ""}">${result.status === "live" ? "进行中" : "已完赛"}</span>
      ${result.date ? `<span class="chrome-date mono">${esc(result.date)}</span>` : ""}
    </div>
  </header>

  <main class="wrap">
    <section class="hero-card">
      <div class="hero-left">
        <div class="avatar-box">
          ${
            modelAvatar
              ? `<img src="${modelAvatar}" alt="${esc(result.model)}" />`
              : `<span class="avatar-fallback">${esc(result.model.slice(0, 1).toUpperCase())}</span>`
          }
        </div>
        <div>
          <div class="hero-title-row">
            <h1 class="hero-model">${esc(result.model)}</h1>
            <span class="tag mono">${esc(result.seatId)}</span>
            ${result.thinkingLevel ? `<span class="tag purple mono">${esc(result.thinkingLevel)}</span>` : ""}
            ${result.org ? `<span class="tag steel">${esc(result.org)}</span>` : ""}
          </div>
          ${result.contestSubtitle ? `<div class="hero-meta">${esc(result.contestSubtitle)}</div>` : ""}
        </div>
      </div>
      <div class="hero-right">
        <div class="hero-score">${esc(result.totalScore)} <small>/ ${esc(result.maxScore)}</small></div>
        <div class="bar"><i style="width:${totalPct.toFixed(1)}%"></i></div>
        <div class="hero-pass">${result.passedCases} / ${result.totalCases} 测试点通过</div>
      </div>
    </section>

    ${
      kpis.length > 0
        ? `<section class="kpi-strip" style="grid-template-columns: repeat(${kpis.length}, minmax(0, 1fr))">
      ${kpis
        .map(
          (k) => `
        <div class="kpi-tile ${k.color}">
          <div class="kpi-cap">${esc(k.cap)}</div>
          <div class="kpi-val">${k.val}</div>
          ${k.sub ? `<div class="kpi-sub mono">${esc(k.sub)}</div>` : ""}
        </div>`,
        )
        .join("")}
    </section>`
        : ""
    }

    <section class="prob-rows">
      ${problemRows
        .map(
          (row) =>
            `<div class="prob-row" style="grid-template-columns: repeat(${row.length}, minmax(0, 1fr))">${row
              .map(({ prob, idx }) => renderProblemCard(prob, idx, result.problems.length, compact))
              .join("")}</div>`,
        )
        .join("")}
    </section>

    ${autopsyHtml}
  </main>

  <footer class="foot">
    <span class="mono">oiaic.lincube.top</span>
    <span>OIAIC · 人工智能信息学奥林匹克竞赛</span>
  </footer>
</div>
${MEASURE_HEIGHT_SCRIPT}
</body>
</html>`;
}

export function renderContestBoardHtml(board: ContestBoardData): string {
  const brandIcon = getBrandFaviconDataUri();
  const stacked = board.problems.length >= 6;
  const stackedCols =
    board.problems.length <= 6
      ? board.problems.length
      : board.problems.length <= 8
        ? 4
        : 5;

  const rowsHtml = board.entries
    .map((e) => {
      const avatar = resolveModelAvatarDataUri(e.model, e.org);
      const pct = e.maxScore > 0 ? Math.min(100, (e.totalScore / e.maxScore) * 100) : 0;
      const probCells = board.problems
        .map((p) => {
          const ps = e.scores[p.id];
          const sc = ps?.score ?? 0;
          const isFull = p.max > 0 && sc >= p.max;
          return `
            <div class="rb-prob${isFull ? " full" : ""}">
              <div class="rb-prob-id mono">${esc(p.label ?? p.id)}</div>
              <div class="rb-prob-val">${ps !== undefined ? esc(sc) : "—"}<small> / ${esc(p.max)}</small></div>
            </div>`;
        })
        .join("");

      const metaParts = [
        e.org,
        e.seat,
        e.duration ? `用时 ${e.duration}` : undefined,
        e.toolCalls ? `${e.toolCalls} 次调用` : undefined,
      ].filter(Boolean);

      const identityHtml = `
          <div>
            <div class="rb-model">
              ${avatar ? `<img src="${avatar}" alt="${esc(e.model)}" />` : ""}
              <span>${esc(e.model)}</span>
            </div>
            ${metaParts.length > 0 ? `<div class="rb-meta mono">${esc(metaParts.join(" · "))}</div>` : ""}
          </div>`;
      const totalHtml = `
          <div class="rb-total">
            <div class="rb-total-num">${esc(e.totalScore)}<small> / ${esc(e.maxScore)}</small></div>
            <div class="bar"><i style="width:${pct.toFixed(1)}%"></i></div>
          </div>`;

      if (stacked) {
        return `
      <div class="rank-row stacked${e.rank === 1 ? " first" : ""}">
        <div class="rank-badge">${e.rank}</div>
        <div class="rank-body">
          <div class="rb-top">${identityHtml}${totalHtml}</div>
          <div class="rb-probs-grid" style="grid-template-columns: repeat(${stackedCols}, minmax(0, 1fr))">${probCells}</div>
        </div>
      </div>`;
      }

      return `
      <div class="rank-row${e.rank === 1 ? " first" : ""}">
        <div class="rank-badge">${e.rank}</div>
        <div class="rank-body">
          ${identityHtml}
          <div class="rb-probs">${probCells}</div>
          ${totalHtml}
        </div>
      </div>`;
    })
    .join("");

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>OIAIC Leaderboard — ${esc(board.contestName)}</title>
<style>${FLUENT_CSS}</style>
</head>
<body>
<div class="canvas" id="scorecard-root">
  <header class="chrome">
    <div class="chrome-left">
      ${brandIcon ? `<img class="brand-icon" src="${brandIcon}" alt="OIAIC" />` : ""}
      <span class="brand-name">OIAIC</span>
      <span class="chrome-sep">/</span>
      <span class="chrome-contest">${esc(board.contestName)}</span>
      ${board.contestSubtitle ? `<span class="chrome-sub">${esc(board.contestSubtitle)}</span>` : ""}
    </div>
    <div class="chrome-right">
      <span class="pill ${board.status === "live" ? "live" : board.status === "upcoming" ? "upcoming" : ""}">${board.status === "live" ? "进行中" : board.status === "upcoming" ? "规划中" : "已完赛"}</span>
      ${board.date ? `<span class="chrome-date mono">${esc(board.date)}</span>` : ""}
    </div>
  </header>

  <main class="wrap">
    <section class="board-list">
      ${rowsHtml}
    </section>
  </main>

  <footer class="foot">
    <span class="mono">oiaic.lincube.top</span>
    <span>OIAIC · 人工智能信息学奥林匹克竞赛</span>
  </footer>
</div>
${MEASURE_HEIGHT_SCRIPT}
</body>
</html>`;
}
