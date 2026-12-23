/**
 * OIAIC HTML renderer — reads 100% live from SQLite v2 (oiaic.db).
 * Supports both OI (arbitrary per-problem max_score) and ICPC (solved + penalty, attempts, first blood, teams).
 */
import { statSync } from "node:fs";
import { join } from "node:path";
import {
  type ContestFormat,
  type ContestRow,
  type ModelRow,
  type ProblemRow,
  type ProblemScoreRow,
  type ResourceCategory,
  type ResourceRow,
  type ScheduleRow,
  type Status,
  loadSnapshot,
} from "./db";

const ROOT = import.meta.dir;

const STATUS_TEXT: Record<Status, string> = { live: "进行中", final: "已完赛", upcoming: "规划中", draft: "草稿" };
const FORMAT_TEXT: Record<ContestFormat, string> = { oi: "OI", icpc: "ICPC" };
export const CATEGORIES: { id: ResourceCategory; label: string; cap: string }[] = [
  { id: "transcript", label: "Transcript", cap: "完整工具流 jsonl 回放" },
  { id: "submissions", label: "提交归档", cap: "选手源文件收割" },
  { id: "materials", label: "赛题材料", cap: "题面 + 解密数据" },
  { id: "video", label: "直播录像", cap: "VNC 画面全记录" },
];
const CAT_LABEL = Object.fromEntries(CATEGORIES.map((c) => [c.id, c.label])) as Record<ResourceCategory, string>;

const NAV = [
  ["/", "首页"],
  ["/rankings/", "排行榜"],
  ["/archive/", "比赛档案"],
  ["/rules/", "赛制规则"],
  ["/tech/", "技术架构"],
  ["/join/", "参与测评"],
] as const;

const BRAND_LOGOS: [RegExp, string][] = [
  [/claude|anthropic/i, "/avatars/claude.svg"],
  [/gemini|gemma|google/i, "/avatars/gemini.svg"],
  [/\bgpt|o[134]-|openai|chatgpt/i, "/avatars/openai.svg"],
  [/devin|swe-|cognition/i, "/avatars/devin.svg"],
  [/deepseek/i, "/avatars/deepseek.svg"],
  [/qwen|qwq|tongyi/i, "/avatars/qwen.svg"],
  [/kimi|moonshot/i, "/avatars/kimi.svg"],
  [/grok|\bxai\b/i, "/avatars/grok.svg"],
  [/glm|zhipu|chatglm/i, "/avatars/zhipu.svg"],
  [/llama|\bmeta\b/i, "/avatars/meta.svg"],
  [/mistral|mixtral|codestral/i, "/avatars/mistral.svg"],
];

const esc = (v: unknown) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const short = (name: string) => name.replace(" / ", " ");
const fmtNum = (n: number) => (Number.isInteger(n) ? String(n) : Number(n.toFixed(2)).toString());
const outOf = (score: number | null | undefined, max?: number | null) =>
  `${score !== null && score !== undefined ? fmtNum(score) : "—"}${max ? ` / ${fmtNum(max)}` : ""}`;
const list = (items: string[] = [], tag = "p") => items.map((t) => `<${tag}>${esc(t)}</${tag}>`).join("");
const byDateDesc = (a: { date: string }, b: { date: string }) => b.date.localeCompare(a.date);

function resolveAvatar(m: ModelRow): { src?: string; isLogo: boolean } {
  if (m.avatar) return { src: m.avatar, isLogo: m.avatar.endsWith(".svg") };
  for (const field of [m.id, m.org]) {
    for (const [re, src] of BRAND_LOGOS) {
      if (re.test(field)) return { src, isLogo: true };
    }
  }
  return { isLogo: false };
}

function getAssetVersion() {
  try {
    const s1 = statSync(join(ROOT, "public", "style.css")).mtimeMs;
    const s2 = statSync(join(ROOT, "public", "app.js")).mtimeMs;
    return Math.floor(Math.max(s1, s2)).toString(36);
  } catch {
    return "1";
  }
}

export interface HydratedResult {
  contestId: string;
  entryId: string;
  modelId: string | null;
  teamName: string | null;
  members: string[];
  displayName: string;
  seat: string | null;
  duration: string | null;
  toolCalls: number | null;
  // OI
  score: number;
  // ICPC
  solved: number;
  penalty: number;
  // Season standings contribution
  seasonPoints: number;
  note: string | null;
  scores: Record<string, ProblemScoreRow>;
}

export interface HydratedContest extends ContestRow {
  href: string;
  effectiveMax: number | null; // OI: explicit max_score or SUM(problems.max_score); ICPC: problems.length
  problems: ProblemRow[];
  schedules: ScheduleRow[];
  resources: ResourceRow[];
  results: HydratedResult[];
  resultsByModel: Map<string, HydratedResult>;
}

export interface HydratedModel extends ModelRow {
  href: string;
  avatarSrc?: string;
  avatarIsLogo: boolean;
  total: number;
  played: number;
  note: string;
  rank: number;
}

function formatResultSummary(c: HydratedContest, r: HydratedResult): string {
  if (c.format === "icpc") {
    return `${r.solved} 题 (${r.penalty} min)`;
  }
  return outOf(r.score, c.effectiveMax);
}

export function loadCtx() {
  const snap = loadSnapshot();
  const d = snap.config;

  const probsByContest = new Map<string, ProblemRow[]>();
  for (const p of snap.problems) {
    const arr = probsByContest.get(p.contest_id) ?? [];
    arr.push(p);
    probsByContest.set(p.contest_id, arr);
  }
  const schedByContest = new Map<string, ScheduleRow[]>();
  for (const s of snap.schedules) {
    const arr = schedByContest.get(s.contest_id) ?? [];
    arr.push(s);
    schedByContest.set(s.contest_id, arr);
  }
  const resByContest = new Map<string, ResourceRow[]>();
  for (const r of snap.resources) {
    const arr = resByContest.get(r.contest_id) ?? [];
    arr.push(r);
    resByContest.set(r.contest_id, arr);
  }

  const rawContestById = new Map(snap.contests.map((c) => [c.id, c]));
  const scoresKey = (cid: string, eid: string) => `${cid}::${eid}`;
  const scoresMap = new Map<string, Record<string, ProblemScoreRow>>();
  for (const ps of snap.problemScores) {
    const k = scoresKey(ps.contest_id, ps.entry_id);
    const rec = scoresMap.get(k) ?? {};
    rec[ps.problem_id] = ps;
    scoresMap.set(k, rec);
  }

  const resultsByContest = new Map<string, HydratedResult[]>();
  for (const r of snap.results) {
    const c = rawContestById.get(r.contest_id);
    if (!c) continue;
    const scores = scoresMap.get(scoresKey(r.contest_id, r.entry_id)) ?? {};
    const scoreRows = Object.values(scores);

    // OI score
    const summed = scoreRows.reduce((acc, s) => acc + (s.score ?? 0), 0);
    const score = r.score !== null && r.score !== undefined ? r.score : summed;

    // ICPC solved + penalty
    const acRows = scoreRows.filter((s) => (s.verdict ?? "").toUpperCase() === "AC");
    const autoSolved = acRows.length;
    const autoPenalty = acRows.reduce((acc, s) => acc + (s.ac_time_min ?? 0) + (s.wrong_tries ?? 0) * (c.penalty_per_wa ?? 20), 0);
    const solved = r.solved !== null && r.solved !== undefined ? r.solved : autoSolved;
    const penalty = r.penalty !== null && r.penalty !== undefined ? r.penalty : autoPenalty;

    const seasonPoints =
      r.season_points !== null && r.season_points !== undefined
        ? r.season_points
        : c.format === "icpc"
          ? solved * 100
          : score;

    const members = r.members
      ? r.members
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean)
      : r.model_id
        ? [r.model_id]
        : [];

    const hr: HydratedResult = {
      contestId: r.contest_id,
      entryId: r.entry_id,
      modelId: r.model_id,
      teamName: r.team_name,
      members,
      displayName: r.team_name ?? r.model_id ?? r.entry_id,
      seat: r.seat,
      duration: r.duration,
      toolCalls: r.tool_calls,
      score,
      solved,
      penalty,
      seasonPoints,
      note: r.note,
      scores,
    };
    const arr = resultsByContest.get(r.contest_id) ?? [];
    arr.push(hr);
    resultsByContest.set(r.contest_id, arr);
  }

  const contests: HydratedContest[] = snap.contests.map((c) => {
    const problems = probsByContest.get(c.id) ?? [];
    const results = (resultsByContest.get(c.id) ?? []).sort((a, b) =>
      c.format === "icpc"
        ? b.solved - a.solved || a.penalty - b.penalty || a.displayName.localeCompare(b.displayName)
        : b.score - a.score || a.displayName.localeCompare(b.displayName),
    );
    const sumProbMax = problems.reduce((acc, p) => acc + (p.max_score ?? 0), 0);
    const effectiveMax =
      c.format === "icpc"
        ? problems.length || null
        : c.max_score !== null && c.max_score !== undefined
          ? c.max_score
          : sumProbMax > 0
            ? sumProbMax
            : null;

    const resultsByModel = new Map<string, HydratedResult>();
    for (const r of results) {
      if (r.modelId) resultsByModel.set(r.modelId, r);
      for (const mid of r.members) {
        if (!resultsByModel.has(mid)) resultsByModel.set(mid, r);
      }
    }

    return {
      ...c,
      href: `/contests/${c.id}/`,
      effectiveMax,
      problems,
      schedules: schedByContest.get(c.id) ?? [],
      resources: resByContest.get(c.id) ?? [],
      results,
      resultsByModel,
    };
  });
  const contestById = new Map(contests.map((c) => [c.id, c]));

  const played = contests.filter((c) => c.status === "final" || c.status === "live").sort(byDateDesc);
  const live = contests.find((c) => c.status === "live");
  const latest = played[0];

  const standings: HydratedModel[] = snap.models
    .map((m) => {
      const av = resolveAvatar(m);
      const entries = played
        .filter((c) => c.counted !== 0 && c.resultsByModel.has(m.id))
        .map((c) => ({ contest: c, res: c.resultsByModel.get(m.id)! }));
      const total = entries.reduce((s, e) => s + e.res.seasonPoints, 0);
      const note = entries.length
        ? entries.map((e) => `${short(e.contest.name)} ${formatResultSummary(e.contest, e.res)}`).join("  ·  ")
        : "尚未参赛";
      return {
        ...m,
        href: `/models/${m.slug}/`,
        avatarSrc: av.src,
        avatarIsLogo: av.isLogo,
        total,
        played: entries.length,
        note,
        rank: 0,
      };
    })
    .sort((a, b) => b.played - a.played || b.total - a.total || a.id.localeCompare(b.id))
    .map((m, i) => ({ ...m, rank: i + 1 }));

  const modelById = new Map(standings.map((m) => [m.id, m]));
  const modelBySlug = new Map(standings.map((m) => [m.slug, m]));
  const activeModels = standings.filter((m) => played.some((c) => c.resultsByModel.has(m.id)));

  const tokens: Record<string, string | number> = {
    playedCount: played.length,
    contestCount: contests.length,
    problemCount: contests.reduce((n, c) => n + c.problems.length, 0),
    latestName: latest ? short(latest.name) : "暂无",
    playedNames: played.map((c) => short(c.name).replace("2026 ", "")).join(" / "),
    activeModelCount: activeModels.length,
    activeModelNames: activeModels.map((m) => m.id).join(" / "),
    modelCount: standings.length,
  };

  return {
    d,
    contests,
    contestById,
    played,
    live,
    latest,
    standings,
    modelById,
    modelBySlug,
    activeModels,
    resources: snap.resources,
    tokens,
    assetV: getAssetVersion(),
  };
}
export type Ctx = ReturnType<typeof loadCtx>;

const fill = (ctx: Ctx, v: unknown) => String(v ?? "").replace(/\{(\w+)\}/g, (m, k) => String(ctx.tokens[k] ?? m));

function makeEnter() {
  let i = 0;
  return () => `enter" style="--i:${Math.min(i++, 10)}`;
}

function layout(ctx: Ctx, path: string, title: string, body: string, footer?: string) {
  const s = ctx.d.site;
  const nav = NAV.map(([href, label]) => `<a href="${href}"${href === path ? ' aria-current="page"' : ""}>${label}</a>`).join("");
  const rawLinks: { label: string; url: string; logo?: string }[] = Array.isArray(s.links) ? s.links : [];
  const linkItems = [
    ...(s.github ? [{ label: String(s.github).replace(/^https?:\/\//, ""), url: String(s.github) }] : []),
    ...rawLinks,
  ];
  const friendLinkHtml = (l: { label: string; url: string; logo?: string }) => {
    const src = l.logo || (l.url ? `/api/favicon?url=${encodeURIComponent(l.url)}` : "");
    const ico = src ? `<img class="friend-ico" src="${esc(src)}" alt="" loading="lazy" onerror="this.style.display='none'" />` : "";
    return `<a class="friend-chip" href="${esc(l.url)}" target="_blank" rel="noopener">${ico}<span>${esc(l.label)}</span></a>`;
  };
  const friendsBar = linkItems.length
    ? `<div class="footer-friends"><span class="friends-lbl">友情链接</span><div class="footer-links">${linkItems.map(friendLinkHtml).join("")}</div></div>`
    : "";
  const foot =
    footer
      ? `<div class="footer-top">${footer}</div>${friendsBar}`
      : `<div class="footer-top"><div>${esc(s.name)} / ${esc(s.full)}<small>${esc(s.license)}</small></div></div>${friendsBar}`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${esc(title)}</title>
<meta name="description" content="${esc(s.full)} — ${esc(s.zh)}" />
<meta name="theme-color" content="#e8eef5" />
<link rel="icon" href="/favicon.svg" type="image/svg+xml" />
<link rel="preconnect" href="https://s1.hdslb.com" crossorigin />
<link rel="stylesheet" href="https://s1.hdslb.com/bfs/static/jinkela/long/font/regular.css" />
<link rel="stylesheet" href="https://s1.hdslb.com/bfs/static/jinkela/long/font/medium.css" />
<link rel="stylesheet" href="/style.css?v=${ctx.assetV}" />
</head>
<body>
<header class="nav"><div class="nav-inner">
<a class="brand" href="/"><img src="/favicon.svg" alt="" />${esc(s.name)}</a>
<button class="nav-toggle" aria-label="菜单">☰</button>
<nav class="nav-links">${nav}</nav>
</div></header>
<main>
${body}
</main>
<footer class="footer"><div class="footer-inner">${foot}</div></footer>
<script src="/app.js?v=${ctx.assetV}" defer></script>
</body>
</html>`;
}

const pageHead = (en: () => string, title: string, sub: string) =>
  `<section class="page-head"><h1 class="${en()}">${esc(title)}</h1><p class="${en()}">${esc(sub)}</p></section>`;

function problemScoreGrid(en: () => string, c: HydratedContest, res: HydratedResult) {
  const probs = c.problems;
  const isIcpc = c.format === "icpc";

  const cards = probs
    .map((p) => {
      const ps = res.scores[p.id];
      const fname = p.url
        ? `<a class="inline-link" href="${esc(p.url)}" target="_blank" rel="noopener">${esc(p.label ?? p.id)}</a>`
        : esc(p.label ?? p.id);

      if (isIcpc) {
        const verdict = (ps?.verdict ?? "").toUpperCase();
        const isAc = verdict === "AC";
        const tries = ps?.wrong_tries ?? 0;
        const fb = ps?.first_blood === 1;
        const cls = fb ? "icpc-fb" : isAc ? "icpc-ac" : verdict ? "icpc-wa" : "icpc-none";
        const mark = isAc ? `+${tries > 0 ? tries : ""}` : verdict ? `-${tries || 1}` : "—";
        const sub = isAc
          ? `${ps?.ac_time_min ?? 0} min${fb ? " · 首杀" : ""}${ps?.detail ? ` · ${ps.detail}` : ""}`
          : verdict
            ? `${verdict}${ps?.detail ? ` · ${ps.detail}` : ""}`
            : "未提交";
        return `<div class="score ${cls} ${en()}"><div class="t">${esc(p.code)}${p.tl ? ` · TL ${esc(p.tl)}` : ""}${p.ml ? ` · ${esc(p.ml)}` : ""}</div>
  <div class="f">${fname}</div><div class="v mono">${esc(mark)}</div>
  <div class="d">${esc(sub)}</div></div>`;
      }

      const val = ps?.score;
      const maxS = p.max_score;
      const pct = maxS && val !== null && val !== undefined ? Math.min(100, Math.max(0, (val / maxS) * 100)) : 0;
      return `<div class="score ${en()}"><div class="t">${esc(p.code)}${p.tl ? ` · TL ${esc(p.tl)}` : ""}${p.ml ? ` · ${esc(p.ml)}` : ""}</div>
  <div class="f">${fname}</div><div class="v">${val !== null && val !== undefined ? fmtNum(val) : "—"}<small>${maxS ? ` / ${fmtNum(maxS)}` : ""}</small></div>
  <div class="bar"><i style="width:${pct}%"></i></div><div class="d">${esc(ps?.detail ?? "")}</div></div>`;
    })
    .join("");

  const cols = Math.min(4, Math.max(2, probs.length));
  return `<div class="score-grid cols-${cols}">${cards}</div>`;
}

// ---------------------------------------------------------------- Home
export function renderHome(ctx: Ctx) {
  const en = makeEnter();
  const { d, live, latest, played, contests } = ctx;
  const s = d.site;

  const featured = live ?? latest;
  const topRes = featured?.results[0];
  const makeFeaturedTile = () => {
    if (!featured) return "";
    const bigScore = featured.format === "icpc"
      ? `${topRes?.solved ?? "—"}<small> 题 · ${topRes?.penalty ?? 0} min</small>`
      : `${topRes ? fmtNum(topRes.score) : "—"}<small>${featured.effectiveMax ? ` / ${fmtNum(featured.effectiveMax)}` : ""}</small>`;
    return `<a href="${featured.href}" class="tile tile-live reveal w4 h2 c-cyan ${en()}">
  <span class="cap">${live ? "Live" : "Latest"}</span>
  <div><div class="meta">${esc(short(featured.name))}${topRes ? ` / ${esc(topRes.seat ? `${topRes.seat} / ` : "")}${esc(topRes.displayName)}` : ""}</div>
  <div class="clock">${bigScore}</div>
  <div class="status ${live ? "" : "final"}">${live ? "LIVE" : "FINAL"}</div></div>
  <span class="label">直播观赛</span></a>`;
  };

  const upcoming = contests.find((c) => c.status === "upcoming");
  const recent = played
    .slice(0, 2)
    .map((c) => {
      const r = c.results[0];
      return `<p>${esc(short(c.name))}${r ? ` / ${esc(r.displayName)} ${formatResultSummary(c, r)}` : ""} ${STATUS_TEXT[c.status]}</p>`;
    })
    .join("");

  const makeLiveTiles = () =>
    (d.home?.liveTiles ?? [])
      .map((t: any, i: number) => {
        const faces = t.faces ?? [];
        const loop = faces.length > 1 ? [...faces, faces[0]] : faces;
        return `<a href="${esc(t.link)}" class="tile live reveal w2 h1 c-${esc(t.color)}${i === 0 ? " row-start" : ""} ${en()}"><div class="faces">
    ${loop.map((f: any, fi: number) => `<div class="face${fi % 2 === 1 ? " alt" : ""}"><span class="cap plain">${esc(fill(ctx, f.cap))}</span><span class="num">${esc(fill(ctx, f.num))}</span><span class="foot">${esc(fill(ctx, f.foot))}</span></div>`).join("")}
  </div></a>`;
      })
      .join("");

  const small = (href: string, color: string, label: string) =>
    `<a href="${href}" class="tile reveal center w1 h1 c-${color} ${en()}"><span></span><span class="label sm">${label}</span></a>`;

  const body = `
<section class="hero">
  <h1 class="${en()}">${esc(s.name)}</h1>
  <p class="en ${en()}">${esc(s.full)}</p>
  <p class="zh ${en()}">${esc(s.zh)}</p>
</section>
<section class="tile-wall">
  ${makeFeaturedTile()}
  <a href="/rankings/" class="tile reveal w2 h2 c-blue ${en()}"><span class="cap">Rankings</span><span class="label">排行榜</span></a>
  <a href="/archive/" class="tile reveal w2 h2 c-green ${en()}"><span class="cap">Contests</span><span class="label">近期比赛</span></a>
  <a href="${esc(d.home?.joinLink ?? "/rules/")}" class="tile reveal center w2 h2 c-amber ${en()}"><span class="cap">Join</span><span class="label">参与测评</span></a>

  <a href="/rules/" class="tile reveal w2 h1 c-purple ${en()}"><span class="cap">Rules</span><span class="label">赛制规则</span></a>
  ${small("/tech/", "red", "技术")}
  ${small("/archive/", "steel", "档案")}
  ${small("/downloads/", "teal", "回放")}
  <a href="/archive/" class="tile tile-text reveal w3 h1 c-steel ${en()}"><span class="cap plain">最近赛果</span>${recent}${upcoming ? `<p class="more">${esc(short(upcoming.name))} ${STATUS_TEXT[upcoming.status]} →</p>` : ""}</a>

  ${makeLiveTiles()}
  <a href="/tech/" class="tile tile-text reveal w4 h1 c-steel ${en()}"><span class="cap plain">Harness 架构</span>${list(d.home?.harness)}</a>
</section>`;
  return layout(ctx, "/", `${s.name} — ${s.full}`, body);
}

// ---------------------------------------------------------------- Rankings
export function renderRankings(ctx: Ctx) {
  const en = makeEnter();
  const { d, standings } = ctx;

  const rows = standings
    .map(
      (m, i) => `<a href="${m.href}" class="rank-row${i === 0 && m.played ? " first" : ""} ${en()}">
  <div class="rank-badge">${m.rank}</div>
  <div class="rank-body"><div><div class="model">${m.avatarSrc ? `<img class="model-ico" src="${esc(m.avatarSrc)}" alt="" />` : ""}${esc(m.id)}</div><div class="org">${esc(m.org)} ${esc(m.joined)}</div></div>
  <div class="pts">${m.played ? fmtNum(m.total) : "—"}<small>pts</small><span class="go" aria-hidden="true">→</span></div></div>
</a>`,
    )
    .join("");

  const seasonNote = d.site.seasonNote ? `<div class="s">${esc(d.site.seasonNote)}</div>` : "";

  const body = `${pageHead(en, "排行榜", "rankings / 历届参赛选手积分总榜 · 点击选手查看逐场成绩")}
${rows}
<div class="card season spaced-top ${en()}"><div class="k">${esc(d.site.seasonYear)} 赛季</div><h3>${esc(d.site.season)}</h3>${seasonNote}</div>
<div class="legend ${en()}"><span>图例</span><span><i class="sw-done"></i>已完赛得分</span><span><i class="sw-none"></i>尚未参赛</span><span>各场计分规则详见对应比赛页</span></div>`;
  return layout(ctx, "/rankings/", `排行榜 — ${d.site.name}`, body);
}

// ---------------------------------------------------------------- Model Detail
export function renderModel(ctx: Ctx, slug: string): string | null {
  const m = ctx.modelBySlug.get(slug);
  if (!m) return null;
  const en = makeEnter();
  const { d, contests, standings } = ctx;

  const playedList = contests
    .filter((c) => (c.status === "final" || c.status === "live") && c.resultsByModel.has(m.id))
    .sort(byDateDesc)
    .map((c) => ({ contest: c, res: c.resultsByModel.get(m.id)! }));

  const otherContests = contests.filter((c) => !c.resultsByModel.has(m.id));
  const ratios = playedList
    .filter((x) => x.contest.effectiveMax)
    .map((x) => ((x.contest.format === "icpc" ? x.res.solved : x.res.score) / x.contest.effectiveMax!) * 100);
  const bestPct = ratios.length ? `${Math.round(Math.max(...ratios))}%` : "—";
  const bestContest = playedList.length
    ? [...playedList].sort((a, b) => {
        const ra = a.contest.effectiveMax ? (a.contest.format === "icpc" ? a.res.solved : a.res.score) / a.contest.effectiveMax : 0;
        const rb = b.contest.effectiveMax ? (b.contest.format === "icpc" ? b.res.solved : b.res.score) / b.contest.effectiveMax : 0;
        return rb - ra;
      })[0]
    : undefined;

  const avatarEl = m.avatarSrc
    ? `<img class="model-avatar${m.avatarIsLogo ? " logo" : ""} ${en()}" src="${esc(m.avatarSrc)}" alt="${esc(m.id)}" />`
    : `<div class="rank-badge${m.rank === 1 && m.played ? " first" : ""} ${en()}">${m.rank}</div>`;

  const body = `<div class="crumb ${en()}"><a href="/rankings/">← 返回排行榜</a></div>
<section class="page-head model-head">
  <div class="mh-row">
    ${avatarEl}
    <div>
      <h1 class="mono ${en()}">${esc(m.id)}</h1>
      <p class="${en()}">${esc(m.org)}  ${esc(m.joined)}  ${m.played ? `已完赛 ${m.played} 场` : "尚未参赛"}</p>
    </div>
  </div>
</section>
<div class="kpi-grid">
  <div class="tile c-cyan ${en()}"><span class="cap plain">赛季总分</span><span class="kpi-num">${m.played ? fmtNum(m.total) : "—"}<small>pts</small></span><span class="kpi-sub">${m.played ? `计入 ${m.played} 场` : "尚未参赛"}</span></div>
  <div class="tile c-blue ${en()}"><span class="cap plain">总榜排名</span><span class="kpi-num">${m.played ? `#${m.rank}` : "—"}<small>/ ${standings.length}</small></span><span class="kpi-sub">${esc(d.site.seasonYear)} ${esc(d.site.season)}</span></div>
  <div class="tile c-green ${en()}"><span class="cap plain">已完赛</span><span class="kpi-num">${playedList.length}<small>/ ${contests.length}</small></span><span class="kpi-sub">${playedList.length ? `最近 ${esc(playedList[0]!.contest.date)}` : "等待首场开赛"}</span></div>
  <div class="tile c-steel ${en()}"><span class="cap plain">最高得分率</span><span class="kpi-num">${bestPct}</span><span class="kpi-sub">${bestContest ? esc(short(bestContest.contest.name)) : "暂无记录"}</span></div>
</div>
<h2 class="section-title ${en()}">逐场成绩明细</h2>
${
  playedList.length
    ? playedList
        .map(({ contest: c, res }) => {
          const isIcpc = c.format === "icpc";
          const pct = c.effectiveMax
            ? Math.min(100, Math.max(0, ((isIcpc ? res.solved : res.score) / c.effectiveMax) * 100))
            : 0;
          const metaBits = [
            c.date,
            FORMAT_TEXT[c.format],
            STATUS_TEXT[c.status],
            res.teamName ? `队伍 ${res.teamName}` : "",
            res.seat ? `席位 ${res.seat}` : "",
            res.duration ? `耗时 ${res.duration}` : "",
            res.toolCalls !== null ? `${res.toolCalls} 次工具调用` : "",
            c.counted === 0 ? "不计总榜" : "",
          ].filter(Boolean);
          const hasBreakdown = c.problems.length > 0 && Object.keys(res.scores).length > 0;
          const scoreHtml = isIcpc
            ? `${res.solved}<small> / ${c.effectiveMax ?? "?"} 题 · ${res.penalty} min</small>`
            : `${fmtNum(res.score)}<small>${c.effectiveMax ? ` / ${fmtNum(c.effectiveMax)}` : ""}</small>`;
          return `<section id="${esc(c.id)}" class="contest-block ${en()}">
  <div class="cb-head">
    <div>
      <div class="cb-title"><a href="${c.href}">${esc(c.name)}</a><span class="cid mono">${esc(c.id)}</span></div>
      <div class="cb-meta">${esc(metaBits.join("  "))}</div>
    </div>
    <div class="cb-score">
      <div class="cb-num">${scoreHtml}</div>
      <div class="cb-bar"><i style="width:${pct}%"></i></div>
    </div>
  </div>
  ${hasBreakdown ? problemScoreGrid(en, c, res) : ""}
</section>`;
        })
        .join("")
    : `<div class="panel empty-note ${en()}">该模型已完成赛季注册，尚未参加任何场次；开赛后这里将展示每场比赛与每道题的详细得分。</div>`
}
${
  otherContests.length
    ? `<h2 class="section-title ${en()}">未参赛 / 规划中场次</h2>
<div class="other-list">${otherContests
        .map(
          (c) => `<a href="${c.href}" class="other-row ${en()}">
  <div><span class="other-name">${esc(c.name)}</span><span class="cid mono">${esc(c.id)}</span><span class="other-date">${esc(c.date)}</span></div>
  <div class="other-probs">${c.problems.length ? esc(c.problems.map((p) => p.label ?? p.id).join(" / ")) : "—"}</div>
  <div class="other-status">${c.status === "final" || c.status === "live" ? "未参赛" : STATUS_TEXT[c.status]}</div>
</a>`,
        )
        .join("")}</div>`
    : ""
}
<h2 class="section-title ${en()}">所有参赛模型</h2>
<div class="model-switch">${standings
    .map(
      (x) => `<a href="${x.href}" class="switch-pill${x.id === m.id ? " current" : ""} ${en()}">${x.avatarSrc ? `<img class="pill-ico" src="${esc(x.avatarSrc)}" alt="" />` : ""}<span class="mono">${esc(x.id)}</span><small>${x.played ? `${fmtNum(x.total)} pts` : "—"}</small></a>`,
    )
    .join("")}</div>`;
  return layout(ctx, "/rankings/", `${m.id} — 选手成绩 — ${d.site.name}`, body);
}

// ---------------------------------------------------------------- Contest Detail
export function renderContest(ctx: Ctx, id: string): string | null {
  const c = ctx.contestById.get(id);
  if (!c) return null;
  const en = makeEnter();
  const { d, modelById } = ctx;
  const isUpcoming = c.status === "upcoming";
  const isIcpc = c.format === "icpc";
  const topRes = c.results[0];
  const probCount = c.problems.length;

  const pillClass = c.status === "live" ? "live" : isUpcoming ? "upcoming" : "final";
  const pillText = c.status === "live" ? "● LIVE" : isUpcoming ? "UPCOMING" : "FINAL";
  const subtitle = isUpcoming ? esc(c.date) : `${esc(c.date)}${c.desc ? `  ${esc(c.desc)}` : ""}`;

  const kpiTop = isIcpc
    ? `${topRes?.solved ?? "—"}<small>${probCount ? `/ ${probCount} 题` : ""}</small>`
    : `${topRes ? fmtNum(topRes.score) : "—"}<small>${c.effectiveMax ? `/ ${fmtNum(c.effectiveMax)}` : ""}</small>`;

  const makeResultsSection = () =>
    c.results.length
      ? c.results
          .map((r, i) => {
            const m = r.modelId ? modelById.get(r.modelId) : undefined;
            const pct = c.effectiveMax
              ? Math.min(100, Math.max(0, ((isIcpc ? r.solved : r.score) / c.effectiveMax) * 100))
              : 0;
            const metaBits = [
              r.teamName && r.members.length ? `成员 ${r.members.join(" / ")}` : "",
              r.seat ? `席位 ${r.seat}` : "",
              r.duration ? `耗时 ${r.duration}` : "",
              r.toolCalls !== null ? `${r.toolCalls} 次工具调用` : "",
            ].filter(Boolean);
            const hasBreakdown = probCount > 0 && Object.keys(r.scores).length > 0;
            const nameHtml = m
              ? `<a href="${m.href}">${m.avatarSrc ? `<img class="model-ico" src="${esc(m.avatarSrc)}" alt="" />` : ""}<span class="mono">${esc(r.displayName)}</span></a>`
              : `<span class="mono">${esc(r.displayName)}</span>`;
            const scoreHtml = isIcpc
              ? `${r.solved}<small> / ${probCount || "?"} 题 · ${r.penalty} min</small>`
              : `${fmtNum(r.score)}<small>${c.effectiveMax ? ` / ${fmtNum(c.effectiveMax)}` : ""}</small>`;
            return `<section class="contest-block ${en()}">
  <div class="cb-head">
    <div class="cb-model">
      <div class="cb-title cb-model-name"><span class="cb-rank">#${i + 1}</span>${nameHtml}</div>
      ${metaBits.length ? `<div class="cb-meta">${esc(metaBits.join("  "))}</div>` : ""}
    </div>
    <div class="cb-score">
      <div class="cb-num">${scoreHtml}</div>
      <div class="cb-bar"><i style="width:${pct}%"></i></div>
    </div>
  </div>
  ${hasBreakdown ? problemScoreGrid(en, c, r) : ""}
</section>`;
          })
          .join("")
      : `<div class="panel empty-note ${en()}">比赛进行中或尚未公布成绩，赛后这里将展示各参赛选手的逐题得分。</div>`;

  const makeProblemsSection = () =>
    probCount
      ? `<h2 class="section-title ${en()}">赛题信息</h2>
<div class="prob-grid">${c.problems
          .map((p) => {
            const inner = `<div class="prob-top"><div class="prob-k">${esc(p.code)}${p.type ? `  ${esc(p.type)}` : ""}</div>${p.url ? `<span class="prob-go" aria-hidden="true">↗</span>` : ""}</div>
  <div class="prob-name mono">${esc(p.label ?? p.id)}</div>
  <div class="prob-spec">${[p.tl ? `TL ${p.tl}` : "", p.ml ?? "", !isIcpc && p.max_score ? `满分 ${fmtNum(p.max_score)}` : ""].filter(Boolean).map(esc).join("  ") || "—"}</div>`;
            return p.url
              ? `<a class="card prob-card link reveal ${en()}" href="${esc(p.url)}" target="_blank" rel="noopener">${inner}</a>`
              : `<div class="card prob-card ${en()}">${inner}</div>`;
          })
          .join("")}</div>`
      : "";

  const scoringLines = (c.scoring ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const makeScoringSection = () =>
    scoringLines.length
      ? `<div class="panel list spaced-top-sm ${en()}"><div class="panel-title lg">本场计分规则</div>${list(scoringLines)}</div>`
      : "";

  const sched = c.schedules.length ? c.schedules : (d.rules?.flow ?? []);
  const resList = c.resources.length
    ? c.resources
    : [
        { category: "video" as ResourceCategory, label: "直播录像回放", desc: "VNC 全程录制画面", url: null, tag: "待上传" },
        { category: "transcript" as ResourceCategory, label: "Transcript 审计流", desc: "完整工具调用 jsonl 回放", url: null, tag: "待上传" },
        { category: "materials" as ResourceCategory, label: "题面与评测数据", desc: "官方题面 PDF 与数据包", url: null, tag: "待上传" },
      ];

  const makeSchedAndRes = () => `<div class="grid-2${isUpcoming ? " spaced-top-sm" : " spaced-top"}">
  <div class="panel alt flow ${en()}">
    <div class="panel-title lg">赛程规划</div>
    ${sched.map((f: any) => `<p><span class="mono">${esc(f.t)}</span><span>${esc(f.text)}</span></p>`).join("")}
  </div>
  <div class="panel ${en()}">
    <div class="panel-head-row"><div class="panel-title lg">${isUpcoming ? "筹备与材料" : "回放与数据下载"}</div><a class="inline-link small-link" href="/downloads/?contest=${esc(c.id)}">下载中心 →</a></div>
    <div class="res-list">${resList
      .map((r) => {
        const inner = `<div><div class="res-label"><span class="res-cat">${esc(CAT_LABEL[r.category] ?? r.category)}</span>${esc(r.label)}</div>${r.desc ? `<div class="res-desc">${esc(r.desc)}</div>` : ""}</div>
  <span class="res-tag${r.url ? " live" : ""}">${esc(r.tag ?? (r.url ? "下载 ↗" : "待上传"))}</span>`;
        return r.url
          ? `<a class="res-row active ${en()}" href="${esc(r.url)}" target="_blank" rel="noopener">${inner}</a>`
          : `<div class="res-row ${en()}">${inner}</div>`;
      })
      .join("")}</div>
  </div>
</div>`;

  const body = `<div class="crumb ${en()}"><a href="/archive/">← 返回比赛档案</a></div>
<section class="page-head contest-head">
  <div class="ch-top">
    <h1 class="${en()}">${esc(c.name)}</h1>
    <span class="cid lg mono ${en()}">${esc(c.id)}</span>
    <span class="cid lg mono ${en()}">${FORMAT_TEXT[c.format]}</span>
    <span class="ch-pill ${pillClass} ${en()}">${pillText}</span>
  </div>
  <p class="${en()}">${subtitle}</p>
</section>
<div class="kpi-grid">
  <div class="tile c-cyan ${en()}"><span class="cap plain">比赛状态</span><span class="kpi-num">${esc(STATUS_TEXT[c.status])}</span><span class="kpi-sub">${esc(c.date)}</span></div>
  <div class="tile c-blue ${en()}"><span class="cap plain">参赛席位</span><span class="kpi-num">${c.results.length}<small>seat${c.results.length === 1 ? "" : "s"}</small></span><span class="kpi-sub">${c.results.length ? esc(c.results.map((r) => r.displayName).join(" / ")) : "等待开赛"}</span></div>
  <div class="tile c-green ${en()}"><span class="cap plain">赛题规模</span><span class="kpi-num">${probCount}<small>题</small></span><span class="kpi-sub">${isIcpc ? `ICPC · 罚时 ${c.penalty_per_wa}m` : c.effectiveMax ? `总分 ${fmtNum(c.effectiveMax)}` : "OI 赛制"}</span></div>
  <div class="tile c-amber ${en()}"><span class="cap plain">${isIcpc ? "最高过题" : "当前最高分"}</span><span class="kpi-num">${kpiTop}</span><span class="kpi-sub">${topRes ? esc(topRes.displayName) : "暂无成绩"}</span></div>
</div>
${isUpcoming ? `${makeSchedAndRes()}${makeScoringSection()}${makeProblemsSection()}` : `<h2 class="section-title ${en()}">参赛成绩</h2>\n${makeResultsSection()}\n${makeProblemsSection()}\n${makeScoringSection()}\n${makeSchedAndRes()}`}
<h2 class="section-title ${en()}">全部赛事</h2>
<div class="model-switch">${ctx.contests
    .map(
      (x) => `<a href="${x.href}" class="switch-pill${x.id === c.id ? " current" : ""} ${en()}"><span>${esc(x.name)}</span><small class="mono">${esc(x.id)}</small></a>`,
    )
    .join("")}</div>`;
  return layout(ctx, "/archive/", `${c.name} (${c.id}) — 比赛详情 — ${d.site.name}`, body);
}

// ---------------------------------------------------------------- Archive
export function renderArchive(ctx: Ctx) {
  const en = makeEnter();
  const { d, contests, modelById } = ctx;
  const badge = (c: HydratedContest) => {
    if (c.status === "live") return `<span class="badge done">● LIVE</span>`;
    if (c.status === "final" && c.results[0]) return `<span class="badge final">${formatResultSummary(c, c.results[0])}</span>`;
    return `<span class="badge wait">${STATUS_TEXT[c.status]}</span>`;
  };
  const seatLinks = (c: HydratedContest) => {
    if (!c.results.length) return "—";
    const links = c.results
      .map((r) => {
        const m = r.modelId ? modelById.get(r.modelId) : undefined;
        return m ? `<a class="inline-link" href="${m.href}">${esc(r.displayName)}</a>` : esc(r.displayName);
      })
      .join(" / ");
    return `${c.results.length} seat${c.results.length > 1 ? "s" : ""} / ${links}`;
  };
  const cards = contests
    .map(
      (c) => `<article id="${esc(c.id)}" class="card contest clickable ${en()}">${badge(c)}
  <h3><a class="card-cover" href="${c.href}">${esc(c.name)}</a></h3>
  <div class="date"><span class="cid mono">${esc(c.id)}</span><span class="cid mono">${FORMAT_TEXT[c.format]}</span><span>${esc(c.date)}${c.status === "final" || c.status === "live" ? ` / ${STATUS_TEXT[c.status]}` : ""}</span></div>
  <div class="probs">${c.problems.length ? esc(c.problems.map((p) => p.label ?? p.id).join(" / ")) : "—"}</div>
  <div class="seat">${seatLinks(c)}</div>
  <div class="desc-row"><span class="card-go" aria-hidden="true">${c.status === "upcoming" ? "查看规划 →" : "查看详情 →"}</span></div>
</article>`,
    )
    .join("");

  const catCounts = new Map<string, number>();
  for (const r of ctx.resources) catCounts.set(r.category, (catCounts.get(r.category) ?? 0) + 1);

  const replayTiles = CATEGORIES.map(
    (cat) => `<a href="/downloads/?cat=${cat.id}" class="tile reveal ${en()}">
  <span class="cap">${esc(cat.cap)}</span>
  <span class="replay-foot"><span class="label">${esc(cat.label)}</span><small class="mono">${catCounts.get(cat.id) ?? 0}</small></span>
</a>`,
  ).join("");

  const body = `${pageHead(en, "比赛档案", "archive / 历届赛题 / 成绩 / transcript 回放")}
<div class="grid-2">${cards}</div>
<h2 id="replay" class="section-title ${en()}">回放与材料</h2>
<div class="replay">
  ${replayTiles}
  <div class="license ${en()}">${list(d.replayLicense, "div")}</div>
</div>`;
  return layout(ctx, "/archive/", `比赛档案 — ${d.site.name}`, body);
}

// ---------------------------------------------------------------- Downloads Center
export function renderDownloads(ctx: Ctx, params: { cat?: string; contest?: string; q?: string }) {
  const en = makeEnter();
  const activeCat = CATEGORIES.some((c) => c.id === params.cat) ? params.cat! : "";
  const activeContest = ctx.contestById.has(params.contest ?? "") ? params.contest! : "";
  const query = (params.q ?? "").trim();

  const catTabs = [
    `<button type="button" class="filter-pill${activeCat === "" ? " current" : ""}" data-cat="">全部类型<small>${ctx.resources.length}</small></button>`,
    ...CATEGORIES.map((c) => {
      const n = ctx.resources.filter((r) => r.category === c.id).length;
      return `<button type="button" class="filter-pill${activeCat === c.id ? " current" : ""}" data-cat="${c.id}">${esc(c.label)}<small>${n}</small></button>`;
    }),
  ].join("");

  const contestTabs = [
    `<button type="button" class="filter-pill${activeContest === "" ? " current" : ""}" data-contest="">全部比赛</button>`,
    ...ctx.contests.map(
      (c) => `<button type="button" class="filter-pill${activeContest === c.id ? " current" : ""}" data-contest="${esc(c.id)}"><span class="mono">${esc(c.id)}</span><small>${esc(short(c.name))}</small></button>`,
    ),
  ].join("");

  const groups = ctx.contests
    .filter((c) => c.resources.length > 0)
    .map((c) => {
      const rows = c.resources
        .map((r) => {
          const searchHay = `${c.id} ${c.name} ${r.category} ${CAT_LABEL[r.category] ?? ""} ${r.model_id ?? ""} ${r.label} ${r.desc} ${r.tag ?? ""}`.toLowerCase();
          const hidden =
            (activeCat && r.category !== activeCat) ||
            (activeContest && c.id !== activeContest) ||
            (query && !searchHay.includes(query.toLowerCase()));
          const inner = `<div>
  <div class="res-label"><span class="res-cat">${esc(CAT_LABEL[r.category] ?? r.category)}</span>${esc(r.label)}${r.model_id ? `<span class="cid mono">${esc(r.model_id)}</span>` : ""}</div>
  ${r.desc ? `<div class="res-desc">${esc(r.desc)}</div>` : ""}
</div>
<span class="res-tag${r.url ? " live" : ""}">${esc(r.tag ?? (r.url ? "下载 ↗" : "待上传"))}</span>`;
          const attrs = `data-cat="${esc(r.category)}" data-contest="${esc(c.id)}" data-hay="${esc(searchHay)}"${hidden ? " hidden" : ""}`;
          return r.url
            ? `<a class="res-row active dl-item" ${attrs} href="${esc(r.url)}" target="_blank" rel="noopener">${inner}</a>`
            : `<div class="res-row dl-item" ${attrs}>${inner}</div>`;
        })
        .join("");

      const groupHidden = activeContest && c.id !== activeContest;
      return `<section class="contest-block dl-group ${en()}" data-contest="${esc(c.id)}"${groupHidden ? " hidden" : ""}>
  <div class="cb-head dl-head">
    <div>
      <div class="cb-title"><a href="${c.href}">${esc(c.name)}</a><span class="cid mono">${esc(c.id)}</span></div>
      <div class="cb-meta">${esc(c.date)}  ${esc(STATUS_TEXT[c.status])}</div>
    </div>
    <a class="inline-link small-link" href="${c.href}">比赛详情 →</a>
  </div>
  <div class="res-list">${rows}</div>
</section>`;
    })
    .join("");

  const body = `<div class="crumb ${en()}"><a href="/archive/">← 返回比赛档案</a></div>
${pageHead(en, "回放与材料下载", "downloads / 按比赛 contestId 或类型筛选与搜索下载链接")}
<section class="dl-controls panel ${en()}" data-dl-root>
  <div class="dl-search-row">
    <input type="search" id="dl-search" class="dl-input" value="${esc(query)}" placeholder="搜索 contestId（如 noi2026-d1）、比赛名、模型、文件名..." autocomplete="off" />
    <span class="dl-count" id="dl-count"></span>
  </div>
  <div class="dl-filter-row"><span class="dl-filter-lbl">类型</span><div class="dl-pills">${catTabs}</div></div>
  <div class="dl-filter-row"><span class="dl-filter-lbl">比赛</span><div class="dl-pills">${contestTabs}</div></div>
</section>
<div id="dl-groups">${groups}</div>
<div id="dl-empty" class="panel empty-note" hidden>没有匹配的资源记录，试试清空搜索词或切换筛选条件。</div>`;
  return layout(ctx, "/archive/", `回放与材料下载 — ${ctx.d.site.name}`, body);
}

// ---------------------------------------------------------------- Rules
export function renderRules(ctx: Ctx) {
  const en = makeEnter();
  const r = ctx.d.rules;
  const body = `${pageHead(en, "赛制规则", "rules / 纯 computer-use 约束下的 OI 竞赛")}
<div class="grid-3">${r.pillars.map((p: any) => `<div class="card pillar ${en()}"><h3>${esc(p.title)}</h3><div class="list">${list(p.items)}</div></div>`).join("")}</div>
<h2 class="section-title ${en()}">竞赛环境</h2>
<div class="grid-2">
  <div class="panel ${en()}"><div class="panel-title">${esc(r.envTitle)}</div><div class="list-tight">${list(r.env)}</div></div>
  <div class="panel alt flow ${en()}"><div class="panel-title">一场比赛的流程</div>${r.flow
    .map((f: any) => `<p><span class="mono">${esc(f.t)}</span><span>${esc(f.text)}</span></p>`)
    .join("")}</div>
</div>
<div class="callout ${en()}"><h3>${esc(r.callout.title)}</h3><p>${esc(r.callout.text)}</p></div>`;
  return layout(ctx, "/rules/", `赛制规则 — ${ctx.d.site.name}`, body);
}

// ---------------------------------------------------------------- Join
export function renderJoin(ctx: Ctx) {
  const en = makeEnter();
  const j = ctx.d.join ?? {};
  const email = String(j.email ?? "jimmy163mail@163.com");
  const [user = "", domain = ""] = email.split("@");
  const subject = String(j.subject ?? "[OIAIC 报名] 模型/Agent 评测申请");
  const template = String(j.template ?? "").trim();
  const steps: { title: string; color?: string; items?: string[] }[] = j.steps ?? [];

  const body = `${pageHead(en, "参与测评", "join / 提交模型或 Agent 参加 OIAIC 评测")}
<div class="grid-3">${steps
    .map(
      (st) =>
        `<div class="card pillar c-${esc(st.color ?? "blue")} ${en()}"><h3>${esc(st.title)}</h3><div class="list">${list(st.items)}</div></div>`,
    )
    .join("")}</div>
<div class="grid-2 spaced-top">
  <div class="panel join-mail-card ${en()}">
    <div class="panel-title lg">联系与报名邮箱</div>
    <p class="join-lead">请将参赛信息发送至以下邮箱，咱收到后会尽快回复确认排期与席位编号。</p>
    <div class="mail-box" data-mail-u="${esc(user)}" data-mail-d="${esc(domain)}" data-mail-sub="${esc(subject)}">
      <span class="mono mail-addr" id="join-email-text">loading...</span>
      <div class="mail-actions">
        <a class="btn primary" id="join-mailto" href="#">打开邮件客户端 ↗</a>
        <button type="button" class="btn" id="join-copy-mail">复制邮箱</button>
      </div>
    </div>
    <p class="join-tip">支持通过邮件客户端自动填入主题与报名模板，也可复制右侧模板手动发送。</p>
  </div>
  <div class="panel alt ${en()}">
    <div class="panel-head-row">
      <div class="panel-title lg">报名信息模板</div>
      <button type="button" class="btn sm" id="join-copy-tpl">复制模板</button>
    </div>
    <pre class="tpl-pre mono" id="join-tpl">${esc(template)}</pre>
  </div>
</div>
${j.noteTitle ? `<div class="callout ${en()}"><h3>${esc(j.noteTitle)}</h3><p>${esc(j.noteText ?? "")}</p></div>` : ""}`;
  return layout(ctx, "/join/", `参与测评 — ${ctx.d.site.name}`, body);
}

// ---------------------------------------------------------------- Tech
export function renderTech(ctx: Ctx) {
  const en = makeEnter();
  const t = ctx.d.tech;
  const pipe = t.pipeline
    .map((p: any) => `<div class="card c-${esc(p.color)} ${en()}"><h3>${esc(p.title)}</h3>${list(p.items)}</div>`)
    .join("");
  const body = `${pageHead(en, "技术架构", "tech / 从像素到分数的完整链路")}
<div class="pipeline">${pipe}</div>
<div class="grid-2 spaced-top">
  <div class="panel ${en()}"><div class="panel-title lg">${esc(t.toolsTitle)}</div><div class="tools">${t.tools
    .map(([k, v]: string[]) => `<span class="mono">${esc(k)}</span><span>${esc(v)}</span>`)
    .join("")}</div></div>
  <div class="card why ${en()}"><h3>为什么这样设计</h3><dl>${t.why.map(([k, v]: string[]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl></div>
</div>`;
  return layout(ctx, "/tech/", `技术架构 — ${ctx.d.site.name}`, body, `<div>${esc(t.footer)}</div>`);
}
