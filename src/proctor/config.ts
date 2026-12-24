/**
 * Minimal Magpie-backed contest configuration loader.
 *
 * Because Magpie manages upstream accounts, keys, quotas, and failover, a
 * contest config only names each seat's `contestantId`, `model`, VNC endpoint,
 * and optional submission folder. No credentials need to live in contest files.
 */
import { readFileSync } from "node:fs";
import type { ThinkingLevel } from "@earendil-works/pi-ai";
import type { InputLimits } from "../input.js";
import type { ProctorConfig, SeatConfig, SeatVmBinding, ContestFormat } from "./proctor.js";
import type { AgentBenchmarkProfile } from "../contest/icpc-profile.js";
import type { ProctorServerOptions } from "./server.js";
import type { MagpieWireApi } from "./magpie.js";
import { resolveMagpieOrigin } from "./magpie.js";

export interface ContestSeatFileConfig {
  contestantId: string;
  /** Optional team identifier for ICPC mode (multiple seats sharing one VM). */
  teamId?: string;
  /** Optional Artificial Analysis benchmark profile injected as a developer message pre-contest. */
  aaProfile?: AgentBenchmarkProfile;
  /** Seat execution backend: "magpie" (default, managed LLM) or "remote" (MCP tool gateway). */
  driver?: "magpie" | "remote";
  /** Optional pre-shared bearer token for `driver: "remote"` seats (auto-generated if omitted). */
  remoteToken?: string;
  /** Optional strict client lock (e.g. "tinadec-core" rejects all other MCP clients). */
  clientLock?: "tinadec-core";
  /** Optional shared HMAC secret for `clientLock` attestation (auto-generated if omitted). */
  harnessSecret?: string;
  /** Model ID served by Magpie (required for magpie seats; optional label for remote seats). */
  model?: string;
  /** Optional explicit wire API override (auto-inferred from model ID if omitted). */
  api?: MagpieWireApi;
  /** Optional per-seat Magpie origin override. */
  magpieUrl?: string;
  /** Optional per-seat Magpie key override (defaults to top-level magpie.apiKey or MAGPIE_API_KEY). */
  magpieApiKey?: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  thinkingLevel?: ThinkingLevel;
  rfb: {
    host?: string;
    port?: number;
    password: string;
  };
  submissionDir?: string;
  vm?: SeatVmBinding;
  inputLimits?: InputLimits;
  notepadMaxChars?: number;
  compaction?: SeatConfig["compaction"];
  recordJsonlPath?: string;
  metricsIntervalMs?: number;
}

export interface ContestFileConfig {
  /** Contest format: "oi" (default single-agent) or "icpc" (team mode with prep/IRC/Reference). */
  format?: ContestFormat;
  /** Optional pre-contest preparation window in seconds (e.g. 900 = 15 min in ICPC mode). */
  prepDurationSeconds?: number;
  durationMinutes?: number;
  durationSeconds?: number;
  reminderMinutes?: number[];
  reminderSeconds?: number[];
  /** Optional host directory of problem statements / samples exposed at `/mnt/hgfs/problems`. */
  problemsDir?: string;
  magpie?: {
    baseUrl?: string;
    apiKey?: string;
  };
  proctor?: {
    host?: string;
    port?: number;
    maxWorkerRssMb?: number;
    heartbeatTimeoutMs?: number;
    maxRecentEvents?: number;
    auditJsonlPath?: string;
  };
  seats: ContestSeatFileConfig[];
}

export interface LoadedContestConfig {
  proctorConfig: ProctorConfig;
  serverOptions: ProctorServerOptions;
  magpieOrigin: string;
  magpieApiKey?: string;
  seatModels: { contestantId: string; model: string; baseUrl: string }[];
}

export function parseContestConfig(raw: ContestFileConfig): LoadedContestConfig {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.seats)) {
    throw new Error("contest config must contain a seats array");
  }

  const defaultOrigin = resolveMagpieOrigin(raw.magpie?.baseUrl);
  const defaultApiKey = raw.magpie?.apiKey ?? process.env.MAGPIE_API_KEY;

  const durationSeconds =
    raw.durationSeconds ??
    (raw.durationMinutes !== undefined ? raw.durationMinutes * 60 : 240 * 60);

  const reminderSeconds =
    raw.reminderSeconds ??
    (raw.reminderMinutes ? raw.reminderMinutes.map((m) => m * 60) : undefined);

  const seatModels: { contestantId: string; model: string; baseUrl: string }[] = [];
  const seats: SeatConfig[] = raw.seats.map((seat, idx) => {
    if (!seat.contestantId?.trim()) {
      throw new Error(`seats[${idx}].contestantId is required`);
    }
    const isRemote = seat.driver === "remote";
    if (!isRemote && !seat.model?.trim()) {
      throw new Error(`seats[${idx}].model is required`);
    }
    if (!seat.rfb || typeof seat.rfb.password !== "string") {
      throw new Error(`seats[${idx}].rfb.password is required`);
    }
    const baseUrl = seat.magpieUrl ? resolveMagpieOrigin(seat.magpieUrl) : defaultOrigin;
    const apiKey = seat.magpieApiKey ?? defaultApiKey;

    if (!isRemote && seat.model) {
      seatModels.push({ contestantId: seat.contestantId, model: seat.model, baseUrl });
    }

    return {
      contestantId: seat.contestantId,
      ...(seat.teamId?.trim() ? { teamId: seat.teamId.trim() } : {}),
      ...(seat.aaProfile ? { aaProfile: seat.aaProfile } : {}),
      rfb: {
        host: seat.rfb.host ?? "127.0.0.1",
        port: seat.rfb.port ?? 5900,
        password: seat.rfb.password,
      },
      driver: isRemote
        ? {
            kind: "remote",
            ...(seat.remoteToken?.trim() ? { token: seat.remoteToken.trim() } : {}),
            ...(seat.clientLock ? { clientLock: seat.clientLock } : {}),
            ...(seat.harnessSecret?.trim() ? { harnessSecret: seat.harnessSecret.trim() } : {}),
            ...(seat.model?.trim() ? { label: seat.model.trim() } : {}),
          }
        : {
            kind: "magpie",
            model: seat.model!,
            baseUrl,
            ...(apiKey ? { apiKey } : {}),
            ...(seat.api ? { api: seat.api } : {}),
            ...(seat.contextWindow ? { contextWindow: seat.contextWindow } : {}),
            ...(seat.maxTokens ? { maxTokens: seat.maxTokens } : {}),
            ...(seat.reasoning !== undefined ? { reasoning: seat.reasoning } : {}),
          },
      thinkingLevel: seat.thinkingLevel ?? "high",
      submissionDir: seat.submissionDir,
      ...(seat.vm ? { vm: seat.vm } : {}),
      inputLimits: seat.inputLimits,
      notepadMaxChars: seat.notepadMaxChars,
      compaction: seat.compaction,
      recordJsonlPath: seat.recordJsonlPath,
      metricsIntervalMs: seat.metricsIntervalMs,
    };
  });

  const proctorConfig: ProctorConfig = {
    ...(raw.format ? { format: raw.format } : {}),
    ...(raw.prepDurationSeconds !== undefined
      ? { prepDurationSeconds: raw.prepDurationSeconds }
      : {}),
    seats,
    durationSeconds,
    ...(reminderSeconds ? { reminderSeconds } : {}),
    ...(raw.problemsDir?.trim() ? { problemsDir: raw.problemsDir.trim() } : {}),
    ...(raw.proctor?.maxWorkerRssMb !== undefined
      ? { maxWorkerRssMb: raw.proctor.maxWorkerRssMb }
      : {}),
    ...(raw.proctor?.heartbeatTimeoutMs !== undefined
      ? { heartbeatTimeoutMs: raw.proctor.heartbeatTimeoutMs }
      : {}),
    ...(raw.proctor?.maxRecentEvents !== undefined
      ? { maxRecentEvents: raw.proctor.maxRecentEvents }
      : {}),
    ...(raw.proctor?.auditJsonlPath ? { auditJsonlPath: raw.proctor.auditJsonlPath } : {}),
  };

  const serverOptions: ProctorServerOptions = {
    host: raw.proctor?.host ?? "127.0.0.1",
    port: raw.proctor?.port ?? 9600,
  };

  return {
    proctorConfig,
    serverOptions,
    magpieOrigin: defaultOrigin,
    magpieApiKey: defaultApiKey,
    seatModels,
  };
}

export function createDefaultContestConfig(
  overrides?: {
    durationMinutes?: number;
    magpieUrl?: string;
    host?: string;
    port?: number;
  },
): LoadedContestConfig {
  return parseContestConfig({
    durationMinutes: overrides?.durationMinutes ?? 240,
    ...(overrides?.magpieUrl ? { magpie: { baseUrl: overrides.magpieUrl } } : {}),
    proctor: {
      host: overrides?.host ?? "127.0.0.1",
      port: overrides?.port ?? 9600,
    },
    seats: [],
  });
}

export function loadContestConfig(filePath: string): LoadedContestConfig {
  const parsed = JSON.parse(readFileSync(filePath, "utf8")) as ContestFileConfig;
  return parseContestConfig(parsed);
}
