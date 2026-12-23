/**
 * Core types for OIAIC's automated Linux/WSL/SSH judging pipeline.
 *
 * The judging pipeline produces a single canonical `JudgeResult` JSON document
 * (`runs/<contestId>/<seatId>/result.json`) consumed by the Fluent scorecard
 * generator, site `data.yaml` sync, and proctor tooling.
 */

export type JudgeVerdict =
  | "AC"
  | "PC"
  | "WA"
  | "TLE"
  | "MLE"
  | "RE"
  | "CE"
  | "SE"
  | "SKIP";

export type ProblemIoMode = "stdio" | "file" | "grader" | "interactive-grader";

export type CheckerKind = "diff" | "testlib" | "noi-arbiter" | "custom";

export interface TestCaseSpec {
  id: string;
  input: string;
  answer?: string;
  score: number;
  subtask?: string;
  label?: string;
}

export interface SubtaskSpec {
  id: string;
  name?: string;
  score: number;
  /** "min" bundles the subtask (all-or-nothing / minimum ratio), "sum" adds testcase scores. */
  scoring: "min" | "sum";
  cases: string[];
}

export interface ProblemJudgeConfig {
  id: string;
  label?: string;
  /** Contestant source filename (defaults to `<id>.cpp`). */
  sourceFile?: string;
  /** Problem type label shown in UI / scorecard (e.g. "传统题", "函数接口题", "交互题"). */
  type?: string;
  ioMode: ProblemIoMode;
  /** Base filename for file IO (defaults to `<id>`, producing `<ioName>.in` / `<ioName>.out`). */
  ioName?: string;
  /** Time limit in seconds. */
  timeLimitSec: number;
  /** Memory limit in MiB. */
  memoryLimitMb: number;
  /** Maximum score for this problem (default 100). */
  maxScore: number;
  /** Compiler command (default "g++"). */
  compiler?: string;
  /** Extra compiler flags (default ["-O2", "-std=c++14", "-pipe"]). */
  compileFlags?: string[];
  /** Relative path to problem data directory inside contest root (defaults to `<id>` or `testdata`). */
  dataDir?: string;
  /** Optional zip archive inside `dataDir` containing full testdata (extracted on target cache). */
  dataZip?: string;
  /** Optional password for encrypted `dataZip` (or set via `--zip-password` / `OIAIC_ZIP_PASSWORD`). */
  dataZipPassword?: string;
  /** Grader source & header files relative to `dataDir` (for `grader` / `interactive-grader`). */
  graderFiles?: string[];
  /** Checker configuration. */
  checker?: {
    kind: CheckerKind;
    /** Path to checker source (`.cpp`) or executable relative to `dataDir`. */
    source?: string;
    compileFlags?: string[];
  };
  /** Explicit test cases; if omitted, auto-discovered from `dataDir` / `dataZip`. */
  cases?: TestCaseSpec[];
  /** Optional glob/prefix for auto-discovering `<prefix><num>.in` / `.ans`. */
  casePrefix?: string;
  /** Optional explicit per-case score weights (indexed 0..n-1) when auto-discovering. */
  caseScores?: number[];
  /** Optional subtask grouping. */
  subtasks?: SubtaskSpec[];
  /** Display layout hint for scorecard ("grid" for many cases, "rows" for few/interactive cases). */
  displayMode?: "auto" | "grid" | "rows";
}

export interface ContestJudgeManifest {
  contestId: string;
  name: string;
  subtitle?: string;
  date?: string;
  status?: "live" | "final" | "upcoming";
  maxScore?: number;
  defaultCompiler?: string;
  defaultCompileFlags?: string[];
  problems: ProblemJudgeConfig[];
}

export type JudgeTransportKind = "wsl" | "ssh" | "local";

export interface JudgeTargetSpec {
  raw: string;
  kind: JudgeTransportKind;
  /** WSL distro name (optional; omitted uses default distro). */
  distro?: string;
  /** SSH host or ~/.ssh/config alias. */
  host?: string;
  /** SSH username (optional if in ssh config). */
  user?: string;
  /** SSH port (optional). */
  port?: number;
  /** SSH identity file (-i). */
  sshKey?: string;
  /** Optional Linux CPU list for `taskset -c` (e.g. "0-7"). */
  cpuset?: string;
  /** Remote cache directory (default "~/.cache/oiaic-judge"). */
  remoteCacheDir?: string;
}

export interface JudgeEnvironmentInfo {
  target: string;
  transport: JudgeTransportKind;
  hostname?: string;
  kernel?: string;
  cpuModel?: string;
  compilerVersion?: string;
  compileFlags?: string[];
  cpuset?: string;
}

export interface RunMetrics {
  duration?: string;
  durationSec?: number;
  toolCalls?: number;
  snapCompacts?: number;
  snapCompactDetail?: string;
  notepadChars?: number;
  finalCtxPct?: number;
}

export interface TestCaseResult {
  id: string;
  label?: string;
  verdict: JudgeVerdict;
  score: number;
  maxScore: number;
  timeMs: number;
  memoryKb: number;
  exitCode?: number;
  signal?: number;
  message?: string;
  subtask?: string;
}

export interface ProblemJudgeResult {
  id: string;
  label?: string;
  type?: string;
  sourceFile: string;
  sourceBytes?: number;
  sourceSha256?: string;
  timeLimitSec: number;
  memoryLimitMb: number;
  score: number;
  maxScore: number;
  passedCases: number;
  totalCases: number;
  compileOk: boolean;
  compileLog?: string;
  summary: string;
  displayMode?: "grid" | "rows";
  note?: string;
  cases: TestCaseResult[];
}

export interface AutopsyItem {
  problem: string;
  title: string;
  before?: string;
  after?: string;
  deltaText: string;
  accent?: "teal" | "purple" | "blue" | "green" | "amber";
}

export interface AutopsySection {
  title?: string;
  items: AutopsyItem[];
  deltaSummary?: {
    label?: string;
    fromScore: number;
    toScore: number;
    maxScore: number;
    footnote?: string;
  };
}

export interface JudgeResult {
  schemaVersion: 1;
  contestId: string;
  contestName: string;
  contestSubtitle?: string;
  date?: string;
  status: "live" | "final";
  seatId: string;
  model: string;
  org?: string;
  thinkingLevel?: string;
  judgedAt: string;
  judgeEnv: JudgeEnvironmentInfo;
  runMetrics?: RunMetrics;
  totalScore: number;
  maxScore: number;
  passedCases: number;
  totalCases: number;
  problems: ProblemJudgeResult[];
  autopsy?: AutopsySection;
  sourceDir?: string;
}
