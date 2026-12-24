-- OIAIC v2 SQLite / Cloudflare D1 schema (OI + ICPC)
-- Apply locally or to D1: wrangler d1 execute oiaic --remote --file=schema.sql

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
