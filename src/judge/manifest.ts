/**
 * Loads and normalizes `contests/<contestId>/judge.yaml` (or `.json`),
 * with fallback auto-discovery for simple traditional contests.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { ContestJudgeManifest, ProblemJudgeConfig } from "./types.js";

const DEFAULT_COMPILER = "g++";
const DEFAULT_COMPILE_FLAGS = ["-O2", "-std=c++14", "-pipe"];

function parseYamlOrJson(path: string): unknown {
  const raw = readFileSync(path, "utf8");
  if (path.endsWith(".json")) {
    return JSON.parse(raw);
  }
  return Bun.YAML.parse(raw);
}

/**
 * Resolve a contest's judge manifest. Looks for:
 *   1. Explicit `--manifest <path>`
 *   2. `<contestDir>/judge.yaml`, `<contestDir>/judge.yml`, `<contestDir>/judge.json`
 *   3. Auto-discovery from `<contestDir>/testdata/` or problem subdirectories
 */
export function loadContestManifest(
  contestDir: string,
  options?: { contestId?: string; manifestPath?: string },
): { manifest: ContestJudgeManifest; contestDir: string; manifestPath?: string } {
  const absContestDir = resolve(contestDir);
  if (!existsSync(absContestDir)) {
    throw new Error(`contest directory not found: ${absContestDir}`);
  }

  const candidatePaths = options?.manifestPath
    ? [resolve(options.manifestPath)]
    : [
        join(absContestDir, "judge.yaml"),
        join(absContestDir, "judge.yml"),
        join(absContestDir, "judge.json"),
      ];

  for (const candidate of candidatePaths) {
    if (existsSync(candidate)) {
      const parsed = parseYamlOrJson(candidate) as Partial<ContestJudgeManifest>;
      const manifest = normalizeManifest(parsed, absContestDir, options?.contestId);
      return { manifest, contestDir: absContestDir, manifestPath: candidate };
    }
  }

  if (options?.manifestPath) {
    throw new Error(`judge manifest not found: ${resolve(options.manifestPath)}`);
  }

  const discovered = autoDiscoverManifest(absContestDir, options?.contestId);
  return { manifest: discovered, contestDir: absContestDir };
}

function normalizeManifest(
  raw: Partial<ContestJudgeManifest>,
  contestDir: string,
  contestIdOverride?: string,
): ContestJudgeManifest {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.problems) || raw.problems.length === 0) {
    throw new Error(`judge manifest in ${contestDir} must define a non-empty problems array`);
  }

  const contestId = contestIdOverride ?? raw.contestId ?? basename(contestDir);
  const defaultCompiler = raw.defaultCompiler ?? DEFAULT_COMPILER;
  const defaultCompileFlags = raw.defaultCompileFlags ?? DEFAULT_COMPILE_FLAGS;

  const problems: ProblemJudgeConfig[] = raw.problems.map((p, idx) => {
    if (!p?.id?.trim()) {
      throw new Error(`problems[${idx}].id is required`);
    }
    return {
      id: p.id.trim(),
      label: p.label,
      sourceFile: p.sourceFile ?? `${p.id.trim()}.cpp`,
      type: p.type,
      ioMode: p.ioMode ?? "stdio",
      ioName: p.ioName ?? p.id.trim(),
      timeLimitSec: Number(p.timeLimitSec ?? 2.0),
      memoryLimitMb: Number(p.memoryLimitMb ?? 512),
      maxScore: Number(p.maxScore ?? 100),
      compiler: p.compiler ?? defaultCompiler,
      compileFlags: p.compileFlags ?? defaultCompileFlags,
      dataDir: p.dataDir ?? p.id.trim(),
      dataZip: p.dataZip,
      graderFiles: p.graderFiles,
      checker: p.checker ?? { kind: "diff" },
      cases: p.cases,
      casePrefix: p.casePrefix ?? p.id.trim(),
      caseScores: p.caseScores,
      subtasks: p.subtasks,
      displayMode: p.displayMode ?? "auto",
    };
  });

  const maxScore =
    raw.maxScore ?? problems.reduce((acc, p) => acc + p.maxScore, 0);

  return {
    contestId,
    name: raw.name ?? contestId,
    subtitle: raw.subtitle,
    date: raw.date !== undefined ? String(raw.date) : undefined,
    status: raw.status ?? "final",
    maxScore,
    defaultCompiler,
    defaultCompileFlags,
    problems,
  };
}

function autoDiscoverManifest(
  contestDir: string,
  contestIdOverride?: string,
): ContestJudgeManifest {
  const contestId = contestIdOverride ?? basename(contestDir);
  const problems: ProblemJudgeConfig[] = [];

  // Pattern 1: single `testdata/` folder containing `<name><num>.in`
  const testdataDir = join(contestDir, "testdata");
  if (existsSync(testdataDir) && statSync(testdataDir).isDirectory()) {
    const prefixes = new Set<string>();
    for (const f of readdirSync(testdataDir)) {
      const m = f.match(/^([a-zA-Z_-]+?)\d+\.in$/);
      if (m) prefixes.add(m[1]);
    }
    for (const prefix of [...prefixes].sort()) {
      problems.push({
        id: prefix,
        sourceFile: `${prefix}.cpp`,
        type: "传统题",
        ioMode: "stdio",
        ioName: prefix,
        timeLimitSec: 2.0,
        memoryLimitMb: 512,
        maxScore: 100,
        compiler: DEFAULT_COMPILER,
        compileFlags: DEFAULT_COMPILE_FLAGS,
        dataDir: "testdata",
        casePrefix: prefix,
        checker: { kind: "diff" },
        displayMode: "auto",
      });
    }
  }

  // Pattern 2: per-problem subdirectories containing `.in` or `grader.cpp`
  if (problems.length === 0) {
    for (const entry of readdirSync(contestDir).sort()) {
      const full = join(contestDir, entry);
      if (!statSync(full).isDirectory() || entry.startsWith(".")) continue;
      const files = readdirSync(full);
      const hasGrader = files.includes("grader.cpp");
      const hasInputs = files.some((f) => f.endsWith(".in") || f.endsWith(".zip"));
      if (!hasGrader && !hasInputs) continue;

      const headers = files.filter((f) => f.endsWith(".h") || f.endsWith(".hpp"));
      const dataZip = files.find((f) => f.endsWith("-fulldata.zip") || f.endsWith(".zip"));
      problems.push({
        id: entry,
        sourceFile: `${entry}.cpp`,
        type: hasGrader ? "函数接口题" : "传统题",
        ioMode: hasGrader ? "grader" : "stdio",
        ioName: entry,
        timeLimitSec: 2.0,
        memoryLimitMb: 512,
        maxScore: 100,
        compiler: DEFAULT_COMPILER,
        compileFlags: DEFAULT_COMPILE_FLAGS,
        dataDir: entry,
        dataZip,
        graderFiles: hasGrader ? ["grader.cpp", ...headers] : undefined,
        casePrefix: entry,
        checker: { kind: "diff" },
        displayMode: "auto",
      });
    }
  }

  if (problems.length === 0) {
    throw new Error(
      `could not auto-discover problems in ${contestDir}; please add a judge.yaml manifest`,
    );
  }

  return {
    contestId,
    name: contestId,
    status: "final",
    maxScore: problems.reduce((acc, p) => acc + p.maxScore, 0),
    defaultCompiler: DEFAULT_COMPILER,
    defaultCompileFlags: DEFAULT_COMPILE_FLAGS,
    problems,
  };
}
