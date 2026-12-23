/**
 * Contest runtime smoke: pi's upstream Agent wired to exactly the three
 * contest tools, driven by a scripted faux model, against the real
 * RFB/InputShaper stack over the shared mock VNC server.
 *
 * What this proves end to end:
 *   - the agent loop runs with no pi built-in tools constructed
 *   - look returns an actual screenshot of the mock framebuffer
 *   - type reaches the wire as RFB KeyEvents (through the rate limiter)
 *   - click reaches the wire as motion + press + release PointerEvents
 *   - a tool outside the contest surface is rejected before execution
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
} from "@earendil-works/pi-ai";
import { RfbClient } from "../src/rfb";
import { InputShaper } from "../src/input";
import { createContestAgent } from "../src/contest/runtime";
import { startMockRfbServer, type MockRfbServer } from "./mock-rfb";

const WIDTH = 160;
const HEIGHT = 90;
const PASSWORD = "noipwins";

// Fast enough that rate-limit sleeps never dominate the test, real enough
// that the machinery exercised is the same one the contest uses.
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

test("scripted contestant: look, type, click hit the wire in order", async () => {
  const { faux, streamFn } = buildStreamFn();
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("look", {}, { id: "tc-look" })]),
    fauxAssistantMessage([fauxToolCall("type", { text: "ab\n" }, { id: "tc-type" })]),
    fauxAssistantMessage([
      fauxToolCall("click", { x: 5, y: 3, button: "left" }, { id: "tc-click" }),
    ]),
    fauxAssistantMessage("All done, files submitted."),
  ]);

  const rfb = await RfbClient.connect({ host: "127.0.0.1", port: mock.port, password: PASSWORD });
  rfb.start();
  await rfb.nextUpdate();

  mock.captured.length = 0;
  const input = new InputShaper(rfb, FAST_LIMITS);
  const { agent } = createContestAgent({
    rfb,
    input,
    model: faux.getModel(),
    streamFn,
    contestantId: "TST-00001",
    systemPrompt: "You are a contestant. Use the tools.",
  });

  const toolOrder: string[] = [];
  let lookHadImage = false;
  let unknownToolEvents = 0;
  agent.subscribe((event) => {
    if (event.type === "tool_execution_start") toolOrder.push(event.toolName);
    if (event.type === "tool_execution_end" && event.toolName === "look") {
      const blocks = event.result?.content ?? [];
      lookHadImage = (blocks as (ImageContent | { type: string })[]).some(
        (b): b is ImageContent => b.type === "image" && (b as ImageContent).data.length > 100,
      );
    }
  });

  await agent.prompt("The contest has started. Read the problems and solve them.");
  await agent.waitForIdle();
  // Socket writes flush asynchronously; waiting for the exact event count
  // is the deterministic proof they arrived, not a timing assumption.
  await mock.waitForInputs(10);
  rfb.stop();

  expect(toolOrder).toEqual(["look", "type", "click"]);
  expect(lookHadImage).toBe(true);
  expect(unknownToolEvents).toBe(0);

  const keys = mock.captured.filter((c) => c.type === "key");
  expect(keys).toEqual([
    { type: "key", down: true, keysym: 0x61 }, // a down
    { type: "key", down: false, keysym: 0x61 }, // a up
    { type: "key", down: true, keysym: 0x62 }, // b down
    { type: "key", down: false, keysym: 0x62 }, // b up
    { type: "key", down: true, keysym: 0xff0d }, // Enter down
    { type: "key", down: false, keysym: 0xff0d }, // Enter up
  ]);

  const pointer = mock.captured.filter((c) => c.type === "pointer");
  expect(pointer.length).toBeGreaterThan(0);
  const last = pointer[pointer.length - 1];
  expect(last).toEqual({ type: "pointer", x: 5, y: 3, mask: 0 });
  // Click press/release pair: mask 1 then mask 0 at the target.
  const pressIndex = pointer.findIndex((p) => p.mask === 1);
  expect(pressIndex).toBeGreaterThanOrEqual(0);
  expect(pointer[pressIndex]).toMatchObject({ x: 5, y: 3 });
  expect(pointer[pressIndex + 1]).toMatchObject({ x: 5, y: 3, mask: 0 });
}, 20000);

test("out-of-bounds click is a hard error and sends nothing", async () => {
  const { faux, streamFn } = buildStreamFn();
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("click", { x: WIDTH + 50, y: 10 }, { id: "tc-oob" })]),
    fauxAssistantMessage("Understood."),
  ]);

  const rfb = await RfbClient.connect({ host: "127.0.0.1", port: mock.port, password: PASSWORD });
  rfb.start();
  await rfb.nextUpdate();
  mock.captured.length = 0;

  const input = new InputShaper(rfb, FAST_LIMITS);
  const { agent } = createContestAgent({
    rfb,
    input,
    model: faux.getModel(),
    streamFn,
    contestantId: "TST-00001",
    systemPrompt: "You are a contestant. Use the tools.",
  });

  let clickWasError = false;
  agent.subscribe((event) => {
    if (event.type === "tool_execution_end" && event.toolName === "click") {
      clickWasError = event.isError === true;
    }
  });

  await agent.prompt("Click somewhere.");
  await agent.waitForIdle();
  // Negative assertion: nothing should have been sent. Loopback delivery
  // of any stray write completes in microseconds; 100ms is far beyond it.
  await new Promise((r) => setTimeout(r, 100));
  rfb.stop();

  expect(clickWasError).toBe(true);
  expect(mock.captured.filter((c) => c.type === "pointer")).toEqual([]);
}, 20000);

test("a tool outside the contest surface never executes", async () => {
  const { faux, streamFn } = buildStreamFn();
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("bash", { command: "id" }, { id: "tc-bash" })]),
    fauxAssistantMessage("Right, no shell here."),
  ]);

  const rfb = await RfbClient.connect({ host: "127.0.0.1", port: mock.port, password: PASSWORD });
  rfb.start();
  await rfb.nextUpdate();

  const input = new InputShaper(rfb, FAST_LIMITS);
  const { agent } = createContestAgent({
    rfb,
    input,
    model: faux.getModel(),
    streamFn,
    contestantId: "TST-00001",
    systemPrompt: "You are a contestant. Use the tools.",
  });

  let bashEnd: { isError: boolean; text: string } | undefined;
  agent.subscribe((event) => {
    if (event.type === "tool_execution_end" && event.toolName === "bash") {
      bashEnd = {
        isError: event.isError,
        text:
          (event.result?.content as ({ type: string; text?: string }[] | undefined))
            ?.map((c) => ("text" in c ? (c.text ?? "") : ""))
            .join("") ?? "",
      };
    }
  });

  await agent.prompt("Start.");
  await agent.waitForIdle();
  rfb.stop();

  // Structural proof: pi's loop never finds a `bash` tool because it was
  // never constructed — the call dies as an error before any execution.
  expect(bashEnd).toBeDefined();
  expect(bashEnd!.isError).toBe(true);
  expect(bashEnd!.text).toMatch(/not found|blocked/i);
}, 20000);

test("double-click emits two press-release pairs at the same spot", async () => {
  const { faux, streamFn } = buildStreamFn();
  faux.setResponses([
    fauxAssistantMessage([
      fauxToolCall("click", { x: 20, y: 15, count: 2 }, { id: "tc-dbl" }),
    ]),
    fauxAssistantMessage("opened"),
  ]);

  const rfb = await RfbClient.connect({ host: "127.0.0.1", port: mock.port, password: PASSWORD });
  rfb.start();
  await rfb.nextUpdate();
  mock.captured.length = 0;

  const input = new InputShaper(rfb, FAST_LIMITS);
  const { agent } = createContestAgent({
    rfb,
    input,
    model: faux.getModel(),
    streamFn,
    contestantId: "TST-00001",
    systemPrompt: "You are a contestant.",
  });

  await agent.prompt("Open the folder.");
  await agent.waitForIdle();
  // move(1) + per click: assert-position, press, release (3 each) = 7
  await mock.waitForInputs(7);
  rfb.stop();

  const pointer = mock.captured.filter((c) => c.type === "pointer");
  const masks = pointer.map((p) => p.mask);
  expect(masks).toEqual([0, 0, 1, 0, 0, 1, 0]);
  for (const ev of pointer) {
    expect(ev).toMatchObject({ x: 20, y: 15 });
  }
}, 20000);

test("press emits honest key combos through the rate limiter", async () => {
  const { faux, streamFn } = buildStreamFn();
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("press", { key: ["ctrl", "s"] }, { id: "tc-save" })]),
    fauxAssistantMessage([fauxToolCall("press", { key: ["down"], count: 3 }, { id: "tc-nav" })]),
    fauxAssistantMessage("saved"),
  ]);

  const rfb = await RfbClient.connect({ host: "127.0.0.1", port: mock.port, password: PASSWORD });
  rfb.start();
  await rfb.nextUpdate();
  mock.captured.length = 0;

  const input = new InputShaper(rfb, FAST_LIMITS);
  const { agent } = createContestAgent({
    rfb,
    input,
    model: faux.getModel(),
    streamFn,
    contestantId: "TST-00001",
    systemPrompt: "You are a contestant.",
  });

  await agent.prompt("Save your work.");
  await agent.waitForIdle();
  // Ctrl+S = ctrl down, s down, s up, ctrl up (4); 3×down = 6. Total 10.
  await mock.waitForInputs(10);
  rfb.stop();

  const keys = mock.captured.filter((c) => c.type === "key");
  expect(keys.slice(0, 4)).toEqual([
    { type: "key", down: true, keysym: 0xffe3 }, // Ctrl_L down
    { type: "key", down: true, keysym: 0x73 }, // s down
    { type: "key", down: false, keysym: 0x73 }, // s up
    { type: "key", down: false, keysym: 0xffe3 }, // Ctrl_L up
  ]);
  expect(keys.slice(4)).toEqual([
    { type: "key", down: true, keysym: 0xff54 },
    { type: "key", down: false, keysym: 0xff54 },
    { type: "key", down: true, keysym: 0xff54 },
    { type: "key", down: false, keysym: 0xff54 },
    { type: "key", down: true, keysym: 0xff54 },
    { type: "key", down: false, keysym: 0xff54 },
  ]);
}, 20000);

test("press auto-holds Shift for shifted characters", async () => {
  const { faux, streamFn } = buildStreamFn();
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("press", { key: ["+"] }, { id: "tc-plus" })]),
    fauxAssistantMessage([fauxToolCall("press", { key: ["ctrl", "+"] }, { id: "tc-zoom" })]),
    fauxAssistantMessage("zoomed"),
  ]);

  const rfb = await RfbClient.connect({ host: "127.0.0.1", port: mock.port, password: PASSWORD });
  rfb.start();
  await rfb.nextUpdate();
  mock.captured.length = 0;

  const input = new InputShaper(rfb, FAST_LIMITS);
  const { agent } = createContestAgent({
    rfb,
    input,
    model: faux.getModel(),
    streamFn,
    contestantId: "TST-00001",
    systemPrompt: "You are a contestant.",
  });

  let errored = false;
  agent.subscribe((event) => {
    if (event.type === "tool_execution_end" && event.toolName === "press" && event.isError) {
      errored = true;
    }
  });

  await agent.prompt("Zoom in.");
  await agent.waitForIdle();
  // ["+"] = shift,=,=,shift (4); ["ctrl","+"] = ctrl,shift,=,=,shift,ctrl (6). Total 10.
  await mock.waitForInputs(10);
  rfb.stop();

  expect(errored).toBe(false);
  const keys = mock.captured.filter((c) => c.type === "key");
  expect(keys).toEqual([
    // "+" alone: honest shift choreography, base key is "=".
    { type: "key", down: true, keysym: 0xffe1 },
    { type: "key", down: true, keysym: 0x3d },
    { type: "key", down: false, keysym: 0x3d },
    { type: "key", down: false, keysym: 0xffe1 },
    // ctrl+"+": shift joins the chord, never doubled, release reversed.
    { type: "key", down: true, keysym: 0xffe1 },
    { type: "key", down: true, keysym: 0xffe3 },
    { type: "key", down: true, keysym: 0x3d },
    { type: "key", down: false, keysym: 0x3d },
    { type: "key", down: false, keysym: 0xffe3 },
    { type: "key", down: false, keysym: 0xffe1 },
  ]);
}, 20000);

test("press rejects unknown keys before touching hardware", async () => {
  const { faux, streamFn } = buildStreamFn();
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("press", { key: ["nonsense-key"] }, { id: "tc-bad" })]),
    fauxAssistantMessage("ok"),
  ]);

  const rfb = await RfbClient.connect({ host: "127.0.0.1", port: mock.port, password: PASSWORD });
  rfb.start();
  await rfb.nextUpdate();
  mock.captured.length = 0;

  const input = new InputShaper(rfb, FAST_LIMITS);
  const { agent } = createContestAgent({
    rfb,
    input,
    model: faux.getModel(),
    streamFn,
    contestantId: "TST-00001",
    systemPrompt: "You are a contestant.",
  });

  let wasError = false;
  agent.subscribe((event) => {
    if (event.type === "tool_execution_end" && event.toolName === "press") {
      wasError = event.isError === true;
    }
  });

  await agent.prompt("go");
  await agent.waitForIdle();
  await new Promise((r) => setTimeout(r, 100));
  rfb.stop();

  expect(wasError).toBe(true);
  expect(mock.captured.filter((c) => c.type === "key")).toEqual([]);
}, 20000);

test("scroll emits wheel press-release pairs at the pointer", async () => {
  const { faux, streamFn } = buildStreamFn();
  faux.setResponses([
    fauxAssistantMessage([
      fauxToolCall("scroll", { direction: "down", clicks: 2, x: 40, y: 30 }, { id: "tc-scroll" }),
    ]),
    fauxAssistantMessage("scrolled"),
  ]);

  const rfb = await RfbClient.connect({ host: "127.0.0.1", port: mock.port, password: PASSWORD });
  rfb.start();
  await rfb.nextUpdate();
  mock.captured.length = 0;

  const input = new InputShaper(rfb, FAST_LIMITS);
  const { agent } = createContestAgent({
    rfb,
    input,
    model: faux.getModel(),
    streamFn,
    contestantId: "TST-00001",
    systemPrompt: "You are a contestant.",
  });

  await agent.prompt("Read further down.");
  await agent.waitForIdle();
  // move (1) + 2 clicks × press+release (4) = 5 pointer events
  await mock.waitForInputs(5);
  rfb.stop();

  const pointer = mock.captured.filter((c) => c.type === "pointer");
  expect(pointer[0]).toEqual({ type: "pointer", x: 40, y: 30, mask: 0 });
  // Wheel down = bit 4 (mask 16), each click a press-release pair.
  expect(pointer.slice(1)).toEqual([
    { type: "pointer", x: 40, y: 30, mask: 16 },
    { type: "pointer", x: 40, y: 30, mask: 0 },
    { type: "pointer", x: 40, y: 30, mask: 16 },
    { type: "pointer", x: 40, y: 30, mask: 0 },
  ]);
}, 20000);

test("drag keeps the button bit held along the sweep", async () => {
  const { faux, streamFn } = buildStreamFn();
  faux.setResponses([
    fauxAssistantMessage([
      fauxToolCall("drag", { fromX: 10, fromY: 10, toX: 60, toY: 20 }, { id: "tc-drag" }),
    ]),
    fauxAssistantMessage("selected"),
  ]);

  const rfb = await RfbClient.connect({ host: "127.0.0.1", port: mock.port, password: PASSWORD });
  rfb.start();
  await rfb.nextUpdate();
  mock.captured.length = 0;

  const input = new InputShaper(rfb, FAST_LIMITS);
  const { agent } = createContestAgent({
    rfb,
    input,
    model: faux.getModel(),
    streamFn,
    contestantId: "TST-00001",
    systemPrompt: "You are a contestant.",
  });

  await agent.prompt("Select some text.");
  await agent.waitForIdle();
  // move-to-start + press + sweep frames + release — exact frame count
  // depends on interpolation, so wait generously then assert invariants.
  await mock.waitForInputs(4);
  await new Promise((r) => setTimeout(r, 150));
  rfb.stop();

  const pointer = mock.captured.filter((c) => c.type === "pointer");
  // First: arrival at drag start without any button.
  expect(pointer[0]).toEqual({ type: "pointer", x: 10, y: 10, mask: 0 });
  // Then a press at the start with bit0 held.
  expect(pointer[1]).toEqual({ type: "pointer", x: 10, y: 10, mask: 1 });
  // Every intermediate event keeps bit0 held until the final release.
  const middle = pointer.slice(1, -1);
  expect(middle.length).toBeGreaterThanOrEqual(1);
  for (const ev of middle) {
    expect(ev.mask! & 1).toBe(1);
  }
  // Final: release at the drag end.
  const last = pointer[pointer.length - 1];
  expect(last).toEqual({ type: "pointer", x: 60, y: 20, mask: 0 });
}, 20000);
