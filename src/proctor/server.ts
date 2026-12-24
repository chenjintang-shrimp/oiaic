/**
 * External Proctor HTTP + WebSocket control plane and live monitoring dashboard.
 *
 * Endpoints:
 *   GET    /                       Live dashboard HTML (pre-contest config + live monitor + screenshot viewer)
 *   GET    /status                 JSON snapshot (clock, seats, [值得注意] flags, memory, files)
 *   GET    /magpie/models          Live model metadata catalog from local Magpie gateway
 *   POST   /config                 Update duration / reminders / RSS threshold (phase === "idle" only)
 *   POST   /seats                  Add or update a seat with Magpie model selection (phase === "idle" only)
 *   DELETE /seats/:id              Remove a seat (phase === "idle" only)
 *   POST   /prepare                Spawn & connect worker subprocesses without starting the clock
 *   POST   /start                  Coordinated contest start (starts the authoritative countdown)
 *   POST   /stop                   Force finish + freeze submission SHA-256 hashes
 *   POST   /broadcast              { message, contestantId?, from? }
 *   GET    /seats/:id/screen.png   On-demand live PNG screenshot (never cached in master)
 *   POST   /seats/:id/cancel-input Immediately abort a seat's HID queue
 *   POST   /seats/:id/abort        Terminate one seat worker
 *   WS     /ws                     Real-time ProctorEvent + snapshot push
 */
import { writeFileSync } from "node:fs";
import type { ThinkingLevel } from "@earendil-works/pi-ai";
import type { ContestProctor, SeatConfig } from "./proctor.js";
import {
  parseContestConfig,
  type ContestFileConfig,
  type ContestSeatFileConfig,
} from "./config.js";
import { OBS_OVERLAY_HTML } from "./obs-overlay.js";
import { handleMcpSeatRequest } from "./mcp.js";
import {
  inferMagpieWireApi,
  probeMagpie,
  resolveMagpieOrigin,
  type MagpieWireApi,
} from "./magpie.js";

import {
  createDefaultHypervisorRegistry,
  type CloneMode,
  type HypervisorKind,
  type HypervisorRegistry,
} from "../hypervisor/index.js";

export interface ProctorServerOptions {
  host?: string;
  port?: number;
  /** Magpie gateway origin used by `/magpie/models` and newly configured seats. */
  magpieBaseUrl?: string;
  /** Optional Magpie API key. */
  magpieApiKey?: string;
  /** Optional JSON file path backing this contest (enables one-click save back to disk). */
  configPath?: string;
  /** Hypervisor driver registry (defaults to built-in registry). */
  hypervisors?: HypervisorRegistry;
  /** Optional template search directories forwarded to hypervisor discovery. */
  vmSearchDirs?: string[];
  /** Destination root for newly cloned seat VMs. */
  vmDestRootDir?: string;
  /** Default RFB settings used when adding a new seat from the dashboard. */
  defaultRfb?: {
    host?: string;
    port?: number;
    password?: string;
  };
}

export interface ProctorServer {
  port: number;
  url: string;
  close(): void;
}

interface WsData {
  proctorClient: true;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

const DASHBOARD_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>OIAIC 外部监考台</title>
<style>
  :root {
    --bg: #0f1117; --card: #171a23; --card2: #12151e; --border: #262b38; --text: #e6ebf5;
    --muted: #8b95a9; --ok: #34d399; --warn: #f59e0b; --danger: #ef4444; --accent: #60a5fa;
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); }
  header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; padding: 14px 20px; border-bottom: 1px solid var(--border); background: #131620; }
  .clock-box { text-align: center; }
  .clock { font-size: 24px; font-weight: 700; font-variant-numeric: tabular-nums; letter-spacing: 0.5px; }
  .clock-sub { font-size: 11px; color: var(--muted); }
  .pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; background: #232838; white-space: nowrap; }
  .pill.attention { background: rgba(239, 68, 68, 0.2); color: #fca5a5; border: 1px solid var(--danger); max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .pill.running { background: rgba(52, 211, 153, 0.16); color: var(--ok); }
  .pill.idle, .pill.suspended { background: rgba(245, 158, 11, 0.18); color: #fcd34d; }
  .pill.model { background: rgba(96, 165, 250, 0.14); color: #93c5fd; border: 1px solid rgba(96, 165, 250, 0.35); }
  button { background: #23293a; color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 6px 12px; cursor: pointer; font-size: 13px; white-space: nowrap; }
  button:hover:not(:disabled) { background: #2d354a; }
  button:disabled { opacity: 0.42; cursor: not-allowed; }
  button.primary { background: #2563eb; border-color: #3b82f6; }
  button.primary:hover:not(:disabled) { background: #1d4ed8; }
  button.danger { background: #991b1b; border-color: #ef4444; }
  button.danger:hover:not(:disabled) { background: #b91c1c; }
  .bar { display: flex; flex-wrap: wrap; gap: 8px; padding: 12px 20px; border-bottom: 1px solid var(--border); background: var(--card2); align-items: center; }
  input, select { background: var(--card); color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 6px 10px; font-size: 13px; }
  input:focus, select:focus { outline: 1px solid var(--accent); border-color: var(--accent); }
  .grow { flex: 1; min-width: 220px; }
  .panel { margin: 14px 20px 0; background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; }
  .panel h3 { margin: 0 0 10px; font-size: 14px; display: flex; align-items: center; justify-content: space-between; gap: 10px; }
  .form-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 10px; align-items: end; }
  .field { display: flex; flex-direction: column; gap: 4px; }
  .field label { font-size: 11px; color: var(--muted); }
  .field.wide { grid-column: span 2; }
  .hint { font-size: 12px; color: var(--muted); margin-top: 8px; }
  .toast { font-size: 12px; color: var(--ok); margin-left: 8px; }
  .toast.err { color: #fca5a5; }
  .tab-group { display: inline-flex; border: 1px solid var(--border); border-radius: 6px; overflow: hidden; }
  .tab-group button { border: 0; border-radius: 0; padding: 4px 10px; font-size: 12px; background: var(--card2); }
  .tab-group button.active { background: #2563eb; color: #fff; }
  textarea.json-editor { width: 100%; min-height: 290px; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12px; line-height: 1.5; background: #10131a; color: #dbeafe; border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; resize: vertical; tab-size: 2; }
  textarea.json-editor:focus { outline: 1px solid var(--accent); border-color: var(--accent); }
  main { padding: 14px 20px 24px; display: grid; grid-template-columns: repeat(auto-fill, minmax(400px, 1fr)); gap: 14px; }
  .seat { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 14px; display: flex; flex-direction: column; gap: 10px; min-width: 0; overflow: hidden; }
  .seat.attention { border-color: var(--danger); box-shadow: 0 0 0 1px rgba(239, 68, 68, 0.35); }
  .row { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
  .row > div { min-width: 0; max-width: 100%; }
  .meta { font-size: 12px; color: var(--muted); display: grid; grid-template-columns: 1fr 1fr; gap: 5px 12px; }
  .meta > div { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .events { font-family: ui-monospace, monospace; font-size: 11px; color: var(--muted); max-height: 110px; overflow: auto; background: #10131a; border-radius: 6px; padding: 6px 8px; }
  /* Persistent on-demand screenshot modal (never clobbered by seat re-renders) */
  .modal-backdrop { position: fixed; inset: 0; background: rgba(6, 8, 13, 0.78); display: none; align-items: center; justify-content: center; padding: 20px; z-index: 50; }
  .modal-backdrop.open { display: flex; }
  .modal { background: var(--card); border: 1px solid var(--border); border-radius: 12px; max-width: 1100px; width: 100%; padding: 16px; display: flex; flex-direction: column; gap: 12px; box-shadow: 0 24px 64px rgba(0, 0, 0, 0.6); }
  .modal img { width: 100%; max-height: 72vh; object-fit: contain; background: #090b10; border-radius: 8px; border: 1px solid var(--border); }
  .modal-error { padding: 24px; text-align: center; color: #fca5a5; background: #10131a; border-radius: 8px; border: 1px solid var(--border); display: none; }
  .transcript-list { max-height: 70vh; overflow-y: auto; display: flex; flex-direction: column; gap: 8px; background: #0d1017; border: 1px solid var(--border); border-radius: 8px; padding: 10px; }
  .t-item { border: 1px solid var(--border); border-left: 3px solid var(--accent); border-radius: 6px; background: #151923; padding: 8px 10px; }
  .t-item.thinking { border-left-color: #a855f7; background: #161424; }
  .t-item.text { border-left-color: #22c55e; }
  .t-item.tool_start { border-left-color: #3b82f6; }
  .t-item.tool_end { border-left-color: #06b6d4; }
  .t-item.tool_end.err { border-left-color: #ef4444; background: #221417; }
  .t-item.broadcast, .t-item.context, .t-item.prompt { border-left-color: #f59e0b; background: #1f1b13; }
  .t-item.raise_hand, .t-item.suspend { border-left-color: #f43f5e; background: #26141b; }
  .hand-banner { background: #2a161d; border: 1px solid #f43f5e; border-radius: 8px; padding: 8px 10px; font-size: 12px; display: flex; flex-direction: column; gap: 6px; }
  .hand-banner strong { color: #fda4af; }
  .t-item.state, .t-item.notepad, .t-item.timer { border-left-color: #64748b; }
  .t-head { display: flex; justify-content: space-between; gap: 8px; font-size: 11px; color: var(--muted); margin-bottom: 4px; }
  .t-head strong { color: var(--text); font-size: 12px; }
  .t-body { margin: 0; white-space: pre-wrap; word-break: break-word; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12px; line-height: 1.5; color: #dbeafe; }
  .t-item.thinking .t-body { color: #d8b4fe; }
  .t-item.text .t-body { font-family: inherit; color: #eef2ff; }
</style>
</head>
<body>
<header>
  <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
    <strong>OIAIC 外部监考系统</strong>
    <span id="phaseBadge" class="pill">未开考</span>
    <span id="attnSummary" class="pill" style="display:none"></span>
    <span id="masterMem" style="font-size:12px;color:var(--muted)"></span>
  </div>
  <div class="clock-box">
    <div class="clock" id="clock">04:00:00</div>
    <div class="clock-sub" id="clockSub">未开考 · 倒计时待命</div>
  </div>
  <div style="display:flex;gap:8px;flex-wrap:wrap">
    <button id="btnPrepare" onclick="doPrepare()">准备席位</button>
    <button id="btnStart" class="primary" onclick="doStart()">统一开考</button>
    <button id="btnStop" class="danger" onclick="doStop()" disabled>结束比赛并封存</button>
  </div>
</header>

<div class="bar">
  <select id="target"><option value="">全员广播</option></select>
  <input id="broadcastInput" class="grow" placeholder="输入监考广播内容（回车或点击发送）" />
  <button id="btnBroadcast" class="primary" onclick="sendBroadcast()">发送广播</button>
  <span id="actionToast" class="toast"></span>
</div>

<section id="configPanel" class="panel">
  <h3>
    <span style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
      <span>考场与 Magpie 模型配置（开考前可修改）</span>
      <span class="tab-group">
        <button id="tabForm" class="active" onclick="setConfigMode('form')">表单模式</button>
        <button id="tabJson" onclick="setConfigMode('json')">JSON 配置</button>
      </span>
      <input id="jsonFileInput" type="file" accept=".json,application/json" style="display:none" onchange="importJsonFile(event)" />
      <button style="padding:4px 9px;font-size:12px" onclick="document.getElementById('jsonFileInput').click()">导入 .json</button>
      <button style="padding:4px 9px;font-size:12px" onclick="exportJsonFile()">导出 .json</button>
    </span>
    <span style="font-size:12px;font-weight:400;color:var(--muted)">
      <span id="magpieStatus">正在连接 Magpie...</span>
      <button style="margin-left:8px;padding:3px 8px;font-size:12px" onclick="loadMagpieModels()">刷新模型池</button>
    </span>
  </h3>
  <div id="configFormView">
  <div class="form-grid" style="margin-bottom:14px;padding-bottom:12px;border-bottom:1px solid var(--border)">
    <div class="field">
      <label>比赛总时长（分钟）</label>
      <input id="cfgDuration" type="number" min="1" step="1" value="240" />
    </div>
    <div class="field wide">
      <label>自动倒计时广播节点（剩余分钟，逗号分隔）</label>
      <input id="cfgReminders" type="text" value="60, 30, 15, 5, 1" />
    </div>
    <div class="field">
      <label>单席内存告警阈值（MB）</label>
      <input id="cfgMaxRss" type="number" min="64" step="64" value="1024" />
    </div>
    <div class="field wide">
      <label>题目目录（可选，克隆时直出到 /mnt/hgfs/problems）</label>
      <input id="cfgProblemsDir" type="text" placeholder="D:/contests/noip2024" />
    </div>
    <div class="field">
      <button class="primary" onclick="saveContestConfig()">应用考场配置</button>
    </div>
  </div>

  <div class="form-grid">
    <div class="field">
      <label>席位 ID (contestantId)</label>
      <input id="seatId" type="text" placeholder="TST-00001" />
    </div>
    <div class="field">
      <label>搜索 Magpie 模型</label>
      <input id="modelSearch" type="text" placeholder="输入关键词过滤，如 claude / gemini / auto" oninput="renderModelOptions()" />
    </div>
    <div class="field wide">
      <label>Magpie 模型选择</label>
      <select id="seatModel" onchange="updateModelHint()"></select>
    </div>
    <div class="field">
      <label>Thinking 档位</label>
      <select id="seatThinking">
        <option value="high">high</option>
        <option value="medium">medium</option>
        <option value="low">low</option>
        <option value="xhigh">xhigh</option>
        <option value="max">max</option>
        <option value="minimal">minimal</option>
        <option value="off">off</option>
      </select>
    </div>
    <div class="field">
      <label>协议路由</label>
      <select id="seatApi">
        <option value="">自动推断</option>
        <option value="anthropic-messages">anthropic-messages</option>
        <option value="google-generative-ai">google-generative-ai</option>
        <option value="openai-responses">openai-responses</option>
        <option value="openai-completions">openai-completions</option>
      </select>
    </div>
    <div class="field">
      <label>VNC Host</label>
      <input id="seatRfbHost" type="text" value="127.0.0.1" />
    </div>
    <div class="field">
      <label>VNC Port</label>
      <input id="seatRfbPort" type="number" value="5900" />
    </div>
    <div class="field">
      <label>VNC 密码（编辑留空则沿用原值）</label>
      <input id="seatRfbPass" type="password" placeholder="默认 / 留空沿用" />
    </div>
    <div class="field wide">
      <label>提交目录（可选，留空自动建 submissions/&lt;id&gt;）</label>
      <input id="seatSubDir" type="text" placeholder="D:/oiaic/TST-00001" />
    </div>
    <div class="field">
      <button class="primary" onclick="saveSeat()">仅保存席位（手动 VNC）</button>
    </div>
  </div>
  <div id="modelMetaHint" class="hint">请选择一个 Magpie 模型查看上下文窗口、视觉与思考能力</div>

  <div style="margin-top:14px;padding-top:12px;border-top:1px solid var(--border)">
    <div class="row" style="margin-bottom:8px">
      <strong style="font-size:13px">从模板/母鸡自动克隆部署 VM（抽象 Hypervisor 后端 + 共享目录隔离 &amp; 非持久化 COW）</strong>
      <span style="font-size:12px;color:var(--muted)">
        <span id="vmMotherStatus">正在扫描可用 VM 模板...</span>
        <button style="margin-left:8px;padding:3px 8px;font-size:12px" onclick="loadMotherVms()">重新扫描模板</button>
      </span>
    </div>
    <div class="form-grid">
      <div class="field wide">
        <label>选择母鸡 / 模板</label>
        <select id="vmMotherSelect" onchange="onMotherChanged()"></select>
      </div>
      <div class="field">
        <label>快照 (Linked Clone)</label>
        <select id="vmSnapshotSelect"></select>
      </div>
      <div class="field">
        <label>克隆模式</label>
        <select id="vmCloneMode">
          <option value="linked">linked（COW 快速链接克隆）</option>
          <option value="full">full（完整独立克隆）</option>
        </select>
      </div>
      <div class="field">
        <label style="display:flex;align-items:center;gap:6px;cursor:pointer;color:var(--text);font-size:12px;margin-bottom:4px">
          <input id="vmNonPersistent" type="checkbox" checked /> 非持久化磁盘 (COW)
        </label>
        <label style="display:flex;align-items:center;gap:6px;cursor:pointer;color:var(--muted);font-size:12px;margin-bottom:6px">
          <input id="vmOverwrite" type="checkbox" /> 覆盖同名已克隆 VM
        </label>
        <button id="btnProvision" class="primary" onclick="provisionSeatFromMother()">克隆模板并新建席位</button>
      </div>
    </div>
    <div id="vmMotherHint" class="hint">将使用上方填写的「席位 ID」「Magpie 模型」「Thinking」「提交目录」自动克隆虚拟机并隔离共享文件夹与独立 VNC 端口</div>
  </div>
  </div>

  <div id="configJsonView" style="display:none">
    <textarea id="jsonEditor" class="json-editor" spellcheck="false"></textarea>
    <div class="row" style="margin-top:10px">
      <span id="jsonHint" class="hint" style="margin:0">可直接编辑或粘贴完整的 contest.json（与 CLI <code>--config</code> 格式完全一致）</span>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button onclick="loadJsonFromServer()">重新拉取当前 JSON</button>
        <button onclick="formatJsonEditor()">格式化 JSON</button>
        <button class="primary" onclick="applyJsonConfig(false)">应用 JSON 配置</button>
        <button id="btnSaveJsonDisk" class="primary" style="display:none" onclick="applyJsonConfig(true)">应用并保存到文件</button>
      </div>
    </div>
  </div>
</section>

<section id="submissionsPanel" class="panel" style="display:none">
  <h3>交卷封存清单（SHA-256）</h3>
  <div id="submissionsBody" class="events" style="max-height:220px"></div>
</section>

<main id="seats"></main>

<div id="screenModal" class="modal-backdrop" onclick="if (event.target === this) closeScreenModal()">
  <div class="modal">
    <div class="row">
      <div>
        <strong id="modalSeatTitle">实时截屏</strong>
        <span id="modalMeta" style="font-size:12px;color:var(--muted);margin-left:8px"></span>
      </div>
      <div style="display:flex;gap:8px;align-items:center">
        <label style="font-size:12px;color:var(--muted);display:flex;align-items:center;gap:4px;cursor:pointer">
          <input id="autoRefreshChk" type="checkbox" onchange="toggleAutoRefresh()" /> 每 3 秒自动刷新
        </label>
        <button class="primary" onclick="refreshScreenModal()">立即刷新</button>
        <a id="modalRawLink" href="#" target="_blank" style="font-size:12px;color:var(--accent);text-decoration:none">打开原图</a>
        <button onclick="closeScreenModal()">关闭</button>
      </div>
    </div>
    <img id="modalImg" alt="Live VM screenshot" />
    <div id="modalError" class="modal-error"></div>
  </div>
</div>

<div id="transcriptModal" class="modal-backdrop" onclick="if (event.target === this) closeTranscriptModal()">
  <div class="modal">
    <div class="row">
      <div>
        <strong id="trSeatTitle">Agent Transcript</strong>
        <span id="trMeta" style="font-size:12px;color:var(--muted);margin-left:8px"></span>
      </div>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <span class="tab-group" id="trFilterGroup">
          <button class="active" onclick="setTrFilter('all', this)">全部</button>
          <button onclick="setTrFilter('thinking', this)">思考</button>
          <button onclick="setTrFilter('text', this)">输出</button>
          <button onclick="setTrFilter('tool', this)">工具</button>
          <button onclick="setTrFilter('system', this)">系统</button>
        </span>
        <label style="font-size:12px;color:var(--muted);display:flex;align-items:center;gap:4px;cursor:pointer">
          <input id="trAutoRefreshChk" type="checkbox" checked onchange="toggleTrAutoRefresh()" /> 实时刷新
        </label>
        <label style="font-size:12px;color:var(--muted);display:flex;align-items:center;gap:4px;cursor:pointer">
          <input id="trAutoScrollChk" type="checkbox" checked /> 滚到底部
        </label>
        <button class="primary" onclick="refreshTranscriptModal()">刷新</button>
        <a id="trDownloadLink" href="#" style="font-size:12px;color:var(--accent);text-decoration:none">下载 JSONL</a>
        <button onclick="closeTranscriptModal()">关闭</button>
      </div>
    </div>
    <div id="trList" class="transcript-list"></div>
  </div>
</div>

<script>
let latest = null;
let magpieModels = [];
let motherVms = [];
let configHydrated = false;
let configMode = 'form';
let modalSeatId = null;
let modalTimer = null;
let trSeatId = null;
let trTimer = null;
let trFilter = 'all';
let trEntries = [];

const PHASE_LABELS = {
  idle: '未开考',
  preparing: '备考连接中',
  running: '考试进行中',
  finishing: '正在封存',
  finished: '已结束',
};

function fmtMs(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = String(Math.floor(s / 3600)).padStart(2, '0');
  const m = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const sec = String(s % 60).padStart(2, '0');
  return h + ':' + m + ':' + sec;
}
function fmtMb(bytes) { return bytes ? (bytes / 1048576).toFixed(1) + ' MB' : '-'; }
function esc(str) { return String(str).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }

function toast(msg, isErr) {
  const el = document.getElementById('actionToast');
  el.textContent = msg;
  el.className = isErr ? 'toast err' : 'toast';
  clearTimeout(el._t);
  el._t = setTimeout(() => { el.textContent = ''; }, 4000);
}

async function api(url, method = 'POST', body = undefined) {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    toast(data.error || ('请求失败 HTTP ' + res.status), true);
    return null;
  }
  await refresh();
  return data;
}

async function doPrepare() {
  toast('正在启动席位子进程并连接 VNC...');
  const data = await api('/prepare', 'POST', {});
  if (data) toast('全部席位已就绪，点击「统一开考」开始倒计时');
}
async function doStart() {
  toast('正在发令开考...');
  const data = await api('/start', 'POST', {});
  if (data) toast('已统一开考，总倒计时启动');
}
async function doStop() {
  const data = await api('/stop', 'POST', {});
  if (data) toast('比赛已结束并完成提交封存');
}
async function sendBroadcast() {
  const input = document.getElementById('broadcastInput');
  const message = input.value.trim();
  if (!message) return;
  const contestantId = document.getElementById('target').value || undefined;
  const data = await api('/broadcast', 'POST', { message, contestantId });
  if (data) {
    input.value = '';
    toast('已广播给 ' + (data.deliveredTo?.length ?? 0) + ' 个席位');
  }
}
document.getElementById('broadcastInput').addEventListener('keydown', e => { if (e.key === 'Enter') sendBroadcast(); });

async function loadMagpieModels() {
  const statusEl = document.getElementById('magpieStatus');
  statusEl.textContent = '正在连接 Magpie...';
  try {
    const res = await fetch('/magpie/models');
    const data = await res.json();
    if (!res.ok || !data.ok) {
      statusEl.textContent = 'Magpie 未连接 (' + (data.error || res.status) + ')';
      magpieModels = [];
      renderModelOptions();
      return;
    }
    magpieModels = data.entries || [];
    const ver = data.version ? ' v' + data.version : '';
    statusEl.textContent = 'Magpie' + ver + ' (' + data.origin + ') · ' + magpieModels.length + ' 个模型';
    renderModelOptions();
  } catch (err) {
    statusEl.textContent = 'Magpie 请求失败: ' + err.message;
  }
}

function renderModelOptions(keepSelected) {
  const sel = document.getElementById('seatModel');
  const prev = keepSelected ?? sel.value;
  const q = document.getElementById('modelSearch').value.trim().toLowerCase();
  const filtered = q
    ? magpieModels.filter(m =>
        m.id.toLowerCase().includes(q) ||
        (m.displayName || '').toLowerCase().includes(q) ||
        (m.label || '').toLowerCase().includes(q))
    : magpieModels;

  if (filtered.length === 0) {
    sel.innerHTML = prev
      ? '<option value="' + esc(prev) + '">' + esc(prev) + '</option>'
      : '<option value="">（无匹配模型，请检查 Magpie 或清空搜索）</option>';
  } else {
    sel.innerHTML = filtered.map(m => {
      const ctx = m.contextWindow ? Math.round(m.contextWindow / 1000) + 'k' : '?';
      const vis = m.vision ? 'vision' : 'text';
      const extra = m.displayName && m.displayName !== m.id ? ' — ' + m.displayName : '';
      return '<option value="' + esc(m.id) + '">' + esc(m.id + extra + ' [' + ctx + ', ' + vis + ']') + '</option>';
    }).join('');
    if (prev && filtered.some(m => m.id === prev)) sel.value = prev;
  }
  updateModelHint();
}

function updateModelHint() {
  const id = document.getElementById('seatModel').value;
  const m = magpieModels.find(x => x.id === id);
  const el = document.getElementById('modelMetaHint');
  if (!m) {
    el.textContent = id ? '模型: ' + id + '（未在 Magpie 列表中，将使用默认元数据）' : '请选择一个 Magpie 模型';
    return;
  }
  const ctx = m.contextWindow ? m.contextWindow.toLocaleString() : '默认';
  const out = m.maxTokens ? m.maxTokens.toLocaleString() : '默认';
  const think = m.reasoningLevels?.length ? m.reasoningLevels.join(' / ') : (m.reasoning ? '支持' : '不支持');
  const price = m.cost ? ('$' + m.cost.input + ' / $' + m.cost.output + ' per 1M') : '未知';
  el.textContent =
    (m.label || m.displayName || m.id) +
    ' · 协议 ' + m.api +
    ' · 上下文 ' + ctx +
    ' · 最大输出 ' + out +
    ' · 视觉 ' + (m.vision ? '支持' : '不支持!') +
    ' · Thinking [' + think + '] · 费用 ' + price;
}

async function saveContestConfig() {
  const durationMinutes = Number(document.getElementById('cfgDuration').value);
  const reminderMinutes = document.getElementById('cfgReminders').value
    .split(/[,，\\s]+/)
    .map(s => Number(s.trim()))
    .filter(n => Number.isFinite(n) && n > 0);
  const maxWorkerRssMb = Number(document.getElementById('cfgMaxRss').value);
  const problemsDir = document.getElementById('cfgProblemsDir').value.trim();
  const data = await api('/config', 'POST', { durationMinutes, reminderMinutes, maxWorkerRssMb, problemsDir });
  if (data) toast('考场配置已更新');
}

function editSeatInForm(id) {
  if (!latest) return;
  const s = latest.seats.find(x => x.contestantId === id);
  if (!s) return;
  document.getElementById('seatId').value = s.contestantId;
  document.getElementById('modelSearch').value = '';
  renderModelOptions(s.model);
  if (s.model) {
    const sel = document.getElementById('seatModel');
    if (![...sel.options].some(o => o.value === s.model)) {
      const opt = document.createElement('option');
      opt.value = s.model;
      opt.textContent = s.model;
      sel.prepend(opt);
    }
    sel.value = s.model;
    updateModelHint();
  }
  if (s.thinkingLevel) document.getElementById('seatThinking').value = s.thinkingLevel;
  document.getElementById('seatRfbHost').value = s.rfb?.host || '127.0.0.1';
  document.getElementById('seatRfbPort').value = s.rfb?.port || 5900;
  document.getElementById('seatRfbPass').value = '';
  document.getElementById('seatSubDir').value = s.submissionDir || '';
  toast('已载入席位 ' + id + ' 到上方表单');
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

async function saveSeat() {
  const contestantId = document.getElementById('seatId').value.trim();
  const model = document.getElementById('seatModel').value.trim();
  if (!contestantId) return toast('请填写席位 ID', true);
  if (!model) return toast('请选择 Magpie 模型', true);
  const thinkingLevel = document.getElementById('seatThinking').value;
  const apiOverride = document.getElementById('seatApi').value || undefined;
  const rfbHost = document.getElementById('seatRfbHost').value.trim() || '127.0.0.1';
  const rfbPort = Number(document.getElementById('seatRfbPort').value) || 5900;
  const rfbPass = document.getElementById('seatRfbPass').value;
  const submissionDir = document.getElementById('seatSubDir').value.trim() || undefined;
  const payload = {
    contestantId,
    model,
    thinkingLevel,
    api: apiOverride,
    rfb: { host: rfbHost, port: rfbPort, ...(rfbPass ? { password: rfbPass } : {}) },
    submissionDir,
  };
  const data = await api('/seats', 'POST', payload);
  if (data) toast('已保存席位 ' + contestantId + ' (' + model + ')');
}

async function deleteSeat(id) {
  const data = await api('/seats/' + encodeURIComponent(id), 'DELETE');
  if (data) toast('已移除席位 ' + id);
}

async function loadMotherVms() {
  const st = document.getElementById('vmMotherStatus');
  st.textContent = '正在扫描可用 VM 模板...';
  try {
    const res = await fetch('/vms/templates');
    const data = await res.json();
    if (!res.ok || !data.ok) {
      st.textContent = '扫描失败: ' + (data.error || res.status);
      motherVms = [];
      renderMotherOptions();
      return;
    }
    motherVms = data.templates || [];
    const driverNames = (data.drivers || []).map(d => d.kind).join(', ');
    st.textContent = '驱动 [' + driverNames + '] · 找到 ' + motherVms.length + ' 台模板';
    renderMotherOptions();
  } catch (err) {
    st.textContent = '扫描异常: ' + err.message;
  }
}

function renderMotherOptions() {
  const sel = document.getElementById('vmMotherSelect');
  if (motherVms.length === 0) {
    sel.innerHTML = '<option value="">（未发现可用 VM 模板）</option>';
    document.getElementById('vmSnapshotSelect').innerHTML = '<option value="">无</option>';
    return;
  }
  sel.innerHTML = motherVms.map((m, idx) =>
    '<option value="' + idx + '">' +
    esc('[' + m.hypervisor + '] ' + m.displayName + ' (' + (m.vcpus || '?') + ' vCPU / ' + (m.memoryMb || '?') + ' MB) — ' + m.id) +
    '</option>'
  ).join('');
  onMotherChanged();
}

function onMotherChanged() {
  const idx = Number(document.getElementById('vmMotherSelect').value);
  const m = motherVms[idx];
  const snapSel = document.getElementById('vmSnapshotSelect');
  const hint = document.getElementById('vmMotherHint');
  if (!m) return;
  if (m.snapshots && m.snapshots.length > 0) {
    snapSel.innerHTML = m.snapshots.map(s => '<option value="' + esc(s) + '">' + esc(s) + '</option>').join('');
    snapSel.value = m.snapshots[m.snapshots.length - 1];
  } else {
    snapSel.innerHTML = '<option value="">（无快照，请选择 full 模式）</option>';
  }
  const shareNote = (m.sharedFolders || []).map(f => f.guestName + ' -> ' + f.hostPath).join(', ') || '无';
  hint.textContent = '后端 ' + m.hypervisor + ' · 原 VNC: ' + (m.vnc?.ip || '127.0.0.1') + ':' + (m.vnc?.port || '?') +
    ' · 原共享目录: ' + shareNote + '（克隆后将自动隔离为席位专属提交目录并分配新端口）';
}

async function provisionSeatFromMother() {
  const idx = Number(document.getElementById('vmMotherSelect').value);
  const m = motherVms[idx];
  const contestantId = document.getElementById('seatId').value.trim();
  const model = document.getElementById('seatModel').value.trim();
  if (!m) return toast('请先选择一个 VM 模板', true);
  if (!contestantId) return toast('请先填写席位 ID (contestantId)', true);
  if (!model) return toast('请先选择一个 Magpie 模型', true);

  const btn = document.getElementById('btnProvision');
  btn.disabled = true;
  toast('正在通过 ' + m.hypervisor + ' 驱动克隆部署席位，请稍候...');
  try {
    const payload = {
      hypervisor: m.hypervisor,
      templateId: m.id,
      contestantId,
      snapshot: document.getElementById('vmSnapshotSelect').value || undefined,
      cloneMode: document.getElementById('vmCloneMode').value,
      nonPersistent: document.getElementById('vmNonPersistent').checked,
      overwrite: document.getElementById('vmOverwrite').checked,
      model,
      thinkingLevel: document.getElementById('seatThinking').value,
      api: document.getElementById('seatApi').value || undefined,
      submissionDir: document.getElementById('seatSubDir').value.trim() || undefined,
      problemsDir: document.getElementById('cfgProblemsDir').value.trim() || undefined,
      vncPassword: document.getElementById('seatRfbPass').value || undefined,
    };
    const data = await api('/vms/provision', 'POST', payload);
    if (data && data.provisioned) {
      toast(
        '已通过 ' + data.provisioned.hypervisor + ' 克隆并注册席位 ' + contestantId +
        ' (VNC :' + data.provisioned.rfb.port + ', COW=' + data.provisioned.nonPersistent + ')'
      );
    }
  } finally {
    btn.disabled = false;
  }
}

async function setConfigMode(mode) {
  configMode = mode;
  document.getElementById('tabForm').className = mode === 'form' ? 'active' : '';
  document.getElementById('tabJson').className = mode === 'json' ? 'active' : '';
  document.getElementById('configFormView').style.display = mode === 'form' ? 'block' : 'none';
  document.getElementById('configJsonView').style.display = mode === 'json' ? 'block' : 'none';
  if (mode === 'json') {
    await loadJsonFromServer();
  }
}

async function loadJsonFromServer() {
  try {
    const res = await fetch('/config/json');
    const data = await res.json();
    if (!res.ok || !data.ok) {
      toast(data.error || '拉取 JSON 配置失败', true);
      return;
    }
    document.getElementById('jsonEditor').value = JSON.stringify(data.config, null, 2);
    const saveBtn = document.getElementById('btnSaveJsonDisk');
    if (data.configPath) {
      saveBtn.style.display = 'inline-block';
      saveBtn.title = '保存到 ' + data.configPath;
      document.getElementById('jsonHint').textContent = '已绑定配置文件: ' + data.configPath;
    } else {
      saveBtn.style.display = 'none';
    }
  } catch (err) {
    toast('拉取 JSON 失败: ' + err.message, true);
  }
}

function formatJsonEditor() {
  const el = document.getElementById('jsonEditor');
  try {
    el.value = JSON.stringify(JSON.parse(el.value), null, 2);
    toast('JSON 已格式化');
  } catch (err) {
    toast('JSON 语法错误: ' + err.message, true);
  }
}

async function applyJsonConfig(persist) {
  const raw = document.getElementById('jsonEditor').value;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    toast('JSON 语法错误: ' + err.message, true);
    return;
  }
  const data = await api('/config/json', 'POST', { config: parsed, persist });
  if (data) {
    configHydrated = false;
    await refresh();
    toast(data.savedPath ? ('JSON 配置已应用并保存到 ' + data.savedPath) : 'JSON 配置已应用');
  }
}

async function importJsonFile(event) {
  const file = event.target.files && event.target.files[0];
  event.target.value = '';
  if (!file) return;
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    await setConfigMode('json');
    document.getElementById('jsonEditor').value = JSON.stringify(parsed, null, 2);
    await applyJsonConfig(false);
  } catch (err) {
    toast('导入失败: ' + err.message, true);
  }
}

async function exportJsonFile() {
  try {
    const res = await fetch('/config/json');
    const data = await res.json();
    if (!res.ok || !data.ok) return toast(data.error || '导出失败', true);
    const blob = new Blob([JSON.stringify(data.config, null, 2) + '\\n'], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'contest.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    toast('已导出 contest.json');
  } catch (err) {
    toast('导出失败: ' + err.message, true);
  }
}

function openScreenModal(id) {
  modalSeatId = id;
  document.getElementById('modalSeatTitle').textContent = '实时截屏 · ' + id;
  document.getElementById('screenModal').classList.add('open');
  refreshScreenModal();
}
function closeScreenModal() {
  modalSeatId = null;
  document.getElementById('screenModal').classList.remove('open');
  if (modalTimer) { clearInterval(modalTimer); modalTimer = null; }
  document.getElementById('autoRefreshChk').checked = false;
}
function toggleAutoRefresh() {
  if (modalTimer) { clearInterval(modalTimer); modalTimer = null; }
  if (document.getElementById('autoRefreshChk').checked && modalSeatId) {
    modalTimer = setInterval(refreshScreenModal, 3000);
  }
}
async function refreshScreenModal() {
  if (!modalSeatId) return;
  const url = '/seats/' + encodeURIComponent(modalSeatId) + '/screen.png?t=' + Date.now();
  const img = document.getElementById('modalImg');
  const errBox = document.getElementById('modalError');
  const meta = document.getElementById('modalMeta');
  document.getElementById('modalRawLink').href = url;
  try {
    const res = await fetch(url);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      img.style.display = 'none';
      errBox.style.display = 'block';
      errBox.textContent = '无法获取截屏：' + (data.error || ('HTTP ' + res.status)) + '（请先点击「准备席位」或「统一开考」）';
      meta.textContent = '获取失败';
      return;
    }
    const blob = await res.blob();
    const objUrl = URL.createObjectURL(blob);
    if (img._prevUrl) URL.revokeObjectURL(img._prevUrl);
    img._prevUrl = objUrl;
    img.src = objUrl;
    img.style.display = 'block';
    errBox.style.display = 'none';
    meta.textContent = '更新于 ' + new Date().toLocaleTimeString() + ' (' + Math.round(blob.size / 1024) + ' KB)';
  } catch (err) {
    img.style.display = 'none';
    errBox.style.display = 'block';
    errBox.textContent = '截屏拉取异常：' + err.message;
  }
}

function openTranscriptModal(id) {
  trSeatId = id;
  trEntries = [];
  document.getElementById('trSeatTitle').textContent = 'Agent Transcript — ' + id;
  document.getElementById('trDownloadLink').href = '/seats/' + encodeURIComponent(id) + '/transcript?format=jsonl';
  document.getElementById('transcriptModal').classList.add('open');
  refreshTranscriptModal();
  toggleTrAutoRefresh();
}
function closeTranscriptModal() {
  document.getElementById('transcriptModal').classList.remove('open');
  trSeatId = null;
  if (trTimer) { clearInterval(trTimer); trTimer = null; }
}
function toggleTrAutoRefresh() {
  if (trTimer) { clearInterval(trTimer); trTimer = null; }
  if (document.getElementById('trAutoRefreshChk').checked && trSeatId) {
    trTimer = setInterval(refreshTranscriptModal, 2000);
  }
}
function setTrFilter(mode, btn) {
  trFilter = mode;
  document.querySelectorAll('#trFilterGroup button').forEach(b => b.classList.remove('active'));
  if (btn) btn.classList.add('active');
  renderTranscriptList();
}
function matchesTrFilter(entry) {
  if (trFilter === 'all') return true;
  if (trFilter === 'thinking') return entry.kind === 'thinking';
  if (trFilter === 'text') return entry.kind === 'text';
  if (trFilter === 'tool') return entry.kind === 'tool_start' || entry.kind === 'tool_end';
  return entry.kind === 'prompt' || entry.kind === 'broadcast' || entry.kind === 'raise_hand' || entry.kind === 'suspend' || entry.kind === 'context' || entry.kind === 'state' || entry.kind === 'notepad' || entry.kind === 'timer';
}
function renderTranscriptList() {
  const list = document.getElementById('trList');
  const filtered = trEntries.filter(matchesTrFilter);
  if (filtered.length === 0) {
    list.innerHTML = '<div style="color:var(--muted);padding:20px;text-align:center">（暂无匹配记录，开考后模型思考、输出与工具调用会实时显示在这里）</div>';
    return;
  }
  const shouldScroll = document.getElementById('trAutoScrollChk').checked;
  list.innerHTML = filtered.map(e => {
    const time = new Date(e.at).toLocaleTimeString();
    const dur = e.durationMs !== undefined ? ' · ' + e.durationMs + 'ms' : '';
    const errCls = e.isError ? ' err' : '';
    return '<div class="t-item ' + esc(e.kind) + errCls + '">' +
      '<div class="t-head"><strong>#' + e.seq + ' ' + esc(e.title) + '</strong><span>' + esc(time + dur) + '</span></div>' +
      (e.content ? '<pre class="t-body">' + esc(e.content) + '</pre>' : '') +
    '</div>';
  }).join('');
  if (shouldScroll) list.scrollTop = list.scrollHeight;
}
async function refreshTranscriptModal() {
  if (!trSeatId) return;
  try {
    const res = await fetch('/seats/' + encodeURIComponent(trSeatId) + '/transcript');
    const data = await res.json();
    if (!res.ok || !data.ok) {
      document.getElementById('trMeta').textContent = '拉取失败: ' + (data.error || res.status);
      return;
    }
    trEntries = data.entries || [];
    document.getElementById('trMeta').textContent = '共 ' + (data.total || 0) + ' 条（保留最近 ' + trEntries.length + ' 条） · 更新于 ' + new Date().toLocaleTimeString();
    renderTranscriptList();
  } catch (err) {
    document.getElementById('trMeta').textContent = '异常: ' + err.message;
  }
}

function replyToHandRaise(id) {
  const sel = document.getElementById('target');
  sel.value = id;
  const input = document.getElementById('broadcastInput');
  input.focus();
  window.scrollTo({ top: 0, behavior: 'smooth' });
  toast('已切换到定向回复 ' + id + '，发送广播后将自动确认举手');
}
async function ackHandRaise(id) {
  const data = await api('/seats/' + encodeURIComponent(id) + '/ack-hand', 'POST', {});
  if (data) toast('已确认 ' + id + ' 的举手上报');
}

function updateClock() {
  if (!latest) return;
  const clockEl = document.getElementById('clock');
  const subEl = document.getElementById('clockSub');
  if (latest.phase === 'running' && latest.endsAt) {
    clockEl.textContent = fmtMs(Math.max(0, latest.endsAt - Date.now()));
    subEl.textContent = '剩余时间 · 已进行 ' + fmtMs(Date.now() - latest.startedAt);
  } else if (latest.phase === 'idle') {
    clockEl.textContent = fmtMs(latest.durationMs);
    subEl.textContent = '未开考 · 倒计时待命';
  } else if (latest.phase === 'preparing') {
    clockEl.textContent = fmtMs(latest.durationMs);
    subEl.textContent = '席位就绪 · 等待发令开考';
  } else {
    clockEl.textContent = '00:00:00';
    subEl.textContent = '已结束' + (latest.finishReason ? ' (' + latest.finishReason + ')' : '');
  }
}

function render(status) {
  latest = status;
  const editable = status.phase === 'idle';
  const canStart = status.phase === 'idle' || status.phase === 'preparing';
  const isRunning = status.phase === 'running';

  const phaseEl = document.getElementById('phaseBadge');
  phaseEl.textContent = PHASE_LABELS[status.phase] || status.phase;
  phaseEl.className = 'pill ' + (isRunning ? 'running' : editable ? 'idle' : '');

  document.getElementById('btnPrepare').disabled = !editable || status.seats.length === 0;
  document.getElementById('btnStart').disabled = !canStart || status.seats.length === 0;
  document.getElementById('btnStop').disabled = !isRunning && status.phase !== 'preparing';
  document.getElementById('btnBroadcast').disabled = !isRunning && status.phase !== 'preparing';
  document.getElementById('configPanel').style.display = editable ? 'block' : 'none';

  if (editable && !configHydrated) {
    configHydrated = true;
    document.getElementById('cfgDuration').value = Math.round(status.durationMs / 60000);
    document.getElementById('cfgReminders').value = (status.reminderSeconds || []).map(s => Math.round(s / 60)).join(', ');
    document.getElementById('cfgMaxRss').value = status.maxWorkerRssMb || 1024;
    document.getElementById('cfgProblemsDir').value = status.problemsDir || '';
  }

  document.getElementById('masterMem').textContent = 'Master RSS ' + fmtMb(status.masterMemory?.rssBytes);
  const attnEl = document.getElementById('attnSummary');
  if (status.attentionCount > 0) {
    attnEl.style.display = 'inline-block';
    attnEl.className = 'pill attention';
    attnEl.textContent = '[值得注意] ' + status.attentionCount + ' 席';
  } else {
    attnEl.style.display = 'none';
  }

  const sel = document.getElementById('target');
  const prevVal = sel.value;
  sel.innerHTML = '<option value="">全员广播</option>' + status.seats.map(s => '<option value="' + esc(s.contestantId) + '">' + esc(s.contestantId) + '</option>').join('');
  sel.value = prevVal;

  const subPanel = document.getElementById('submissionsPanel');
  if (status.submissions && status.submissions.length > 0) {
    subPanel.style.display = 'block';
    document.getElementById('submissionsBody').innerHTML = status.submissions.map(sub => {
      const files = sub.files.length
        ? sub.files.map(f => '  - ' + f.path + ' (' + f.bytes + ' B) sha256=' + f.sha256.slice(0, 16) + '…').join('<br/>')
        : '  (empty)';
      return '<strong>' + esc(sub.contestantId) + '</strong> (' + esc(sub.directory) + ')<br/>' + files;
    }).join('<br/><br/>');
  } else {
    subPanel.style.display = 'none';
  }

  updateClock();

  const container = document.getElementById('seats');
  container.innerHTML = status.seats.map(s => {
    const m = s.metrics || {};
    const badge = s.attention ? '<span class="pill attention">' + esc(s.attentionBadge || '[值得注意]') + ' ' + esc(s.attentionReasons.join(' / ')) + '</span>' : '';
    const stateCls = s.state === 'running' ? 'running' : s.state === 'idle' ? 'idle' : '';
    const files = (s.submissionFiles || []).map(f => f.path + ' (' + f.bytes + 'B)').join(', ') || '(empty)';
    const evLines = (s.recentEvents || []).slice(-6).map(e => esc(e.type + (e.summary ? ': ' + e.summary : e.toolName ? ': ' + e.toolName : ''))).join('<br/>');
    const canShot = s.state === 'ready' || s.state === 'running' || s.state === 'idle';
    const costStr = m.totalCost ? ('$' + m.totalCost.toFixed(4)) : '$0';
    const trCount = s.transcriptCount ? (' (' + s.transcriptCount + ')') : '';
    const obsHref = '/obs?seat=' + encodeURIComponent(s.contestantId);
    const actionsHtml = editable
      ? '<button onclick="editSeatInForm(\\'' + esc(s.contestantId) + '\\')">编辑模型/配置</button>' +
        '<button onclick="openTranscriptModal(\\'' + esc(s.contestantId) + '\\')">Transcript' + trCount + '</button>' +
        '<a href="' + obsHref + '&bg=solid" target="_blank" style="text-decoration:none"><button type="button">OBS 画面</button></a>' +
        '<button class="danger" onclick="deleteSeat(\\'' + esc(s.contestantId) + '\\')">删除席位</button>'
      : '<button class="primary" ' + (canShot ? '' : 'disabled') + ' onclick="openScreenModal(\\'' + esc(s.contestantId) + '\\')">查看截屏</button>' +
        '<button onclick="openTranscriptModal(\\'' + esc(s.contestantId) + '\\')">查看 Transcript' + trCount + '</button>' +
        '<a href="' + obsHref + '&bg=solid" target="_blank" style="text-decoration:none"><button type="button">OBS 画面</button></a>' +
        '<button ' + (isRunning ? '' : 'disabled') + ' onclick="api(\\'/seats/' + encodeURIComponent(s.contestantId) + '/cancel-input\\')">清空 HID</button>' +
        '<button class="danger" ' + (isRunning || status.phase === 'preparing' ? '' : 'disabled') + ' onclick="api(\\'/seats/' + encodeURIComponent(s.contestantId) + '/abort\\')">终止席位</button>';

    const handHtml = s.pendingHandRaise
      ? '<div class="hand-banner">' +
          '<div class="row"><strong>✋ 举手上报 (' + esc(new Date(s.pendingHandRaise.at).toLocaleTimeString()) + ')</strong>' +
          '<div style="display:flex;gap:6px">' +
            '<button class="primary" style="padding:3px 8px;font-size:11px" onclick="replyToHandRaise(\\'' + esc(s.contestantId) + '\\')">定向回复</button>' +
            '<button style="padding:3px 8px;font-size:11px" onclick="ackHandRaise(\\'' + esc(s.contestantId) + '\\')">已知悉</button>' +
          '</div></div>' +
          '<div style="white-space:pre-wrap;color:#ffe4e6">' + esc(s.pendingHandRaise.message) + '</div>' +
        '</div>'
      : '';

    const mcpHtml = s.remote
      ? '<div style="font-size:11px;font-family:ui-monospace,monospace;background:#10131a;border:1px solid #2b3448;border-radius:6px;padding:6px 8px;word-break:break-all">' +
          '<span style="color:#93c5fd;font-weight:700">MCP</span> ' +
          esc(location.origin + s.remote.mcpPath) +
          (s.remote.clientLock ? ' <span style="color:#fcd34d">[LOCK: ' + esc(s.remote.clientLock) + ']</span>' : '') +
          (s.remote.revoked ? ' <span style="color:#fca5a5">[REVOKED]</span>' : ' <span style="color:#34d399">[ACTIVE]</span>') +
          '<br/><span style="color:var(--muted)">Bearer: ' + esc(s.remote.token) + '</span>' +
          (s.remote.harnessSecret ? '<br/><span style="color:var(--muted)">Secret: ' + esc(s.remote.harnessSecret) + '</span>' : '') +
        '</div>'
      : '';

    return '<div class="seat ' + (s.attention ? 'attention' : '') + '">' +
      '<div class="row">' +
        '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">' +
          '<strong>' + esc(s.contestantId) + '</strong>' +
          '<span class="pill model">' + esc(s.model || '-') + (s.thinkingLevel ? ' · ' + esc(s.thinkingLevel) : '') + '</span>' +
        '</div>' +
        '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap"><span class="pill ' + stateCls + '">' + esc(s.state) + '</span> ' + badge + '</div>' +
      '</div>' +
      handHtml +
      mcpHtml +
      '<div class="meta">' +
        '<div>PID: ' + esc(s.pid ?? '未启动') + ' · VNC ' + esc((s.rfb?.host || '') + ':' + (s.rfb?.port || '')) + '</div>' +
        '<div>RSS / Heap: ' + fmtMb(m.rssBytes) + ' / ' + fmtMb(m.heapUsedBytes) + '</div>' +
        '<div>HID 队列: ' + (m.hidRemainingKeys ?? 0) + ' keys (' + (m.hidRemainingActions ?? 0) + ' ops)</div>' +
        '<div>Context: ' + Math.round((m.contextRatio || 0) * 100) + '% (compact ×' + (m.compactions ?? 0) + ')</div>' +
        '<div>Tools / Timers: ' + (m.toolCalls ?? 0) + ' / ' + (m.activeTimers ?? 0) + '</div>' +
        '<div>Notepad: ' + (m.notepadChars ?? 0) + ' chars · Cost ' + costStr + '</div>' +
      '</div>' +
      '<div style="font-size:12px;color:var(--muted)">提交目录: ' + esc(files) + (s.vm?.seatVmId ? ' · VM [' + esc(s.vm.hypervisor) + ']: ' + esc(s.vm.seatVmId) + (s.vm.nonPersistent ? ' [COW]' : '') : '') + '</div>' +
      '<div class="row">' + actionsHtml + '</div>' +
      '<div class="events">' + (evLines || '(尚无事件)') + '</div>' +
    '</div>';
  }).join('');
}

async function refresh() {
  const res = await fetch('/status');
  if (res.ok) render(await res.json());
}
setInterval(updateClock, 250);
const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
ws.onmessage = ev => {
  const msg = JSON.parse(ev.data);
  if (msg.type === 'proctor.snapshot') render(msg.status);
  else refresh();
  if (msg.type === 'proctor.seat.event' && trSeatId && msg.contestantId === trSeatId && document.getElementById('trAutoRefreshChk').checked) {
    refreshTranscriptModal();
  }
};
refresh();
loadMagpieModels();
loadMotherVms();
</script>
</body>
</html>`;

function buildExportedConfig(
  proctor: ContestProctor,
  magpieOrigin: string,
  host: string,
  port: number,
): ContestFileConfig {
  const status = proctor.getStatus();
  const seats: ContestSeatFileConfig[] = proctor.listSeatConfigs().map((s) => {
    const isRemote = s.driver.kind === "remote";
    const model =
      s.driver.kind === "magpie"
        ? s.driver.model
        : s.driver.kind === "remote"
          ? s.driver.label || "remote/mcp"
          : s.driver.kind === "pi-ai"
            ? `${s.driver.provider}/${s.driver.modelId}`
            : "auto/claude-sonnet-5-5";
    return {
      contestantId: s.contestantId,
      ...(isRemote ? { driver: "remote" as const } : {}),
      ...(isRemote && s.driver.kind === "remote" && s.driver.token
        ? { remoteToken: s.driver.token }
        : {}),
      ...(isRemote && s.driver.kind === "remote" && s.driver.clientLock
        ? { clientLock: s.driver.clientLock }
        : {}),
      ...(isRemote && s.driver.kind === "remote" && s.driver.harnessSecret
        ? { harnessSecret: s.driver.harnessSecret }
        : {}),
      model,
      ...(s.driver.kind === "magpie" && s.driver.api ? { api: s.driver.api } : {}),
      ...(s.thinkingLevel ? { thinkingLevel: s.thinkingLevel } : {}),
      rfb: {
        host: s.rfb.host,
        port: s.rfb.port,
        password: s.rfb.password,
      },
      ...(s.submissionDir ? { submissionDir: s.submissionDir } : {}),
      ...(s.vm ? { vm: s.vm } : {}),
      ...(s.recordJsonlPath ? { recordJsonlPath: s.recordJsonlPath } : {}),
      ...(s.compaction ? { compaction: s.compaction } : {}),
    };
  });

  return {
    durationMinutes: Number((status.durationMs / 60_000).toFixed(2)),
    reminderMinutes: status.reminderSeconds.map((sec) => Number((sec / 60).toFixed(2))),
    ...(status.problemsDir ? { problemsDir: status.problemsDir } : {}),
    magpie: { baseUrl: magpieOrigin },
    proctor: {
      host,
      port,
      maxWorkerRssMb: status.maxWorkerRssMb,
    },
    seats,
  };
}

export function startProctorServer(
  proctor: ContestProctor,
  options: ProctorServerOptions = {},
): ProctorServer {
  const clients = new Set<{ send: (msg: string) => void }>();
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 9600;
  const magpieOrigin = resolveMagpieOrigin(options.magpieBaseUrl);
  const hypervisors =
    options.hypervisors ??
    createDefaultHypervisorRegistry({
      searchDirs: options.vmSearchDirs,
      destRootDir: options.vmDestRootDir,
    });
  proctor.setHypervisors(hypervisors);

  const server = Bun.serve<WsData>({
    hostname: host,
    port: requestedPort,
    async fetch(req, srv) {
      const url = new URL(req.url);
      const path = url.pathname;

      if (path === "/ws" && srv.upgrade(req, { data: { proctorClient: true } })) {
        return undefined;
      }
      if (req.method === "GET" && path === "/") {
        return new Response(DASHBOARD_HTML, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (req.method === "GET" && path === "/obs") {
        return new Response(OBS_OVERLAY_HTML, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      const mcpMatch = /^\/mcp\/seats\/([^/]+)(\/trace|\/challenge)?$/.exec(path);
      if (mcpMatch) {
        const contestantId = decodeURIComponent(mcpMatch[1]);
        const subPath =
          mcpMatch[2] === "/trace"
            ? "trace"
            : mcpMatch[2] === "/challenge"
              ? "challenge"
              : "rpc";
        return await handleMcpSeatRequest(req, proctor, contestantId, subPath);
      }
      if (req.method === "GET" && path === "/status") {
        return json(proctor.getStatus());
      }
      if (req.method === "GET" && path === "/config/json") {
        return json({
          ok: true,
          config: buildExportedConfig(proctor, magpieOrigin, host, srv.port ?? requestedPort),
          ...(options.configPath ? { configPath: options.configPath } : {}),
        });
      }
      if (req.method === "POST" && path === "/config/json") {
        try {
          const body = (await req.json()) as {
            config?: ContestFileConfig;
            persist?: boolean;
          } & Partial<ContestFileConfig>;
          const rawConfig = (body.config ?? body) as ContestFileConfig;
          const loaded = parseContestConfig(rawConfig);
          proctor.replaceConfig({
            seats: loaded.proctorConfig.seats,
            durationSeconds: loaded.proctorConfig.durationSeconds,
            reminderSeconds: loaded.proctorConfig.reminderSeconds,
            maxWorkerRssMb: loaded.proctorConfig.maxWorkerRssMb,
            problemsDir: loaded.proctorConfig.problemsDir,
          });
          let savedPath: string | undefined;
          if (body.persist && options.configPath) {
            writeFileSync(options.configPath, JSON.stringify(rawConfig, null, 2) + "\n", "utf8");
            savedPath = options.configPath;
          }
          return json({
            ok: true,
            status: proctor.getStatus(),
            ...(savedPath ? { savedPath } : {}),
          });
        } catch (err) {
          return json({ ok: false, error: (err as Error).message }, 400);
        }
      }
      if (req.method === "GET" && path === "/magpie/models") {
        try {
          const health = await probeMagpie({
            baseUrl: magpieOrigin,
            apiKey: options.magpieApiKey,
          });
          return json({
            ok: true,
            origin: health.origin,
            name: health.name,
            version: health.version,
            entries: health.entries.map((e) => ({
              ...e,
              api: inferMagpieWireApi(e.id, e),
              vision: e.inputModalities ? e.inputModalities.includes("image") : true,
            })),
          });
        } catch (err) {
          return json(
            { ok: false, origin: magpieOrigin, error: (err as Error).message },
            502,
          );
        }
      }
      if (req.method === "GET" && (path === "/vms/templates" || path === "/vms/mothers")) {
        try {
          const kind = (url.searchParams.get("hypervisor") ?? undefined) as
            | HypervisorKind
            | undefined;
          const templates = await hypervisors.discoverAllTemplates({
            kind,
            searchDirs: options.vmSearchDirs,
          });
          return json({
            ok: true,
            drivers: hypervisors.listDrivers(),
            templates,
            // Backwards-compatible alias
            mothers: templates,
          });
        } catch (err) {
          return json({ ok: false, error: (err as Error).message }, 500);
        }
      }
      if (req.method === "POST" && path === "/vms/provision") {
        try {
          if (proctor.getStatus().phase !== "idle") {
            return json({ ok: false, error: "can only provision seats before contest starts" }, 400);
          }
          const body = (await req.json()) as {
            hypervisor?: HypervisorKind;
            templateId?: string;
            /** Legacy alias for templateId. */
            motherVmxPath?: string;
            contestantId?: string;
            snapshot?: string;
            cloneMode?: CloneMode;
            nonPersistent?: boolean;
            overwrite?: boolean;
            model?: string;
            api?: MagpieWireApi;
            thinkingLevel?: ThinkingLevel;
            submissionDir?: string;
            problemsDir?: string;
            destRootDir?: string;
            vncPort?: number;
            vncHost?: string;
            vncPassword?: string;
          };
          const templateId = (body.templateId ?? body.motherVmxPath)?.trim();
          if (!body.contestantId?.trim()) {
            return json({ ok: false, error: "contestantId is required" }, 400);
          }
          if (!templateId) {
            return json({ ok: false, error: "templateId is required" }, 400);
          }
          if (!body.model?.trim()) {
            return json({ ok: false, error: "model is required" }, 400);
          }
          const driver = hypervisors.get(body.hypervisor);
          const usedPorts = proctor.listSeatConfigs().map((s) => s.rfb.port);
          const resolvedProblemsDir = body.problemsDir?.trim() || proctor.getStatus().problemsDir;
          const provisioned = await driver.provisionSeat({
            templateId,
            contestantId: body.contestantId.trim(),
            cloneMode: body.cloneMode ?? "linked",
            snapshot: body.snapshot,
            nonPersistent: body.nonPersistent !== false,
            overwrite: body.overwrite === true,
            destRootDir: body.destRootDir ?? options.vmDestRootDir,
            submissionDir: body.submissionDir,
            ...(resolvedProblemsDir ? { problemsDir: resolvedProblemsDir } : {}),
            vncPort: body.vncPort,
            vncHost: body.vncHost,
            vncPassword: body.vncPassword,
            usedPorts,
          });
          proctor.upsertSeat({
            contestantId: provisioned.contestantId,
            rfb: provisioned.rfb,
            ...(provisioned.transport ? { transport: provisioned.transport } : {}),
            submissionDir: provisioned.submissionDir,
            thinkingLevel: body.thinkingLevel ?? "high",
            vm: {
              hypervisor: provisioned.hypervisor,
              seatVmId: provisioned.seatVmId,
              templateId: provisioned.templateId,
              snapshot: provisioned.snapshot,
              nonPersistent: provisioned.nonPersistent,
            },
            driver: {
              kind: "magpie",
              model: body.model.trim(),
              baseUrl: magpieOrigin,
              ...(options.magpieApiKey ? { apiKey: options.magpieApiKey } : {}),
              ...(body.api ? { api: body.api } : {}),
            },
          });
          return json({
            ok: true,
            provisioned,
            status: proctor.getStatus(),
          });
        } catch (err) {
          return json({ ok: false, error: (err as Error).message }, 400);
        }
      }
      if (req.method === "POST" && path === "/config") {
        try {
          const body = (await req.json()) as {
            durationMinutes?: number;
            durationSeconds?: number;
            reminderMinutes?: number[];
            reminderSeconds?: number[];
            maxWorkerRssMb?: number;
            problemsDir?: string;
          };
          const durationSeconds =
            body.durationSeconds ??
            (body.durationMinutes !== undefined ? body.durationMinutes * 60 : undefined);
          const reminderSeconds =
            body.reminderSeconds ??
            (body.reminderMinutes ? body.reminderMinutes.map((m) => m * 60) : undefined);
          proctor.updateConfig({
            durationSeconds,
            reminderSeconds,
            maxWorkerRssMb: body.maxWorkerRssMb,
            problemsDir: body.problemsDir,
          });
          return json({ ok: true, status: proctor.getStatus() });
        } catch (err) {
          return json({ ok: false, error: (err as Error).message }, 400);
        }
      }
      if (req.method === "POST" && path === "/seats") {
        try {
          const body = (await req.json()) as {
            contestantId?: string;
            driver?: "magpie" | "remote";
            remoteToken?: string;
            clientLock?: "tinadec-core";
            harnessSecret?: string;
            model?: string;
            api?: MagpieWireApi;
            thinkingLevel?: ThinkingLevel;
            rfb?: { host?: string; port?: number; password?: string };
            submissionDir?: string;
          };
          if (!body.contestantId?.trim()) {
            return json({ ok: false, error: "contestantId is required" }, 400);
          }
          const isRemote = body.driver === "remote";
          if (!isRemote && !body.model?.trim()) {
            return json({ ok: false, error: "model is required" }, 400);
          }
          const existing = proctor.getSeatConfig(body.contestantId.trim());
          const password =
            body.rfb?.password ??
            existing?.rfb.password ??
            options.defaultRfb?.password ??
            "noipwins";
          const seatConfig: SeatConfig = {
            ...(existing ?? {}),
            contestantId: body.contestantId.trim(),
            thinkingLevel: body.thinkingLevel ?? existing?.thinkingLevel ?? "high",
            rfb: {
              host: body.rfb?.host ?? existing?.rfb.host ?? options.defaultRfb?.host ?? "127.0.0.1",
              port: body.rfb?.port ?? existing?.rfb.port ?? options.defaultRfb?.port ?? 5900,
              password,
            },
            submissionDir:
              body.submissionDir !== undefined ? body.submissionDir : existing?.submissionDir,
            driver: isRemote
              ? {
                  kind: "remote",
                  ...(body.remoteToken?.trim() ? { token: body.remoteToken.trim() } : {}),
                  ...(body.clientLock ? { clientLock: body.clientLock } : {}),
                  ...(body.harnessSecret?.trim() ? { harnessSecret: body.harnessSecret.trim() } : {}),
                  ...(body.model?.trim() ? { label: body.model.trim() } : {}),
                }
              : {
                  kind: "magpie",
                  model: body.model!.trim(),
                  baseUrl: magpieOrigin,
                  ...(options.magpieApiKey ? { apiKey: options.magpieApiKey } : {}),
                  ...(body.api ? { api: body.api } : {}),
                },
          };
          proctor.upsertSeat(seatConfig);
          return json({ ok: true, status: proctor.getStatus() });
        } catch (err) {
          return json({ ok: false, error: (err as Error).message }, 400);
        }
      }
      if (req.method === "POST" && path === "/prepare") {
        try {
          await proctor.prepare();
          return json({ ok: true, status: proctor.getStatus() });
        } catch (err) {
          return json({ ok: false, error: (err as Error).message }, 400);
        }
      }
      if (req.method === "POST" && path === "/start") {
        try {
          const started = await proctor.start();
          return json({ ok: true, ...started });
        } catch (err) {
          return json({ ok: false, error: (err as Error).message }, 400);
        }
      }
      if (req.method === "POST" && path === "/stop") {
        const submissions = await proctor.finish("proctor_http_stop");
        return json({ ok: true, submissions });
      }
      if (req.method === "POST" && path === "/broadcast") {
        try {
          const body = (await req.json()) as {
            message?: string;
            contestantId?: string;
            from?: string;
          };
          if (!body.message) return json({ ok: false, error: "message is required" }, 400);
          const result = proctor.broadcast(body.message, {
            contestantId: body.contestantId,
            from: body.from,
          });
          return json({ ok: true, ...result });
        } catch (err) {
          return json({ ok: false, error: (err as Error).message }, 400);
        }
      }

      const deleteSeatMatch = /^\/seats\/([^/]+)$/.exec(path);
      if (req.method === "DELETE" && deleteSeatMatch) {
        const contestantId = decodeURIComponent(deleteSeatMatch[1]);
        try {
          const ok = proctor.removeSeat(contestantId);
          return ok
            ? json({ ok: true, status: proctor.getStatus() })
            : json({ ok: false, error: `unknown contestantId: ${contestantId}` }, 404);
        } catch (err) {
          return json({ ok: false, error: (err as Error).message }, 400);
        }
      }

      const seatMatch = /^\/seats\/([^/]+)\/(screen\.png|transcript|cancel-input|ack-hand|abort)$/.exec(path);
      if (seatMatch) {
        const contestantId = decodeURIComponent(seatMatch[1]);
        const action = seatMatch[2];
        if (req.method === "POST" && action === "ack-hand") {
          try {
            const cleared = proctor.acknowledgeHandRaise(contestantId);
            return json({ ok: true, cleared, status: proctor.getStatus() });
          } catch (err) {
            return json({ ok: false, error: (err as Error).message }, 404);
          }
        }
        if (req.method === "GET" && action === "transcript") {
          try {
            const sinceParam = url.searchParams.get("since");
            const limitParam = url.searchParams.get("limit");
            const format = url.searchParams.get("format");
            const data = proctor.getTranscript(contestantId, {
              sinceSeq: sinceParam !== null ? Number(sinceParam) : undefined,
              limit: limitParam !== null ? Number(limitParam) : undefined,
            });
            if (format === "jsonl") {
              const body = data.entries.map((e) => JSON.stringify(e)).join("\n") + (data.entries.length ? "\n" : "");
              return new Response(body, {
                headers: {
                  "content-type": "application/x-ndjson; charset=utf-8",
                  "content-disposition": `attachment; filename="${contestantId}-transcript.jsonl"`,
                  "cache-control": "no-store",
                },
              });
            }
            return json({ ok: true, ...data });
          } catch (err) {
            return json({ ok: false, error: (err as Error).message }, 404);
          }
        }
        if (req.method === "GET" && action === "screen.png") {
          try {
            const shot = await proctor.captureScreenshot(contestantId);
            return new Response(new Uint8Array(shot.png), {
              headers: {
                "content-type": "image/png",
                "cache-control": "no-store",
              },
            });
          } catch (err) {
            return json({ ok: false, error: (err as Error).message }, 409);
          }
        }
        if (req.method === "POST" && action === "cancel-input") {
          try {
            proctor.cancelSeatInput(contestantId);
            return json({ ok: true });
          } catch (err) {
            return json({ ok: false, error: (err as Error).message }, 404);
          }
        }
        if (req.method === "POST" && action === "abort") {
          try {
            await proctor.abortSeat(contestantId);
            return json({ ok: true });
          } catch (err) {
            return json({ ok: false, error: (err as Error).message }, 404);
          }
        }
      }

      return json({ ok: false, error: "not found" }, 404);
    },
    websocket: {
      open(ws) {
        clients.add(ws);
        ws.send(JSON.stringify({ type: "proctor.snapshot", status: proctor.getStatus() }));
      },
      close(ws) {
        clients.delete(ws);
      },
      message() {},
    },
  });

  const unsubscribe = proctor.subscribe((event) => {
    if (clients.size === 0) return;
    const payload = JSON.stringify(event);
    for (const client of clients) {
      client.send(payload);
    }
  });

  const boundPort = server.port ?? requestedPort;
  return {
    port: boundPort,
    url: `http://${host}:${boundPort}`,
    close() {
      unsubscribe();
      server.stop(true);
    },
  };
}
