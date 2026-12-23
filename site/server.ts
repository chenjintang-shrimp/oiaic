/**
 * OIAIC live Bun + SQLite HTTP server.
 *   bun site/server.ts
 * Reads oiaic.db live on every request -> edit SQLite and refresh, zero rebuild/restart.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DB_PATH, getDb } from "./db";
import {
  loadCtx,
  renderArchive,
  renderContest,
  renderDownloads,
  renderHome,
  renderJoin,
  renderModel,
  renderRankings,
  renderRules,
  renderTech,
} from "./render";

const ROOT = import.meta.dir;
const PUBLIC = join(ROOT, "public");
const FAVICON = existsSync(join(PUBLIC, "favicon.svg"))
  ? join(PUBLIC, "favicon.svg")
  : join(ROOT, "..", "assets", "oiaic-icon.svg");

// Initialize & auto-seed DB on startup
getDb();

const html = (body: string, status = 200) =>
  new Response(body, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-cache",
    },
  });

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-cache",
    },
  });

// In-memory 24h cache for friend-link favicons (handles SPAs & <link rel="icon"> SVG/PNG/ICO)
const favCache = new Map<string, { exp: number; status: number; type?: string; body?: Uint8Array }>();

async function fetchIconBytes(iconUrl: string): Promise<{ type: string; body: Uint8Array } | null> {
  try {
    const r = await fetch(iconUrl, { signal: AbortSignal.timeout(5000), redirect: "follow" });
    if (!r.ok) return null;
    const ct = (r.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (!ct.startsWith("image/")) return null;
    const buf = new Uint8Array(await r.arrayBuffer());
    if (buf.byteLength === 0 || buf.byteLength > 256 * 1024) return null;
    return { type: ct, body: buf };
  } catch {
    return null;
  }
}

async function resolveFavicon(rawUrl: string): Promise<Response> {
  let target: URL;
  try {
    target = new URL(rawUrl);
  } catch {
    return new Response(null, { status: 400 });
  }
  if (!/^https?:$/.test(target.protocol)) return new Response(null, { status: 400 });
  const host = target.hostname.toLowerCase();
  if (host === "localhost" || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|::1$|fc|fd)/.test(host)) {
    return new Response(null, { status: 403 });
  }

  const key = target.origin;
  const hit = favCache.get(key);
  if (hit && hit.exp > Date.now()) {
    return hit.status === 200 && hit.body
      ? new Response(hit.body, { headers: { "Content-Type": hit.type!, "Cache-Control": "public, max-age=86400" } })
      : new Response(null, { status: 404, headers: { "Cache-Control": "public, max-age=3600" } });
  }

  const candidates: string[] = [];
  try {
    const r = await fetch(target.href, { signal: AbortSignal.timeout(5000), redirect: "follow" });
    if (r.ok && (r.headers.get("content-type") ?? "").includes("text/html")) {
      const text = (await r.text()).slice(0, 32768);
      for (const m of text.matchAll(/<link\b[^>]*>/gi)) {
        const tag = m[0];
        if (!/\brel\s*=\s*["'][^"']*icon[^"']*["']/i.test(tag)) continue;
        const hm = tag.match(/\bhref\s*=\s*["']([^"']+)["']/i);
        if (hm?.[1]) {
          try { candidates.push(new URL(hm[1], r.url).href); } catch {}
        }
      }
    }
  } catch {}
  candidates.push(`${target.origin}/favicon.svg`, `${target.origin}/favicon.png`, `${target.origin}/favicon.ico`);

  for (const c of [...new Set(candidates)]) {
    const img = await fetchIconBytes(c);
    if (img) {
      favCache.set(key, { exp: Date.now() + 86_400_000, status: 200, type: img.type, body: img.body });
      return new Response(img.body, { headers: { "Content-Type": img.type, "Cache-Control": "public, max-age=86400" } });
    }
  }
  favCache.set(key, { exp: Date.now() + 3_600_000, status: 404 });
  return new Response(null, { status: 404, headers: { "Cache-Control": "public, max-age=3600" } });
}

const port = Number(process.env.PORT ?? 4173);
const hostname = process.env.HOST ?? "127.0.0.1";

Bun.serve({
  port,
  hostname,
  async fetch(req) {
    const url = new URL(req.url);
    const p = decodeURIComponent(url.pathname);

    // Static assets (favicon + public/)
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

    // Favicon resolver for friend links
    if (p === "/api/favicon") {
      return resolveFavicon(url.searchParams.get("url") ?? "");
    }

    // Redirect missing trailing slash on page routes
    const pageRoutes = ["/rankings", "/archive", "/downloads", "/rules", "/tech", "/join"];
    if (pageRoutes.includes(p)) return Response.redirect(`${p}/${url.search}`, 301);

    const ctx = loadCtx();

    // JSON APIs (live from SQLite)
    if (p === "/api/contests") {
      return json(
        ctx.contests.map((c) => ({
          id: c.id,
          name: c.name,
          date: c.date,
          status: c.status,
          format: c.format,
          max_score: c.effectiveMax,
          penalty_per_wa: c.penalty_per_wa,
          problems: c.problems.map((pr) => ({ code: pr.code, id: pr.id, max_score: pr.max_score })),
        })),
      );
    }
    if (p === "/api/rankings") {
      return json(ctx.standings.map((m) => ({ rank: m.rank, id: m.id, slug: m.slug, org: m.org, total: m.total, played: m.played })));
    }
    if (p === "/api/resources") {
      const cat = url.searchParams.get("cat") ?? "";
      const contest = url.searchParams.get("contest") ?? "";
      const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
      const items = ctx.resources.filter((r) => {
        const c = ctx.contestById.get(r.contest_id);
        if (!c) return false;
        if (cat && r.category !== cat) return false;
        if (contest && r.contest_id !== contest) return false;
        if (q) {
          const hay = `${c.id} ${c.name} ${r.category} ${r.model_id ?? ""} ${r.label} ${r.desc} ${r.tag ?? ""}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
      return json(items);
    }

    // HTML pages
    if (p === "/") return html(renderHome(ctx));
    if (p === "/rankings/") return html(renderRankings(ctx));
    if (p === "/archive/") return html(renderArchive(ctx));
    if (p === "/downloads/") {
      return html(
        renderDownloads(ctx, {
          cat: url.searchParams.get("cat") ?? undefined,
          contest: url.searchParams.get("contest") ?? undefined,
          q: url.searchParams.get("q") ?? undefined,
        }),
      );
    }
    if (p === "/rules/") return html(renderRules(ctx));
    if (p === "/tech/") return html(renderTech(ctx));
    if (p === "/join/") return html(renderJoin(ctx));

    const modelMatch = p.match(/^\/models\/([^/]+)\/?$/);
    if (modelMatch) {
      if (!p.endsWith("/")) return Response.redirect(`${p}/`, 301);
      const out = renderModel(ctx, modelMatch[1]!);
      if (out) return html(out);
    }

    const contestMatch = p.match(/^\/contests\/([^/]+)\/?$/);
    if (contestMatch) {
      if (!p.endsWith("/")) return Response.redirect(`${p}/`, 301);
      const out = renderContest(ctx, contestMatch[1]!);
      if (out) return html(out);
    }

    return html(
      `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>404 — OIAIC</title><link rel="stylesheet" href="/style.css"><main style="padding:96px 40px"><h1>404</h1><p style="margin-top:12px"><a class="inline-link" href="/">返回首页</a></p></main>`,
      404,
    );
  },
});

console.log(`[oiaic-site] live SQLite server http://${hostname}:${port}  (db: ${DB_PATH})`);
