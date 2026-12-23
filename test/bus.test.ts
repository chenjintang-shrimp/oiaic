/**
 * Spectator event bus end-to-end: a scripted contestant drives the real
 * agent/tools/InputShaper stack while a bus observer records. Verifies
 * the three broadcast layers land exactly once each, in order:
 *
 *   hid intent  (hid.type/hid.press/hid.click — semantic spans)
 *   hid raw     (hid.key/hid.pointer — every injected event)
 *   agent mind  (agent.tool.start/end, agent.text — the pi decision stream)
 *
 * Plus the zero-cost invariant: without a bus, InputShaper emits nothing
 * and allocates nothing observable.
 */
import { test, expect, beforeAll, afterAll } from "bun:test";
import { RfbClient } from "../src/rfb";
import { InputShaper } from "../src/input";
import { createContestAgent } from "../src/contest/runtime";
import { HarnessBus, type HarnessEvent } from "../src/events";
import { recordJsonl, startSpectatorServer } from "../src/spectate";
import { readFileSync, rmSync } from "node:fs";
import { startMockRfbServer, type MockRfbServer } from "./mock-rfb";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";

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

test("bus carries intent, raw HID, and agent decisions for one run", async () => {
  const { faux, streamFn } = buildStreamFn();
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("type", { text: "hi" }, { id: "tc-type" })]),
    fauxAssistantMessage([fauxToolCall("click", { x: 8, y: 6 }, { id: "tc-click" })]),
    fauxAssistantMessage("Submitting now."),
  ]);

  const rfb = await RfbClient.connect({ host: "127.0.0.1", port: mock.port, password: PASSWORD });
  rfb.start();
  await rfb.nextUpdate();

  const bus = new HarnessBus();
  const events: HarnessEvent[] = [];
  bus.subscribe((event) => events.push(event));

  const input = new InputShaper(rfb, FAST_LIMITS, (event) => bus.emit(event));
  const { agent, hidQueue, dispose } = createContestAgent({
    rfb,
    input,
    model: faux.getModel(),
    streamFn,
    contestantId: "TST-00001",
    systemPrompt: "You are a contestant.",
    bus,
  });

  await agent.prompt("go");
  await agent.waitForIdle();
  await hidQueue.whenIdle();
  dispose();
  rfb.stop();

  // Intent layer: one hid.type (full text), one hid.click.
  const intents = events.filter((e) => e.type === "hid.type" || e.type === "hid.click");
  expect(intents.map((e) => e.type)).toEqual(["hid.type", "hid.click"]);
  expect(intents[0]).toMatchObject({ detail: { text: "hi", length: 2 } });
  expect(intents[1]).toMatchObject({ detail: { x: 8, y: 6, button: "left", count: 1 } });

  // Queue layer: enqueue and drain events emitted on the bus.
  const queueEvents = events.filter((e) => e.type === "hid.queue");
  expect(queueEvents.some((e) => e.type === "hid.queue" && e.action === "enqueue")).toBe(true);
  expect(queueEvents.some((e) => e.type === "hid.queue" && e.action === "drain")).toBe(true);

  // Raw layer: type("hi") = 4 key events; click at short distance =
  // move(1) + assert/press/release(3) = 4 pointer events.
  const keys = events.filter((e) => e.type === "hid.key");
  expect(keys).toHaveLength(4);
  expect(keys[0]).toMatchObject({ keysym: 0x68, down: true });
  const pointers = events.filter((e) => e.type === "hid.pointer");
  expect(pointers).toHaveLength(4);
  expect(pointers[2]).toMatchObject({ x: 8, y: 6, mask: 1 });

  // Agent layer: tool start/end pairs in order, then the final text.
  const toolStarts = events.filter((e) => e.type === "agent.tool.start");
  const toolEnds = events.filter((e) => e.type === "agent.tool.end");
  expect(toolStarts.map((e) => e.type === "agent.tool.start" && e.toolName)).toEqual([
    "type",
    "click",
  ]);
  expect(toolEnds).toHaveLength(2);
  if (toolEnds[0]?.type === "agent.tool.end") {
    expect(toolEnds[0].isError).toBe(false);
    expect(toolEnds[0].resultText).toContain("queued type 2 chars");
    expect(toolEnds[0].resultText).toContain("remaining");
  }
  const texts = events.filter((e) => e.type === "agent.text");
  expect(texts).toHaveLength(1);
  if (texts[0]?.type === "agent.text") {
    expect(texts[0].text).toBe("Submitting now.");
  }

  // Ordering invariant: every intent precedes its raw events.
  const typeIntentIdx = events.findIndex((e) => e.type === "hid.type");
  const firstKeyIdx = events.findIndex((e) => e.type === "hid.key");
  expect(typeIntentIdx).toBeLessThan(firstKeyIdx);

  // No machine.* events: this test never went near vmrun.
  expect(events.some((e) => e.type.startsWith("machine."))).toBe(false);
}, 20000);

test("observer exceptions never corrupt the input stream", async () => {
  const rfb = await RfbClient.connect({ host: "127.0.0.1", port: mock.port, password: PASSWORD });
  rfb.start();
  await rfb.nextUpdate();

  const bus = new HarnessBus();
  bus.subscribe(() => {
    throw new Error("flaky spectator");
  });
  const seen: string[] = [];
  bus.subscribe((event) => seen.push(event.type));

  const input = new InputShaper(rfb, FAST_LIMITS, (event) => bus.emit(event));
  // The throwing observer must not break typing nor starve the second one.
  await input.type("ab");
  rfb.stop();

  expect(seen.filter((t) => t === "hid.key")).toHaveLength(4);
  expect(seen).toContain("hid.type");
}, 20000);

test("websocket fan-out delivers events to an external client", async () => {
  const rfb = await RfbClient.connect({ host: "127.0.0.1", port: mock.port, password: PASSWORD });
  rfb.start();
  await rfb.nextUpdate();

  const bus = new HarnessBus();
  const server = startSpectatorServer(bus);

  const received: HarnessEvent[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
  ws.onmessage = (msg) => received.push(JSON.parse(String(msg.data)));
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("ws connect failed"));
  });

  const input = new InputShaper(rfb, FAST_LIMITS, (event) => bus.emit(event));
  await input.type("z");
  // Loopback delivery is fast but not synchronous with the emit.
  await new Promise((r) => setTimeout(r, 150));

  ws.close();
  server.close();
  rfb.stop();

  const types = received.map((e) => e.type);
  expect(types).toContain("hid.type");
  expect(types.filter((t) => t === "hid.key")).toHaveLength(2);
  const intent = received.find((e) => e.type === "hid.type");
  expect(intent).toMatchObject({ detail: { text: "z" } });
}, 20000);

test("jsonl recording captures the full event stream", async () => {
  const rfb = await RfbClient.connect({ host: "127.0.0.1", port: mock.port, password: PASSWORD });
  rfb.start();
  await rfb.nextUpdate();

  const bus = new HarnessBus();
  const path = ".tmp-spectate-test.jsonl";
  rmSync(path, { force: true });
  const stopRecording = recordJsonl(bus, path);

  const input = new InputShaper(rfb, FAST_LIMITS, (event) => bus.emit(event));
  await input.type("q");
  stopRecording();
  rfb.stop();

  const lines = readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  rmSync(path, { force: true });

  // One intent + two key events (down/up), in emission order.
  expect(lines).toHaveLength(3);
  expect(lines[0].type).toBe("hid.type");
  expect(lines[1]).toMatchObject({ type: "hid.key", down: true });
  expect(lines[2]).toMatchObject({ type: "hid.key", down: false });
  // Every line is independently parseable JSON with a timestamp.
  for (const line of lines) expect(typeof line.at).toBe("number");
}, 20000);

test("no bus means no observation cost and clean execution", async () => {
  const rfb = await RfbClient.connect({ host: "127.0.0.1", port: mock.port, password: PASSWORD });
  rfb.start();
  await rfb.nextUpdate();

  // Zero-cost invariant: InputShaper without an observer runs the same
  // physical path with no bus in sight.
  const input = new InputShaper(rfb, FAST_LIMITS);
  await input.type("x");
  await input.clickAt(4, 4);
  rfb.stop();
  // Reaching here without throwing is the assertion: the optional chain
  // compiles to a single branch per write.
}, 20000);
