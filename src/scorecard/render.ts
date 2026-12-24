/**
 * Renders OIAIC Fluent scorecards to HTML and high-DPI PNG (via headless Chrome).
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { JudgeResult } from "../judge/types.js";
import {
  renderContestBoardHtml,
  renderSeatScorecardHtml,
  type ContestBoardData,
  type ContestBoardEntry,
} from "./template.js";

export * from "./template.js";
export * from "./avatars.js";

function findChromeBinary(): string {
  const candidates = [
    process.env.CHROME,
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean) as string[];

  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error(
    "Chrome/Edge binary not found for PNG rendering; set CHROME env var or output .html instead",
  );
}

/**
 * Estimate exact rendered height for a 1440px-wide scorecard so headless Chrome
 * captures the entire card with zero clipping and minimal trailing margin.
 */
function estimateSeatHeight(result: JudgeResult): number {
  const cols =
    result.problems.length === 1 ? 1 : result.problems.length === 2 || result.problems.length === 4 ? 2 : 3;
  const rowsOfCards = Math.ceil(result.problems.length / cols);

  let maxCardHeight = 220;
  for (const p of result.problems) {
    const mode = p.displayMode ?? (p.cases.length <= 6 ? "rows" : "grid");
    let bodyH: number;
    if (mode === "rows") {
      bodyH = p.cases.length * 56;
    } else {
      const cellsPerRow = result.problems.length === 1 && p.cases.length >= 10 ? 10 : 5;
      const cellRows = Math.ceil(p.cases.length / cellsPerRow);
      bodyH = cellRows * 48;
    }
    const noteH = p.note || (!p.compileOk && p.compileLog) ? 46 : 0;
    maxCardHeight = Math.max(maxCardHeight, 175 + bodyH + noteH);
  }

  const hasRunMetrics = Boolean(
    result.runMetrics &&
      (result.runMetrics.duration ||
        result.runMetrics.toolCalls !== undefined ||
        result.runMetrics.snapCompacts !== undefined ||
        result.runMetrics.notepadChars !== undefined ||
        result.runMetrics.finalCtxPct !== undefined),
  );

  const chromeH = 54;
  const heroH = 122;
  const kpiH = hasRunMetrics ? 98 : 0;
  const autopsyH = result.autopsy ? 195 : 0;
  const footerH = 48;
  const paddingAndGaps = 76 + (rowsOfCards - 1) * 14;
  return chromeH + heroH + kpiH + rowsOfCards * maxCardHeight + autopsyH + footerH + paddingAndGaps;
}

function estimateBoardHeight(board: ContestBoardData): number {
  const chromeH = 54;
  const rowH = 104;
  const footerH = 48;
  return chromeH + Math.max(1, board.entries.length) * rowH + 80 + footerH;
}

export async function renderHtmlToPng(options: {
  html: string;
  outPngPath: string;
  width?: number;
  height?: number;
  scale?: number;
  keepHtmlPath?: string;
}): Promise<string> {
  const width = options.width ?? 1440;
  const height = options.height ?? 900;
  const scale = options.scale ?? 2;
  const outPng = resolve(options.outPngPath);
  mkdirSync(dirname(outPng), { recursive: true });

  const workDir = join(tmpdir(), `oiaic-scorecard-${process.pid}-${Date.now()}`);
  const profileDir = join(workDir, "profile");
  mkdirSync(profileDir, { recursive: true });

  const htmlFile = options.keepHtmlPath ? resolve(options.keepHtmlPath) : join(workDir, "card.html");
  mkdirSync(dirname(htmlFile), { recursive: true });
  writeFileSync(htmlFile, options.html, "utf8");

  const chrome = findChromeBinary();
  const fileUrl = `file:///${htmlFile.replace(/\\/g, "/")}`;

  // Auto-measure exact DOM height of #scorecard-root when height is not explicitly specified
  let targetHeight = options.height;
  if (!targetHeight) {
    try {
      const measureProc = Bun.spawn(
        [
          chrome,
          "--headless=new",
          "--disable-gpu",
          "--no-first-run",
          "--disable-extensions",
          `--user-data-dir=${profileDir}`,
          `--window-size=${width},2400`,
          "--virtual-time-budget=2000",
          "--dump-dom",
          fileUrl,
        ],
        { stdout: "pipe", stderr: "ignore" },
      );
      const mTimer = setTimeout(() => {
        try {
          measureProc.kill();
        } catch {
          // ignore
        }
      }, 15_000);
      const [domOut] = await Promise.all([new Response(measureProc.stdout).text(), measureProc.exited]);
      clearTimeout(mTimer);
      const m = domOut.match(/data-scorecard-height="(\d+)"/);
      if (m) {
        targetHeight = Math.max(240, Number(m[1]));
      }
    } catch {
      // Fall back to estimated height
    }
  }
  const finalHeight = targetHeight ?? 900;

  try {
    const proc = Bun.spawn(
      [
        chrome,
        "--headless=new",
        "--disable-gpu",
        "--hide-scrollbars",
        "--no-first-run",
        "--disable-extensions",
        "--force-prefers-reduced-motion",
        `--user-data-dir=${profileDir}`,
        `--force-device-scale-factor=${scale}`,
        `--window-size=${width},${finalHeight}`,
        "--virtual-time-budget=3000",
        `--screenshot=${outPng}`,
        fileUrl,
      ],
      { stdout: "ignore", stderr: "pipe" },
    );

    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // ignore
      }
    }, 25_000);

    const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    clearTimeout(timer);

    if (code !== 0 || !existsSync(outPng)) {
      throw new Error(`Chrome screenshot failed (code ${code}): ${stderr.trim()}`);
    }
    return outPng;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

export async function generateSeatScorecard(options: {
  result: JudgeResult;
  outPath: string;
  width?: number;
  height?: number;
  scale?: number;
  alsoWriteHtml?: boolean;
  detailed?: boolean;
}): Promise<{ outPath: string; htmlPath?: string }> {
  const html = renderSeatScorecardHtml(options.result, { detailed: options.detailed });
  const out = resolve(options.outPath);
  mkdirSync(dirname(out), { recursive: true });

  if (out.endsWith(".html")) {
    writeFileSync(out, html, "utf8");
    return { outPath: out, htmlPath: out };
  }

  const htmlPath = options.alsoWriteHtml ? out.replace(/\.png$/i, ".html") : undefined;
  await renderHtmlToPng({
    html,
    outPngPath: out,
    width: options.width ?? 1440,
    height: options.height,
    scale: options.scale ?? 2,
    keepHtmlPath: htmlPath,
  });
  return { outPath: out, htmlPath };
}

export async function generateContestBoard(options: {
  board: ContestBoardData;
  outPath: string;
  width?: number;
  height?: number;
  scale?: number;
  alsoWriteHtml?: boolean;
}): Promise<{ outPath: string; htmlPath?: string }> {
  const html = renderContestBoardHtml(options.board);
  const out = resolve(options.outPath);
  mkdirSync(dirname(out), { recursive: true });

  if (out.endsWith(".html")) {
    writeFileSync(out, html, "utf8");
    return { outPath: out, htmlPath: out };
  }

  const htmlPath = options.alsoWriteHtml ? out.replace(/\.png$/i, ".html") : undefined;
  await renderHtmlToPng({
    html,
    outPngPath: out,
    width: options.width ?? 1440,
    height: options.height,
    scale: options.scale ?? 2,
    keepHtmlPath: htmlPath,
  });
  return { outPath: out, htmlPath };
}

/**
 * Build a `ContestBoardData` directly from `site/data.yaml` for a given contestId.
 */
export function loadContestBoardFromSiteYaml(
  contestId: string,
  siteYamlPath = resolve("site", "data.yaml"),
): ContestBoardData {
  const raw = Bun.YAML.parse(readFileSync(siteYamlPath, "utf8")) as {
    models?: { id: string; org?: string }[];
    contests?: Array<{
      id: string;
      name: string;
      desc?: string;
      date?: string | number;
      status?: "live" | "final" | "upcoming" | "draft";
      max?: number;
      problems?: { id: string; label?: string; max?: number }[];
      results?: Record<
        string,
        | number
        | {
            total?: number;
            seat?: string;
            duration?: string;
            toolCalls?: number;
            note?: string;
            scores?: Record<string, number | { score: number; detail?: string }>;
          }
      >;
    }>;
  };

  const contest = raw.contests?.find((c) => c.id === contestId);
  if (!contest) {
    throw new Error(`contest "${contestId}" not found in ${siteYamlPath}`);
  }

  const orgByModel = new Map<string, string>();
  for (const m of raw.models ?? []) {
    if (m.org) orgByModel.set(m.id, m.org);
  }

  const problems = (contest.problems ?? []).map((p) => ({
    id: p.id,
    label: p.label,
    max: p.max ?? 100,
  }));
  const maxScore = contest.max ?? problems.reduce((a, p) => a + p.max, 0);

  const entries: ContestBoardEntry[] = Object.entries(contest.results ?? {}).map(([model, val]) => {
    if (typeof val === "number") {
      return {
        rank: 0,
        model,
        org: orgByModel.get(model),
        totalScore: val,
        maxScore,
        scores: {},
      };
    }
    const scores: ContestBoardEntry["scores"] = {};
    let sum = 0;
    for (const [pid, sv] of Object.entries(val.scores ?? {})) {
      const sc = typeof sv === "number" ? sv : sv.score;
      const detail = typeof sv === "number" ? undefined : sv.detail;
      scores[pid] = { score: sc, detail };
      sum += sc;
    }
    return {
      rank: 0,
      model,
      org: orgByModel.get(model),
      seat: val.seat,
      duration: val.duration,
      toolCalls: val.toolCalls,
      note: val.note,
      totalScore: val.total ?? sum,
      maxScore,
      scores,
    };
  });

  entries.sort((a, b) => b.totalScore - a.totalScore);
  entries.forEach((e, idx) => {
    e.rank = idx > 0 && entries[idx - 1].totalScore === e.totalScore ? entries[idx - 1].rank : idx + 1;
  });

  return {
    contestId: contest.id,
    contestName: contest.name,
    contestSubtitle: contest.desc,
    date: contest.date !== undefined ? String(contest.date) : undefined,
    status: contest.status === "live" || contest.status === "upcoming" ? contest.status : "final",
    maxScore,
    problems,
    entries,
  };
}
