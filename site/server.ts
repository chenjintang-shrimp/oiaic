/**
 * OIAIC local / HK Bun + SQLite HTTP server.
 *   bun site/server.ts
 * Shares the exact same app router (`app.ts`) as Cloudflare Pages Functions (`functions/[[path]].ts`).
 */
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { handleAppRequest } from "./app";
import { DB_PATH, getDb, loadSnapshot } from "./db";

const ROOT = import.meta.dir;
const PUBLIC = join(ROOT, "public");
const FAVICON = existsSync(join(PUBLIC, "favicon.svg"))
  ? join(PUBLIC, "favicon.svg")
  : join(ROOT, "..", "assets", "oiaic-icon.svg");

getDb();

function getAssetVersion() {
  try {
    const s1 = statSync(join(PUBLIC, "style.css")).mtimeMs;
    const s2 = statSync(join(PUBLIC, "app.js")).mtimeMs;
    return Math.floor(Math.max(s1, s2)).toString(36);
  } catch {
    return "1";
  }
}

const port = Number(process.env.PORT ?? 4173);
const hostname = process.env.HOST ?? "127.0.0.1";

Bun.serve({
  port,
  hostname,
  async fetch(req) {
    const url = new URL(req.url);
    const p = decodeURIComponent(url.pathname);

    if (p === "/favicon.svg" && existsSync(FAVICON)) {
      return new Response(Bun.file(FAVICON), { headers: { "Cache-Control": "public, max-age=604800" } });
    }
    if (p.startsWith("/avatars/") || p === "/style.css" || p === "/app.js") {
      const target = join(PUBLIC, p);
      if (target.startsWith(PUBLIC) && existsSync(target)) {
        return new Response(Bun.file(target), { headers: { "Cache-Control": "no-cache" } });
      }
      return new Response("Not found", { status: 404 });
    }

    return handleAppRequest(req, loadSnapshot, getAssetVersion());
  },
});

console.log(`[oiaic-site] live SQLite server http://${hostname}:${port}  (db: ${DB_PATH})`);
