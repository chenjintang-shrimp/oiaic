/**
 * High-level OIAIC offline judging orchestrator.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { loadContestManifest } from "./manifest.js";
import { extractRunMetricsFromTranscript } from "./transcript.js";
import { executeRemoteJudgeJob, parseJudgeTarget } from "./transport.js";
import type {
  AutopsySection,
  JudgeResult,
  ProblemJudgeResult,
  RunMetrics,
} from "./types.js";

export * from "./types.js";
export * from "./manifest.js";
export * from "./transcript.js";
export * from "./transport.js";

export interface JudgeSeatOptions {
  contestId: string;
  contestDir?: string;
  manifestPath?: string;
  seatId: string;
  submissionDir?: string;
  model?: string;
  org?: string;
  thinkingLevel?: string;
  target: string;
  sshKey?: string;
  cpuset?: string;
  remoteCacheDir?: string;
  onlyProblems?: string[];
  transcriptPath?: string;
  autopsyPath?: string;
  outPath?: string;
  forceSyncData?: boolean;
  onProgress?: (msg: string) => void;
}

export async function judgeSeat(options: JudgeSeatOptions): Promise<{
  result: JudgeResult;
  outPath: string;
}> {
  const contestDir = resolve(options.contestDir ?? join("contests", options.contestId));
  const { manifest } = loadContestManifest(contestDir, {
    contestId: options.contestId,
    manifestPath: options.manifestPath,
  });

  // Resolve submission directory: explicit > runs/<contest>/<seat> > submissions/<seat>
  const submissionDir = resolve(
    options.submissionDir ??
      (existsSync(join("runs", options.contestId, options.seatId))
        ? join("runs", options.contestId, options.seatId)
        : join("submissions", options.seatId)),
  );
  if (!existsSync(submissionDir)) {
    throw new Error(`submission directory not found: ${submissionDir}`);
  }

  const targetSpec = parseJudgeTarget(options.target, {
    sshKey: options.sshKey,
    cpuset: options.cpuset,
    remoteCacheDir: options.remoteCacheDir,
  });

  const remoteOut = await executeRemoteJudgeJob({
    target: targetSpec,
    contestId: manifest.contestId,
    contestDir,
    submissionDir,
    manifest,
    onlyProblems: options.onlyProblems,
    forceSyncData: options.forceSyncData,
    onProgress: options.onProgress,
  });

  const problems = remoteOut.problems as ProblemJudgeResult[];
  const totalScoreRaw = problems.reduce((acc, p) => acc + p.score, 0);
  const totalScore =
    Math.abs(totalScoreRaw - Math.round(totalScoreRaw)) < 1e-6
      ? Math.round(totalScoreRaw)
      : Number(totalScoreRaw.toFixed(2));
  const maxScore = problems.reduce((acc, p) => acc + p.maxScore, 0);
  const passedCases = problems.reduce((acc, p) => acc + p.passedCases, 0);
  const totalCases = problems.reduce((acc, p) => acc + p.totalCases, 0);

  // Auto-discover transcript.jsonl
  const transcriptCandidates = [
    options.transcriptPath,
    join("runs", options.contestId, options.seatId, "transcript.jsonl"),
    join(submissionDir, "transcript.jsonl"),
  ].filter(Boolean) as string[];
  let runMetrics: RunMetrics | undefined;
  for (const tp of transcriptCandidates) {
    if (existsSync(tp)) {
      runMetrics = extractRunMetricsFromTranscript(tp);
      if (runMetrics) break;
    }
  }

  // Optional autopsy JSON
  let autopsy: AutopsySection | undefined;
  const autopsyCandidates = [
    options.autopsyPath,
    join("runs", options.contestId, options.seatId, "autopsy.json"),
  ].filter(Boolean) as string[];
  for (const ap of autopsyCandidates) {
    if (existsSync(ap)) {
      autopsy = JSON.parse(readFileSync(ap, "utf8")) as AutopsySection;
      break;
    }
  }

  const env = remoteOut.env as Record<string, unknown>;
  const result: JudgeResult = {
    schemaVersion: 1,
    contestId: manifest.contestId,
    contestName: manifest.name,
    contestSubtitle: manifest.subtitle,
    date: manifest.date ?? new Date().toISOString().slice(0, 10),
    status: manifest.status === "live" ? "live" : "final",
    seatId: options.seatId,
    model: options.model ?? "unknown-model",
    org: options.org,
    thinkingLevel: options.thinkingLevel,
    judgedAt: new Date().toISOString(),
    judgeEnv: {
      target: targetSpec.raw,
      transport: targetSpec.kind,
      hostname: typeof env.hostname === "string" ? env.hostname : undefined,
      kernel: typeof env.kernel === "string" ? env.kernel : undefined,
      cpuModel: typeof env.cpuModel === "string" ? env.cpuModel : undefined,
      compilerVersion: typeof env.compilerVersion === "string" ? env.compilerVersion : undefined,
      compileFlags: Array.isArray(env.compileFlags) ? (env.compileFlags as string[]) : undefined,
      cpuset: typeof env.cpuset === "string" ? env.cpuset : undefined,
    },
    runMetrics,
    totalScore,
    maxScore,
    passedCases,
    totalCases,
    problems,
    autopsy,
    sourceDir: submissionDir,
  };

  const outPath = resolve(
    options.outPath ?? join("runs", options.contestId, options.seatId, "result.json"),
  );
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(result, null, 2) + "\n", "utf8");

  return { result, outPath };
}
