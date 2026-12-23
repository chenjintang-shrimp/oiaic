/**
 * OIAIC static site generator.
 *   bun site/build.ts            -> build into site/dist
 *   bun site/build.ts --serve    -> build, watch data.yaml + public/, preview on :4173
 * All content lives in site/data.yaml; derived numbers and per-model pages are computed in `load()`.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = import.meta.dir;
const DIST = join(ROOT, "dist");

// ---------------------------------------------------------------- types
type Status = "live" | "final" | "upcoming" | "draft";
interface Problem { id: string; label?: string; tl?: string; ml?: string; type?: string; url?: string; score?: number; max?: number; detail?: string }
interface ScheduleItem { t: string; text: string }
interface ResourceItem { label: string; desc?: string; url?: string; tag?: string }
interface ProblemScore { score: number; detail?: string }
interface ResultObj {
  total?: number;
  seat?: string;
  duration?: string;
  toolCalls?: number;
  note?: string;
  scores?: Record<string, number | ProblemScore>;
}
type ResultEntry = number | ResultObj;
interface Contest {
  id: string; name: string; date: string | number; status: Status; max?: number; seat?: string; desc?: string;
  counted?: boolean; hidden?: boolean; problems?: Problem[]; problemsNote?: string;
  schedule?: ScheduleItem[]; resources?: ResourceItem[];
  results?: Record<string, ResultEntry>;
}
interface Model { id: string; slug?: string; org: string; joined: string; avatar?: string }
interface Face { cap: string; num: string | number; foot?: string }
interface LiveTile { link: string; color: string; faces: Face[] }

interface NormalizedResult {
  total: number;
  seat?: string;
  duration?: string;
  toolCalls?: number;
  note?: string;
  scores: Record<string, ProblemScore>;
}

const STATUS_TEXT: Record<Status, string> = { live: "进行中", final: "已完赛", upcoming: "规划中", draft: "草稿" };
const NAV = [
  ["/", "首页"],
  ["/rankings/", "排行榜"],
  ["/archive/", "比赛档案"],
  ["/rules/", "赛制规则"],
  ["/tech/", "技术架构"],
] as const;

// ---------------------------------------------------------------- helpers
const esc = (v: unknown) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const short = (name: string) => name.replace(" / ", " ");
const byDateDesc = (a: Contest, b: Contest) => String(b.date).localeCompare(String(a.date));
const outOf = (score: unknown, max?: number) => `${score ?? "—"}${max ? ` / ${max}` : ""}`;
const seatModel = (c: Contest) => c.seat?.split(" / ").pop() ?? "";
const list = (items: string[] = [], tag = "p") => items.map((t) => `<${tag}>${esc(t)}</${tag}>`).join("");
const modelSlug = (m: { id: string; slug?: string }) =>
  m.slug ?? m.id.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-|-$/g, "");
const modelHref = (m: { id: string; slug?: string }) => `/models/${modelSlug(m)}/`;
const hasContestPage = (c: Contest) => c.status !== "draft" && !c.hidden;
const contestHref = (c: Contest) => (hasContestPage(c) ? `/contests/${c.id}/` : `/archive/#${c.id}`);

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

function resolveAvatar(m: Model): { src?: string; isLogo: boolean } {
  if (m.avatar) return { src: m.avatar, isLogo: m.avatar.endsWith(".svg") };
  for (const field of [m.id, m.org]) {
    for (const [re, src] of BRAND_LOGOS) {
      if (re.test(field)) return { src, isLogo: true };
    }
  }
  return { isLogo: false };
}

function normalizeResult(entry: ResultEntry | undefined, contest: Contest): NormalizedResult | undefined {
  if (entry === undefined || entry === null) return undefined;
  const scores: Record<string, ProblemScore> = {};
  if (typeof entry === "number") {
    for (const p of contest.problems ?? []) {
      if (p.score !== undefined) scores[p.id] = { score: p.score, detail: p.detail };
    }
    return { total: entry, scores };
  }
  for (const [k, v] of Object.entries(entry.scores ?? {})) {
    scores[k] = typeof v === "number" ? { score: v } : { score: Number(v.score ?? 0), detail: v.detail };
  }
  const summed = Object.values(scores).reduce((acc, s) => acc + s.score, 0);
  const total = entry.total !== undefined ? Number(entry.total) : Object.keys(scores).length ? summed : 0;
  return {
    total,
    seat: entry.seat,
    duration: entry.duration,
    toolCalls: entry.toolCalls,
    note: entry.note,
    scores,
  };
}

const firstResult = (c: Contest): [string, NormalizedResult] | undefined => {
  const entries = Object.entries(c.results ?? {});
  if (!entries.length) return undefined;
  const [id, raw] = entries[0]!;
  const norm = normalizeResult(raw, c);
  return norm ? [id, norm] : undefined;
};
const firstScore = (c: Contest) => firstResult(c)?.[1].total;

/** Staggered Win10 entrance: every call hands out the next delay index. */
let enterIndex = 0;
const en = () => `enter" style="--i:${Math.min(enterIndex++, 10)}`;

// ---------------------------------------------------------------- data
function load() {
  const d = Bun.YAML.parse(readFileSync(join(ROOT, "data.yaml"), "utf8")) as any;
  const contests: Contest[] = ((d.contests ?? []) as Contest[]).filter((c) => !c.hidden && c.status !== "draft");
  const models: Model[] = d.models ?? [];
  const modelById = new Map(models.map((m) => [m.id, m]));
  const played = contests.filter((c) => c.status === "final" || c.status === "live").sort(byDateDesc);
  const live = contests.find((c) => c.status === "live");
  const latest = played[0];
  const activeModels = models.filter((m) => played.some((c) => c.results && m.id in c.results));

  const standings = models
    .map((m) => {
      const entries = played
        .filter((c) => c.counted !== false && c.results && m.id in c.results)
        .map((c) => ({ contest: c, res: normalizeResult(c.results![m.id], c)! }));
      const total = entries.reduce((s, e) => s + e.res.total, 0);
      const note = entries.length
        ? entries.map((e) => `${short(e.contest.name)} ${outOf(e.res.total, e.contest.max)}`).join("  ·  ")
        : "尚未参赛";
      const av = resolveAvatar(m);
      return { ...m, slug: modelSlug(m), href: modelHref(m), avatarSrc: av.src, avatarIsLogo: av.isLogo, total, played: entries.length, note };
    })
    .sort((a, b) => b.played - a.played || b.total - a.total || a.id.localeCompare(b.id))
    .map((m, i) => ({ ...m, rank: i + 1 }));

  // tokens usable as {name} inside data.yaml text (home.liveTiles)
  const tokens: Record<string, string | number> = {
    playedCount: played.length,
    playedNames: played.map((c) => short(c.name).replace("2026 ", "")).join("  "),
    activeModelCount: activeModels.length,
    activeModelNames: activeModels.map((m) => m.id).join("  "),
    modelCount: models.length,
  };
  return { d, contests, models, modelById, played, live, latest, activeModels, standings, tokens };
}
type Ctx = ReturnType<typeof load>;

const fill = (ctx: Ctx, v: unknown) => String(v ?? "").replace(/\{(\w+)\}/g, (m, k) => String(ctx.tokens[k] ?? m));

// ---------------------------------------------------------------- layout
let BUILD_ID = "";

function layout(ctx: Ctx, path: string, title: string, body: string, footer?: string) {
  const s = ctx.d.site;
  const nav = NAV.map(([href, label]) => `<a href="${href}"${href === path ? ' aria-current="page"' : ""}>${label}</a>`).join("");
  const gh = s.github ? `<a href="${esc(s.github)}">${esc(String(s.github).replace(/^https?:\/\//, ""))}</a>` : "";
  const foot =
    footer ??
    `<div>${esc(s.name)} / ${esc(s.full)}<small>${esc(s.license)}</small></div>${gh}`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${esc(title)}</title>
<meta name="description" content="${esc(s.full)} — ${esc(s.zh)}" />
<meta name="theme-color" content="#e8eef5" />
<link rel="icon" href="/favicon.svg" type="image/svg+xml" />
<link rel="stylesheet" href="/style.css?v=${BUILD_ID}" />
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
<script src="/app.js?v=${BUILD_ID}" defer></script>
</body>
</html>`;
}

const pageHead = (title: string, sub: string) =>
  `<section class="page-head"><h1 class="${en()}">${esc(title)}</h1><p class="${en()}">${esc(sub)}</p></section>`;

function problemScoreGrid(c: Contest, res: NormalizedResult, showTotal = true) {
  const probs = c.problems ?? [];
  const cards = probs
    .map((p, k) => {
      const ps = res.scores[p.id];
      const val = ps?.score;
      const pct = p.max && val !== undefined ? Math.min(100, Math.max(0, (val / p.max) * 100)) : 0;
      const fname = p.url
        ? `<a class="inline-link" href="${esc(p.url)}" target="_blank" rel="noopener">${esc(p.label ?? p.id)}</a>`
        : esc(p.label ?? p.id);
      return `<div class="score ${en()}"><div class="t">T${k + 1}${p.tl ? ` · TL ${esc(p.tl)}` : ""}${p.ml ? ` · ${esc(p.ml)}` : ""}</div>
  <div class="f">${fname}</div><div class="v">${val ?? "—"}<small>${p.max ? ` / ${p.max}` : ""}</small></div>
  <div class="bar"><i style="width:${pct}%"></i></div><div class="d">${esc(ps?.detail ?? p.detail ?? "")}</div></div>`;
    })
    .join("");
  const totalCard = showTotal
    ? `<div class="score total ${en()}"><div class="t">官方总分</div><div class="f">${esc(c.date)}</div>
  <div class="v">${res.total}<small>${c.max ? ` / ${c.max}` : ""}</small></div><div class="d spaced">${esc(res.note ?? c.desc ?? "")}</div></div>`
    : "";
  const cols = Math.min(4, Math.max(2, probs.length + (showTotal ? 1 : 0)));
  return `<div class="score-grid cols-${cols}">${cards}${totalCard}</div>`;
}

// ---------------------------------------------------------------- home
function home(ctx: Ctx) {
  enterIndex = 0;
  const { d, live, latest, played, contests } = ctx;
  const s = d.site;

  const featured = live ?? latest;
  const featuredTile = featured
    ? `<a href="${contestHref(featured)}" class="tile tile-live reveal w4 h2 c-cyan ${en()}">
  <span class="cap">${live ? "Live" : "Latest"}</span>
  <div><div class="meta">${esc(short(featured.name))}${featured.seat ? ` / ${esc(featured.seat)}` : ""}</div>
  <div class="clock">${firstScore(featured) ?? "—"}<small> / ${esc(featured.max ?? "")}</small></div>
  <div class="status ${live ? "" : "final"}">${live ? "LIVE" : "FINAL"}</div></div>
  <span class="label">直播观赛</span></a>`
    : "";

  const upcoming = contests.find((c) => c.status === "upcoming");
  const recent = played
    .slice(0, 2)
    .map((c) => `<p>${esc(short(c.name))} / ${esc(seatModel(c))} ${outOf(firstScore(c), c.max)} ${STATUS_TEXT[c.status]}</p>`)
    .join("");

  const liveTiles = ((d.home?.liveTiles ?? []) as LiveTile[])
    .map(
      (t, i) => `<a href="${esc(t.link)}" class="tile live reveal w2 h1 c-${esc(t.color)}${i === 0 ? " row-start" : ""} ${en()};--stagger:${i * 0.6}s"><div class="faces">
    ${t.faces.map((f) => `<div class="face"><span class="cap plain">${esc(fill(ctx, f.cap))}</span><span class="num">${esc(fill(ctx, f.num))}</span><span class="foot">${esc(fill(ctx, f.foot))}</span></div>`).join("")}
  </div></a>`,
    )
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
  ${featuredTile}
  <a href="/rankings/" class="tile reveal w2 h2 c-blue ${en()}"><span class="cap">Rankings</span><span class="label">排行榜</span></a>
  <a href="/archive/" class="tile reveal w2 h2 c-green ${en()}"><span class="cap">Contests</span><span class="label">近期比赛</span></a>
  <a href="${esc(d.home?.joinLink ?? "/rules/")}" class="tile reveal center w2 h2 c-amber ${en()}"><span class="cap">Join</span><span class="label">参与测评</span></a>

  <a href="/rules/" class="tile reveal w2 h1 c-purple ${en()}"><span class="cap">Rules</span><span class="label">赛制规则</span></a>
  ${small("/tech/", "red", "技术")}
  ${small("/archive/", "steel", "档案")}
  ${small("/archive/#replay", "teal", "回放")}
  <a href="/archive/" class="tile tile-text reveal w3 h1 c-steel ${en()}"><span class="cap plain">最近赛果</span>${recent}${upcoming ? `<p class="more">${esc(short(upcoming.name))} ${STATUS_TEXT[upcoming.status]} →</p>` : ""}</a>

  ${liveTiles}
  <a href="/tech/" class="tile tile-text reveal w4 h1 c-steel ${en()}"><span class="cap plain">Harness 架构</span>${list(d.home?.harness)}</a>
</section>`;
  return layout(ctx, "/", `${s.name} — ${s.full}`, body);
}

// ---------------------------------------------------------------- rankings
function rankings(ctx: Ctx) {
  enterIndex = 0;
  const { d, standings, contests, latest } = ctx;

  const rows = standings
    .map(
      (m, i) => `<a href="${m.href}" class="rank-row${i === 0 && m.played ? " first" : ""} ${en()}">
  <div class="rank-badge">${m.rank}</div>
  <div class="rank-body"><div><div class="model">${m.avatarSrc ? `<img class="model-ico" src="${esc(m.avatarSrc)}" alt="" />` : ""}${esc(m.id)}</div><div class="org">${esc(m.org)} ${esc(m.joined)}</div></div>
  <div class="note">${esc(m.note)}</div>
  <div class="pts">${m.played ? m.total : "—"}<small>pts</small><span class="go" aria-hidden="true">→</span></div></div>
</a>`,
    )
    .join("");

  const latestFirst = latest ? firstResult(latest) : undefined;
  const detail =
    latest && latestFirst && Object.keys(latestFirst[1].scores).length
      ? `<h2 class="section-title ${en()}">分项成绩 / ${esc(latest.name)}（${esc(latest.seat ?? latestFirst[0])}）</h2>
${problemScoreGrid(latest, latestFirst[1], true)}`
      : "";

  const seasonLine = contests.map((c) => `${short(c.name).replace(" 2026", "")} ${c.status === "final" ? "✓" : STATUS_TEXT[c.status]}`).join(" / ");

  const body = `${pageHead("排行榜", "rankings / 历届参赛选手积分总榜 · 点击选手查看逐场成绩")}
${rows}
${detail}
<h2 class="section-title ${en()}">积分规则</h2>
<div class="grid-2">
  <div class="panel list ${en()}">${list(d.scoring)}</div>
  <div class="card season ${en()}"><div class="k">${esc(d.site.seasonYear)} 赛季</div><h3>${esc(d.site.season)}</h3><div class="s">${esc(seasonLine)}</div></div>
</div>
<div class="legend ${en()}"><span>图例</span><span><i class="sw-done"></i>已完赛得分</span><span><i class="sw-none"></i>尚未参赛</span><span>点击任意选手查看逐场分项成绩</span></div>`;
  return layout(ctx, "/rankings/", `排行榜 — ${d.site.name}`, body);
}

// ---------------------------------------------------------------- model detail
function modelPage(ctx: Ctx, m: Ctx["standings"][number]) {
  enterIndex = 0;
  const { d, contests, standings } = ctx;

  const playedList = contests
    .filter((c) => (c.status === "final" || c.status === "live") && c.results && m.id in c.results)
    .sort(byDateDesc)
    .map((c) => ({ contest: c, res: normalizeResult(c.results![m.id], c)! }));

  const otherContests = contests.filter((c) => !(c.results && m.id in c.results));

  const ratios = playedList.filter((x) => x.contest.max).map((x) => (x.res.total / x.contest.max!) * 100);
  const bestPct = ratios.length ? `${Math.round(Math.max(...ratios))}%` : "—";
  const bestContest = playedList.length
    ? [...playedList].sort((a, b) => (b.contest.max ? b.res.total / b.contest.max : 0) - (a.contest.max ? a.res.total / a.contest.max : 0))[0]
    : undefined;

  const kpis = `<div class="kpi-grid">
  <div class="tile c-cyan ${en()}"><span class="cap plain">赛季总分</span><span class="kpi-num">${m.played ? m.total : "—"}<small>pts</small></span><span class="kpi-sub">${m.played ? `计入 ${m.played} 场` : "尚未参赛"}</span></div>
  <div class="tile c-blue ${en()}"><span class="cap plain">总榜排名</span><span class="kpi-num">${m.played ? `#${m.rank}` : "—"}<small>/ ${standings.length}</small></span><span class="kpi-sub">${esc(d.site.seasonYear)} ${esc(d.site.season)}</span></div>
  <div class="tile c-green ${en()}"><span class="cap plain">已完赛</span><span class="kpi-num">${playedList.length}<small>/ ${contests.length}</small></span><span class="kpi-sub">${playedList.length ? `最近 ${esc(playedList[0]!.contest.date)}` : "等待首场开赛"}</span></div>
  <div class="tile c-steel ${en()}"><span class="cap plain">最高得分率</span><span class="kpi-num">${bestPct}</span><span class="kpi-sub">${bestContest ? esc(short(bestContest.contest.name)) : "暂无记录"}</span></div>
</div>`;

  const playedSections = playedList.length
    ? playedList
        .map(({ contest: c, res }) => {
          const pct = c.max ? Math.min(100, Math.max(0, (res.total / c.max) * 100)) : 0;
          const metaBits = [
            String(c.date),
            STATUS_TEXT[c.status],
            res.seat ? `席位 ${res.seat}` : "",
            res.duration ? `耗时 ${res.duration}` : "",
            res.toolCalls !== undefined ? `${res.toolCalls} 次工具调用` : "",
            c.counted === false ? "不计总榜" : "",
          ].filter(Boolean);
          const hasBreakdown = (c.problems?.length ?? 0) > 0 && Object.keys(res.scores).length > 0;
          return `<section id="${esc(c.id)}" class="contest-block ${en()}">
  <div class="cb-head">
    <div>
      <div class="cb-title"><a href="${contestHref(c)}">${esc(c.name)}</a></div>
      <div class="cb-meta">${esc(metaBits.join("  ·  "))}</div>
    </div>
    <div class="cb-score">
      <div class="cb-num">${res.total}<small>${c.max ? ` / ${c.max}` : ""}</small></div>
      <div class="cb-bar"><i style="width:${pct}%"></i></div>
    </div>
  </div>
  ${hasBreakdown ? problemScoreGrid(c, res, false) : ""}
  ${res.note || c.desc ? `<div class="cb-note">${esc(res.note ?? c.desc)}</div>` : ""}
</section>`;
        })
        .join("")
    : `<div class="panel empty-note ${en()}">该模型已完成赛季注册，尚未参加任何场次；开赛后这里将展示每场比赛与每道题的详细得分。</div>`;

  const otherSection = otherContests.length
    ? `<h2 class="section-title ${en()}">未参赛 / 待开赛场次</h2>
<div class="other-list">${otherContests
        .map(
          (c) => `<a href="${contestHref(c)}" class="other-row ${en()}">
  <div><span class="other-name">${esc(c.name)}</span><span class="other-date">${esc(c.date)}</span></div>
  <div class="other-probs">${c.problems?.length ? esc(c.problems.map((p) => p.label ?? p.id).join(" / ")) : esc(c.problemsNote ?? "—")}</div>
  <div class="other-status">${c.status === "final" || c.status === "live" ? "未参赛" : STATUS_TEXT[c.status]}</div>
</a>`,
        )
        .join("")}</div>`
    : "";

  const switcher = `<h2 class="section-title ${en()}">所有参赛模型</h2>
<div class="model-switch">${standings
    .map(
      (x) => `<a href="${x.href}" class="switch-pill${x.id === m.id ? " current" : ""} ${en()}">${x.avatarSrc ? `<img class="pill-ico" src="${esc(x.avatarSrc)}" alt="" />` : ""}<span class="mono">${esc(x.id)}</span><small>${x.played ? `${x.total} pts` : "—"}</small></a>`,
    )
    .join("")}</div>`;

  const avatarEl = m.avatarSrc
    ? `<img class="model-avatar${m.avatarIsLogo ? " logo" : ""} ${en()}" src="${esc(m.avatarSrc)}" alt="${esc(m.id)}" />`
    : `<div class="rank-badge${m.rank === 1 && m.played ? " first" : ""} ${en()}">${m.rank}</div>`;

  const body = `<div class="crumb ${en()}"><a href="/rankings/">← 返回排行榜</a></div>
<section class="page-head model-head">
  <div class="mh-row">
    ${avatarEl}
    <div>
      <h1 class="mono ${en()}">${esc(m.id)}</h1>
      <p class="${en()}">${esc(m.org)} · ${esc(m.joined)} · ${m.played ? `已完赛 ${m.played} 场` : "尚未参赛"}</p>
    </div>
  </div>
</section>
${kpis}
<h2 class="section-title ${en()}">逐场成绩明细</h2>
${playedSections}
${otherSection}
${switcher}`;
  return layout(ctx, "/rankings/", `${m.id} — 选手成绩 — ${d.site.name}`, body);
}

// ---------------------------------------------------------------- contest detail
function contestPage(ctx: Ctx, c: Contest) {
  enterIndex = 0;
  const { d, played, standings } = ctx;
  const standingById = new Map(standings.map((s) => [s.id, s]));

  const entries = Object.entries(c.results ?? {})
    .map(([modelId, raw]) => ({
      modelId,
      model: standingById.get(modelId),
      res: normalizeResult(raw, c)!,
    }))
    .sort((a, b) => b.res.total - a.res.total || a.modelId.localeCompare(b.modelId));

  const topScore = entries[0]?.res.total;
  const probCount = c.problems?.length ?? 0;

  const kpis = `<div class="kpi-grid">
  <div class="tile c-cyan ${en()}"><span class="cap plain">比赛状态</span><span class="kpi-num">${esc(STATUS_TEXT[c.status])}</span><span class="kpi-sub">${esc(c.date)}</span></div>
  <div class="tile c-blue ${en()}"><span class="cap plain">参赛席位</span><span class="kpi-num">${entries.length}<small>seat${entries.length === 1 ? "" : "s"}</small></span><span class="kpi-sub">${entries.length ? esc(entries.map((e) => e.modelId).join(" · ")) : "等待开赛"}</span></div>
  <div class="tile c-green ${en()}"><span class="cap plain">赛题规模</span><span class="kpi-num">${probCount}<small>题</small></span><span class="kpi-sub">${c.max ? `总分 ${c.max}` : "标准赛制"}</span></div>
  <div class="tile c-amber ${en()}"><span class="cap plain">当前最高分</span><span class="kpi-num">${topScore ?? "—"}<small>${c.max ? `/ ${c.max}` : ""}</small></span><span class="kpi-sub">${entries[0] ? esc(entries[0].modelId) : "暂无成绩"}</span></div>
</div>`;

  const resultsSection = entries.length
    ? entries
        .map((e, i) => {
          const pct = c.max ? Math.min(100, Math.max(0, (e.res.total / c.max) * 100)) : 0;
          const metaBits = [
            e.res.seat ? `席位 ${e.res.seat}` : "",
            e.res.duration ? `耗时 ${e.res.duration}` : "",
            e.res.toolCalls !== undefined ? `${e.res.toolCalls} 次工具调用` : "",
          ].filter(Boolean);
          const hasBreakdown = probCount > 0 && Object.keys(e.res.scores).length > 0;
          const nameHtml = e.model
            ? `<a href="${e.model.href}">${e.model.avatarSrc ? `<img class="model-ico" src="${esc(e.model.avatarSrc)}" alt="" />` : ""}<span class="mono">${esc(e.modelId)}</span></a>`
            : `<span class="mono">${esc(e.modelId)}</span>`;
          return `<section class="contest-block ${en()}">
  <div class="cb-head">
    <div class="cb-model">
      <div class="cb-title cb-model-name"><span class="cb-rank">#${i + 1}</span>${nameHtml}</div>
      ${metaBits.length ? `<div class="cb-meta">${esc(metaBits.join("  ·  "))}</div>` : ""}
    </div>
    <div class="cb-score">
      <div class="cb-num">${e.res.total}<small>${c.max ? ` / ${c.max}` : ""}</small></div>
      <div class="cb-bar"><i style="width:${pct}%"></i></div>
    </div>
  </div>
  ${hasBreakdown ? problemScoreGrid(c, e.res, false) : ""}
  ${e.res.note ? `<div class="cb-note">${esc(e.res.note)}</div>` : ""}
</section>`;
        })
        .join("")
    : `<div class="panel empty-note ${en()}">比赛进行中或尚未公布成绩，赛后这里将展示各参赛模型的逐题得分。</div>`;

  const problemsSection = probCount
    ? `<h2 class="section-title ${en()}">赛题信息</h2>
<div class="prob-grid">${c
        .problems!.map((p, k) => {
          const inner = `<div class="prob-top"><div class="prob-k">T${k + 1}${p.type ? `  ${esc(p.type)}` : ""}</div>${p.url ? `<span class="prob-go" aria-hidden="true">↗</span>` : ""}</div>
  <div class="prob-name mono">${esc(p.label ?? p.id)}</div>
  <div class="prob-spec">${[p.tl ? `TL ${p.tl}` : "", p.ml ?? "", p.max ? `满分 ${p.max}` : ""].filter(Boolean).map(esc).join("  ") || "—"}</div>`;
          return p.url
            ? `<a class="card prob-card link reveal ${en()}" href="${esc(p.url)}" target="_blank" rel="noopener">${inner}</a>`
            : `<div class="card prob-card ${en()}">${inner}</div>`;
        })
        .join("")}</div>`
    : "";

  const sched = c.schedule?.length ? c.schedule : (d.rules?.flow ?? []);
  const resList: ResourceItem[] = c.resources?.length
    ? c.resources
    : [
        { label: "直播录像回放", desc: "VNC 全程录制画面", tag: "待上传" },
        { label: "Transcript 审计流", desc: "完整工具调用 jsonl 回放", tag: "待上传" },
        { label: "题面与评测数据", desc: "官方题面 PDF 与数据包", tag: "待上传" },
      ];

  const resourceItems = resList
    .map((r) => {
      const inner = `<div><div class="res-label">${esc(r.label)}</div>${r.desc ? `<div class="res-desc">${esc(r.desc)}</div>` : ""}</div>
  <span class="res-tag${r.url ? " live" : ""}">${esc(r.tag ?? (r.url ? "打开 ↗" : "待上传"))}</span>`;
      return r.url
        ? `<a class="res-row active ${en()}" href="${esc(r.url)}" target="_blank" rel="noopener">${inner}</a>`
        : `<div class="res-row ${en()}">${inner}</div>`;
    })
    .join("");

  const isUpcoming = c.status === "upcoming";
  const pillClass = c.status === "live" ? "live" : isUpcoming ? "upcoming" : "final";
  const pillText = c.status === "live" ? "● LIVE" : isUpcoming ? "UPCOMING" : "FINAL";

  const schedAndRes = `<div class="grid-2${isUpcoming ? " spaced-top-sm" : " spaced-top"}">
  <div class="panel alt flow ${en()}">
    <div class="panel-title lg">赛程规划</div>
    ${sched.map((f: ScheduleItem) => `<p><span class="mono">${esc(f.t)}</span><span>${esc(f.text)}</span></p>`).join("")}
  </div>
  <div class="panel ${en()}">
    <div class="panel-title lg">${isUpcoming ? "筹备与材料" : "回放与数据下载"}</div>
    <div class="res-list">${resourceItems}</div>
  </div>
</div>`;

  const switcher = `<h2 class="section-title ${en()}">全部赛事</h2>
<div class="model-switch">${ctx.contests
    .map(
      (x) => `<a href="${contestHref(x)}" class="switch-pill${x.id === c.id ? " current" : ""} ${en()}"><span>${esc(x.name)}</span><small>${esc(x.status === "upcoming" ? "规划中" : x.date)}</small></a>`,
    )
    .join("")}</div>`;

  const subtitle = isUpcoming ? esc(c.date) : `${esc(c.date)}${c.desc ? `  ${esc(c.desc)}` : ""}`;
  const body = `<div class="crumb ${en()}"><a href="/archive/">← 返回比赛档案</a></div>
<section class="page-head contest-head">
  <div class="ch-top">
    <h1 class="${en()}">${esc(c.name)}</h1>
    <span class="ch-pill ${pillClass} ${en()}">${pillText}</span>
  </div>
  <p class="${en()}">${subtitle}</p>
</section>
${kpis}
${isUpcoming ? `${schedAndRes}${problemsSection}` : `<h2 class="section-title ${en()}">参赛成绩</h2>\n${resultsSection}\n${problemsSection}\n${schedAndRes}`}
${switcher}`;
  return layout(ctx, "/archive/", `${c.name} — 比赛详情 — ${d.site.name}`, body);
}

// ---------------------------------------------------------------- archive
function archive(ctx: Ctx) {
  enterIndex = 0;
  const { d, contests, played, modelById } = ctx;
  const badge = (c: Contest) => {
    if (c.status === "live") return `<span class="badge done">● LIVE</span>`;
    if (c.status === "final" && c.results) return `<span class="badge final">${outOf(firstScore(c), c.max)}</span>`;
    return `<span class="badge wait">${STATUS_TEXT[c.status]}</span>`;
  };
  const seatLinks = (c: Contest) => {
    const ids = Object.keys(c.results ?? {});
    if (!ids.length) return "—";
    const links = ids
      .map((id) => {
        const m = modelById.get(id);
        return m ? `<a class="inline-link" href="${modelHref(m)}">${esc(id)}</a>` : esc(id);
      })
      .join(" / ");
    return `${ids.length} seat${ids.length > 1 ? "s" : ""} / ${links}`;
  };
  const cards = contests
    .map((c) => {
      const clickable = hasContestPage(c);
      const href = contestHref(c);
      return `<article id="${esc(c.id)}" class="card contest${clickable ? " clickable" : ""} ${en()}">${badge(c)}
  <h3>${clickable ? `<a class="card-cover" href="${href}">${esc(c.name)}</a>` : esc(c.name)}</h3>
  <div class="date">${esc(c.date)}${c.status === "final" || c.status === "live" ? ` / ${STATUS_TEXT[c.status]}` : ""}</div>
  <div class="probs">${c.problems?.length ? esc(c.problems.map((p) => p.label ?? p.id).join(" / ")) : `<span class="probs-note">${esc(c.problemsNote)}</span>`}</div>
  <div class="seat">${seatLinks(c)}</div>
  ${clickable ? `<div class="desc-row"><span class="card-go" aria-hidden="true">${c.status === "upcoming" ? "查看规划 →" : "查看详情 →"}</span></div>` : ""}
</article>`;
    })
    .join("");
  const body = `${pageHead("比赛档案", "archive / 历届赛题 / 成绩 / transcript 回放")}
<div class="grid-2">${cards}</div>
<h2 id="replay" class="section-title ${en()}">回放与材料</h2>
<div class="replay">
  ${(d.replay ?? []).map((r: any) => `<div class="tile reveal ${en()}"><span class="cap">${esc(r.cap)}</span><span class="label">${esc(r.label)}</span></div>`).join("")}
  <div class="license ${en()}">${list(d.replayLicense, "div")}</div>
</div>`;
  return layout(ctx, "/archive/", `比赛档案 — ${d.site.name}`, body);
}

// ---------------------------------------------------------------- rules
function rules(ctx: Ctx) {
  enterIndex = 0;
  const r = ctx.d.rules;
  const body = `${pageHead("赛制规则", "rules / 纯 computer-use 约束下的 OI 竞赛")}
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

// ---------------------------------------------------------------- tech
function tech(ctx: Ctx) {
  enterIndex = 0;
  const t = ctx.d.tech;
  const pipe = t.pipeline
    .map((p: any, i: number) => `${i ? `<div class="link"></div>` : ""}<div class="card c-${esc(p.color)} ${en()}"><h3>${esc(p.title)}</h3>${list(p.items)}</div>`)
    .join("");
  const body = `${pageHead("技术架构", "tech / 从像素到分数的完整链路")}
<div class="pipeline">${pipe}</div>
<div class="grid-2 spaced-top">
  <div class="panel ${en()}"><div class="panel-title lg">${esc(t.toolsTitle)}</div><div class="tools">${t.tools
    .map(([k, v]: string[]) => `<span class="mono">${esc(k)}</span><span>${esc(v)}</span>`)
    .join("")}</div></div>
  <div class="card why ${en()}"><h3>为什么这样设计</h3><dl>${t.why.map(([k, v]: string[]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl></div>
</div>`;
  return layout(ctx, "/tech/", `技术架构 — ${ctx.d.site.name}`, body, `<div>${esc(t.footer)}</div>`);
}

// ---------------------------------------------------------------- build / serve
export function build() {
  BUILD_ID = Date.now().toString(36);
  const ctx = load();
  rmSync(DIST, { recursive: true, force: true });
  mkdirSync(DIST, { recursive: true });
  cpSync(join(ROOT, "public"), DIST, { recursive: true });
  const icon = join(ROOT, "..", "assets", "oiaic-icon.svg");
  if (existsSync(icon)) cpSync(icon, join(DIST, "favicon.svg"));

  const pages: Record<string, string> = {
    "index.html": home(ctx),
    "rankings/index.html": rankings(ctx),
    "archive/index.html": archive(ctx),
    "rules/index.html": rules(ctx),
    "tech/index.html": tech(ctx),
  };
  for (const m of ctx.standings) {
    pages[`models/${m.slug}/index.html`] = modelPage(ctx, m);
  }
  for (const c of ctx.contests) {
    if (hasContestPage(c)) pages[`contests/${c.id}/index.html`] = contestPage(ctx, c);
  }
  for (const [file, html] of Object.entries(pages)) {
    const out = join(DIST, file);
    mkdirSync(join(out, ".."), { recursive: true });
    writeFileSync(out, html);
  }
  console.log(`[oiaic-site] built ${Object.keys(pages).length} pages -> ${DIST}`);
}

function serve() {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const rebuild = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      try { build(); } catch (e) { console.error("[oiaic-site] build failed:", (e as Error).message); }
    }, 120);
  };
  watch(join(ROOT, "data.yaml"), rebuild);
  watch(join(ROOT, "public"), { recursive: true }, rebuild);

  const port = Number(process.env.PORT ?? 4173);
  Bun.serve({
    port,
    async fetch(req) {
      let p = decodeURIComponent(new URL(req.url).pathname);
      if (p.endsWith("/")) p += "index.html";
      const f = Bun.file(join(DIST, p));
      if (await f.exists()) return new Response(f, { headers: { "Cache-Control": "no-store" } });
      if (await Bun.file(join(DIST, p, "index.html")).exists()) return Response.redirect(p + "/", 301);
      return new Response("Not found", { status: 404 });
    },
  });
  console.log(`[oiaic-site] preview http://localhost:${port}  (watching data.yaml + public/)`);
}

if (import.meta.main) {
  build();
  if (process.argv.includes("--serve")) serve();
}
