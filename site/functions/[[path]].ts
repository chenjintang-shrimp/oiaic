/**
 * Cloudflare Pages Functions catch-all entry (`functions/[[path]].ts`).
 * - Static files (/style.css, /app.js, /favicon.svg, /avatars/*) pass straight to Pages CDN via context.next().
 * - All HTML pages & /api/* read live from Cloudflare D1 in a single batch() round-trip.
 */
import { handleAppRequest } from "../app";
import type {
  ContestRow,
  ModelRow,
  ProblemRow,
  ProblemScoreRow,
  ResourceRow,
  ResultRow,
  ScheduleRow,
  Snapshot,
} from "../types";

interface D1PreparedStatement {
  all<T = unknown>(): Promise<{ results: T[] }>;
}
interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<{ results: T[] }[]>;
}
interface Env {
  DB: D1Database;
  ASSET_VERSION?: string;
}

const STATIC_RE = /^\/(avatars\/|style\.css$|app\.js$|favicon\.svg$|robots\.txt$)/;

async function loadD1Snapshot(db: D1Database): Promise<Snapshot> {
  const [cfgRes, modelsRes, contestsRes, probsRes, resultsRes, scoresRes, schedRes, resRes] = await db.batch([
    db.prepare("SELECT key, value FROM config"),
    db.prepare("SELECT * FROM models ORDER BY rowid"),
    db.prepare("SELECT * FROM contests WHERE hidden = 0 AND status != 'draft' ORDER BY rowid"),
    db.prepare("SELECT * FROM problems ORDER BY contest_id, ord"),
    db.prepare("SELECT * FROM results ORDER BY rowid"),
    db.prepare("SELECT * FROM problem_scores"),
    db.prepare("SELECT * FROM schedules ORDER BY contest_id, ord"),
    db.prepare("SELECT * FROM resources ORDER BY contest_id, id"),
  ]);

  const config: Record<string, any> = {};
  for (const row of (cfgRes?.results ?? []) as { key: string; value: string }[]) {
    try {
      config[row.key] = JSON.parse(row.value);
    } catch {
      config[row.key] = row.value;
    }
  }

  return {
    config,
    models: (modelsRes?.results ?? []) as ModelRow[],
    contests: (contestsRes?.results ?? []) as ContestRow[],
    problems: (probsRes?.results ?? []) as ProblemRow[],
    results: (resultsRes?.results ?? []) as ResultRow[],
    problemScores: (scoresRes?.results ?? []) as ProblemScoreRow[],
    schedules: (schedRes?.results ?? []) as ScheduleRow[],
    resources: (resRes?.results ?? []) as ResourceRow[],
  };
}

export const onRequest = async (context: {
  request: Request;
  env: Env;
  next: () => Promise<Response>;
}): Promise<Response> => {
  const url = new URL(context.request.url);
  if (STATIC_RE.test(url.pathname)) {
    return context.next();
  }
  return handleAppRequest(
    context.request,
    () => loadD1Snapshot(context.env.DB),
    context.env.ASSET_VERSION ?? "cf1",
  );
};
