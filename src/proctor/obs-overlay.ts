/**
 * Single-seat 1920×1080 OBS Browser Source broadcast overlay (`/obs`).
 * Metro (Windows 8/8.1) visual language: flat tiles, sharp corners,
 * solid accent blocks, Segoe typography — no blur, no glow, no gradients.
 *
 * Designed for transparent layering in OBS Studio over a 60fps VMware / Hyper-V
 * window capture positioned at:
 *   X = 20, Y = 92, Width = 1360, Height = 765 (exact 16:9 cutout).
 *
 * Query parameters:
 *   - `seat=<contestantId>` : pin a specific seat (defaults to first seat)
 *   - `title=<text>`        : custom contest banner title (default "OIAIC")
 *   - `screen=1`            : poll `/seats/:id/screen.png` inside the 16:9 viewport
 *   - `bg=solid`            : opaque dark studio canvas (default transparent for OBS)
 *   - `guide=1`             : show OBS cutout alignment coordinates inside the 16:9 frame
 *   - `hideThinking=1`      : hide thinking blocks if only showing text/tools
 */
export const OBS_OVERLAY_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=1920, height=1080, initial-scale=1" />
<title>OIAIC OBS Single-Seat Broadcast HUD</title>
<style>
  :root {
    --tile: #1e1e1e;
    --tile-hi: #252525;
    --ink: #ffffff;
    --ink-dim: #d2d2d2;
    --muted: #8a8a8a;
    --frame: #333333;
    --blue: #2d89ef;
    --blue-dk: #0078d7;
    --green: #60a917;
    --red: #e51400;
    --amber: #f0a30a;
    --purple: #aa00ff;
    --teal: #00aba9;
    --steel: #4a5562;
    --sans: "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", system-ui, sans-serif;
    --mono: "Cascadia Mono", "JetBrains Mono", Consolas, monospace;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1920px; height: 1080px; overflow: hidden;
    background: transparent;
    color: var(--ink);
    font-family: var(--sans);
    -webkit-font-smoothing: antialiased;
  }
  body.solid-bg { background: #111111; }

  /* ==================== Top bar (1920 × 76) ==================== */
  .topbar {
    position: absolute; left: 0; top: 0; width: 1920px; height: 76px;
    display: grid;
    grid-template-columns: 1fr auto 1fr;
    align-items: stretch;
    background: #141414;
    border-bottom: 3px solid var(--blue-dk);
  }
  .top-left {
    display: flex; align-items: stretch; min-width: 0;
  }
  .live-chip {
    display: flex; align-items: center; gap: 10px;
    padding: 0 22px;
    background: var(--steel);
    color: #fff; font-size: 16px; font-weight: 700; letter-spacing: 2.5px;
    flex-shrink: 0;
  }
  .live-chip.running { background: var(--red); }
  .live-chip.ready { background: var(--green); }
  .live-chip.finished { background: #3a3a3a; }
  .live-chip .sq { width: 10px; height: 10px; background: #fff; }
  .live-chip.running .sq { animation: blink 1.2s steps(2, start) infinite; }
  @keyframes blink { 50% { opacity: 0.15; } }

  .brand-group {
    display: flex; align-items: center; gap: 12px;
    padding: 0 20px; min-width: 0;
  }
  .contest-title {
    font-size: 21px; font-weight: 600; color: var(--ink);
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    letter-spacing: 0.4px;
  }
  .seat-tag, .model-tag {
    font-family: var(--mono);
    font-size: 14px; font-weight: 700;
    padding: 4px 11px; color: #fff;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .seat-tag { background: var(--blue-dk); flex-shrink: 0; }
  .model-tag { background: var(--purple); max-width: 310px; }
  .seat-tag:empty, .model-tag:empty { display: none; }

  .clock-wrap {
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    padding: 0 36px; min-width: 240px;
    background: #1c1c1c;
    border-left: 1px solid #000; border-right: 1px solid #000;
  }
  .clock-time {
    font-family: var(--sans);
    font-size: 36px; font-weight: 300; line-height: 1;
    font-variant-numeric: tabular-nums;
    letter-spacing: 2px; color: var(--ink);
  }
  .clock-time.warn { color: var(--amber); font-weight: 400; }
  .clock-time.crit { color: var(--red); font-weight: 600; }
  .clock-sub {
    font-family: var(--mono);
    font-size: 11px; color: var(--muted); margin-top: 4px; letter-spacing: 0.6px;
  }
  .clock-sub:empty { display: none; }

  .top-metrics {
    display: flex; align-items: stretch; justify-content: flex-end;
  }
  .metric-box {
    display: flex; flex-direction: column; justify-content: center; gap: 5px;
    padding: 0 22px; min-width: 170px;
    border-left: 1px solid #262626;
  }
  .metric-label { font-size: 11px; text-transform: uppercase; letter-spacing: 1.4px; color: var(--muted); }
  .metric-val {
    font-family: var(--mono);
    font-size: 15px; font-weight: 700; color: var(--ink);
    font-variant-numeric: tabular-nums;
  }
  .bar-track { width: 100%; height: 6px; background: #0d0d0d; }
  .bar-fill { height: 100%; width: 0%; background: var(--blue); }
  .bar-fill.warn { background: var(--amber); }
  .bar-fill.crit { background: var(--red); }
  .bar-fill.busy { background: var(--teal); }

  /* ==================== 16:9 VM cutout frame (1360 × 765) ==================== */
  .vm-frame {
    position: absolute;
    left: 20px; top: 92px; width: 1360px; height: 765px;
    border: 2px solid var(--frame);
    background: transparent;
    overflow: hidden;
    pointer-events: none;
  }
  .vm-frame.attention { border-color: var(--red); }
  .vm-frame img.screen-feed {
    width: 100%; height: 100%; object-fit: contain; display: none; background: #000;
  }
  .vm-cutout-hint {
    position: absolute; inset: 0;
    display: none; align-items: center; justify-content: center; flex-direction: column; gap: 8px;
    color: #6a6a6a; font-family: var(--mono); font-size: 14px;
    background: repeating-linear-gradient(
      -45deg,
      rgba(255,255,255,0.025), rgba(255,255,255,0.025) 14px,
      transparent 14px, transparent 28px
    );
  }
  body.guide-mode .vm-cutout-hint.show { display: flex; }
  .vm-cutout-hint strong { color: var(--blue); font-size: 16px; }

  .alert-ribbon {
    position: absolute; left: 0; right: 0; bottom: 0;
    display: none; align-items: center; gap: 0;
    pointer-events: auto;
  }
  .alert-ribbon.show { display: flex; }
  .alert-ribbon .tag {
    font-size: 14px; font-weight: 700; letter-spacing: 1px;
    padding: 13px 18px; white-space: nowrap;
    background: var(--red); color: #fff;
  }
  .alert-ribbon .msg {
    flex: 1; min-width: 0;
    font-size: 15px; font-weight: 600; color: #fff;
    padding: 13px 16px;
    background: rgba(18, 18, 18, 0.94);
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .alert-ribbon.broadcast .tag { background: var(--amber); color: #141414; }
  .alert-ribbon .ack {
    font-family: var(--sans);
    font-size: 13px; font-weight: 700; letter-spacing: 1px;
    padding: 13px 18px; border: 0; cursor: pointer;
    background: #2e2e2e; color: #fff;
  }
  .alert-ribbon .ack:hover { background: #3e3e3e; }

  /* ==================== Bottom telemetry tiles (1360 × 187) ==================== */
  .lower-strip {
    position: absolute;
    left: 20px; top: 873px; width: 1360px; height: 187px;
    display: grid;
    grid-template-columns: 1.15fr 1.15fr 1fr;
    gap: 12px;
  }
  .hud-card {
    background: var(--tile);
    border-top: 3px solid var(--frame);
    padding: 14px 16px;
    display: flex; flex-direction: column;
    min-width: 0; overflow: hidden;
  }
  .hud-card.hid { border-top-color: var(--teal); }
  .hud-card.sub { border-top-color: var(--green); }
  .hud-card.aux { border-top-color: var(--blue-dk); }
  .hud-card.alert-card { border-top-color: var(--red); background: #2a1512; }

  .card-title {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    font-size: 12px; font-weight: 600; letter-spacing: 1.6px; text-transform: uppercase;
    color: var(--muted);
  }
  .card-title .pill {
    font-family: var(--mono);
    font-size: 11px; font-weight: 700; padding: 2px 8px;
    background: #2e2e2e; color: var(--ink-dim); text-transform: uppercase;
  }
  .card-title .pill.busy { background: var(--teal); color: #051f1e; }
  .card-title .pill.ok { background: var(--green); color: #0a1c02; }
  .card-title .pill.err { background: var(--red); color: #fff; }
  .card-title .pill:empty { display: none; }

  .hid-main {
    display: flex; align-items: baseline; justify-content: space-between; gap: 10px;
    margin: 12px 0 10px;
  }
  .hid-big {
    font-family: var(--sans);
    font-size: 36px; font-weight: 300; line-height: 1; color: var(--ink);
    font-variant-numeric: tabular-nums;
  }
  .hid-big strong { font-weight: 600; }
  .hid-unit { font-size: 16px; color: var(--muted); margin-left: 6px; }
  .hid-eta {
    font-family: var(--mono);
    font-size: 15px; font-weight: 700; color: var(--teal);
  }
  .hid-last {
    font-family: var(--mono);
    font-size: 13px; color: var(--ink-dim);
    margin-top: 10px;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }

  .sub-files {
    display: flex; flex-wrap: wrap; gap: 8px; align-content: flex-start;
    margin-top: 12px; flex: 1; overflow: hidden;
  }
  .file-chip {
    display: inline-flex; align-items: center; gap: 8px;
    padding: 5px 11px;
    background: rgba(96, 169, 23, 0.16);
    border-left: 3px solid var(--green);
    font-family: var(--mono);
    font-size: 13px; font-weight: 700; color: #b8e38d;
    height: 30px;
  }
  .file-chip span { color: var(--muted); font-weight: 400; font-size: 12px; }
  .empty-dash { color: #525252; font-family: var(--mono); font-size: 22px; font-weight: 300; margin-top: 4px; }

  .aux-grid {
    display: grid; grid-template-columns: 1fr 1fr; gap: 12px;
    margin-top: 14px; flex: 1; align-items: center;
  }
  .aux-stat { display: flex; flex-direction: column; gap: 4px; }
  .aux-num {
    font-family: var(--sans);
    font-size: 32px; font-weight: 300; line-height: 1; color: var(--ink);
    font-variant-numeric: tabular-nums;
  }
  .aux-lbl { font-size: 11px; letter-spacing: 1.2px; text-transform: uppercase; color: var(--muted); }
  .alert-body {
    display: none; margin-top: 12px; flex: 1;
    font-size: 15px; line-height: 1.45; font-weight: 600; color: #ffb4ab;
    overflow: hidden;
  }
  .hud-card.alert-card .aux-grid { display: none; }
  .hud-card.alert-card .alert-body { display: block; }

  /* ==================== Right transcript sidebar (500 × 968) ==================== */
  .sidebar {
    position: absolute;
    left: 1400px; top: 92px; width: 500px; height: 968px;
    background: #161616;
    border-left: 3px solid var(--purple);
    display: flex; flex-direction: column;
    overflow: hidden;
  }
  .sidebar-head {
    padding: 13px 16px;
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    background: #1c1c1c;
    border-bottom: 1px solid #000;
  }
  .sidebar-head strong {
    font-size: 12px; letter-spacing: 2px; text-transform: uppercase; color: var(--ink);
    display: inline-flex; align-items: center; gap: 10px; font-weight: 600;
  }
  .sidebar-head strong .sq { width: 10px; height: 10px; background: var(--purple); }
  .sidebar-meta {
    font-family: var(--mono);
    font-size: 12px; color: var(--muted);
  }
  .stream {
    flex: 1;
    overflow-y: auto;
    padding: 10px 12px;
    display: flex; flex-direction: column; gap: 8px;
    scrollbar-width: none;
  }
  .stream::-webkit-scrollbar { display: none; }

  .entry {
    background: var(--tile-hi);
    border-left: 4px solid var(--blue);
    padding: 9px 12px;
  }
  .entry.thinking { border-left-color: var(--purple); background: #211d28; }
  .entry.text { border-left-color: var(--green); background: #1d261c; }
  .entry.tool_start { border-left-color: var(--blue); }
  .entry.tool_end { border-left-color: var(--teal); padding: 7px 12px; }
  .entry.tool_end.err { border-left-color: var(--red); background: #331512; }
  .entry.raise_hand, .entry.suspend { border-left-color: var(--red); background: #3b1512; }
  .entry.broadcast, .entry.context, .entry.prompt { border-left-color: var(--amber); background: #2c2210; }
  .entry.state, .entry.notepad, .entry.timer { border-left-color: #4a4a4a; padding: 6px 12px; }

  .e-head {
    display: flex; justify-content: space-between; align-items: baseline; gap: 10px;
    margin-bottom: 4px;
  }
  .e-head.solo { margin-bottom: 0; }
  .e-title {
    font-family: var(--mono);
    font-weight: 700; font-size: 12px; color: var(--ink); letter-spacing: 0.4px;
  }
  .entry.thinking .e-title { color: #d69fff; }
  .entry.text .e-title { color: #9dd86a; }
  .entry.tool_start .e-title { color: #7dbbff; }
  .entry.tool_end .e-title { color: #6fd5d3; }
  .entry.tool_end.err .e-title { color: #ff8a80; }
  .entry.raise_hand .e-title, .entry.suspend .e-title { color: #ff8a80; }
  .entry.broadcast .e-title, .entry.context .e-title, .entry.prompt .e-title { color: #f5c66a; }
  .e-time {
    font-family: var(--mono);
    font-size: 11px; color: var(--muted); white-space: nowrap;
  }

  .e-body {
    margin: 0;
    white-space: pre-wrap;
    word-break: break-word;
    font-size: 13.5px;
    line-height: 1.52;
    color: var(--ink-dim);
  }
  .entry.thinking .e-body { color: #e1c9f7; font-size: 13px; }
  .entry.text .e-body { color: #ddf2cb; }
  .entry.tool_start .e-body,
  .entry.tool_end .e-body {
    font-family: var(--mono);
    font-size: 12px;
    color: #b4d0ee;
    display: -webkit-box; -webkit-line-clamp: 6; -webkit-box-orient: vertical; overflow: hidden;
  }
</style>
</head>
<body>

<header class="topbar">
  <div class="top-left">
    <span id="liveChip" class="live-chip"><span class="sq"></span><span id="liveText">STANDBY</span></span>
    <div class="brand-group">
      <span id="contestTitle" class="contest-title">OIAIC</span>
      <span id="seatTag" class="seat-tag"></span>
      <span id="modelTag" class="model-tag"></span>
    </div>
  </div>

  <div class="clock-wrap">
    <div id="clockTime" class="clock-time">00:00:00</div>
    <div id="clockSub" class="clock-sub"></div>
  </div>

  <div class="top-metrics">
    <div class="metric-box">
      <span class="metric-label">Context</span>
      <span id="ctxVal" class="metric-val">0%</span>
      <div class="bar-track"><div id="ctxFill" class="bar-fill"></div></div>
    </div>
    <div class="metric-box">
      <span class="metric-label">Tools / Cost</span>
      <span id="toolsVal" class="metric-val">0 · $0.00</span>
    </div>
  </div>
</header>

<section id="vmFrame" class="vm-frame">
  <img id="screenFeed" class="screen-feed" alt="" />
  <div id="cutoutHint" class="vm-cutout-hint show">
    <strong>1360 × 765 (16:9)</strong>
    <span>X=20 · Y=92 · W=1360 · H=765</span>
  </div>
  <div id="alertRibbon" class="alert-ribbon">
    <span id="alertTag" class="tag"></span>
    <span id="alertMsg" class="msg"></span>
    <button id="alertAck" class="ack" style="display:none">ACK</button>
  </div>
</section>

<section class="lower-strip">
  <div class="hud-card hid">
    <div class="card-title">
      <span>HID</span>
      <span id="hidPill" class="pill">IDLE</span>
    </div>
    <div class="hid-main">
      <span id="hidBig" class="hid-big"><strong>0</strong><span class="hid-unit">keys</span></span>
      <span id="hidEta" class="hid-eta"></span>
    </div>
    <div class="bar-track"><div id="hidFill" class="bar-fill busy"></div></div>
    <div id="hidLast" class="hid-last"></div>
  </div>

  <div class="hud-card sub">
    <div class="card-title">
      <span>Submissions</span>
      <span id="subPill" class="pill">0</span>
    </div>
    <div id="subFiles" class="sub-files"><span class="empty-dash">—</span></div>
  </div>

  <div id="statusCard" class="hud-card aux">
    <div class="card-title">
      <span id="auxTitle">Telemetry</span>
      <span id="statePill" class="pill"></span>
    </div>
    <div class="aux-grid">
      <div class="aux-stat">
        <span id="notepadNum" class="aux-num">0</span>
        <span class="aux-lbl">Notepad</span>
      </div>
      <div class="aux-stat">
        <span id="timerNum" class="aux-num">0</span>
        <span class="aux-lbl">Timers</span>
      </div>
    </div>
    <div id="alertBody" class="alert-body"></div>
  </div>
</section>

<aside class="sidebar">
  <div class="sidebar-head">
    <strong><span class="sq"></span>Mind Stream</strong>
    <span id="streamMeta" class="sidebar-meta">0</span>
  </div>
  <div id="stream" class="stream"></div>
</aside>

<script>
(function () {
'use strict';
var params = new URLSearchParams(location.search);
var requestedSeat = params.get('seat') || '';
var customTitle = params.get('title') || 'OIAIC';
var embedScreen = params.get('screen') === '1';
var hideThinking = params.get('hideThinking') === '1';
if (params.get('bg') === 'solid') document.body.classList.add('solid-bg');
if (params.get('guide') === '1') document.body.classList.add('guide-mode');
document.getElementById('contestTitle').textContent = customTitle;

var MAX_STREAM_ENTRIES = 60;
var latestStatus = null;
var activeSeatId = requestedSeat;
var hidPeakKeys = 1;
var lastSeq = 0;
var lastBroadcastMsg = '';
var statusRefreshTimer = null;
var transcriptInFlight = false;
var transcriptDirty = false;
var screenInterval = 1100;
var screenTimer = null;

function $(id) { return document.getElementById(id); }
function esc(str) {
  return String(str).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}
function fmtClock(ms) {
  var s = Math.max(0, Math.floor(ms / 1000));
  var h = String(Math.floor(s / 3600)).padStart(2, '0');
  var m = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  var sec = String(s % 60).padStart(2, '0');
  return h + ':' + m + ':' + sec;
}
function fmtEta(ms) {
  if (!ms || ms <= 0) return '';
  if (ms < 1000) return ms + 'ms';
  var s = Math.round(ms / 1000);
  if (s < 60) return s + 's';
  return Math.floor(s / 60) + 'm' + (s % 60) + 's';
}
function fmtBytes(b) {
  if (b < 1024) return b + 'B';
  return (b / 1024).toFixed(1) + 'KB';
}

function updateClock() {
  if (!latestStatus) return;
  var el = $('clockTime');
  var sub = $('clockSub');
  var rem = latestStatus.durationMs;
  if (latestStatus.phase === 'running' && latestStatus.endsAt) {
    rem = Math.max(0, latestStatus.endsAt - Date.now());
    el.textContent = fmtClock(rem);
    sub.textContent = '+' + fmtClock(Date.now() - latestStatus.startedAt);
  } else if (latestStatus.phase === 'idle' || latestStatus.phase === 'preparing') {
    el.textContent = fmtClock(latestStatus.durationMs);
    sub.textContent = '';
  } else {
    rem = 0;
    el.textContent = '00:00:00';
    sub.textContent = '';
  }
  el.className = 'clock-time' + (latestStatus.phase === 'running' && rem <= 300000 ? ' crit' : latestStatus.phase === 'running' && rem <= 900000 ? ' warn' : '');
}

function pickSeat(status) {
  if (!status.seats || status.seats.length === 0) return null;
  if (requestedSeat) {
    return status.seats.find(function (s) { return s.contestantId === requestedSeat; }) || status.seats[0];
  }
  return status.seats[0];
}

function renderStatus(status) {
  latestStatus = status;
  updateClock();

  var liveChip = $('liveChip');
  var liveText = $('liveText');
  if (status.phase === 'running') {
    liveChip.className = 'live-chip running';
    liveText.textContent = 'LIVE';
  } else if (status.phase === 'finished' || status.phase === 'finishing') {
    liveChip.className = 'live-chip finished';
    liveText.textContent = 'END';
  } else {
    liveChip.className = 'live-chip' + (status.phase === 'preparing' ? ' ready' : '');
    liveText.textContent = status.phase === 'preparing' ? 'READY' : 'STANDBY';
  }

  var seat = pickSeat(status);
  if (!seat) {
    $('seatTag').textContent = '';
    $('modelTag').textContent = '';
    return;
  }
  if (activeSeatId !== seat.contestantId) {
    activeSeatId = seat.contestantId;
    resetStream();
  }

  $('seatTag').textContent = seat.contestantId;
  $('modelTag').textContent = (seat.model || '') + (seat.thinkingLevel ? ' · ' + seat.thinkingLevel : '');

  var m = seat.metrics || {};
  var ctxPct = Math.min(100, Math.round((m.contextRatio || 0) * 100));
  var compacts = m.compactions || 0;
  $('ctxVal').textContent = compacts > 0 ? (ctxPct + '% · ×' + compacts) : (ctxPct + '%');
  var ctxFill = $('ctxFill');
  ctxFill.style.width = ctxPct + '%';
  ctxFill.className = 'bar-fill' + (ctxPct >= 88 ? ' crit' : ctxPct >= 75 ? ' warn' : '');

  var costStr = m.totalCost ? ('$' + m.totalCost.toFixed(2)) : '$0.00';
  $('toolsVal').textContent = (m.toolCalls || 0) + ' · ' + costStr;

  var vmFrame = $('vmFrame');
  vmFrame.className = 'vm-frame' + (seat.attention ? ' attention' : '');

  var ribbon = $('alertRibbon');
  var alertTag = $('alertTag');
  var alertMsg = $('alertMsg');
  var ackBtn = $('alertAck');
  if (seat.pendingHandRaise) {
    ribbon.className = 'alert-ribbon show';
    alertTag.textContent = '✋ 举手上报';
    alertMsg.textContent = seat.pendingHandRaise.message;
    ackBtn.style.display = 'block';
  } else if (seat.state === 'suspended') {
    ribbon.className = 'alert-ribbon show';
    alertTag.textContent = '提前交卷';
    alertMsg.textContent = seat.stateReason && seat.stateReason !== 'early_submit' ? seat.stateReason : seat.contestantId;
    ackBtn.style.display = 'none';
  } else if (lastBroadcastMsg) {
    ribbon.className = 'alert-ribbon show broadcast';
    alertTag.textContent = 'BROADCAST';
    alertMsg.textContent = lastBroadcastMsg;
    ackBtn.style.display = 'none';
  } else {
    ribbon.className = 'alert-ribbon';
  }

  var remKeys = m.hidRemainingKeys || 0;
  var remActs = m.hidRemainingActions || 0;
  if (remKeys > hidPeakKeys) hidPeakKeys = remKeys;
  if (remKeys === 0) hidPeakKeys = 1;
  var hidPill = $('hidPill');
  hidPill.textContent = remActs > 0 ? (remActs + ' OP') : 'IDLE';
  hidPill.className = 'pill' + (remActs > 0 ? ' busy' : ' ok');
  $('hidBig').innerHTML = '<strong>' + remKeys + '</strong><span class="hid-unit">keys</span>';
  $('hidEta').textContent = remKeys > 0 ? fmtEta(m.hidEstimatedRemainingMs) : '';
  $('hidFill').style.width = remKeys > 0 ? Math.round((remKeys / hidPeakKeys) * 100) + '%' : '0%';
  var lastHid = (seat.recentEvents || []).slice().reverse().find(function (e) { return e.type && e.type.indexOf('hid.') === 0; });
  $('hidLast').textContent = (lastHid && lastHid.summary) || '';

  var files = seat.submissionFiles || [];
  var subPill = $('subPill');
  subPill.textContent = String(files.length);
  subPill.className = 'pill' + (files.length > 0 ? ' ok' : '');
  var subEl = $('subFiles');
  if (files.length === 0) {
    subEl.innerHTML = '<span class="empty-dash">—</span>';
  } else {
    subEl.innerHTML = files.map(function (f) {
      return '<span class="file-chip">' + esc(f.path) + ' <span>' + esc(fmtBytes(f.bytes)) + '</span></span>';
    }).join('');
  }

  $('notepadNum').textContent = String(m.notepadChars || 0);
  $('timerNum').textContent = String(m.activeTimers || 0);

  var statusCard = $('statusCard');
  var auxTitle = $('auxTitle');
  var statePill = $('statePill');
  var alertBody = $('alertBody');
  if (seat.attention && seat.attentionReasons && seat.attentionReasons.length) {
    statusCard.className = 'hud-card alert-card';
    auxTitle.textContent = 'Attention';
    statePill.textContent = seat.state;
    statePill.className = 'pill err';
    alertBody.textContent = seat.attentionReasons.join(' · ');
  } else {
    statusCard.className = 'hud-card aux';
    auxTitle.textContent = 'Workspace';
    statePill.textContent = seat.state === 'running' ? '' : seat.state;
    statePill.className = 'pill';
    alertBody.textContent = '';
  }
}

/* ---------------- incremental transcript stream ---------------- */

function entryVisible(e) {
  if (hideThinking && e.kind === 'thinking') return false;
  if (e.kind === 'state') return false;
  if (e.kind === 'prompt') return false;
  if (e.kind === 'tool_end' && e.toolName === 'look' && !e.isError) return false;
  return true;
}

function compactTitle(e) {
  switch (e.kind) {
    case 'thinking': return 'THINK';
    case 'text': return 'OUT';
    case 'tool_start': return e.toolName || 'tool';
    case 'tool_end': return (e.isError ? '✗ ' : '✓ ') + (e.toolName || 'tool');
    case 'raise_hand': return '✋ 举手上报';
    case 'suspend': return '提前交卷';
    case 'broadcast': return 'BROADCAST';
    case 'context': return e.title;
    case 'notepad': return 'notepad';
    case 'timer': return 'timer';
    default: return e.title;
  }
}

function compactBody(e) {
  var body = e.content || '';
  if (e.kind === 'tool_start') {
    if (e.toolName === 'look' || e.toolName === 'cancel_input') return '';
    try {
      var obj = JSON.parse(body);
      if (e.toolName === 'type' && typeof obj.text === 'string') return obj.text;
      if (e.toolName === 'click') return '(' + obj.x + ', ' + obj.y + ')' + (obj.button && obj.button !== 'left' ? ' ' + obj.button : '') + (obj.count > 1 ? ' ×' + obj.count : '');
      if (e.toolName === 'press' && Array.isArray(obj.key)) return obj.key.join('+') + (obj.count > 1 ? ' ×' + obj.count : '');
      if (e.toolName === 'wait') return obj.seconds !== undefined ? (obj.seconds + 's') : '';
      if (e.toolName === 'raise_hand' && obj.message) return obj.message;
      if (e.toolName === 'suspend') return obj.note || '';
    } catch {}
  }
  return body;
}

function entryNode(e) {
  var dur = e.durationMs !== undefined ? ' · ' + e.durationMs + 'ms' : '';
  var time = new Date(e.at).toLocaleTimeString();
  var body = compactBody(e);

  var div = document.createElement('div');
  div.className = 'entry ' + e.kind + (e.isError ? ' err' : '');
  div.setAttribute('data-seq', String(e.seq));
  var html = '<div class="e-head' + (body ? '' : ' solo') + '"><span class="e-title">' + esc(compactTitle(e)) + '</span>' +
    '<span class="e-time">' + esc(time + dur) + '</span></div>';
  if (body) html += '<pre class="e-body">' + esc(body) + '</pre>';
  div.innerHTML = html;
  return div;
}

function resetStream() {
  lastSeq = 0;
  $('stream').innerHTML = '';
  refreshTranscript(true);
}

function appendEntries(entries) {
  var el = $('stream');
  var added = false;
  for (var i = 0; i < entries.length; i++) {
    var e = entries[i];
    if (e.seq <= lastSeq) continue;
    lastSeq = e.seq;
    if (!entryVisible(e)) continue;
    el.appendChild(entryNode(e));
    added = true;
  }
  while (el.children.length > MAX_STREAM_ENTRIES) {
    el.removeChild(el.firstChild);
  }
  if (added) el.scrollTop = el.scrollHeight;
}

function refreshTranscript(full) {
  if (!activeSeatId) return;
  if (transcriptInFlight) { transcriptDirty = true; return; }
  transcriptInFlight = true;
  var q = full || lastSeq === 0 ? 'limit=' + MAX_STREAM_ENTRIES : 'since=' + lastSeq + '&limit=' + MAX_STREAM_ENTRIES;
  fetch('/seats/' + encodeURIComponent(activeSeatId) + '/transcript?' + q)
    .then(function (res) { return res.ok ? res.json() : null; })
    .then(function (data) {
      transcriptInFlight = false;
      if (!data || !data.ok) return;
      $('streamMeta').textContent = String(data.total || 0);
      var entries = data.entries || [];
      if (full || lastSeq === 0) {
        $('stream').innerHTML = '';
        lastSeq = 0;
        appendEntries(entries);
      } else {
        appendEntries(entries);
      }
      if (transcriptDirty) { transcriptDirty = false; refreshTranscript(false); }
    })
    .catch(function () { transcriptInFlight = false; });
}

/* ---------------- screen embed ---------------- */

function refreshScreen() {
  if (!embedScreen || !activeSeatId) return;
  var img = $('screenFeed');
  var hint = $('cutoutHint');
  fetch('/seats/' + encodeURIComponent(activeSeatId) + '/screen.png?t=' + Date.now())
    .then(function (res) {
      if (!res.ok) throw new Error('http ' + res.status);
      return res.blob();
    })
    .then(function (blob) {
      var url = URL.createObjectURL(blob);
      if (img._prev) URL.revokeObjectURL(img._prev);
      img._prev = url;
      img.src = url;
      img.style.display = 'block';
      hint.classList.remove('show');
      if (screenInterval !== 1100) {
        screenInterval = 1100;
        restartScreenTimer();
      }
    })
    .catch(function () {
      if (screenInterval < 8000) {
        screenInterval = Math.min(8000, screenInterval * 2);
        restartScreenTimer();
      }
    });
}
function restartScreenTimer() {
  if (screenTimer) clearInterval(screenTimer);
  if (embedScreen) screenTimer = setInterval(refreshScreen, screenInterval);
}

/* ---------------- status refresh (ws-driven + slow fallback) ---------------- */

function refreshStatus() {
  fetch('/status')
    .then(function (res) { return res.ok ? res.json() : null; })
    .then(function (status) { if (status) renderStatus(status); })
    .catch(function () {});
}
function scheduleStatusRefresh() {
  if (statusRefreshTimer) return;
  statusRefreshTimer = setTimeout(function () {
    statusRefreshTimer = null;
    refreshStatus();
  }, 180);
}

/* ---------------- wiring ---------------- */

$('alertAck').addEventListener('click', function () {
  if (!activeSeatId) return;
  fetch('/seats/' + encodeURIComponent(activeSeatId) + '/ack-hand', { method: 'POST' })
    .then(function () { refreshStatus(); })
    .catch(function () {});
});

restartScreenTimer();
setInterval(updateClock, 250);
setInterval(function () { refreshTranscript(false); }, 5000);
setInterval(refreshStatus, 15000);

var ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
ws.onmessage = function (ev) {
  var msg;
  try { msg = JSON.parse(ev.data); } catch { return; }
  if (msg.type === 'proctor.snapshot') {
    renderStatus(msg.status);
    refreshTranscript(false);
  } else if (msg.type === 'proctor.broadcast') {
    if (!activeSeatId || msg.target === 'all' || msg.target === activeSeatId) {
      lastBroadcastMsg = msg.message;
      clearTimeout(window._bcTimer);
      window._bcTimer = setTimeout(function () { lastBroadcastMsg = ''; refreshStatus(); }, 18000);
    }
    scheduleStatusRefresh();
    refreshTranscript(false);
  } else if (msg.type === 'proctor.seat.event') {
    if (msg.contestantId === activeSeatId) refreshTranscript(false);
    scheduleStatusRefresh();
  } else {
    scheduleStatusRefresh();
  }
};
ws.onclose = function () {
  setTimeout(function () { location.reload(); }, 5000);
};
refreshStatus();
})();
</script>
</body>
</html>`;
