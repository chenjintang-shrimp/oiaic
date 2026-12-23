/**
 * Tests for the asynchronous contest runtime extensions:
 *   - non-blocking HID queue with remaining key count + ETA
 *   - immediate cancel_input with stuck-modifier / stuck-button release
 *   - single in-memory Notepad scratchpad
 *   - async Timer scheduling, listing, cancellation, and delivery
 *   - Wait tool waking immediately on any async event (timer / HID drain)
 *   - 80% context warning and 90% forced SnapCompact with real PNG frames
 */
import { test, expect, beforeAll, afterAll } from "bun:test";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Context,
  type ImageContent,
  type Model,
  type SimpleStreamOptions,
  type UserMessage,
} from "@earendil-works/pi-ai";
import { RfbClient } from "../src/rfb";
import { InputShaper } from "../src/input";
import { createContestAgent } from "../src/contest/runtime";
import { contestSystemPrompt } from "../src/contest/prompt";
import { HarnessBus, type HarnessEvent } from "../src/events";
import { startMockRfbServer, type MockRfbServer } from "./mock-rfb";

const WIDTH = 160;
const HEIGHT = 90;
const PASSWORD = "noipwins";

const FAST_LIMITS = {
  keyboardEventsPerSecond: 500,
  keyboardBurst: 100,
  mousePixelsPerSecond: 12000,
  mouseEmitHz: 60,
  scrollClicksPerSecond: 100,
};

// Slow typing so tests can deterministically inspect mid-flight queue state and cancel.
const SLOW_KEY_LIMITS = {
  keyboardEventsPerSecond: 8,
  keyboardBurst: 2,
  mousePixelsPerSecond: 200,
  mouseEmitHz: 60,
  scrollClicksPerSecond: 20,
};

let mock: MockRfbServer;

beforeAll(async () => {
  mock = await startMockRfbServer({ width: WIDTH, height: HEIGHT, password: PASSWORD });
});

afterAll(() => {
  mock.close();
});

function buildStreamFn() {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const streamFn: StreamFn = (model, context, options) =>
    models.streamSimple(
      model as Model<string>,
      context as Context,
      options as SimpleStreamOptions | undefined,
    );
  return { faux, streamFn };
}

test("HID tools return immediately with remaining keys and ETA while draining asynchronously", async () => {
  const { faux, streamFn } = buildStreamFn();
  const longText = "abcdefghij"; // 10 chars = 20 HID events; at 8 ev/s burst 2 => >2s
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("type", { text: longText }, { id: "tc-t1" })]),
    fauxAssistantMessage([fauxToolCall("look", { reason: "check progress" }, { id: "tc-look" })]),
    fauxAssistantMessage([fauxToolCall("cancel_input", {}, { id: "tc-cancel" })]),
    fauxAssistantMessage("Cancelled early."),
  ]);

  const rfb = await RfbClient.connect({ host: "127.0.0.1", port: mock.port, password: PASSWORD });
  rfb.start();
  await rfb.nextUpdate();
  mock.captured.length = 0;

  const input = new InputShaper(rfb, SLOW_KEY_LIMITS);
  const { agent, dispose } = createContestAgent({
    rfb,
    input,
    model: faux.getModel(),
    streamFn,
    contestantId: "TST-00001",
    systemPrompt: "You are a contestant.",
  });

  const results: Record<string, string> = {};
  agent.subscribe((event) => {
    if (event.type === "tool_execution_end") {
      const text = ((event.result?.content ?? []) as { type: string; text?: string }[])
        .filter((b) => b.type === "text")
        .map((b) => b.text ?? "")
        .join("\n");
      results[event.toolName] = text;
    }
  });

  const t0 = performance.now();
  await agent.prompt("Type then cancel.");
  await agent.waitForIdle();
  const elapsedMs = performance.now() - t0;

  // Must finish far faster than the >2s it would take to actually type 10 chars.
  expect(elapsedMs).toBeLessThan(1000);
  expect(results.type).toContain("queued type 10 chars");
  expect(results.type).toContain("10 key(s) remaining");
  expect(results.look).toContain("HID queue:");
  expect(results.cancel_input).toContain("cancelled");

  // Let any bytes written before cancel flush over loopback, then verify
  // nothing else is emitted during the subsequent 250ms window.
  await new Promise((r) => setTimeout(r, 30));
  const countAfterFlush = mock.captured.length;
  await new Promise((r) => setTimeout(r, 250));
  expect(mock.captured.length).toBe(countAfterFlush);
  expect(mock.captured.filter((c) => c.type === "key").length).toBeLessThan(20);

  dispose();
  rfb.stop();
}, 20000);

test("cancel_input releases held Shift modifier and mouse button without firing hid_done", async () => {
  const rfb = await RfbClient.connect({ host: "127.0.0.1", port: mock.port, password: PASSWORD });
  rfb.start();
  await rfb.nextUpdate();
  mock.captured.length = 0;

  let drainFired = false;
  const input = new InputShaper(rfb, SLOW_KEY_LIMITS);
  const { hidQueue, dispose } = createContestAgent({
    rfb,
    input,
    model: buildStreamFn().faux.getModel(),
    streamFn: buildStreamFn().streamFn,
    contestantId: "TST-00001",
    systemPrompt: "test",
    onAsyncEvent: (ev) => {
      if (ev.kind === "hid_done") drainFired = true;
    },
  });

  // Uppercase 'A' requires Shift_L down, 'a' down, 'a' up, Shift_L up.
  // Burst is 2 tokens: Shift_L down + 'a' down go out immediately, then it
  // pauses waiting for token 3 — cancel right there must release both held keys!
  hidQueue.enqueueType("AAAAA");
  await mock.waitForInputs(2);
  const cancelRes = hidQueue.cancel();
  expect(cancelRes.hadPendingWork).toBe(true);
  expect(cancelRes.keysReleased).toBeGreaterThan(0);

  await new Promise((r) => setTimeout(r, 150));
  // Every pressed key must now have a matching release.
  const held = new Map<number, number>();
  for (const ev of mock.captured) {
    if (ev.type !== "key" || ev.keysym === undefined) continue;
    held.set(ev.keysym, (held.get(ev.keysym) ?? 0) + (ev.down ? 1 : -1));
  }
  for (const [, balance] of held) {
    expect(balance).toBe(0);
  }
  expect(drainFired).toBe(false);

  // Now verify cancelling a slow drag releases the mouse button (mask returns to 0).
  mock.captured.length = 0;
  hidQueue.enqueueDrag(0, 0, 150, 80, "left");
  await new Promise((r) => setTimeout(r, 60));
  hidQueue.cancel();
  await new Promise((r) => setTimeout(r, 100));
  const pointers = mock.captured.filter((c) => c.type === "pointer");
  expect(pointers.length).toBeGreaterThan(0);
  expect(pointers[pointers.length - 1]?.mask).toBe(0);
  expect(drainFired).toBe(false);

  dispose();
  rfb.stop();
}, 20000);

test("notepad supports read, write, append, replace, clear and emits bus events", async () => {
  const { faux, streamFn } = buildStreamFn();
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("notepad", { action: "read" }, { id: "tc-n1" })]),
    fauxAssistantMessage([
      fauxToolCall("notepad", { action: "write", content: "T1: dp[i] = min" }, { id: "tc-n2" }),
    ]),
    fauxAssistantMessage([
      fauxToolCall("notepad", { action: "append", content: "\nT2: graph" }, { id: "tc-n3" }),
    ]),
    fauxAssistantMessage([
      fauxToolCall(
        "notepad",
        { action: "replace", old_text: "graph", new_text: "dijkstra" },
        { id: "tc-n4" },
      ),
    ]),
    fauxAssistantMessage([fauxToolCall("notepad", { action: "read" }, { id: "tc-n5" })]),
    fauxAssistantMessage([fauxToolCall("notepad", { action: "clear" }, { id: "tc-n6" })]),
    fauxAssistantMessage("Notes verified."),
  ]);

  const rfb = await RfbClient.connect({ host: "127.0.0.1", port: mock.port, password: PASSWORD });
  rfb.start();
  await rfb.nextUpdate();

  const bus = new HarnessBus();
  const busEvents: HarnessEvent[] = [];
  bus.subscribe((e) => busEvents.push(e));

  const { agent, notepad, dispose } = createContestAgent({
    rfb,
    input: new InputShaper(rfb, FAST_LIMITS),
    model: faux.getModel(),
    streamFn,
    contestantId: "TST-00001",
    systemPrompt: "You are a contestant.",
    bus,
  });

  const reads: string[] = [];
  agent.subscribe((ev) => {
    if (ev.type === "tool_execution_end" && ev.toolName === "notepad") {
      const txt = ((ev.result?.content ?? []) as { type: string; text?: string }[])
        .map((b) => b.text ?? "")
        .join("");
      reads.push(txt);
    }
  });

  await agent.prompt("Use notepad.");
  await agent.waitForIdle();
  dispose();
  rfb.stop();

  expect(reads[0]).toContain("empty");
  expect(reads[4]).toContain("T1: dp[i] = min\nT2: dijkstra");
  expect(notepad.isEmpty).toBe(true);

  const notepadBus = busEvents.filter((e) => e.type === "contest.notepad");
  expect(notepadBus.map((e) => e.type === "contest.notepad" && e.action)).toEqual([
    "read",
    "write",
    "append",
    "replace",
    "read",
    "clear",
  ]);
}, 20000);

test("timer and wait wake immediately on timer fire and HID queue drain", async () => {
  const { faux, streamFn } = buildStreamFn();
  faux.setResponses([
    fauxAssistantMessage([
      fauxToolCall("timer", { action: "set", seconds: 0.08, label: "check compile" }, { id: "tc-t1" }),
      fauxToolCall("timer", { action: "set", seconds: 10, label: "long alarm" }, { id: "tc-t2" }),
    ]),
    fauxAssistantMessage([fauxToolCall("timer", { action: "list" }, { id: "tc-tlist" })]),
    fauxAssistantMessage([fauxToolCall("timer", { action: "cancel", id: "t2" }, { id: "tc-tcancel" })]),
    // Wait up to 5s — must wake in ~80ms when t1 fires!
    fauxAssistantMessage([fauxToolCall("wait", { seconds: 5 }, { id: "tc-w1" })]),
    // Now enqueue typing that takes ~250ms (burst=2, rate=8/s -> "ab" = 4 events -> ~250ms)
    // and immediately wait until HID drains!
    fauxAssistantMessage([fauxToolCall("type", { text: "ab" }, { id: "tc-type" })]),
    fauxAssistantMessage([fauxToolCall("wait", { seconds: 5 }, { id: "tc-w2" })]),
    fauxAssistantMessage("Both woke cleanly."),
  ]);

  const rfb = await RfbClient.connect({ host: "127.0.0.1", port: mock.port, password: PASSWORD });
  rfb.start();
  await rfb.nextUpdate();

  const bus = new HarnessBus();
  const busEvents: HarnessEvent[] = [];
  bus.subscribe((e) => busEvents.push(e));

  const { agent, dispose } = createContestAgent({
    rfb,
    input: new InputShaper(rfb, SLOW_KEY_LIMITS),
    model: faux.getModel(),
    streamFn,
    contestantId: "TST-00001",
    systemPrompt: "You are a contestant.",
    bus,
  });

  const toolTexts: Record<string, string> = {};
  agent.subscribe((ev) => {
    if (ev.type === "tool_execution_end") {
      const txt = ((ev.result?.content ?? []) as { type: string; text?: string }[])
        .map((b) => b.text ?? "")
        .join("");
      toolTexts[ev.toolCallId] = txt;
    }
  });

  const t0 = performance.now();
  await agent.prompt("Schedule timers and wait.");
  await agent.waitForIdle();
  const elapsedMs = performance.now() - t0;
  dispose();
  rfb.stop();

  // Must NOT wait anywhere near the 5s timeout.
  expect(elapsedMs).toBeLessThan(2000);
  expect(toolTexts["tc-tlist"]).toContain("t1");
  expect(toolTexts["tc-tlist"]).toContain("t2");
  expect(toolTexts["tc-tcancel"]).toContain("cancelled");
  expect(toolTexts["tc-w1"]).toContain("timer t1 fired");
  expect(toolTexts["tc-w1"]).toContain("check compile");
  expect(toolTexts["tc-w2"]).toContain("hid queue idle");

  const timerBus = busEvents.filter((e) => e.type === "contest.timer");
  expect(timerBus.some((e) => e.type === "contest.timer" && e.action === "fire")).toBe(true);
  expect(timerBus.some((e) => e.type === "contest.timer" && e.action === "cancel")).toBe(true);
}, 20000);

test("async events that arrive outside wait are injected into the next turn automatically", async () => {
  const { faux, streamFn } = buildStreamFn();
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("type", { text: "hi" }, { id: "tc-type" })]),
    fauxAssistantMessage([fauxToolCall("look", {}, { id: "tc-look" })]),
    fauxAssistantMessage("Saw the async hid_done notification."),
  ]);

  const rfb = await RfbClient.connect({ host: "127.0.0.1", port: mock.port, password: PASSWORD });
  rfb.start();
  await rfb.nextUpdate();

  const { agent, dispose } = createContestAgent({
    rfb,
    input: new InputShaper(rfb, FAST_LIMITS),
    model: faux.getModel(),
    streamFn,
    contestantId: "TST-00001",
    systemPrompt: "You are a contestant.",
  });

  await agent.prompt("Type quickly without calling wait.");
  await agent.waitForIdle();
  dispose();
  rfb.stop();

  const injectedAsync = agent.state.messages.some(
    (m) =>
      m.role === "user" &&
      Array.isArray(m.content) &&
      m.content.some(
        (b) =>
          b.type === "text" &&
          b.text.includes("[Async events]") &&
          b.text.includes("[hid queue idle]"),
      ),
  );
  expect(injectedAsync).toBe(true);
}, 20000);

test("wait returns immediately when nothing is pending and no timeout is given", async () => {
  const { faux, streamFn } = buildStreamFn();
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("wait", {}, { id: "tc-idle" })]),
    fauxAssistantMessage("Done."),
  ]);

  const rfb = await RfbClient.connect({ host: "127.0.0.1", port: mock.port, password: PASSWORD });
  rfb.start();
  await rfb.nextUpdate();

  const { agent, dispose } = createContestAgent({
    rfb,
    input: new InputShaper(rfb, FAST_LIMITS),
    model: faux.getModel(),
    streamFn,
    contestantId: "TST-00001",
    systemPrompt: "You are a contestant.",
  });

  let waitText = "";
  agent.subscribe((ev) => {
    if (ev.type === "tool_execution_end" && ev.toolName === "wait") {
      waitText = ((ev.result?.content ?? []) as { type: string; text?: string }[])
        .map((b) => b.text ?? "")
        .join("");
    }
  });

  await agent.prompt("Wait with nothing pending.");
  await agent.waitForIdle();
  dispose();
  rfb.stop();

  expect(waitText).toContain("nothing pending");
}, 20000);

test("context guard warns at 80% once and forces SnapCompact with PNG frames at 90% while preserving notepad", async () => {
  const { faux, streamFn } = buildStreamFn();
  // Create rich multi-turn conversation text so SnapCompact actually renders PNG frames
  // (using a small 256px frame edge so a few KB of transcript spans multiple frames).
  const bigChunk = (tag: string) =>
    `${tag}: ` +
    Array.from({ length: 40 }, (_, i) => `step_${i}_value_${i * 17}_dp_transition`).join(" ");

  faux.setResponses([
    fauxAssistantMessage([
      fauxToolCall(
        "notepad",
        { action: "write", content: "CRITICAL: T1 answer is O(N log N) Fenwick tree" },
        { id: "tc-note" },
      ),
    ]),
    fauxAssistantMessage([
      { type: "text", text: bigChunk("turn2_analysis") },
      fauxToolCall("look", { reason: "step 2" }, { id: "tc-l2" }),
    ]),
    fauxAssistantMessage([
      { type: "text", text: bigChunk("turn3_analysis") },
      fauxToolCall("look", { reason: "step 3" }, { id: "tc-l3" }),
    ]),
    fauxAssistantMessage([
      { type: "text", text: bigChunk("turn4_analysis") },
      fauxToolCall("look", { reason: "step 4" }, { id: "tc-l4" }),
    ]),
    fauxAssistantMessage([
      fauxToolCall("notepad", { action: "read" }, { id: "tc-read-after-compact" }),
    ]),
    fauxAssistantMessage("Survived compaction with notepad intact."),
  ]);

  const rfb = await RfbClient.connect({ host: "127.0.0.1", port: mock.port, password: PASSWORD });
  rfb.start();
  await rfb.nextUpdate();

  const bus = new HarnessBus();
  const busEvents: HarnessEvent[] = [];
  bus.subscribe((e) => busEvents.push(e));

  // Drive deterministic token usage across turns:
  //   turn 1 -> 50% (no warning)
  //   turn 2 -> 82% (80% warning fires once)
  //   turn 3 -> 85% (still warned in cycle, no duplicate warning)
  //   turn 4 -> 93% (90% forced SnapCompact fires!)
  //   turn 5 -> 30% (post-compaction)
  const simulatedTokens = [500, 820, 850, 930, 300, 300];
  let checkCall = 0;

  const { agent, notepad, compactor, dispose } = createContestAgent({
    rfb,
    input: new InputShaper(rfb, FAST_LIMITS),
    model: faux.getModel(),
    streamFn,
    contestantId: "TST-00001",
    systemPrompt: "You are a contestant.",
    bus,
    compaction: {
      contextWindow: 1000,
      warnThreshold: 0.8,
      compactThreshold: 0.9,
      keepRecentGroups: 1,
      frameSize: 256,
      estimateTokens: () => simulatedTokens[Math.min(checkCall++, simulatedTokens.length - 1)],
    },
  });

  let notepadAfterCompact = "";
  const warningTexts: string[] = [];
  agent.subscribe((ev) => {
    if (ev.type === "tool_execution_end" && ev.toolCallId === "tc-read-after-compact") {
      notepadAfterCompact = ((ev.result?.content ?? []) as { type: string; text?: string }[])
        .map((b) => b.text ?? "")
        .join("");
    }
    if (ev.type === "message_end" && ev.message.role === "user" && Array.isArray(ev.message.content)) {
      for (const block of ev.message.content) {
        if (block.type === "text" && block.text.includes("[Context warning:")) {
          warningTexts.push(block.text);
        }
      }
    }
  });

  // Verify every contest tool loaded a non-empty description from its external prompt file,
  // and the external system prompt renders cleanly with no unresolved placeholders.
  const sysPrompt = contestSystemPrompt({
    contestantId: "TST-00001",
    durationMinutes: 240,
    screenWidth: WIDTH,
    screenHeight: HEIGHT,
  });
  expect(sysPrompt).toContain("/mnt/hgfs/TST-00001/");
  expect(sysPrompt).toContain(`${WIDTH}x${HEIGHT}`);
  expect(sysPrompt).toContain("notepad");
  expect(sysPrompt).not.toMatch(/\{\{\w+\}\}/);

  expect(agent.state.tools).toHaveLength(12);
  for (const tool of agent.state.tools) {
    expect(tool.description.trim().length).toBeGreaterThan(10);
  }

  await agent.prompt("Solve T1 with lots of reasoning.");
  await agent.waitForIdle();
  dispose();
  rfb.stop();

  // Verify bus saw exactly one 80% warning and one 90% SnapCompact.
  const ctxEvents = busEvents.filter((e) => e.type === "contest.context");
  const warnings = ctxEvents.filter((e) => e.type === "contest.context" && e.action === "warning");
  const compacts = ctxEvents.filter((e) => e.type === "contest.context" && e.action === "compact");
  expect(warnings).toHaveLength(1);
  expect(compacts).toHaveLength(1);
  expect(compactor.compactionsRun).toBe(1);
  expect(warningTexts).toHaveLength(1);
  expect(warningTexts[0].toLowerCase()).toContain("compaction");
  expect(warningTexts[0].toLowerCase()).not.toContain("notepad");

  // Verify the compacted transcript retains the system message and contains
  // a SnapCompact archive user message with real PNG image frames.
  expect(agent.state.messages[0]?.role).toBe("system");
  const archiveMsg = agent.state.messages.find(
    (m): m is UserMessage =>
      m.role === "user" &&
      Array.isArray(m.content) &&
      m.content.some(
        (b) => b.type === "text" && b.text.includes("Context compacted via SnapCompact"),
      ),
  );
  expect(archiveMsg).toBeDefined();

  const frameImages = (archiveMsg!.content as (ImageContent | { type: string })[]).filter(
    (b): b is ImageContent => b.type === "image" && (b as ImageContent).mimeType === "image/png",
  );
  expect(frameImages.length).toBeGreaterThan(0);
  const pngHeader = Buffer.from(frameImages[0].data, "base64").subarray(0, 8);
  expect(pngHeader.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(
    true,
  );

  // Notepad survived untouched and was readable after compaction.
  expect(notepad.peek()).toBe("CRITICAL: T1 answer is O(N log N) Fenwick tree");
  expect(notepadAfterCompact).toContain("CRITICAL: T1 answer is O(N log N) Fenwick tree");
}, 20000);
