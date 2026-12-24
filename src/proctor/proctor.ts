/**
 * External Proctor (master process): manages 1..N isolated contestant worker
 * subprocesses with authoritative contest timing, live monitoring, broadcast
 * delivery, strict memory bounds, and submission snapshotting at time-up.
 *
 * Key invariants:
 * - One OS subprocess per contestant seat (crash and heap isolated).
 * - Master keeps O(1) bounded memory per seat (latest metrics + small ring
 *   buffer of text-only events; screenshots are fetched on demand and never
 *   cached; audit logs stream directly to disk if configured).
 * - If a contestant stops early (transitions to `idle` while the contest is
 *   still running), the proctor does not nag them; instead it flags the seat
 *   with `[值得注意]` on the monitoring surface until activity resumes.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { HarnessEvent } from "../events.js";
import type { HypervisorKind, HypervisorRegistry } from "../hypervisor/types.js";
import { renderPrompt } from "../contest/prompt.js";
import {
  formatTeamAaDeveloperMessage,
  type AgentBenchmarkProfile,
  type TeamMemberProfile,
} from "../contest/icpc-profile.js";
import {
  encodeNdjson,
  readNdjsonStream,
  type MasterCommand,
  type McpToolContent,
  type McpToolDefinition,
  type SeatLifecycleState,
  type SeatMetrics,
  type WorkerInitConfig,
  type WorkerMessage,
} from "./protocol.js";

export type ContestFormat = "oi" | "icpc";

export type ProctorPhase = "idle" | "preparing" | "prep" | "running" | "finishing" | "finished";

export interface SubmissionFileRecord {
  path: string;
  bytes: number;
  sha256: string;
}

export interface SubmissionSnapshot {
  contestantId: string;
  directory: string;
  capturedAt: number;
  files: SubmissionFileRecord[];
}

export type TranscriptEntryKind =
  | "prompt"
  | "thinking"
  | "text"
  | "tool_start"
  | "tool_end"
  | "broadcast"
  | "raise_hand"
  | "suspend"
  | "context"
  | "notepad"
  | "timer"
  | "state";

export interface TranscriptEntry {
  seq: number;
  at: number;
  kind: TranscriptEntryKind;
  title: string;
  content: string;
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
  durationMs?: number;
}

export interface SeatVmBinding {
  hypervisor: HypervisorKind;
  seatVmId: string;
  templateId?: string;
  snapshot?: string;
  nonPersistent?: boolean;
}

export interface SeatConfig extends Omit<WorkerInitConfig, "durationMinutes"> {
  /** Optional host path to the contestant's submission folder (for monitoring & freezing). */
  submissionDir?: string;
  /** Optional VMware .vmx metadata when provisioned from a mother VM. */
  vm?: SeatVmBinding;
}

export interface ProctorConfig {
  /** Contest format: "oi" (default single-agent) or "icpc" (team mode with prep/IRC/Reference). */
  format?: ContestFormat;
  /** Optional pre-contest preparation window in seconds (e.g. 900 = 15 min in ICPC mode). */
  prepDurationSeconds?: number;
  seats: SeatConfig[];
  /** Authoritative contest duration in seconds (default 240 * 60 = 4 hours). */
  durationSeconds?: number;
  /** Time-remaining milestones (in seconds) at which automatic reminders broadcast. */
  reminderSeconds?: number[];
  /** Path to worker entry script (defaults to `src/proctor/worker.ts`). */
  workerScript?: string;
  /** Soft RSS memory limit per worker in MB before flagging `[值得注意]` (default 1024). */
  maxWorkerRssMb?: number;
  /** Heartbeat silence threshold in ms while running before flagging `[值得注意]` (default 30000). */
  heartbeatTimeoutMs?: number;
  /** Maximum recent lightweight events kept in memory per seat (default 30). */
  maxRecentEvents?: number;
  /** Maximum structured transcript entries kept in memory per seat (default 400). */
  maxTranscriptEntries?: number;
  /** Optional streaming JSONL audit log path (written directly to disk, zero RAM accumulation). */
  auditJsonlPath?: string;
  /** Timeout for worker `ready` handshake during prepare() (default 30000ms). */
  initTimeoutMs?: number;
  /** Grace period before SIGKILL on worker shutdown (default 2000ms). */
  shutdownGraceMs?: number;
  /** Optional host directory of problem statements / samples exposed at `/mnt/hgfs/problems`. */
  problemsDir?: string;
  /** Optional hypervisor registry used at cutoff for drivers with `collectSubmission()`. */
  hypervisors?: HypervisorRegistry;
}

export interface SeatStatus {
  contestantId: string;
  teamId?: string;
  aaProfile?: AgentBenchmarkProfile;
  pid?: number;
  state: SeatLifecycleState;
  stateReason?: string;
  driverKind: SeatConfig["driver"]["kind"];
  model?: string;
  thinkingLevel?: string;
  rfb: { host: string; port: number };
  submissionDir?: string;
  vm?: SeatVmBinding;
  remote?: {
    mcpPath: string;
    token: string;
    revoked: boolean;
    clientLock?: "tinadec-core";
    harnessSecret?: string;
    allowedClientName?: string;
  };
  screenWidth?: number;
  screenHeight?: number;
  attention: boolean;
  attentionBadge?: "[值得注意]";
  attentionReasons: string[];
  pendingHandRaise?: { message: string; at: number };
  lastActivityAt: number;
  metrics?: SeatMetrics;
  submissionFiles: { path: string; bytes: number }[];
  recentEvents: HarnessEvent[];
  transcriptCount: number;
}

export interface ProctorStatus {
  format: ContestFormat;
  phase: ProctorPhase;
  durationMs: number;
  prepDurationMs?: number;
  prepStartedAt?: number;
  prepEndsAt?: number;
  reminderSeconds: number[];
  maxWorkerRssMb: number;
  problemsDir?: string;
  startedAt?: number;
  endsAt?: number;
  finishedAt?: number;
  finishReason?: string;
  elapsedMs: number;
  remainingMs: number;
  masterMemory: {
    rssBytes: number;
    heapUsedBytes: number;
  };
  attentionCount: number;
  seats: SeatStatus[];
  submissions?: SubmissionSnapshot[];
}

export type ProctorEvent =
  | {
      type: "proctor.phase";
      phase: ProctorPhase;
      reason?: string;
      startedAt?: number;
      endsAt?: number;
      at: number;
    }
  | {
      type: "proctor.broadcast";
      from: string;
      target: string; // "all" or contestantId
      message: string;
      at: number;
    }
  | {
      type: "proctor.seat";
      contestantId: string;
      state: SeatLifecycleState;
      reason?: string;
      attention: boolean;
      attentionBadge?: "[值得注意]";
      attentionReasons: string[];
      at: number;
    }
  | {
      type: "proctor.metrics";
      contestantId: string;
      metrics: SeatMetrics;
      attention: boolean;
      attentionBadge?: "[值得注意]";
      attentionReasons: string[];
      at: number;
    }
  | {
      type: "proctor.seat.event";
      contestantId: string;
      event: HarnessEvent;
      at: number;
    }
  | {
      type: "proctor.submission";
      snapshot: SubmissionSnapshot;
      at: number;
    };

export type ProctorObserver = (event: ProctorEvent) => void;

interface PendingScreenshot {
  resolve: (data: { png: Buffer; width: number; height: number }) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingToolList {
  resolve: (tools: McpToolDefinition[]) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingToolCall {
  resolve: (result: { content: McpToolContent[]; isError?: boolean }) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface SeatHandle {
  config: SeatConfig;
  proc?: ReturnType<typeof Bun.spawn>;
  pid?: number;
  state: SeatLifecycleState;
  stateReason?: string;
  screenWidth?: number;
  screenHeight?: number;
  lastActivityAt: number;
  lastHeartbeatAt: number;
  metrics?: SeatMetrics;
  recentEvents: HarnessEvent[];
  transcript: TranscriptEntry[];
  transcriptSeq: number;
  pendingHandRaise?: { message: string; at: number };
  attentionReasons: string[];
  readyResolver?: { resolve: () => void; reject: (err: Error) => void };
  pendingScreenshots: Map<string, PendingScreenshot>;
  pendingToolLists: Map<string, PendingToolList>;
  pendingToolCalls: Map<string, PendingToolCall>;
  remoteToken?: string;
  remoteTokenRevoked?: boolean;
  harnessSecret?: string;
  pendingChallenges: Map<string, number>;
  verifiedMcpSessions: Set<string>;
  stopping: boolean;
}

export const TINADEC_HARNESS_CLIENT_NAME = "oiaic-tinadec-core-harness";
const CHALLENGE_TTL_MS = 60_000;
const ATTESTATION_SKEW_MS = 60_000;

function safeEqualUtf8(expected: string, provided: string): boolean {
  const expectedBuf = Buffer.from(expected, "utf8");
  const providedBuf = Buffer.from(provided, "utf8");
  if (expectedBuf.length !== providedBuf.length) return false;
  return timingSafeEqual(expectedBuf, providedBuf);
}

function initRemoteFields(seat: SeatConfig): Pick<
  SeatHandle,
  "remoteToken" | "remoteTokenRevoked" | "harnessSecret" | "pendingChallenges" | "verifiedMcpSessions"
> {
  if (seat.driver.kind !== "remote") {
    return {
      pendingChallenges: new Map(),
      verifiedMcpSessions: new Set(),
    };
  }
  return {
    remoteToken: seat.driver.token?.trim() || randomBytes(24).toString("hex"),
    remoteTokenRevoked: false,
    ...(seat.driver.clientLock === "tinadec-core"
      ? { harnessSecret: seat.driver.harnessSecret?.trim() || randomBytes(24).toString("hex") }
      : {}),
    pendingChallenges: new Map(),
    verifiedMcpSessions: new Set(),
  };
}

const DEFAULT_WORKER_SCRIPT = fileURLToPath(new URL("./worker.ts", import.meta.url));
const DEFAULT_REMINDERS_SECONDS = [3600, 1800, 900, 300, 60];

function formatDurationHuman(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} second${s === 1 ? "" : "s"}`;
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  if (rem === 0) return `${mins} minute${mins === 1 ? "" : "s"}`;
  return `${mins}m ${rem}s`;
}

function scanSubmissionFiles(
  dir: string,
  computeHash: boolean,
): SubmissionFileRecord[] {
  if (!existsSync(dir)) return [];
  const results: SubmissionFileRecord[] = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const st = statSync(full);
        const rel = relative(dir, full).replace(/\\/g, "/");
        const sha256 = computeHash
          ? createHash("sha256").update(readFileSync(full)).digest("hex")
          : "";
        results.push({ path: rel, bytes: st.size, sha256 });
      }
    }
  };
  walk(dir);
  results.sort((a, b) => a.path.localeCompare(b.path));
  return results;
}

export class ContestProctor {
  private format: ContestFormat;
  private prepDurationMs?: number;
  private durationMs: number;
  private reminderSeconds: number[];
  private readonly workerScript: string;
  private maxWorkerRssBytes: number;
  private problemsDir?: string;
  private readonly heartbeatTimeoutMs: number;
  private readonly maxRecentEvents: number;
  private readonly maxTranscriptEntries: number;
  private readonly auditJsonlPath?: string;
  private readonly initTimeoutMs: number;
  private readonly shutdownGraceMs: number;
  private hypervisors?: HypervisorRegistry;

  private phase: ProctorPhase = "idle";
  private prepStartedAt?: number;
  private prepEndsAt?: number;
  private prepTimer?: ReturnType<typeof setTimeout>;
  private startedAt?: number;
  private endsAt?: number;
  private finishedAt?: number;
  private finishReason?: string;
  private submissions?: SubmissionSnapshot[];

  private seats = new Map<string, SeatHandle>();
  private observers = new Set<ProctorObserver>();
  private timers: ReturnType<typeof setTimeout>[] = [];
  private watchdogTimer?: ReturnType<typeof setInterval>;
  private screenshotSeq = 1;
  private rpcSeq = 1;
  private finishing: Promise<SubmissionSnapshot[]> | null = null;

  constructor(private readonly config: ProctorConfig) {
    this.format = config.format ?? "oi";
    if (config.prepDurationSeconds !== undefined) {
      if (!Number.isFinite(config.prepDurationSeconds) || config.prepDurationSeconds < 0) {
        throw new Error("prepDurationSeconds must be non-negative");
      }
      this.prepDurationMs =
        config.prepDurationSeconds > 0 ? Math.round(config.prepDurationSeconds * 1000) : undefined;
    }
    const durationSec = config.durationSeconds ?? 240 * 60;
    if (!Number.isFinite(durationSec) || durationSec <= 0) {
      throw new Error("durationSeconds must be positive");
    }
    this.durationMs = Math.round(durationSec * 1000);
    this.reminderSeconds = (config.reminderSeconds ?? DEFAULT_REMINDERS_SECONDS)
      .filter((s) => Number.isFinite(s) && s > 0 && s < durationSec)
      .sort((a, b) => b - a);
    this.workerScript = config.workerScript ?? DEFAULT_WORKER_SCRIPT;
    this.maxWorkerRssBytes = (config.maxWorkerRssMb ?? 1024) * 1024 * 1024;
    this.problemsDir = config.problemsDir?.trim() || undefined;
    this.heartbeatTimeoutMs = config.heartbeatTimeoutMs ?? 30_000;
    this.maxRecentEvents = Math.max(0, config.maxRecentEvents ?? 30);
    this.maxTranscriptEntries = Math.max(0, config.maxTranscriptEntries ?? 400);
    this.auditJsonlPath = config.auditJsonlPath;
    this.initTimeoutMs = config.initTimeoutMs ?? 90_000;
    this.shutdownGraceMs = config.shutdownGraceMs ?? 2000;
    this.hypervisors = config.hypervisors;

    if (this.auditJsonlPath) {
      const dir = dirname(this.auditJsonlPath);
      if (dir !== "." && dir !== "") mkdirSync(dir, { recursive: true });
    }

    for (const seat of config.seats) {
      if (this.seats.has(seat.contestantId)) {
        throw new Error(`duplicate contestantId: ${seat.contestantId}`);
      }
      const now = Date.now();
      this.seats.set(seat.contestantId, {
        config: seat,
        state: "spawning",
        lastActivityAt: now,
        lastHeartbeatAt: now,
        recentEvents: [],
        transcript: [],
        transcriptSeq: 0,
        attentionReasons: [],
        pendingScreenshots: new Map(),
        pendingToolLists: new Map(),
        pendingToolCalls: new Map(),
        ...initRemoteFields(seat),
        stopping: false,
      });
    }
  }

  /**
   * Update contest-level settings before the contest starts (`phase === "idle"`).
   */
  updateConfig(patch: {
    format?: ContestFormat;
    prepDurationSeconds?: number;
    durationSeconds?: number;
    reminderSeconds?: number[];
    maxWorkerRssMb?: number;
    problemsDir?: string;
  }): void {
    if (this.phase !== "idle") {
      throw new Error(`cannot modify config during phase "${this.phase}"`);
    }
    if (patch.format !== undefined) {
      this.format = patch.format;
    }
    if (patch.prepDurationSeconds !== undefined) {
      if (!Number.isFinite(patch.prepDurationSeconds) || patch.prepDurationSeconds < 0) {
        throw new Error("prepDurationSeconds must be non-negative");
      }
      this.prepDurationMs =
        patch.prepDurationSeconds > 0 ? Math.round(patch.prepDurationSeconds * 1000) : undefined;
    }
    if (patch.durationSeconds !== undefined) {
      if (!Number.isFinite(patch.durationSeconds) || patch.durationSeconds <= 0) {
        throw new Error("durationSeconds must be positive");
      }
      this.durationMs = Math.round(patch.durationSeconds * 1000);
    }
    const durationSec = this.durationMs / 1000;
    if (patch.reminderSeconds !== undefined) {
      this.reminderSeconds = patch.reminderSeconds
        .filter((s) => Number.isFinite(s) && s > 0 && s < durationSec)
        .sort((a, b) => b - a);
    } else if (patch.durationSeconds !== undefined) {
      this.reminderSeconds = this.reminderSeconds.filter((s) => s < durationSec);
    }
    if (patch.maxWorkerRssMb !== undefined) {
      if (!Number.isFinite(patch.maxWorkerRssMb) || patch.maxWorkerRssMb <= 0) {
        throw new Error("maxWorkerRssMb must be positive");
      }
      this.maxWorkerRssBytes = patch.maxWorkerRssMb * 1024 * 1024;
    }
    if (patch.problemsDir !== undefined) {
      this.problemsDir = patch.problemsDir.trim() || undefined;
    }
    this.emit({ type: "proctor.phase", phase: this.phase, at: Date.now() });
  }

  /**
   * Add or update a seat configuration before the contest starts (`phase === "idle"`).
   */
  upsertSeat(seatConfig: SeatConfig): void {
    if (this.phase !== "idle") {
      throw new Error(`cannot modify seats during phase "${this.phase}"`);
    }
    if (!seatConfig.contestantId?.trim()) {
      throw new Error("contestantId is required");
    }
    const existing = this.seats.get(seatConfig.contestantId);
    if (existing) {
      existing.config = seatConfig;
      if (seatConfig.driver.kind === "remote") {
        const nextRemote = initRemoteFields(seatConfig);
        existing.remoteToken = nextRemote.remoteToken ?? existing.remoteToken;
        existing.remoteTokenRevoked = false;
        existing.harnessSecret = nextRemote.harnessSecret;
        existing.pendingChallenges.clear();
        existing.verifiedMcpSessions.clear();
      } else {
        existing.remoteToken = undefined;
        existing.remoteTokenRevoked = undefined;
        existing.harnessSecret = undefined;
        existing.pendingChallenges.clear();
        existing.verifiedMcpSessions.clear();
      }
      this.emitSeatState(existing);
      return;
    }
    const now = Date.now();
    const handle: SeatHandle = {
      config: seatConfig,
      state: "spawning",
      lastActivityAt: now,
      lastHeartbeatAt: now,
      recentEvents: [],
      transcript: [],
      transcriptSeq: 0,
      attentionReasons: [],
      pendingScreenshots: new Map(),
      pendingToolLists: new Map(),
      pendingToolCalls: new Map(),
      ...initRemoteFields(seatConfig),
      stopping: false,
    };
    this.seats.set(seatConfig.contestantId, handle);
    this.emitSeatState(handle);
  }

  /** Remove a seat before the contest starts (`phase === "idle"`). */
  removeSeat(contestantId: string): boolean {
    if (this.phase !== "idle") {
      throw new Error(`cannot remove seats during phase "${this.phase}"`);
    }
    const ok = this.seats.delete(contestantId);
    if (ok) {
      this.emit({ type: "proctor.phase", phase: this.phase, at: Date.now() });
    }
    return ok;
  }

  /** Attach a HypervisorRegistry if not supplied at construction time. */
  setHypervisors(registry: HypervisorRegistry): void {
    this.hypervisors = registry;
  }

  /** Inspect stored seat config (used by control-plane updates to preserve defaults). */
  getSeatConfig(contestantId: string): SeatConfig | undefined {
    return this.seats.get(contestantId)?.config;
  }

  /** Return all stored seat configs in registration order. */
  listSeatConfigs(): SeatConfig[] {
    return [...this.seats.values()].map((s) => s.config);
  }

  /**
   * Atomically replace all contest-level settings and seats before start
   * (`phase === "idle"`), e.g. when applying a full JSON contest config.
   */
  replaceConfig(
    next: Pick<
      ProctorConfig,
      "format" | "prepDurationSeconds" | "seats" | "durationSeconds" | "reminderSeconds" | "maxWorkerRssMb" | "problemsDir"
    >,
  ): void {
    if (this.phase !== "idle") {
      throw new Error(`cannot replace config during phase "${this.phase}"`);
    }
    if (next.format !== undefined) {
      this.format = next.format;
    }
    if (next.prepDurationSeconds !== undefined) {
      if (!Number.isFinite(next.prepDurationSeconds) || next.prepDurationSeconds < 0) {
        throw new Error("prepDurationSeconds must be non-negative");
      }
      this.prepDurationMs =
        next.prepDurationSeconds > 0 ? Math.round(next.prepDurationSeconds * 1000) : undefined;
    }
    const durationSec = next.durationSeconds ?? this.durationMs / 1000;
    if (!Number.isFinite(durationSec) || durationSec <= 0) {
      throw new Error("durationSeconds must be positive");
    }
    const seen = new Set<string>();
    for (const s of next.seats) {
      if (!s.contestantId?.trim()) throw new Error("contestantId is required");
      if (seen.has(s.contestantId)) throw new Error(`duplicate contestantId: ${s.contestantId}`);
      seen.add(s.contestantId);
    }

    this.durationMs = Math.round(durationSec * 1000);
    if (next.reminderSeconds !== undefined) {
      this.reminderSeconds = next.reminderSeconds
        .filter((s) => Number.isFinite(s) && s > 0 && s < durationSec)
        .sort((a, b) => b - a);
    } else {
      this.reminderSeconds = this.reminderSeconds.filter((s) => s < durationSec);
    }
    if (next.maxWorkerRssMb !== undefined) {
      if (!Number.isFinite(next.maxWorkerRssMb) || next.maxWorkerRssMb <= 0) {
        throw new Error("maxWorkerRssMb must be positive");
      }
      this.maxWorkerRssBytes = next.maxWorkerRssMb * 1024 * 1024;
    }
    this.problemsDir = next.problemsDir?.trim() || undefined;

    this.seats.clear();
    const now = Date.now();
    for (const seat of next.seats) {
      this.seats.set(seat.contestantId, {
        config: seat,
        state: "spawning",
        lastActivityAt: now,
        lastHeartbeatAt: now,
        recentEvents: [],
        transcript: [],
        transcriptSeq: 0,
        attentionReasons: [],
        pendingScreenshots: new Map(),
        pendingToolLists: new Map(),
        pendingToolCalls: new Map(),
        ...initRemoteFields(seat),
        stopping: false,
      });
    }
    this.emit({ type: "proctor.phase", phase: this.phase, at: now });
  }

  private pushTranscript(
    seat: SeatHandle,
    entry: Omit<TranscriptEntry, "seq">,
  ): void {
    seat.transcriptSeq += 1;
    if (this.maxTranscriptEntries <= 0) return;
    seat.transcript.push({ seq: seat.transcriptSeq, ...entry });
    if (seat.transcript.length > this.maxTranscriptEntries) {
      seat.transcript.shift();
    }
  }

  private recordEventTranscript(seat: SeatHandle, event: HarnessEvent): void {
    switch (event.type) {
      case "agent.thinking":
        this.pushTranscript(seat, {
          at: event.at,
          kind: "thinking",
          title: "Thinking",
          content: event.thinking,
        });
        break;
      case "agent.text":
        this.pushTranscript(seat, {
          at: event.at,
          kind: "text",
          title: "Assistant",
          content: event.text,
        });
        break;
      case "agent.tool.start": {
        let formattedArgs = "";
        try {
          formattedArgs = JSON.stringify(event.args ?? {}, null, 2);
        } catch {
          formattedArgs = String(event.args ?? "");
        }
        this.pushTranscript(seat, {
          at: event.at,
          kind: "tool_start",
          title: `Tool Call: ${event.toolName}`,
          content: formattedArgs,
          toolName: event.toolName,
          toolCallId: event.toolCallId,
        });
        break;
      }
      case "agent.tool.end":
        this.pushTranscript(seat, {
          at: event.at,
          kind: "tool_end",
          title: `Tool Result: ${event.toolName}${event.isError ? " (ERROR)" : ""}`,
          content: event.resultText,
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          isError: event.isError,
          durationMs: event.durationMs,
        });
        break;
      case "contest.broadcast":
        this.pushTranscript(seat, {
          at: event.at,
          kind: "broadcast",
          title: `Proctor Broadcast (${event.from})`,
          content: event.message,
        });
        break;
      case "contest.raise_hand":
        seat.pendingHandRaise = { message: event.message, at: event.at };
        this.pushTranscript(seat, {
          at: event.at,
          kind: "raise_hand",
          title: "Raised Hand (举手上报)",
          content: event.message,
        });
        this.emitSeatState(seat);
        break;
      case "contest.suspend":
        this.pushTranscript(seat, {
          at: event.at,
          kind: "suspend",
          title: "Suspended (提前交卷)",
          content: event.note ?? "",
        });
        break;
      case "contest.context": {
        const pct = Math.round(event.ratio * 100);
        const summary =
          typeof event.detail?.summary === "string" ? `\n${event.detail.summary}` : "";
        this.pushTranscript(seat, {
          at: event.at,
          kind: "context",
          title:
            event.action === "compact"
              ? `Context Compacted (${pct}%)`
              : `Context Warning (${pct}%)`,
          content: `${event.tokensBefore} / ${event.contextWindow} tokens${summary}`,
        });
        break;
      }
      case "contest.notepad":
        this.pushTranscript(seat, {
          at: event.at,
          kind: "notepad",
          title: `Notepad: ${event.action}`,
          content: `${event.length} chars`,
        });
        break;
      case "contest.timer":
        this.pushTranscript(seat, {
          at: event.at,
          kind: "timer",
          title: `Timer ${event.action}: ${event.timerId}`,
          content: [
            event.label ? `label="${event.label}"` : "",
            event.delaySeconds !== undefined ? `delay=${event.delaySeconds}s` : "",
          ]
            .filter(Boolean)
            .join(" "),
        });
        break;
    }
  }

  /** Return bounded structured agent transcript entries for a seat. */
  getTranscript(
    contestantId: string,
    options: { sinceSeq?: number; limit?: number } = {},
  ): { contestantId: string; total: number; entries: TranscriptEntry[] } {
    const seat = this.seats.get(contestantId);
    if (!seat) {
      throw new Error(`unknown contestantId: ${contestantId}`);
    }
    let entries = seat.transcript;
    if (options.sinceSeq !== undefined && Number.isFinite(options.sinceSeq)) {
      entries = entries.filter((e) => e.seq > options.sinceSeq!);
    }
    if (options.limit !== undefined && Number.isFinite(options.limit) && options.limit > 0) {
      entries = entries.slice(-options.limit);
    }
    return {
      contestantId,
      total: seat.transcriptSeq,
      entries: [...entries],
    };
  }

  subscribe(observer: ProctorObserver): () => void {
    this.observers.add(observer);
    return () => this.observers.delete(observer);
  }

  private emit(event: ProctorEvent): void {
    if (this.auditJsonlPath) {
      try {
        appendFileSync(this.auditJsonlPath, JSON.stringify(event) + "\n");
      } catch (err) {
        console.error("[proctor] audit write failed:", err);
      }
    }
    for (const obs of this.observers) {
      try {
        obs(event);
      } catch (err) {
        console.error("[proctor] observer threw:", err);
      }
    }
  }

  private sendToSeat(seat: SeatHandle, cmd: MasterCommand): void {
    const stdin = seat.proc?.stdin;
    if (!stdin || typeof stdin === "number") return;
    try {
      stdin.write(encodeNdjson(cmd));
      void stdin.flush?.();
    } catch {
      // Pipe already closed; exit handler will record seat state.
    }
  }

  /**
   * Recompute `[值得注意]` attention flags for one seat based on lifecycle,
   * memory usage, and heartbeat liveness.
   */
  private recomputeAttention(seat: SeatHandle): boolean {
    const reasons: string[] = [];
    if (seat.pendingHandRaise) {
      const preview =
        seat.pendingHandRaise.message.length > 80
          ? `${seat.pendingHandRaise.message.slice(0, 77)}...`
          : seat.pendingHandRaise.message;
      reasons.push(`举手上报: ${preview}`);
    }
    if (this.phase === "running" && seat.state === "idle") {
      reasons.push("提前停止 (idle)");
    }
    if (seat.state === "suspended") {
      const note =
        seat.stateReason && seat.stateReason !== "early_submit"
          ? `: ${seat.stateReason.length > 60 ? `${seat.stateReason.slice(0, 57)}...` : seat.stateReason}`
          : "";
      reasons.push(`提前交卷 (suspended)${note}`);
    }
    if (seat.state === "error") {
      reasons.push(seat.stateReason ? `进程异常: ${seat.stateReason}` : "进程异常");
    }
    if (seat.metrics && seat.metrics.rssBytes > this.maxWorkerRssBytes) {
      const mb = Math.round(seat.metrics.rssBytes / (1024 * 1024));
      reasons.push(`内存偏高 (${mb} MB)`);
    }
    if (
      this.phase === "running" &&
      (seat.state === "running" || seat.state === "idle") &&
      Date.now() - seat.lastHeartbeatAt > this.heartbeatTimeoutMs
    ) {
      reasons.push("心跳超时");
    }

    const changed =
      reasons.length !== seat.attentionReasons.length ||
      reasons.some((r, i) => r !== seat.attentionReasons[i]);
    seat.attentionReasons = reasons;
    return changed;
  }

  private emitSeatState(seat: SeatHandle): void {
    this.recomputeAttention(seat);
    const attention = seat.attentionReasons.length > 0;
    this.emit({
      type: "proctor.seat",
      contestantId: seat.config.contestantId,
      state: seat.state,
      reason: seat.stateReason,
      attention,
      ...(attention ? { attentionBadge: "[值得注意]" as const } : {}),
      attentionReasons: [...seat.attentionReasons],
      at: Date.now(),
    });
  }

  /**
   * Spawn an isolated OS subprocess for every registered seat and wait until
   * all workers connect to RFB and report `ready`.
   */
  async prepare(): Promise<void> {
    if (this.phase !== "idle") {
      throw new Error(`cannot prepare from phase "${this.phase}"`);
    }
    this.phase = "preparing";
    this.emit({ type: "proctor.phase", phase: "preparing", at: Date.now() });

    try {
      // 1. Power on any provisioned seat VMs via their hypervisor driver first.
      const vmBootTasks: Promise<void>[] = [];
      for (const seat of this.seats.values()) {
        const vm = seat.config.vm;
        if (vm && this.hypervisors) {
          try {
            const driver = this.hypervisors.get(vm.hypervisor);
            if (driver.startSeat) {
              this.pushTranscript(seat, {
                at: Date.now(),
                kind: "state",
                title: `Starting VM (${vm.hypervisor})`,
                content: vm.seatVmId,
              });
              vmBootTasks.push(driver.startSeat(vm.seatVmId));
            }
          } catch (err) {
            throw new Error(
              `seat ${seat.config.contestantId} VM start failed: ${(err as Error).message}`,
            );
          }
        }
      }
      if (vmBootTasks.length > 0) {
        await Promise.all(vmBootTasks);
      }

      // 2. Spawn isolated worker subprocesses and wait for RFB/WMI ready.
      const durationMinutes = Number((this.durationMs / 60_000).toFixed(2));
      const readyPromises: Promise<void>[] = [];

      for (const seat of this.seats.values()) {
        seat.stopping = false;
        seat.state = "spawning";
        seat.stateReason = undefined;
        const p = new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            seat.readyResolver = undefined;
            reject(
              new Error(
                `seat ${seat.config.contestantId} did not become ready within ${this.initTimeoutMs}ms`,
              ),
            );
          }, this.initTimeoutMs);
          seat.readyResolver = {
            resolve: () => {
              clearTimeout(timer);
              seat.readyResolver = undefined;
              resolve();
            },
            reject: (err: Error) => {
              clearTimeout(timer);
              seat.readyResolver = undefined;
              reject(err);
            },
          };
        });
        readyPromises.push(p);

        const proc = Bun.spawn([process.execPath, this.workerScript], {
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        });
        seat.proc = proc;
        seat.pid = proc.pid;

        // Drain stderr without buffering in RAM (forward lines to master stderr).
        if (proc.stderr && typeof proc.stderr !== "number") {
          void (async () => {
            const reader = proc.stderr.getReader();
            const dec = new TextDecoder();
            try {
              while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                const text = dec.decode(value, { stream: true }).trim();
                if (text) {
                  console.error(`[seat:${seat.config.contestantId}] ${text}`);
                }
              }
            } catch {
              // Stream closed on exit.
            } finally {
              reader.releaseLock();
            }
          })();
        }

        if (proc.stdout && typeof proc.stdout !== "number") {
          void readNdjsonStream<WorkerMessage>(
            proc.stdout,
            (msg) => this.handleWorkerMessage(seat, msg),
            (line, err) => {
              console.error(
                `[proctor] malformed stdout from ${seat.config.contestantId} (${err.message}): ${line.slice(0, 120)}`,
              );
            },
          );
        }

        void proc.exited.then((code) => {
          this.handleWorkerExit(seat, code);
        });

        const initConfig: WorkerInitConfig = {
          ...seat.config,
          durationMinutes,
        };
        this.sendToSeat(seat, { type: "init", config: initConfig });
      }

      await Promise.all(readyPromises);
    } catch (err) {
      // Roll back cleanly to `idle` so the operator can inspect the error and retry.
      for (const seat of this.seats.values()) {
        seat.readyResolver = undefined;
        if (seat.proc) {
          seat.stopping = true;
          try {
            seat.proc.kill();
          } catch {
            // already exited
          }
          seat.proc = undefined;
          seat.pid = undefined;
        }
      }
      this.phase = "idle";
      this.emit({ type: "proctor.phase", phase: "idle", reason: "prepare_failed", at: Date.now() });
      throw err;
    }
  }

  private handleWorkerMessage(seat: SeatHandle, msg: WorkerMessage): void {
    const now = Date.now();
    seat.lastHeartbeatAt = now;

    switch (msg.type) {
      case "ready":
        seat.pid = msg.pid;
        seat.screenWidth = msg.screenWidth;
        seat.screenHeight = msg.screenHeight;
        seat.metrics = msg.metrics;
        seat.state = "ready";
        seat.lastActivityAt = now;
        this.emitSeatState(seat);
        seat.readyResolver?.resolve();
        break;

      case "state":
        seat.state = msg.state;
        seat.stateReason = msg.reason;
        seat.lastActivityAt = now;
        this.pushTranscript(seat, {
          at: now,
          kind: "state",
          title: `State -> ${msg.state}`,
          content: msg.reason ?? "",
        });
        this.emitSeatState(seat);
        break;

      case "metrics": {
        seat.metrics = msg.metrics;
        const attentionChanged = this.recomputeAttention(seat);
        const attention = seat.attentionReasons.length > 0;
        this.emit({
          type: "proctor.metrics",
          contestantId: seat.config.contestantId,
          metrics: msg.metrics,
          attention,
          ...(attention ? { attentionBadge: "[值得注意]" as const } : {}),
          attentionReasons: [...seat.attentionReasons],
          at: now,
        });
        if (attentionChanged) {
          this.emitSeatState(seat);
        }
        break;
      }

      case "event":
        seat.lastActivityAt = now;
        if (this.maxRecentEvents > 0) {
          seat.recentEvents.push(msg.event);
          if (seat.recentEvents.length > this.maxRecentEvents) {
            seat.recentEvents.shift();
          }
        }
        this.recordEventTranscript(seat, msg.event);
        this.emit({
          type: "proctor.seat.event",
          contestantId: seat.config.contestantId,
          event: msg.event,
          at: now,
        });
        break;

      case "screenshot": {
        const pending = seat.pendingScreenshots.get(msg.requestId);
        if (!pending) break;
        seat.pendingScreenshots.delete(msg.requestId);
        clearTimeout(pending.timer);
        if (msg.error || !msg.pngBase64) {
          pending.reject(new Error(msg.error ?? "empty screenshot response"));
        } else {
          pending.resolve({
            png: Buffer.from(msg.pngBase64, "base64"),
            width: msg.width ?? seat.screenWidth ?? 0,
            height: msg.height ?? seat.screenHeight ?? 0,
          });
        }
        break;
      }

      case "tools": {
        const pending = seat.pendingToolLists.get(msg.requestId);
        if (!pending) break;
        seat.pendingToolLists.delete(msg.requestId);
        clearTimeout(pending.timer);
        pending.resolve(msg.tools);
        break;
      }

      case "tool_result": {
        const pending = seat.pendingToolCalls.get(msg.requestId);
        if (!pending) break;
        seat.pendingToolCalls.delete(msg.requestId);
        clearTimeout(pending.timer);
        if (msg.error && msg.content.length === 0) {
          pending.reject(new Error(msg.error));
        } else {
          pending.resolve({
            content: msg.content,
            ...(msg.isError ? { isError: true } : {}),
          });
        }
        break;
      }

      case "stopped":
        if (seat.state !== "aborted" && seat.state !== "error") {
          seat.state = "finished";
          seat.stateReason = msg.reason;
        }
        this.emitSeatState(seat);
        break;

      case "fatal":
        seat.state = "error";
        seat.stateReason = msg.error;
        this.emitSeatState(seat);
        seat.readyResolver?.reject(new Error(`seat ${seat.config.contestantId}: ${msg.error}`));
        break;
    }
  }

  private handleWorkerExit(seat: SeatHandle, code: number): void {
    // Reject any outstanding screenshot and remote RPC requests immediately.
    for (const [reqId, pending] of seat.pendingScreenshots) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`seat ${seat.config.contestantId} exited (code ${code})`));
      seat.pendingScreenshots.delete(reqId);
    }
    for (const [reqId, pending] of seat.pendingToolLists) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`seat ${seat.config.contestantId} exited (code ${code})`));
      seat.pendingToolLists.delete(reqId);
    }
    for (const [reqId, pending] of seat.pendingToolCalls) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`seat ${seat.config.contestantId} exited (code ${code})`));
      seat.pendingToolCalls.delete(reqId);
    }

    if (seat.stopping || this.phase === "finishing" || this.phase === "finished") {
      if (seat.state !== "aborted" && seat.state !== "error") {
        seat.state = "finished";
      }
      this.emitSeatState(seat);
      return;
    }

    // Unexpected crash while contest is active — isolate and flag [值得注意].
    seat.state = "error";
    seat.stateReason = `worker exited unexpectedly (code ${code})`;
    this.emitSeatState(seat);
    seat.readyResolver?.reject(
      new Error(`seat ${seat.config.contestantId} exited prematurely with code ${code}`),
    );
  }

  /** Return all registered seats belonging to an ICPC team. */
  getTeamMembers(teamId: string): TeamMemberProfile[] {
    const id = teamId.trim();
    if (!id) return [];
    const members: TeamMemberProfile[] = [];
    for (const seat of this.seats.values()) {
      if (seat.config.teamId !== id) continue;
      const driver = seat.config.driver;
      const model =
        driver.kind === "magpie"
          ? driver.model
          : driver.kind === "remote"
            ? driver.label
            : driver.kind === "pi-ai"
              ? `${driver.provider}/${driver.modelId}`
              : undefined;
      members.push({
        contestantId: seat.config.contestantId,
        ...(model ? { model } : {}),
        ...(seat.config.aaProfile ? { aaProfile: seat.config.aaProfile } : {}),
      });
    }
    return members;
  }

  /**
   * Build the pre-contest Artificial Analysis `developer` message for a seat
   * belonging to an ICPC team (returns `undefined` when the seat has no `teamId`).
   */
  buildTeamAaDeveloperMessage(contestantId: string): string | undefined {
    const seat = this.seats.get(contestantId);
    if (!seat?.config.teamId) return undefined;
    const members = this.getTeamMembers(seat.config.teamId);
    return formatTeamAaDeveloperMessage(seat.config.teamId, contestantId, members);
  }

  /**
   * Enter the pre-contest `prep` window (ICPC mode: web search enabled,
   * 128 KiB Reference writable, problems not yet released).
   */
  async startPrep(options?: {
    durationSeconds?: number;
    autoStartOnEnd?: boolean;
  }): Promise<{ prepStartedAt: number; prepEndsAt: number }> {
    if (this.phase === "idle") {
      await this.prepare();
    }
    if (this.phase !== "preparing") {
      throw new Error(`cannot enter prep from phase "${this.phase}"`);
    }
    const durationMs =
      options?.durationSeconds !== undefined
        ? Math.round(options.durationSeconds * 1000)
        : (this.prepDurationMs ?? 15 * 60 * 1000);
    if (!Number.isFinite(durationMs) || durationMs <= 0) {
      throw new Error("prep durationSeconds must be positive");
    }
    const prepStartedAt = Date.now();
    const prepEndsAt = prepStartedAt + durationMs;
    this.prepDurationMs = durationMs;
    this.prepStartedAt = prepStartedAt;
    this.prepEndsAt = prepEndsAt;
    this.phase = "prep";
    this.emit({
      type: "proctor.phase",
      phase: "prep",
      startedAt: prepStartedAt,
      endsAt: prepEndsAt,
      at: prepStartedAt,
    });
    if (options?.autoStartOnEnd) {
      this.prepTimer = setTimeout(() => {
        if (this.phase === "prep") {
          void this.start();
        }
      }, durationMs);
    }
    return { prepStartedAt, prepEndsAt };
  }

  /**
   * Starting gun: record authoritative start/end timestamps, wake all ready
   * contestant subprocesses together, and arm milestone reminders + hard cutoff.
   */
  async start(): Promise<{ startedAt: number; endsAt: number }> {
    if (this.phase === "idle") {
      await this.prepare();
    }
    if (this.phase !== "preparing" && this.phase !== "prep") {
      throw new Error(`cannot start from phase "${this.phase}"`);
    }
    if (this.prepTimer) {
      clearTimeout(this.prepTimer);
      this.prepTimer = undefined;
    }

    const startedAt = Date.now();
    const endsAt = startedAt + this.durationMs;
    this.startedAt = startedAt;
    this.endsAt = endsAt;
    this.phase = "running";
    this.emit({
      type: "proctor.phase",
      phase: "running",
      startedAt,
      endsAt,
      at: startedAt,
    });

    const durationMinutes = Number((this.durationMs / 60_000).toFixed(2));
    for (const seat of this.seats.values()) {
      if (seat.state !== "ready") continue;
      seat.lastHeartbeatAt = startedAt;
      const startPrompt = renderPrompt("proctor/start.md", {
        contestantId: seat.config.contestantId,
        durationMinutes,
      });
      this.pushTranscript(seat, {
        at: startedAt,
        kind: "prompt",
        title: "Contest Start Prompt",
        content: startPrompt,
      });
      this.sendToSeat(seat, {
        type: "start",
        prompt: startPrompt,
        startedAt,
        endsAt,
      });
    }

    // Schedule automatic time-remaining broadcasts.
    for (const remSec of this.reminderSeconds) {
      const delayMs = this.durationMs - remSec * 1000;
      if (delayMs <= 0) continue;
      const timer = setTimeout(() => {
        if (this.phase !== "running") return;
        const msg = renderPrompt("proctor/time-reminder.md", {
          remaining: formatDurationHuman(remSec),
        });
        this.broadcast(msg, { from: "clock" });
      }, delayMs);
      this.timers.push(timer);
    }

    // Schedule authoritative hard cutoff at endsAt.
    const cutoffTimer = setTimeout(() => {
      void this.finish("time_up");
    }, this.durationMs);
    this.timers.push(cutoffTimer);

    // Periodic heartbeat liveness watchdog.
    const watchdogInterval = Math.min(5000, Math.max(500, Math.floor(this.heartbeatTimeoutMs / 3)));
    this.watchdogTimer = setInterval(() => {
      if (this.phase !== "running") return;
      for (const seat of this.seats.values()) {
        if (this.recomputeAttention(seat)) {
          this.emitSeatState(seat);
        }
      }
    }, watchdogInterval);

    return { startedAt, endsAt };
  }

  /**
   * Broadcast a message to all active seats (or one specific seat when
   * `contestantId` is given). Wakes `wait` immediately, injects into busy
   * turns, and wakes early-idle seats automatically.
   */
  broadcast(
    message: string,
    options: { from?: string; contestantId?: string } = {},
  ): { deliveredTo: string[] } {
    const trimmed = message.trim();
    if (!trimmed) throw new Error("broadcast message must be non-empty");
    const from = options.from ?? "proctor";
    const sentAt = Date.now();
    const target = options.contestantId ?? "all";

    const targets: SeatHandle[] = [];
    if (options.contestantId) {
      const seat = this.seats.get(options.contestantId);
      if (!seat) throw new Error(`unknown contestantId: ${options.contestantId}`);
      targets.push(seat);
      // Replying directly to a seat acknowledges any pending hand-raise.
      if (seat.pendingHandRaise) {
        seat.pendingHandRaise = undefined;
        this.emitSeatState(seat);
      }
    } else {
      for (const seat of this.seats.values()) {
        if (seat.state === "running" || seat.state === "idle" || seat.state === "ready") {
          targets.push(seat);
        }
      }
    }

    const deliveredTo: string[] = [];
    for (const seat of targets) {
      this.sendToSeat(seat, {
        type: "broadcast",
        from,
        message: trimmed,
        sentAt,
      });
      deliveredTo.push(seat.config.contestantId);
    }

    this.emit({
      type: "proctor.broadcast",
      from,
      target,
      message: trimmed,
      at: sentAt,
    });

    return { deliveredTo };
  }

  announce(contestantId: string, message: string, from = "proctor"): { deliveredTo: string[] } {
    return this.broadcast(message, { from, contestantId });
  }

  cancelSeatInput(contestantId: string): void {
    const seat = this.seats.get(contestantId);
    if (!seat) throw new Error(`unknown contestantId: ${contestantId}`);
    this.sendToSeat(seat, { type: "cancel_input" });
  }

  async abortSeat(contestantId: string, reason = "proctor_abort"): Promise<void> {
    const seat = this.seats.get(contestantId);
    if (!seat) throw new Error(`unknown contestantId: ${contestantId}`);
    if (seat.remoteToken) seat.remoteTokenRevoked = true;
    seat.pendingChallenges.clear();
    seat.verifiedMcpSessions.clear();
    seat.stopping = true;
    seat.state = "aborted";
    seat.stateReason = reason;
    this.sendToSeat(seat, { type: "cancel_input" });
    this.emitSeatState(seat);
    await this.stopWorkerProcess(seat, reason);
  }

  /** Constant-time verification for remote MCP seat bearer tokens. */
  verifyRemoteToken(contestantId: string, provided: string): boolean {
    const seat = this.seats.get(contestantId);
    if (!seat || seat.config.driver.kind !== "remote") return false;
    if (!seat.remoteToken || seat.remoteTokenRevoked) return false;
    return safeEqualUtf8(seat.remoteToken, provided);
  }

  /** Issue a single-use nonce for HMAC client attestation (e.g. tinadec-core lock). */
  issueMcpChallenge(contestantId: string): {
    nonce: string;
    expiresAt: number;
    clientLock?: "tinadec-core";
    requiredClientName?: string;
  } {
    const seat = this.seats.get(contestantId);
    if (!seat || seat.config.driver.kind !== "remote") {
      throw new Error(`seat ${contestantId} is not a remote MCP seat`);
    }
    const now = Date.now();
    for (const [k, exp] of seat.pendingChallenges) {
      if (exp <= now) seat.pendingChallenges.delete(k);
    }
    const nonce = randomBytes(16).toString("hex");
    const expiresAt = now + CHALLENGE_TTL_MS;
    seat.pendingChallenges.set(nonce, expiresAt);
    const lock = seat.config.driver.clientLock;
    return {
      nonce,
      expiresAt,
      ...(lock ? { clientLock: lock, requiredClientName: TINADEC_HARNESS_CLIENT_NAME } : {}),
    };
  }

  /**
   * Verify MCP `initialize` client identity + HMAC challenge-response proof
   * when `clientLock` is enabled. Always returns a fresh `sessionId` on success.
   */
  verifyMcpInitialize(
    contestantId: string,
    clientName: string | undefined,
    protocolVersion: string,
    attestation?: { nonce?: unknown; timestamp?: unknown; signature?: unknown },
  ): { ok: true; sessionId: string } | { ok: false; error: string } {
    const seat = this.seats.get(contestantId);
    if (!seat || seat.config.driver.kind !== "remote") {
      return { ok: false, error: `seat ${contestantId} is not a remote MCP seat` };
    }
    if (seat.config.driver.clientLock === "tinadec-core") {
      if (clientName !== TINADEC_HARNESS_CLIENT_NAME) {
        return {
          ok: false,
          error: `forbidden client "${clientName ?? "(missing)"}"; only ${TINADEC_HARNESS_CLIENT_NAME} is allowed`,
        };
      }
      const nonce = typeof attestation?.nonce === "string" ? attestation.nonce : "";
      const tsRaw = attestation?.timestamp;
      const timestamp = typeof tsRaw === "number" ? tsRaw : Number(tsRaw);
      const signature = typeof attestation?.signature === "string" ? attestation.signature : "";
      if (!nonce || !Number.isFinite(timestamp) || !signature) {
        return { ok: false, error: "missing client attestation (nonce, timestamp, signature)" };
      }
      const expiresAt = seat.pendingChallenges.get(nonce);
      if (expiresAt === undefined) {
        return { ok: false, error: "unknown or already-used challenge nonce" };
      }
      seat.pendingChallenges.delete(nonce);
      const now = Date.now();
      if (expiresAt <= now || Math.abs(now - timestamp) > ATTESTATION_SKEW_MS) {
        return { ok: false, error: "challenge nonce or attestation timestamp expired" };
      }
      const secret = seat.harnessSecret ?? "";
      const payload = `${contestantId}\n${TINADEC_HARNESS_CLIENT_NAME}\n${nonce}\n${Math.trunc(timestamp)}\n${protocolVersion}`;
      const expectedSig = createHmac("sha256", secret).update(payload, "utf8").digest("hex");
      if (!safeEqualUtf8(expectedSig, signature.toLowerCase())) {
        return { ok: false, error: "invalid client attestation signature" };
      }
    }
    const sessionId = randomBytes(18).toString("hex");
    seat.verifiedMcpSessions.add(sessionId);
    return { ok: true, sessionId };
  }

  /** Verify `Mcp-Session-Id` for locked seats (always passes for unlocked generic seats). */
  verifyMcpSession(contestantId: string, sessionId: string | null): boolean {
    const seat = this.seats.get(contestantId);
    if (!seat || seat.config.driver.kind !== "remote") return false;
    if (!seat.config.driver.clientLock) return true;
    if (!sessionId) return false;
    return seat.verifiedMcpSessions.has(sessionId);
  }

  /** Fetch the seat's MCP tool catalog from its worker subprocess. */
  async listSeatTools(
    contestantId: string,
    timeoutMs = 5000,
  ): Promise<McpToolDefinition[]> {
    const seat = this.seats.get(contestantId);
    if (!seat) throw new Error(`unknown contestantId: ${contestantId}`);
    if (seat.config.driver.kind !== "remote") {
      throw new Error(`seat ${contestantId} is not a remote MCP seat`);
    }
    if (!seat.proc || seat.stopping) {
      throw new Error(`seat ${contestantId} is not prepared or already stopped`);
    }
    const requestId = `tools-${this.rpcSeq++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        seat.pendingToolLists.delete(requestId);
        reject(new Error(`tools/list timed out for ${contestantId}`));
      }, timeoutMs);
      seat.pendingToolLists.set(requestId, { resolve, reject, timer });
      this.sendToSeat(seat, { type: "list_tools", requestId });
    });
  }

  /** Execute one contest tool call on behalf of an authenticated remote MCP seat. */
  async callSeatTool(
    contestantId: string,
    name: string,
    args: Record<string, unknown>,
    timeoutMs = 310_000,
  ): Promise<{ content: McpToolContent[]; isError?: boolean }> {
    const seat = this.seats.get(contestantId);
    if (!seat) throw new Error(`unknown contestantId: ${contestantId}`);
    if (seat.config.driver.kind !== "remote") {
      throw new Error(`seat ${contestantId} is not a remote MCP seat`);
    }
    if (this.phase !== "running") {
      throw new Error(`contest is not running (phase: ${this.phase})`);
    }
    if (!seat.proc || seat.stopping) {
      throw new Error(`seat ${contestantId} is not running`);
    }
    if (seat.state === "suspended") {
      throw new Error(`seat ${contestantId} is suspended`);
    }
    seat.lastActivityAt = Date.now();
    seat.lastHeartbeatAt = seat.lastActivityAt;
    const requestId = `call-${this.rpcSeq++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        seat.pendingToolCalls.delete(requestId);
        reject(new Error(`tool call ${name} timed out for ${contestantId}`));
      }, timeoutMs);
      seat.pendingToolCalls.set(requestId, { resolve, reject, timer });
      this.sendToSeat(seat, { type: "call_tool", requestId, name, args });
    });
  }

  /** Optional live thinking/text trace reported by an external MCP runner. */
  pushSeatTrace(
    contestantId: string,
    trace: { thinking?: string; text?: string },
  ): void {
    const seat = this.seats.get(contestantId);
    if (!seat) throw new Error(`unknown contestantId: ${contestantId}`);
    if (seat.config.driver.kind !== "remote") {
      throw new Error(`seat ${contestantId} is not a remote MCP seat`);
    }
    if (!seat.proc || seat.stopping) {
      throw new Error(`seat ${contestantId} is not running`);
    }
    seat.lastActivityAt = Date.now();
    seat.lastHeartbeatAt = seat.lastActivityAt;
    this.sendToSeat(seat, {
      type: "trace",
      ...(trace.thinking ? { thinking: trace.thinking } : {}),
      ...(trace.text ? { text: trace.text } : {}),
      at: Date.now(),
    });
  }

  /** Acknowledge/dismiss a seat's pending `raise_hand` flag without sending a reply. */
  acknowledgeHandRaise(contestantId: string): boolean {
    const seat = this.seats.get(contestantId);
    if (!seat) throw new Error(`unknown contestantId: ${contestantId}`);
    if (!seat.pendingHandRaise) return false;
    seat.pendingHandRaise = undefined;
    this.emitSeatState(seat);
    return true;
  }

  /** Fetch a fresh live PNG screenshot from a worker on demand (never cached in master). */
  async captureScreenshot(
    contestantId: string,
    timeoutMs = 5000,
  ): Promise<{ png: Buffer; width: number; height: number }> {
    const seat = this.seats.get(contestantId);
    if (!seat) throw new Error(`unknown contestantId: ${contestantId}`);
    if (!seat.proc || seat.stopping) {
      throw new Error(`seat ${contestantId} is not running`);
    }
    const requestId = `shot-${this.screenshotSeq++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        seat.pendingScreenshots.delete(requestId);
        reject(new Error(`screenshot request timed out for ${contestantId}`));
      }, timeoutMs);
      seat.pendingScreenshots.set(requestId, { resolve, reject, timer });
      this.sendToSeat(seat, { type: "screenshot", requestId });
    });
  }

  private clearAllTimers(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
    if (this.prepTimer) {
      clearTimeout(this.prepTimer);
      this.prepTimer = undefined;
    }
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = undefined;
    }
  }

  private async stopWorkerProcess(seat: SeatHandle, reason: string): Promise<void> {
    const proc = seat.proc;
    if (!proc) return;
    seat.stopping = true;
    this.sendToSeat(seat, { type: "stop", reason });

    const exited = await Promise.race([
      proc.exited.then(() => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), this.shutdownGraceMs)),
    ]);
    if (!exited) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // already exited
      }
      await proc.exited.catch(() => {});
    }
  }

  /**
   * Authoritative contest cutoff: cancel all HID queues, terminate every
   * worker subprocess cleanly (with SIGKILL fallback), and freeze SHA-256
   * submission snapshots for every seat with a submissionDir.
   */
  async finish(reason = "proctor_stop"): Promise<SubmissionSnapshot[]> {
    if (this.finishing) return this.finishing;
    this.finishing = (async () => {
      this.clearAllTimers();
      this.phase = "finishing";
      this.finishReason = reason;
      this.emit({
        type: "proctor.phase",
        phase: "finishing",
        reason,
        startedAt: this.startedAt,
        endsAt: this.endsAt,
        at: Date.now(),
      });

      // Immediate cutoff before waiting for graceful exit: revoke all remote
      // MCP tokens and blast cancel_input to every live seat so no queued key
      // or trailing `cp` can execute past 00:00:00.
      for (const seat of this.seats.values()) {
        if (seat.remoteToken) seat.remoteTokenRevoked = true;
        seat.pendingChallenges.clear();
        seat.verifiedMcpSessions.clear();
        if (seat.proc && !seat.stopping) {
          this.sendToSeat(seat, { type: "cancel_input" });
        }
      }

      await Promise.all(
        [...this.seats.values()].map((seat) => this.stopWorkerProcess(seat, reason)),
      );

      const snapshots: SubmissionSnapshot[] = [];
      const capturedAt = Date.now();
      for (const seat of this.seats.values()) {
        if (!seat.config.submissionDir) continue;
        // For air-gapped drivers (e.g. Hyper-V submission VHDX), extract files
        // into the host submissionDir after the VM stops before hashing.
        if (seat.config.vm && this.hypervisors) {
          try {
            const driver = this.hypervisors.get(seat.config.vm.hypervisor);
            if (driver.collectSubmission) {
              await driver.collectSubmission(
                seat.config.vm.seatVmId,
                seat.config.contestantId,
                seat.config.submissionDir,
              );
            }
          } catch (err) {
            console.error(
              `[proctor] collectSubmission failed for ${seat.config.contestantId}:`,
              err,
            );
          }
        }
        const files = scanSubmissionFiles(seat.config.submissionDir, true);
        const snapshot: SubmissionSnapshot = {
          contestantId: seat.config.contestantId,
          directory: seat.config.submissionDir,
          capturedAt,
          files,
        };
        snapshots.push(snapshot);
        this.emit({ type: "proctor.submission", snapshot, at: capturedAt });
      }
      this.submissions = snapshots;
      this.finishedAt = Date.now();
      this.phase = "finished";
      this.emit({
        type: "proctor.phase",
        phase: "finished",
        reason,
        startedAt: this.startedAt,
        endsAt: this.endsAt,
        at: this.finishedAt,
      });
      return snapshots;
    })();
    return this.finishing;
  }

  getStatus(): ProctorStatus {
    const now = Date.now();
    const elapsedMs =
      this.startedAt !== undefined
        ? Math.max(0, (this.finishedAt ?? now) - this.startedAt)
        : 0;
    const remainingMs =
      this.endsAt !== undefined
        ? this.phase === "finished"
          ? 0
          : Math.max(0, this.endsAt - now)
        : this.durationMs;

    const seatStatuses: SeatStatus[] = [];
    let attentionCount = 0;

    for (const seat of this.seats.values()) {
      this.recomputeAttention(seat);
      const attention = seat.attentionReasons.length > 0;
      if (attention) attentionCount += 1;

      const submissionFiles = seat.config.submissionDir
        ? scanSubmissionFiles(seat.config.submissionDir, false).map((f) => ({
            path: f.path,
            bytes: f.bytes,
          }))
        : [];

      const driver = seat.config.driver;
      const modelName =
        driver.kind === "magpie"
          ? driver.model
          : driver.kind === "remote"
            ? driver.label || "remote/mcp"
            : driver.kind === "pi-ai"
              ? `${driver.provider}/${driver.modelId}`
              : `module:${driver.modulePath.split(/[\\/]/).pop()}`;

      seatStatuses.push({
        contestantId: seat.config.contestantId,
        ...(seat.config.teamId ? { teamId: seat.config.teamId } : {}),
        ...(seat.config.aaProfile ? { aaProfile: seat.config.aaProfile } : {}),
        pid: seat.pid,
        state: seat.state,
        stateReason: seat.stateReason,
        driverKind: driver.kind,
        model: modelName,
        thinkingLevel: seat.config.thinkingLevel,
        rfb: { host: seat.config.rfb.host, port: seat.config.rfb.port },
        submissionDir: seat.config.submissionDir,
        ...(seat.config.vm ? { vm: seat.config.vm } : {}),
        ...(driver.kind === "remote" && seat.remoteToken
          ? {
              remote: {
                mcpPath: `/mcp/seats/${encodeURIComponent(seat.config.contestantId)}`,
                token: seat.remoteToken,
                revoked: seat.remoteTokenRevoked === true,
                ...(driver.clientLock ? { clientLock: driver.clientLock } : {}),
                ...(seat.harnessSecret ? { harnessSecret: seat.harnessSecret } : {}),
                ...(driver.clientLock === "tinadec-core"
                  ? { allowedClientName: TINADEC_HARNESS_CLIENT_NAME }
                  : {}),
              },
            }
          : {}),
        screenWidth: seat.screenWidth,
        screenHeight: seat.screenHeight,
        attention,
        ...(attention ? { attentionBadge: "[值得注意]" as const } : {}),
        attentionReasons: [...seat.attentionReasons],
        ...(seat.pendingHandRaise ? { pendingHandRaise: seat.pendingHandRaise } : {}),
        lastActivityAt: seat.lastActivityAt,
        metrics: seat.metrics,
        submissionFiles,
        recentEvents: [...seat.recentEvents],
        transcriptCount: seat.transcriptSeq,
      });
    }

    const mem = process.memoryUsage();
    return {
      format: this.format,
      phase: this.phase,
      durationMs: this.durationMs,
      ...(this.prepDurationMs !== undefined ? { prepDurationMs: this.prepDurationMs } : {}),
      ...(this.prepStartedAt !== undefined ? { prepStartedAt: this.prepStartedAt } : {}),
      ...(this.prepEndsAt !== undefined ? { prepEndsAt: this.prepEndsAt } : {}),
      reminderSeconds: [...this.reminderSeconds],
      maxWorkerRssMb: Math.round(this.maxWorkerRssBytes / (1024 * 1024)),
      ...(this.problemsDir ? { problemsDir: this.problemsDir } : {}),
      startedAt: this.startedAt,
      endsAt: this.endsAt,
      finishedAt: this.finishedAt,
      finishReason: this.finishReason,
      elapsedMs,
      remainingMs,
      masterMemory: {
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed,
      },
      attentionCount,
      seats: seatStatuses,
      ...(this.submissions ? { submissions: this.submissions } : {}),
    };
  }

  async dispose(): Promise<void> {
    await this.finish("disposed");
  }
}
