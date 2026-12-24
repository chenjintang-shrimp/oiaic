/**
 * Export local site/oiaic.db (schema + all rows) into site/seed.sql for Cloudflare D1 import.
 *   bun site/export-sql.ts
 *   cd site && npx wrangler d1 execute oiaic --remote --file=seed.sql
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getDb } from "./db";

const ROOT = import.meta.dir;
const db = getDb();
const schema = readFileSync(join(ROOT, "schema.sql"), "utf8");

const TABLES = [
  "config",
  "models",
  "contests",
  "problems",
  "results",
  "problem_scores",
  "schedules",
  "resources",
] as const;

const sqlLit = (v: unknown): string => {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "NULL";
  return `'${String(v).replace(/'/g, "''")}'`;
};

const lines: string[] = [
  "-- Generated from local oiaic.db for Cloudflare D1 import",
  "-- Note: D1 does not allow explicit BEGIN/COMMIT in remote execute files",
  schema.trim(),
  "",
  "DELETE FROM problem_scores;",
  "DELETE FROM results;",
  "DELETE FROM schedules;",
  "DELETE FROM resources;",
  "DELETE FROM problems;",
  "DELETE FROM contests;",
  "DELETE FROM models;",
  "DELETE FROM config;",
  "",
];

for (const table of TABLES) {
  const rows = db.query(`SELECT * FROM ${table}`).all() as Record<string, unknown>[];
  for (const row of rows) {
    const cols = Object.keys(row);
    const vals = cols.map((c) => sqlLit(row[c])).join(", ");
    lines.push(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${vals});`);
  }
}

const out = join(ROOT, "seed.sql");
writeFileSync(out, lines.join("\n") + "\n", "utf8");
console.log(`[oiaic-d1] exported ${lines.filter((l) => l.startsWith("INSERT")).length} rows -> ${out}`);
process.exit(0);
