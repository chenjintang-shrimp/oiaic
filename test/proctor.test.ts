/**
 * End-to-end tests for the external Proctor (master process + real OS worker
 * subprocesses per seat):
 *   - coordinated spawn & start across multiple isolated OS subprocesses
 *   - early-idle detection flagged as `[值得注意]` on the monitor & dashboard
 *   - live broadcast waking both waiting and early-idle seats
 *   - on-demand PNG screenshot via HTTP without caching in master
 *   - bounded memory metrics & high-RSS `[值得注意]` flagging
 *   - authoritative master clock reminders, hard cutoff, and SHA-256 submission freeze
 */
import { test, expect, beforeAll, afterAll } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startMockRfbServer, type MockRfbServer } from "./mock-rfb";
import {
  ContestProctor,
  startProctorServer,
  type ProctorEvent,
} from "../src/proctor/index";

const WIDTH = 160;
const HEIGHT = 90;
const PASSWORD = "noipwins";
const FAUX_DRIVER_PATH = fileURLToPath(new URL("./faux-driver.ts", import.meta.url));

let mock: MockRfbServer;

beforeAll(async () => {
  mock = await startMockRfbServer({ width: WIDTH, height: HEIGHT, password: PASSWORD });
});

afterAll(() => {
  mock.close();
});

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 8000,
  stepMs = 30,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

test("proctor manages multiple isolated subprocesses, flags early-idle [值得注意], broadcasts, and serves HTTP/WS", async () => {
  const proctor = new ContestProctor({
    durationSeconds: 120,
    reminderSeconds: [],
    maxRecentEvents: 10,
    seats: [
      {
        contestantId: "TST-A",
        rfb: { host: "127.0.0.1", port: mock.port, password: PASSWORD },
        driver: {
          kind: "module",
          modulePath: FAUX_DRIVER_PATH,
          options: { scenario: "early_idle" },
        },
        systemPrompt: "Contestant A",
        metricsIntervalMs: 300,
      },
      {
        contestantId: "TST-B",
        rfb: { host: "127.0.0.1", port: mock.port, password: PASSWORD },
        driver: {
          kind: "module",
          modulePath: FAUX_DRIVER_PATH,
          options: { scenario: "wait_for_broadcast" },
        },
        systemPrompt: "Contestant B",
        metricsIntervalMs: 300,
      },
    ],
  });

  const server = startProctorServer(proctor, { port: 0 });
  const wsEvents: Record<string, unknown>[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
  ws.onmessage = (ev) => wsEvents.push(JSON.parse(String(ev.data)));

  const proctorEvents: ProctorEvent[] = [];
  proctor.subscribe((e) => proctorEvents.push(e));

  try {
    await proctor.prepare();

    // Verify both seats run in distinct OS subprocesses isolated from master.
    const preStatus = proctor.getStatus();
    expect(preStatus.seats).toHaveLength(2);
    const pidA = preStatus.seats.find((s) => s.contestantId === "TST-A")?.pid;
    const pidB = preStatus.seats.find((s) => s.contestantId === "TST-B")?.pid;
    expect(pidA).toBeDefined();
    expect(pidB).toBeDefined();
    expect(pidA).not.toBe(process.pid);
    expect(pidB).not.toBe(process.pid);
    expect(pidA).not.toBe(pidB);

    // Trigger coordinated start via HTTP control plane.
    const startRes = await fetch(`${server.url}/start`, { method: "POST" });
    expect(startRes.ok).toBe(true);

    // Wait for TST-A to stop early and be flagged [值得注意] while TST-B stays running in wait.
    await waitUntil(() => {
      const s = proctor.getStatus();
      const a = s.seats.find((x) => x.contestantId === "TST-A");
      const b = s.seats.find((x) => x.contestantId === "TST-B");
      return a?.state === "idle" && b?.state === "running";
    });

    const midStatusRes = await fetch(`${server.url}/status`);
    const midStatus = (await midStatusRes.json()) as ReturnType<ContestProctor["getStatus"]>;
    const seatA = midStatus.seats.find((x) => x.contestantId === "TST-A")!;
    const seatB = midStatus.seats.find((x) => x.contestantId === "TST-B")!;

    expect(midStatus.attentionCount).toBe(1);
    expect(seatA.attention).toBe(true);
    expect(seatA.attentionBadge).toBe("[值得注意]");
    expect(seatA.attentionReasons.some((r) => r.includes("提前停止"))).toBe(true);
    expect(seatB.attention).toBe(false);
    expect(seatA.metrics?.rssBytes).toBeGreaterThan(0);

    // Verify dashboard HTML & OBS overlay HTML serve cleanly.
    const dashHtml = await (await fetch(`${server.url}/`)).text();
    expect(dashHtml).toContain("OIAIC 外部监考系统");
    expect(dashHtml).toContain("[值得注意]");
    const obsHtml = await (await fetch(`${server.url}/obs?seat=TST-A`)).text();
    expect(obsHtml).toContain("OIAIC OBS Single-Seat Broadcast HUD");

    // On-demand PNG screenshot via HTTP.
    const shotRes = await fetch(`${server.url}/seats/TST-A/screen.png`);
    expect(shotRes.ok).toBe(true);
    expect(shotRes.headers.get("content-type")).toBe("image/png");
    const shotBuf = Buffer.from(await shotRes.arrayBuffer());
    expect(shotBuf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(
      true,
    );

    // Broadcast via HTTP: wakes TST-B from `wait` AND wakes early-idle TST-A back to `running`!
    const bcRes = await fetch(`${server.url}/broadcast`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "T2 clarification: graph is connected" }),
    });
    expect(bcRes.ok).toBe(true);

    // Both seats should now react to the broadcast (updating their notepads) and clear early-idle flag.
    await waitUntil(() => {
      const s = proctor.getStatus();
      const a = s.seats.find((x) => x.contestantId === "TST-A");
      const b = s.seats.find((x) => x.contestantId === "TST-B");
      return (
        a?.state === "running" &&
        a.attention === false &&
        (a.metrics?.notepadChars ?? 0) > "initial note".length &&
        (b?.metrics?.notepadChars ?? 0) > 0
      );
    });

    // Bounded ring buffer invariant respected.
    for (const seat of proctor.getStatus().seats) {
      expect(seat.recentEvents.length).toBeLessThanOrEqual(10);
      expect(seat.transcriptCount).toBeGreaterThan(0);
    }

    // Live Agent Transcript API (JSON + JSONL export).
    const trRes = await fetch(`${server.url}/seats/TST-A/transcript`);
    expect(trRes.ok).toBe(true);
    const trData = (await trRes.json()) as {
      ok: boolean;
      total: number;
      entries: { seq: number; kind: string; title: string; content: string }[];
    };
    expect(trData.ok).toBe(true);
    expect(trData.entries.some((e) => e.kind === "prompt")).toBe(true);
    expect(trData.entries.some((e) => e.kind === "tool_start" || e.kind === "text")).toBe(true);
    expect(trData.entries.some((e) => e.kind === "broadcast" && e.content.includes("graph is connected"))).toBe(true);

    const trJsonlRes = await fetch(`${server.url}/seats/TST-A/transcript?format=jsonl`);
    expect(trJsonlRes.ok).toBe(true);
    expect(trJsonlRes.headers.get("content-type")).toContain("application/x-ndjson");
    const trLines = (await trJsonlRes.text()).trim().split("\n");
    expect(trLines.length).toBe(trData.entries.length);

    // WS received live updates.
    expect(wsEvents.length).toBeGreaterThan(0);
    expect(
      proctorEvents.some(
        (e) => e.type === "proctor.broadcast" && e.message.includes("graph is connected"),
      ),
    ).toBe(true);
  } finally {
    ws.close();
    server.close();
    await proctor.dispose();
  }
}, 25000);

test("proctor enforces master clock reminders, hard time-up cutoff, submission SHA-256 freeze, and high-RSS attention", async () => {
  const subDir = join(process.cwd(), ".tmp-proctor-sub-test");
  rmSync(subDir, { recursive: true, force: true });
  mkdirSync(subDir, { recursive: true });
  const sampleCode = "#include <iostream>\nint main(){return 0;}\n";
  writeFileSync(join(subDir, "tree.cpp"), sampleCode, "utf8");
  const expectedSha = createHash("sha256").update(sampleCode).digest("hex");

  const proctor = new ContestProctor({
    durationSeconds: 1.5,
    reminderSeconds: [0.8],
    // Force RSS threshold to be exceeded so memory [值得注意] flagging is exercised too.
    maxWorkerRssMb: 0.001,
    seats: [
      {
        contestantId: "TST-CLOCK",
        submissionDir: subDir,
        rfb: { host: "127.0.0.1", port: mock.port, password: PASSWORD },
        driver: {
          kind: "module",
          modulePath: FAUX_DRIVER_PATH,
          options: { scenario: "wait_for_broadcast" },
        },
        systemPrompt: "Contestant Clock",
        metricsIntervalMs: 250,
      },
    ],
  });

  const events: ProctorEvent[] = [];
  proctor.subscribe((e) => events.push(e));

  try {
    await proctor.start();

    // High-RSS attention flag should appear as soon as metrics land.
    await waitUntil(() => {
      const seat = proctor.getStatus().seats[0];
      return Boolean(
        seat?.attention &&
          seat.attentionBadge === "[值得注意]" &&
          seat.attentionReasons.some((r) => r.includes("内存偏高")),
      );
    });

    // Wait for master clock hard cutoff to finish the contest automatically.
    await waitUntil(() => proctor.getStatus().phase === "finished", 6000);

    const finalStatus = proctor.getStatus();
    expect(finalStatus.phase).toBe("finished");
    expect(finalStatus.finishReason).toBe("time_up");

    // Milestone clock reminder broadcast fired.
    expect(
      events.some((e) => e.type === "proctor.broadcast" && e.from === "clock"),
    ).toBe(true);

    // Submission folder was snapshotted with exact SHA-256 hash.
    expect(finalStatus.submissions).toHaveLength(1);
    expect(finalStatus.submissions![0].contestantId).toBe("TST-CLOCK");
    expect(finalStatus.submissions![0].files).toEqual([
      {
        path: "tree.cpp",
        bytes: Buffer.byteLength(sampleCode),
        sha256: expectedSha,
      },
    ]);
  } finally {
    await proctor.dispose();
    rmSync(subDir, { recursive: true, force: true });
  }
}, 25000);

test("proctor keeps clock idle before start and allows configuring duration and seats via HTTP", async () => {
  const proctor = new ContestProctor({
    durationSeconds: 240 * 60,
    seats: [],
  });
  const server = startProctorServer(proctor, {
    port: 0,
    defaultRfb: { host: "127.0.0.1", port: mock.port, password: PASSWORD },
  });

  try {
    // Before start: idle phase, remainingMs equals full durationMs (does not tick down).
    const s0 = (await (await fetch(`${server.url}/status`)).json()) as ReturnType<
      ContestProctor["getStatus"]
    >;
    expect(s0.phase).toBe("idle");
    expect(s0.startedAt).toBeUndefined();
    expect(s0.remainingMs).toBe(240 * 60 * 1000);

    // Update contest duration & RSS threshold via HTTP.
    const cfgRes = await fetch(`${server.url}/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ durationMinutes: 180, reminderMinutes: [30, 5], maxWorkerRssMb: 512 }),
    });
    expect(cfgRes.ok).toBe(true);

    // Add a Magpie-backed seat and then update its model.
    const addRes = await fetch(`${server.url}/seats`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        contestantId: "TST-CFG",
        model: "auto/claude-sonnet-5-5",
        thinkingLevel: "high",
      }),
    });
    expect(addRes.ok).toBe(true);

    const updRes = await fetch(`${server.url}/seats`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        contestantId: "TST-CFG",
        model: "auto/gemini-4-carbon",
        thinkingLevel: "medium",
      }),
    });
    expect(updRes.ok).toBe(true);

    const s1 = (await (await fetch(`${server.url}/status`)).json()) as ReturnType<
      ContestProctor["getStatus"]
    >;
    expect(s1.durationMs).toBe(180 * 60 * 1000);
    expect(s1.remainingMs).toBe(180 * 60 * 1000);
    expect(s1.maxWorkerRssMb).toBe(512);
    expect(s1.seats).toHaveLength(1);
    expect(s1.seats[0].model).toBe("auto/gemini-4-carbon");
    expect(s1.seats[0].thinkingLevel).toBe("medium");

    // Delete seat cleanly before start.
    const delRes = await fetch(`${server.url}/seats/TST-CFG`, { method: "DELETE" });
    expect(delRes.ok).toBe(true);
    expect(proctor.getStatus().seats).toHaveLength(0);

    // Apply a full contest JSON config via POST /config/json and verify GET /config/json round-trip.
    const applyJsonRes = await fetch(`${server.url}/config/json`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        config: {
          durationMinutes: 120,
          reminderMinutes: [15, 5],
          proctor: { maxWorkerRssMb: 768 },
          seats: [
            {
              contestantId: "TST-JSON-1",
              model: "auto/claude-sonnet-5-5",
              thinkingLevel: "high",
              rfb: { host: "127.0.0.1", port: mock.port, password: PASSWORD },
            },
            {
              contestantId: "TST-JSON-2",
              model: "auto/gemini-4-carbon",
              thinkingLevel: "medium",
              rfb: { host: "127.0.0.1", port: mock.port, password: PASSWORD },
            },
          ],
        },
      }),
    });
    expect(applyJsonRes.ok).toBe(true);

    const exportRes = (await (await fetch(`${server.url}/config/json`)).json()) as {
      ok: boolean;
      config: { durationMinutes: number; seats: { contestantId: string; model: string }[] };
    };
    expect(exportRes.ok).toBe(true);
    expect(exportRes.config.durationMinutes).toBe(120);
    expect(exportRes.config.seats.map((s) => [s.contestantId, s.model])).toEqual([
      ["TST-JSON-1", "auto/claude-sonnet-5-5"],
      ["TST-JSON-2", "auto/gemini-4-carbon"],
    ]);
  } finally {
    server.close();
    await proctor.dispose();
  }
}, 15000);

test("raise_hand flags seat [值得注意], records transcript, and clears on targeted reply or ack-hand", async () => {
  const proctor = new ContestProctor({
    durationSeconds: 120,
    reminderSeconds: [],
    seats: [
      {
        contestantId: "TST-HAND",
        rfb: { host: "127.0.0.1", port: mock.port, password: PASSWORD },
        driver: {
          kind: "module",
          modulePath: FAUX_DRIVER_PATH,
          options: { scenario: "raise_hand" },
        },
        systemPrompt: "Hand-raiser",
        metricsIntervalMs: 300,
      },
    ],
  });
  const server = startProctorServer(proctor, { port: 0 });
  try {
    await proctor.prepare();
    await proctor.start();

    await waitUntil(() => {
      const s = proctor.getStatus().seats[0];
      return Boolean(s?.pendingHandRaise && s.attention);
    });

    const flagged = proctor.getStatus().seats[0];
    expect(flagged.attentionBadge).toBe("[值得注意]");
    expect(flagged.pendingHandRaise?.message).toBe("Sample 2 file is missing?");
    expect(flagged.attentionReasons.some((r) => r.includes("举手上报"))).toBe(true);

    const tr = proctor.getTranscript("TST-HAND");
    expect(tr.entries.some((e) => e.kind === "raise_hand" && e.content.includes("Sample 2"))).toBe(
      true,
    );

    const ackRes = await fetch(`${server.url}/seats/TST-HAND/ack-hand`, { method: "POST" });
    expect(ackRes.ok).toBe(true);
    const afterAck = proctor.getStatus().seats[0];
    expect(afterAck.pendingHandRaise).toBeUndefined();
    expect(afterAck.attention).toBe(false);
  } finally {
    server.close();
    await proctor.dispose();
  }
}, 20000);

test("suspend ends seat early, marks state suspended, and keeps [值得注意] red flag", async () => {
  const proctor = new ContestProctor({
    durationSeconds: 120,
    reminderSeconds: [],
    seats: [
      {
        contestantId: "TST-SUSP",
        rfb: { host: "127.0.0.1", port: mock.port, password: PASSWORD },
        driver: {
          kind: "module",
          modulePath: FAUX_DRIVER_PATH,
          options: { scenario: "suspend" },
        },
        systemPrompt: "Early submitter",
        metricsIntervalMs: 300,
      },
    ],
  });
  try {
    await proctor.prepare();
    await proctor.start();

    await waitUntil(() => proctor.getStatus().seats[0]?.state === "suspended");

    const seat = proctor.getStatus().seats[0];
    expect(seat.state).toBe("suspended");
    expect(seat.attention).toBe(true);
    expect(seat.attentionBadge).toBe("[值得注意]");
    expect(seat.attentionReasons.some((r) => r.includes("提前交卷"))).toBe(true);

    const tr = proctor.getTranscript("TST-SUSP");
    expect(tr.entries.some((e) => e.kind === "suspend" && e.content.includes("lineup.cpp"))).toBe(
      true,
    );
  } finally {
    await proctor.dispose();
  }
}, 20000);
