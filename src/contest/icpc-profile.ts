/**
 * Artificial Analysis (AA) benchmark profile types and developer-message
 * formatter for ICPC team coordination.
 *
 * Before an ICPC contest starts, the proctor/harness injects each team's
 * structured AA evaluation data as a `developer` message so teammates can
 * divide problem-solving, coding, and debugging roles rationally.
 */

export interface AgentBenchmarkProfile {
  /** Canonical model name on Artificial Analysis (e.g. "Claude Opus 4.6"). */
  model: string;
  provider?: string;
  /** Overall Artificial Analysis Intelligence Index. */
  intelligenceIndex?: number;
  codingIndex?: number;
  mathIndex?: number;
  reasoningIndex?: number;
  /** Median output generation speed (tokens/s). */
  outputTokensPerSec?: number;
  /** Median time-to-first-token (seconds). */
  ttftSeconds?: number;
  contextWindow?: number;
  /** Additional AA benchmark scores (e.g. LiveCodeBench, AIME, GPQA, Terminal-Bench). */
  benchmarks?: Record<string, number | string>;
  /** Freeform concise notes (e.g. "strong at geometry/DP", "fast coder"). */
  notes?: string;
}

export interface TeamMemberProfile {
  contestantId: string;
  model?: string;
  aaProfile?: AgentBenchmarkProfile;
}

function formatProfileLines(member: TeamMemberProfile, isSelf: boolean): string[] {
  const tag = isSelf ? " (you)" : "";
  const p = member.aaProfile;
  const modelLabel = p?.model ?? member.model ?? "unknown";
  const providerLabel = p?.provider ? ` [${p.provider}]` : "";
  const lines = [`- ${member.contestantId}${tag}: ${modelLabel}${providerLabel}`];

  if (!p) {
    lines.push("  AA profile: not provided");
    return lines;
  }

  const indices: string[] = [];
  if (p.intelligenceIndex !== undefined) indices.push(`Intelligence=${p.intelligenceIndex}`);
  if (p.codingIndex !== undefined) indices.push(`Coding=${p.codingIndex}`);
  if (p.mathIndex !== undefined) indices.push(`Math=${p.mathIndex}`);
  if (p.reasoningIndex !== undefined) indices.push(`Reasoning=${p.reasoningIndex}`);
  if (indices.length > 0) {
    lines.push(`  Indices: ${indices.join(", ")}`);
  }

  const perf: string[] = [];
  if (p.outputTokensPerSec !== undefined) perf.push(`${p.outputTokensPerSec} tok/s`);
  if (p.ttftSeconds !== undefined) perf.push(`TTFT ${p.ttftSeconds}s`);
  if (p.contextWindow !== undefined) perf.push(`context ${p.contextWindow}`);
  if (perf.length > 0) {
    lines.push(`  Runtime: ${perf.join(", ")}`);
  }

  if (p.benchmarks && Object.keys(p.benchmarks).length > 0) {
    const entries = Object.entries(p.benchmarks).map(([k, v]) => `${k}=${v}`);
    lines.push(`  Benchmarks: ${entries.join(", ")}`);
  }

  if (p.notes?.trim()) {
    lines.push(`  Notes: ${p.notes.trim()}`);
  }

  return lines;
}

/**
 * Render the pre-contest `developer` message describing a team's Artificial
 * Analysis benchmark profiles.
 */
export function formatTeamAaDeveloperMessage(
  teamId: string,
  selfContestantId: string,
  members: TeamMemberProfile[],
): string {
  const header = [
    `[ICPC Team Roster & Artificial Analysis Benchmarks — Team ${teamId}]`,
    `You are ${selfContestantId}. Teammate profiles:`,
  ];
  const body = members.flatMap((m) =>
    formatProfileLines(m, m.contestantId === selfContestantId),
  );
  return [...header, ...body].join("\n");
}
