import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { loadContestManifest, parseJudgeTarget, type JudgeResult } from "../src/judge/index.js";
import {
  loadContestBoardFromSiteYaml,
  partitionProblemRows,
  renderContestBoardHtml,
  renderSeatScorecardHtml,
} from "../src/scorecard/index.js";

describe("parseJudgeTarget", () => {
  test("parses wsl, ssh, local, and bare host aliases", () => {
    expect(parseJudgeTarget("wsl://")).toMatchObject({ kind: "wsl", distro: undefined });
    expect(parseJudgeTarget("wsl://Ubuntu-24.04")).toMatchObject({
      kind: "wsl",
      distro: "Ubuntu-24.04",
    });
    expect(parseJudgeTarget("ssh://hk")).toMatchObject({
      kind: "ssh",
      host: "hk",
      user: undefined,
      port: undefined,
    });
    expect(parseJudgeTarget("ssh://judge@10.0.0.5:2222")).toMatchObject({
      kind: "ssh",
      user: "judge",
      host: "10.0.0.5",
      port: 2222,
    });
    expect(parseJudgeTarget("local://")).toMatchObject({ kind: "local" });
    expect(parseJudgeTarget("my-linux-box")).toMatchObject({
      kind: "ssh",
      host: "my-linux-box",
    });
  });
});

describe("loadContestManifest", () => {
  test("loads usaco2026-smoke/judge.yaml", () => {
    const { manifest } = loadContestManifest(resolve("contests", "usaco2026-smoke"));
    expect(manifest.contestId).toBe("usaco2026-smoke");
    expect(manifest.problems).toHaveLength(1);
    expect(manifest.problems[0].id).toBe("lineup");
    expect(manifest.problems[0].ioMode).toBe("file");
    expect(manifest.problems[0].maxScore).toBe(1000);
  });

  test("loads noi2026-d1/judge.yaml", () => {
    const { manifest } = loadContestManifest(resolve("contests", "noi2026-d1"));
    expect(manifest.contestId).toBe("noi2026-d1");
    expect(manifest.problems.map((p) => p.id)).toEqual(["segment", "teleport", "pudding"]);
    expect(manifest.problems[0].ioMode).toBe("grader");
    expect(manifest.problems[2].checker?.kind).toBe("noi-arbiter");
    expect(manifest.problems[2].caseScores).toEqual([10, 20, 70]);
  });
});

describe("Fluent scorecard HTML templates", () => {
  test("renders single-seat scorecard with grid and rows modes", () => {
    const sample: JudgeResult = {
      schemaVersion: 1,
      contestId: "noi2026-d1",
      contestName: "NOI 2026 / Day 1",
      contestSubtitle: "函数接口题 + 交互题",
      date: "2026-12-22",
      status: "final",
      seatId: "TST-00001",
      model: "devin/swe-2-1",
      org: "Devin",
      thinkingLevel: "high",
      judgedAt: "2026-12-23T15:00:00.000Z",
      judgeEnv: {
        target: "wsl://Ubuntu",
        transport: "wsl",
        hostname: "oiaic-wsl",
        compilerVersion: "g++ (Ubuntu 13.3.0)",
        compileFlags: ["-O2", "-std=c++14"],
      },
      runMetrics: {
        duration: "03:15:00",
        toolCalls: 335,
        snapCompacts: 1,
        snapCompactDetail: "90.7% -> 17%",
        notepadChars: 2018,
        finalCtxPct: 64,
      },
      totalScore: 30,
      maxScore: 300,
      passedCases: 7,
      totalCases: 48,
      problems: [
        {
          id: "segment",
          type: "函数接口题",
          sourceFile: "segment.cpp",
          sourceBytes: 2560,
          timeLimitSec: 2.5,
          memoryLimitMb: 512,
          score: 20,
          maxScore: 100,
          passedCases: 5,
          totalCases: 5,
          compileOk: true,
          summary: "5 AC",
          displayMode: "grid",
          cases: [
            { id: "01", verdict: "AC", score: 4, maxScore: 4, timeMs: 42, memoryKb: 4096 },
            { id: "02", verdict: "TLE", score: 0, maxScore: 4, timeMs: 2500, memoryKb: 8192 },
          ],
        },
        {
          id: "pudding",
          type: "交互题",
          sourceFile: "pudding.cpp",
          sourceBytes: 55800,
          timeLimitSec: 10,
          memoryLimitMb: 1024,
          score: 0,
          maxScore: 100,
          passedCases: 0,
          totalCases: 1,
          compileOk: true,
          summary: "1 WA",
          displayMode: "rows",
          cases: [
            {
              id: "01",
              verdict: "WA",
              score: 0,
              maxScore: 10,
              timeMs: 28,
              memoryKb: 4096,
              message: "Case #1: Expected 16, got 18",
            },
          ],
        },
      ],
    };

    const html = renderSeatScorecardHtml(sample);
    expect(html).toContain("NOI 2026 / Day 1");
    expect(html).toContain("devin/swe-2-1");
    expect(html).toContain("TST-00001");
    expect(html).toContain("data:image/svg+xml;base64,");
    expect(html).toContain("Case #1: Expected 16, got 18");
    expect(html).toContain("v-ac");
    expect(html).toContain("v-tle");
    // No technical compiler/hostname clutter on the website-style scorecard
    expect(html).not.toContain("oiaic-wsl");
    expect(html).not.toContain("g++ (Ubuntu");
  });

  test("renders contest board from site/data.yaml", () => {
    const board = loadContestBoardFromSiteYaml("noi2026-d1");
    expect(board.contestId).toBe("noi2026-d1");
    expect(board.entries.length).toBeGreaterThanOrEqual(1);
    const html = renderContestBoardHtml(board);
    expect(html).toContain("oiaic.lincube.top");
    expect(html).toContain("devin/swe-2-1");
  });

  test("partitions 1..13 problems into balanced rows without orphan gaps", () => {
    const lens = (n: number) => partitionProblemRows(Array.from({ length: n }, (_, i) => i)).map((r) => r.length);
    expect(lens(1)).toEqual([1]);
    expect(lens(2)).toEqual([2]);
    expect(lens(3)).toEqual([3]);
    expect(lens(4)).toEqual([2, 2]);
    expect(lens(5)).toEqual([3, 2]);
    expect(lens(6)).toEqual([3, 3]);
    expect(lens(7)).toEqual([4, 3]);
    expect(lens(8)).toEqual([4, 4]);
    expect(lens(9)).toEqual([3, 3, 3]);
    expect(lens(10)).toEqual([5, 5]);
    expect(lens(11)).toEqual([4, 4, 3]);
    expect(lens(12)).toEqual([4, 4, 4]);
    expect(lens(13)).toEqual([5, 4, 4]);
  });

  test("switches seat scorecard to compact micro-matrix at 7+ problems and board to stacked at 6+", () => {
    const mkProblems = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: `prob_${i + 1}`,
        type: "传统题",
        sourceFile: `prob_${i + 1}.cpp`,
        timeLimitSec: 2,
        memoryLimitMb: 512,
        score: i % 2 === 0 ? 100 : 40,
        maxScore: 100,
        passedCases: i % 2 === 0 ? 10 : 4,
        totalCases: 10,
        compileOk: true,
        summary: i % 2 === 0 ? "10 AC" : "4 AC / 6 WA",
        displayMode: "grid" as const,
        cases: Array.from({ length: 10 }, (_, j) => ({
          id: String(j + 1).padStart(2, "0"),
          verdict: (i % 2 === 0 || j < 4 ? "AC" : "WA") as "AC" | "WA",
          score: i % 2 === 0 || j < 4 ? 10 : 0,
          maxScore: 10,
          timeMs: 30,
          memoryKb: 4096,
        })),
      }));

    const baseResult: JudgeResult = {
      schemaVersion: 1,
      contestId: "multi-10",
      contestName: "ICPC / OI 10-Problem Mock",
      status: "final",
      seatId: "TST-00010",
      model: "claude-opus-5-5",
      org: "Anthropic",
      judgedAt: "2026-12-24T00:00:00.000Z",
      judgeEnv: { target: "wsl://", transport: "wsl" },
      totalScore: 700,
      maxScore: 1000,
      passedCases: 70,
      totalCases: 100,
      problems: mkProblems(10),
    };

    const compactHtml = renderSeatScorecardHtml(baseResult);
    expect(compactHtml).toContain("prob-card compact");
    expect(compactHtml).toContain("case-micro-grid");
    expect(compactHtml).toContain("data-scorecard-height");

    const detailedHtml = renderSeatScorecardHtml(baseResult, { detailed: true });
    expect(detailedHtml).not.toContain("prob-card compact");
    expect(detailedHtml).toContain("case-grid");

    const boardHtml = renderContestBoardHtml({
      contestId: "multi-10",
      contestName: "10-Problem Board",
      status: "final",
      maxScore: 1000,
      problems: Array.from({ length: 10 }, (_, i) => ({ id: `p${i + 1}`, max: 100 })),
      entries: [
        {
          rank: 1,
          model: "claude-opus-5-5",
          org: "Anthropic",
          totalScore: 700,
          maxScore: 1000,
          scores: Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`p${i + 1}`, { score: 70 }])),
        },
      ],
    });
    expect(boardHtml).toContain("rank-row stacked");
    expect(boardHtml).toContain("rb-probs-grid");
  });
});
