/**
 * Regression test for the compaction re-anchor thrash:
 *
 * The usage-anchored estimator takes the newest assistant message's provider
 * `usage` as the context-size anchor. Kept-tail assistant messages used to
 * carry their pre-compaction usage across a SnapCompact rebuild, so the first
 * estimate after compaction anchored at ~the pre-compaction size again and
 * forceCompact re-fired on the very next turn, shredding the transcript in a
 * loop. forceCompact now strips stale usage from the kept tail; this test
 * drives the real estimator end to end and asserts the loop cannot start.
 */
import { test, expect } from "bun:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { ContextCompactor, estimateContextTokens } from "../src/contest/compaction";

function systemMessage(): AgentMessage {
  return {
    role: "system",
    content: "You are a contestant.",
    timestamp: Date.now(),
  } as unknown as AgentMessage;
}

function userText(text: string): AgentMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
    timestamp: Date.now(),
  } as unknown as AgentMessage;
}

function assistantTurn(text: string, totalTokens: number, toolId?: string): AgentMessage {
  const content: unknown[] = [{ type: "text", text }];
  if (toolId) {
    content.push({ type: "toolCall", id: toolId, name: "look", arguments: { reason: "check" } });
  }
  return {
    role: "assistant",
    content,
    usage: {
      input: totalTokens - 100,
      output: 100,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens,
      cost: { total: 0.01 },
    },
    timestamp: Date.now(),
  } as unknown as AgentMessage;
}

function toolResult(toolId: string, text: string): AgentMessage {
  return {
    role: "toolResult",
    toolCallId: toolId,
    toolName: "look",
    content: [{ type: "text", text }],
    isError: false,
    timestamp: Date.now(),
  } as unknown as AgentMessage;
}

function bigChunk(seed: string): string {
  return (seed + " reasoning details. ").repeat(200);
}

test("compaction strips stale usage anchors so a second compaction never re-fires", async () => {
  const contextWindow = 20_000;
  // Pre-compaction context at 95%: the anchor is the newest assistant usage.
  const messages: AgentMessage[] = [
    systemMessage(),
    userText("Solve T1."),
    assistantTurn(bigChunk("turn1"), 12_000, "tc-1"),
    toolResult("tc-1", "screen pixels"),
    assistantTurn(bigChunk("turn2"), 16_000, "tc-2"),
    toolResult("tc-2", "screen pixels"),
    assistantTurn(bigChunk("turn3"), 19_000, "tc-3"),
    toolResult("tc-3", "screen pixels"),
  ];

  const compactor = new ContextCompactor({
    contextWindow,
    warnThreshold: 0.8,
    compactThreshold: 0.9,
    keepRecentGroups: 1,
    maxFrames: 2,
    frameSize: 256,
  });

  const model = { api: "faux", id: "faux-model", provider: "faux", contextWindow } as never;

  // Sanity: the estimator anchors on the 19k usage before compaction.
  const before = estimateContextTokens(messages);
  expect(before).toBeGreaterThanOrEqual(19_000);
  expect(before / contextWindow).toBeGreaterThanOrEqual(0.9);

  const first = await compactor.checkAndCompact(messages, model);
  expect(first.action).toBe("compacted");
  expect(first.messages).toBeDefined();
  expect(compactor.compactionsRun).toBe(1);

  // No assistant message in the rebuilt transcript may carry usage anymore.
  const assistantUsages = first.messages!.filter(
    (m) => m.role === "assistant" && "usage" in m && m.usage !== undefined,
  );
  expect(assistantUsages).toHaveLength(0);

  // The real estimator must now re-tally the small compacted transcript:
  // far below the 90% threshold, and far below the pre-compaction size.
  const after = estimateContextTokens(first.messages!);
  expect(after).toBeLessThan(before);
  expect(after / contextWindow).toBeLessThan(0.9);

  // The thrash assertion: running the check on the compacted transcript
  // must NOT compact again.
  const second = await compactor.checkAndCompact(first.messages!, model);
  expect(second.action).toBe("none");
  expect(compactor.compactionsRun).toBe(1);

  // Once a fresh turn bills usage against the small context, the anchor is
  // honest again: a small usage keeps the ratio small.
  const withFreshUsage: AgentMessage[] = [
    ...first.messages!,
    assistantTurn("small next step", after + 500, "tc-4"),
    toolResult("tc-4", "screen pixels"),
  ];
  const third = await compactor.checkAndCompact(withFreshUsage, model);
  expect(third.action).toBe("none");
  expect(compactor.compactionsRun).toBe(1);
});
