/**
 * OIAIC SQLite v2 data layer (bun:sqlite, WAL mode).
 * Supports both OI (arbitrary per-problem max_score, partial points) and ICPC (solved + penalty, attempts, first blood, teams).
 * Every request reads live from oiaic.db -> edit in DataGrip / sqlite3 and refresh, zero rebuild/restart.
 * Run `bun site/db.ts --reset` to rebuild & seed from site/data.yaml.
 */
import { Database } from "bun:sqlite";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";

const ROOT = import.meta.dir;
export const DB_PATH = process.env.OIAIC_DB ?? join(ROOT, "oiaic.db");

export type Status = "live" | "final" | "upcoming" | "draft";
export type ContestFormat = "oi" | "icpc";
export type ResourceCategory = "transcript" | "submissions" | "materials" | "video";

export interface ModelRow {
  id: string;
  slug: string;
  org: string;
  joined: string;
  avatar: string | null;
}

export interface ContestRow {
  id: string;
  name: string;
  date: string;
  status: Status;
  format: ContestFormat;         // 'oi' | 'icpc'
  max_score: number | null;      // OI: NULL => auto SUM(problems.max_score); ICPC: NULL => problem count
  penalty_per_wa: number;        // ICPC: minutes added per wrong try (default 20)
  counted: number;               // 1 = included in season standings, 0 = unrated
  hidden: number;                // 1 = hidden from public site
  desc: string;
  scoring: string;               // per-contest scoring rules (one per line)
}

export interface ProblemRow {
  contest_id: string;
  ord: number;
  code: string;                  // e.g. 'T1'/'T2'/'T3' or 'A'/'B'/'C'
  id: string;                    // e.g. 'segment'
  label: string | null;          // display override, e.g. 'lineup (Silver)'
  tl: string | null;
  ml: string | null;
  type: string | null;           // e.g. '函数接口题' / '交互题' / '传统题'
  max_score: number | null;      // arbitrary max score (100, 200, 1000, NULL for ICPC)
  url: string | null;            // problem statement URL
}

export interface ResultRow {
  contest_id: string;
  entry_id: string;              // solo: same as model_id; team: e.g. 'team-alpha'
  model_id: string | null;       // FK -> models.id (NULL for multi-model team)
  team_name: string | null;      // ICPC team display name
  members: string | null;        // comma-separated model ids for team contests
  seat: string | null;
  duration: string | null;
  tool_calls: number | null;
  score: number | null;          // OI total override (NULL => auto SUM(problem_scores.score))
  solved: number | null;         // ICPC solved override (NULL => auto COUNT(verdict='AC'))
  penalty: number | null;        // ICPC penalty override (NULL => auto SUM(ac_time_min + wrong_tries*penalty_per_wa))
  season_points: number | null;  // optional custom points into season standings
  note: string | null;
}

export interface ProblemScoreRow {
  contest_id: string;
  entry_id: string;
  problem_id: string;
  score: number | null;          // OI score (REAL, supports arbitrary scales & decimals)
  verdict: string | null;        // ICPC: 'AC' | 'WA' | 'TLE' | 'MLE' | 'RE' | 'CE' | NULL
  wrong_tries: number;           // ICPC: wrong submissions before AC (or total tries if not AC)
  ac_time_min: number | null;    // ICPC: minutes from start when AC'd
  first_blood: number;           // ICPC: 1 = first to solve
  detail: string | null;         // freeform breakdown, e.g. '5 AC / 4 TLE / 16 WA'
}

export interface ScheduleRow {
  id: number;
  contest_id: string;
  ord: number;
  t: string;
  text: string;
}

export interface ResourceRow {
  id: number;
  contest_id: string;
  category: ResourceCategory;
  model_id: string | null;
  label: string;
  desc: string;
  url: string | null;
  tag: string | null;
}

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 3000;

CREATE TABLE IF NOT EXISTS config (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS models (
  id       TEXT PRIMARY KEY,
  slug     TEXT NOT NULL UNIQUE,
  org      TEXT NOT NULL DEFAULT '',
  joined   TEXT NOT NULL DEFAULT '',
  avatar   TEXT
);

CREATE TABLE IF NOT EXISTS contests (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  date           TEXT NOT NULL DEFAULT '待定',
  status         TEXT NOT NULL DEFAULT 'upcoming',
  format         TEXT NOT NULL DEFAULT 'oi',
  max_score      REAL,
  penalty_per_wa INTEGER NOT NULL DEFAULT 20,
  counted        INTEGER NOT NULL DEFAULT 1,
  hidden         INTEGER NOT NULL DEFAULT 0,
  desc           TEXT NOT NULL DEFAULT '',
  scoring        TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS problems (
  contest_id TEXT NOT NULL REFERENCES contests(id) ON DELETE CASCADE,
  ord        INTEGER NOT NULL,
  code       TEXT NOT NULL,
  id         TEXT NOT NULL,
  label      TEXT,
  tl         TEXT,
  ml         TEXT,
  type       TEXT,
  max_score  REAL,
  url        TEXT,
  PRIMARY KEY (contest_id, id)
);

CREATE TABLE IF NOT EXISTS results (
  contest_id    TEXT NOT NULL REFERENCES contests(id) ON DELETE CASCADE,
  entry_id      TEXT NOT NULL,
  model_id      TEXT REFERENCES models(id) ON DELETE SET NULL,
  team_name     TEXT,
  members       TEXT,
  seat          TEXT,
  duration      TEXT,
  tool_calls    INTEGER,
  score         REAL,
  solved        INTEGER,
  penalty       INTEGER,
  season_points REAL,
  note          TEXT,
  PRIMARY KEY (contest_id, entry_id)
);

CREATE TABLE IF NOT EXISTS problem_scores (
  contest_id  TEXT NOT NULL,
  entry_id    TEXT NOT NULL,
  problem_id  TEXT NOT NULL,
  score       REAL,
  verdict     TEXT,
  wrong_tries INTEGER NOT NULL DEFAULT 0,
  ac_time_min INTEGER,
  first_blood INTEGER NOT NULL DEFAULT 0,
  detail      TEXT,
  PRIMARY KEY (contest_id, entry_id, problem_id),
  FOREIGN KEY (contest_id, entry_id) REFERENCES results(contest_id, entry_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS schedules (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  contest_id TEXT NOT NULL REFERENCES contests(id) ON DELETE CASCADE,
  ord        INTEGER NOT NULL,
  t          TEXT NOT NULL,
  text       TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS resources (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  contest_id TEXT NOT NULL REFERENCES contests(id) ON DELETE CASCADE,
  category   TEXT NOT NULL,
  model_id   TEXT,
  label      TEXT NOT NULL,
  desc       TEXT NOT NULL DEFAULT '',
  url        TEXT,
  tag        TEXT
);
`;

const makeSlug = (id: string, slug?: string) =>
  slug ?? id.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-|-$/g, "");

const defaultCode = (format: ContestFormat, idx: number) =>
  format === "icpc" ? String.fromCharCode(65 + idx) : `T${idx + 1}`;

function inferCategory(label: string, desc = ""): ResourceCategory {
  const s = `${label} ${desc}`.toLowerCase();
  if (/transcript|jsonl|审计流/.test(s)) return "transcript";
  if (/源码|提交|归档|\.cpp|submission/.test(s)) return "submissions";
  if (/录像|直播|video|vnc/.test(s)) return "video";
  return "materials";
}

let dbInstance: Database | null = null;

export function getDb(): Database {
  if (dbInstance) return dbInstance;
  const db = new Database(DB_PATH, { create: true });
  db.exec(SCHEMA);
  dbInstance = db;
  const count = (db.query("SELECT COUNT(*) AS n FROM contests").get() as { n: number }).n;
  if (count === 0 && existsSync(join(ROOT, "data.yaml"))) {
    seedFromYaml(db);
  }
  return db;
}

export function resetDbFile() {
  const db = dbInstance ?? new Database(DB_PATH, { create: true });
  dbInstance = db;
  db.exec(`
    PRAGMA foreign_keys = OFF;
    DROP TABLE IF EXISTS problem_scores;
    DROP TABLE IF EXISTS results;
    DROP TABLE IF EXISTS schedules;
    DROP TABLE IF EXISTS resources;
    DROP TABLE IF EXISTS problems;
    DROP TABLE IF EXISTS contests;
    DROP TABLE IF EXISTS models;
    DROP TABLE IF EXISTS config;
    PRAGMA foreign_keys = ON;
  `);
  db.exec(SCHEMA);
  if (existsSync(join(ROOT, "data.yaml"))) seedFromYaml(db);
  db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  return db;
}

export function seedFromYaml(db: Database, clear = false) {
  const d = Bun.YAML.parse(readFileSync(join(ROOT, "data.yaml"), "utf8")) as any;
  const tx = db.transaction(() => {
    if (clear) {
      db.exec("DELETE FROM problem_scores; DELETE FROM results; DELETE FROM schedules; DELETE FROM resources; DELETE FROM problems; DELETE FROM contests; DELETE FROM models; DELETE FROM config;");
    }
    const insCfg = db.prepare("INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)");
    for (const k of ["site", "home", "replayLicense", "rules", "tech", "join"] as const) {
      if (d[k] !== undefined) insCfg.run(k, JSON.stringify(d[k], null, 2));
    }

    const insModel = db.prepare("INSERT OR REPLACE INTO models (id, slug, org, joined, avatar) VALUES (?, ?, ?, ?, ?)");
    const modelIds = new Set<string>();
    for (const m of d.models ?? []) {
      modelIds.add(m.id);
      insModel.run(m.id, makeSlug(m.id, m.slug), m.org ?? "", m.joined ?? "", m.avatar ?? null);
    }

    const insContest = db.prepare(
      "INSERT OR REPLACE INTO contests (id, name, date, status, format, max_score, penalty_per_wa, counted, hidden, desc, scoring) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const insProb = db.prepare(
      "INSERT OR REPLACE INTO problems (contest_id, ord, code, id, label, tl, ml, type, max_score, url) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const insRes = db.prepare(
      "INSERT OR REPLACE INTO results (contest_id, entry_id, model_id, team_name, members, seat, duration, tool_calls, score, solved, penalty, season_points, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const insScore = db.prepare(
      "INSERT OR REPLACE INTO problem_scores (contest_id, entry_id, problem_id, score, verdict, wrong_tries, ac_time_min, first_blood, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const insSched = db.prepare("INSERT INTO schedules (contest_id, ord, t, text) VALUES (?, ?, ?, ?)");
    const insResource = db.prepare("INSERT INTO resources (contest_id, category, model_id, label, desc, url, tag) VALUES (?, ?, ?, ?, ?, ?, ?)");

    for (const c of d.contests ?? []) {
      const fmt: ContestFormat = c.format === "icpc" ? "icpc" : "oi";
      const scoringText = Array.isArray(c.scoring) ? c.scoring.join("\n") : String(c.scoring ?? "");
      insContest.run(
        c.id,
        c.name,
        String(c.date ?? "待定"),
        c.status ?? "upcoming",
        fmt,
        c.max_score ?? c.max ?? null,
        c.penalty_per_wa ?? 20,
        c.counted === false ? 0 : 1,
        c.hidden ? 1 : 0,
        c.desc ?? "",
        scoringText,
      );
      db.prepare("DELETE FROM schedules WHERE contest_id = ?").run(c.id);
      db.prepare("DELETE FROM resources WHERE contest_id = ?").run(c.id);

      (c.problems ?? []).forEach((p: any, idx: number) => {
        insProb.run(
          c.id,
          idx + 1,
          p.code ?? defaultCode(fmt, idx),
          p.id,
          p.label ?? null,
          p.tl ?? null,
          p.ml ?? null,
          p.type ?? null,
          p.max_score ?? p.max ?? null,
          p.url ?? null,
        );
      });
      (c.schedule ?? []).forEach((s: any, idx: number) => {
        insSched.run(c.id, idx + 1, String(s.t), String(s.text));
      });
      for (const r of c.resources ?? []) {
        const cat = r.category ?? inferCategory(r.label ?? "", r.desc ?? "");
        insResource.run(c.id, cat, r.model ?? null, r.label, r.desc ?? "", r.url ?? null, r.tag ?? null);
      }
      for (const [entryId, raw] of Object.entries(c.results ?? {})) {
        const isModel = modelIds.has(entryId);
        if (typeof raw === "number") {
          insRes.run(c.id, entryId, isModel ? entryId : null, null, null, null, null, null, raw, null, null, null, null);
        } else if (raw && typeof raw === "object") {
          const obj = raw as any;
          insRes.run(
            c.id,
            entryId,
            obj.model ?? (isModel ? entryId : null),
            obj.team_name ?? null,
            Array.isArray(obj.members) ? obj.members.join(",") : (obj.members ?? null),
            obj.seat ?? null,
            obj.duration ?? null,
            obj.toolCalls ?? obj.tool_calls ?? null,
            obj.score ?? obj.total ?? null,
            obj.solved ?? null,
            obj.penalty ?? null,
            obj.season_points ?? null,
            obj.note ?? null,
          );
          for (const [pid, sv] of Object.entries(obj.scores ?? {})) {
            if (typeof sv === "number") {
              insScore.run(c.id, entryId, pid, sv, null, 0, null, 0, null);
            } else if (sv && typeof sv === "object") {
              const so = sv as any;
              insScore.run(
                c.id,
                entryId,
                pid,
                so.score ?? null,
                so.verdict ?? null,
                so.wrong_tries ?? 0,
                so.ac_time_min ?? null,
                so.first_blood ? 1 : 0,
                so.detail ?? null,
              );
            }
          }
        }
      }
    }
  });
  tx();
  console.log(`[oiaic-db] seeded v2 schema -> ${DB_PATH}`);
}

export function loadSnapshot() {
  const db = getDb();
  const cfgRows = db.query("SELECT key, value FROM config").all() as { key: string; value: string }[];
  const config: Record<string, any> = {};
  for (const row of cfgRows) {
    try {
      config[row.key] = JSON.parse(row.value);
    } catch {
      config[row.key] = row.value;
    }
  }
  const models = db.query("SELECT * FROM models ORDER BY rowid").all() as ModelRow[];
  const contests = db.query("SELECT * FROM contests WHERE hidden = 0 AND status != 'draft' ORDER BY rowid").all() as ContestRow[];
  const problems = db.query("SELECT * FROM problems ORDER BY contest_id, ord").all() as ProblemRow[];
  const results = db.query("SELECT * FROM results ORDER BY rowid").all() as ResultRow[];
  const problemScores = db.query("SELECT * FROM problem_scores").all() as ProblemScoreRow[];
  const schedules = db.query("SELECT * FROM schedules ORDER BY contest_id, ord").all() as ScheduleRow[];
  const resources = db.query("SELECT * FROM resources ORDER BY contest_id, id").all() as ResourceRow[];
  return { config, models, contests, problems, results, problemScores, schedules, resources };
}

if (import.meta.main) {
  if (process.argv.includes("--reset")) {
    resetDbFile();
  } else {
    const db = getDb();
    if (process.argv.includes("--seed")) seedFromYaml(db, false);
    const snap = loadSnapshot();
    console.log({
      db: DB_PATH,
      models: snap.models.length,
      contests: snap.contests.length,
      problems: snap.problems.length,
      results: snap.results.length,
      resources: snap.resources.length,
    });
  }
}
