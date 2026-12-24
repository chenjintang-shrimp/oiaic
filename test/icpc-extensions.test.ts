import { describe, expect, it } from "bun:test";
import {
  ContestProctor,
  ContestReference,
  DEFAULT_REFERENCE_MAX_BYTES,
  HidLeaseManager,
  TeamIrcHub,
  extractIrcMentions,
  formatTeamAaDeveloperMessage,
  parseContestConfig,
} from "../src/proctor/index.js";
import { AsyncEventHub, formatAsyncEvent } from "../src/contest/async-events.js";
import { HidQueue } from "../src/hid-queue.js";
import { InputShaper } from "../src/input.js";
import { createLookTool } from "../src/contest/tools.js";
import type { DisplayHidClient } from "../src/display-hid.js";
import type { HarnessEvent } from "../src/events.js";

function createFakeDisplay(): DisplayHidClient {
  return {
    width: 1280,
    height: 720,
    cursorX: 0,
    cursorY: 0,
    sendKeyEvent: () => {},
    sendPointerEvent: () => {},
    screenshot: async () => Buffer.from("fake-png"),
    stop: () => {},
  };
}

describe("ICPC extension points", () => {
  it("ContestReference enforces 128 KiB UTF-8 byte cap and becomes read-only after freeze()", () => {
    const events: HarnessEvent[] = [];
    const ref = new ContestReference(DEFAULT_REFERENCE_MAX_BYTES, (e) => events.push(e));
    expect(ref.maxBytes).toBe(131_072);
    expect(ref.isFrozen).toBe(false);

    // UTF-8 multi-byte accounting (each CJK char is 3 bytes).
    const cjk = "算法模板".repeat(10); // 40 chars = 120 bytes
    expect(ref.write(cjk)).toBe(Buffer.byteLength(cjk, "utf8"));
    expect(ref.append("\n// Dinic maxflow\n")).toBeGreaterThan(120);
    expect(ref.replace("Dinic", "ISAP")).toBeGreaterThan(120);

    // Exceeding 128 KiB UTF-8 bytes fails cleanly without corrupting buffer.
    const before = ref.peek();
    expect(() => ref.write("a".repeat(DEFAULT_REFERENCE_MAX_BYTES + 1))).toThrow(
      /exceeds limit/,
    );
    expect(ref.peek()).toBe(before);

    // Freeze computes deterministic SHA-256 and locks all mutations.
    const snap = ref.freeze();
    expect(ref.isFrozen).toBe(true);
    expect(snap.bytes).toBe(Buffer.byteLength(before, "utf8"));
    expect(snap.sha256).toHaveLength(64);
    expect(ref.freeze()).toEqual(snap); // idempotent

    expect(() => ref.write("new")).toThrow(/read-only/);
    expect(() => ref.append("more")).toThrow(/read-only/);
    expect(() => ref.replace("ISAP", "HLPP")).toThrow(/read-only/);
    expect(() => ref.clear()).toThrow(/read-only/);

    // Read, slice, and search remain available after freeze.
    expect(ref.read()).toBe(before);
    expect(ref.slice(0, 8).truncated).toBe(true);
    const hits = ref.search("isap");
    expect(hits.length).toBe(1);
    expect(hits[0].line).toBe(2);
    expect(events.some((e) => e.type === "contest.reference" && e.action === "freeze")).toBe(
      true,
    );
  });

  it("HidLeaseManager guards mutating HidQueue calls, allows concurrent look, and auto-@mentions holder on contention", async () => {
    const rfb = createFakeDisplay();
    const input = new InputShaper(rfb);
    const lease = new HidLeaseManager();
    const irc = new TeamIrcHub();
    irc.bindHidLeaseContention("TEAM-A", lease);

    const aliceHub = new AsyncEventHub();
    const bobHub = new AsyncEventHub();
    irc.bindSeatHub("TEAM-A", "alice", aliceHub);
    irc.bindSeatHub("TEAM-A", "bob", bobHub);

    const aliceQueue = new HidQueue(rfb, input, {
      leaseGuard: lease.createGuardFor("alice"),
    });
    const bobQueue = new HidQueue(rfb, input, {
      leaseGuard: lease.createGuardFor("bob"),
    });

    // Neither holds lease yet: mutating HID fails, `look` still works concurrently.
    expect(() => aliceQueue.enqueueType("abc")).toThrow(/HID lease required/);
    const bobLook = createLookTool(rfb, bobQueue);
    const lookRes = await bobLook.execute("call-1", {}, undefined, undefined);
    expect(lookRes.isError).toBe(false);

    // Alice acquires lease and can enqueue HID actions.
    const acqA = lease.acquire("alice", "coding problem A");
    expect(acqA.ok).toBe(true);
    const enq = aliceQueue.enqueueType("a");
    expect(enq.remainingActions).toBeGreaterThanOrEqual(1);
    await aliceQueue.whenIdle();

    // Alice starts waiting; Bob attempts acquire -> contested -> auto @alice in IRC wakes Alice!
    const waitPromise = aliceHub.waitForEvent({ timeoutMs: 2000 });
    const acqB = lease.acquire("bob", "need terminal for problem B");
    expect(acqB.ok).toBe(false);
    if (!acqB.ok) {
      expect(acqB.holderId).toBe("alice");
    }

    const woken = await waitPromise;
    expect(woken.timedOut).toBe(false);
    expect(woken.events.length).toBe(1);
    expect(woken.events[0].kind).toBe("irc");
    const formatted = formatAsyncEvent(woken.events[0]);
    expect(formatted).toContain("[IRC/HID #TEAM-A #1 from bob]");
    expect(formatted).toContain("@alice");

    // Bob still cannot mutate HID while Alice holds the lease, but can still `look`.
    expect(() => bobQueue.enqueuePress(["enter"])).toThrow(/currently held by alice/);
    const bobLook2 = await bobLook.execute("call-2", {}, undefined, undefined);
    expect(bobLook2.isError).toBe(false);

    // Alice releases -> Bob acquires cleanly.
    expect(lease.release("bob")).toBe(false);
    expect(lease.release("alice")).toBe(true);
    expect(lease.acquire("bob").ok).toBe(true);
    expect(bobQueue.enqueuePress(["enter"]).remainingActions).toBeGreaterThanOrEqual(1);
    await bobQueue.whenIdle();

    aliceQueue.dispose();
    bobQueue.dispose();
    aliceHub.dispose();
    bobHub.dispose();
  });

  it("TeamIrcHub extracts @mentions and formats AA team developer messages via parseContestConfig + ContestProctor", () => {
    expect(extractIrcMentions("hey @alice and @bob-2, check @alice again")).toEqual([
      "alice",
      "bob-2",
    ]);

    const loaded = parseContestConfig({
      format: "icpc",
      prepDurationSeconds: 900,
      durationMinutes: 300,
      seats: [
        {
          contestantId: "team1-a",
          teamId: "TEAM-01",
          driver: "remote",
          model: "claude-opus-4-6",
          aaProfile: {
            model: "Claude Opus 4.6",
            provider: "Anthropic",
            intelligenceIndex: 74,
            codingIndex: 79,
            mathIndex: 82,
            outputTokensPerSec: 65,
            ttftSeconds: 1.2,
            benchmarks: { LiveCodeBench: 88, AIME25: 93 },
            notes: "Strong at proof-heavy DP and geometry",
          },
          rfb: { host: "127.0.0.1", port: 5900, password: "pw" },
        },
        {
          contestantId: "team1-b",
          teamId: "TEAM-01",
          driver: "remote",
          model: "gemini-3-pro",
          aaProfile: {
            model: "Gemini 3 Pro",
            provider: "Google",
            intelligenceIndex: 73,
            codingIndex: 77,
            outputTokensPerSec: 120,
            notes: "Fast implementation and stress-testing",
          },
          rfb: { host: "127.0.0.1", port: 5900, password: "pw" },
        },
      ],
    });

    expect(loaded.proctorConfig.format).toBe("icpc");
    expect(loaded.proctorConfig.prepDurationSeconds).toBe(900);

    const proctor = new ContestProctor(loaded.proctorConfig);
    const status = proctor.getStatus();
    expect(status.format).toBe("icpc");
    expect(status.prepDurationMs).toBe(900_000);
    expect(status.seats[0].teamId).toBe("TEAM-01");
    expect(status.seats[0].aaProfile?.codingIndex).toBe(79);

    const members = proctor.getTeamMembers("TEAM-01");
    expect(members.length).toBe(2);

    const devMsg = proctor.buildTeamAaDeveloperMessage("team1-a");
    expect(devMsg).toBeDefined();
    expect(devMsg).toContain("Team TEAM-01");
    expect(devMsg).toContain("team1-a (you): Claude Opus 4.6 [Anthropic]");
    expect(devMsg).toContain("LiveCodeBench=88");
    expect(devMsg).toContain("team1-b: Gemini 3 Pro [Google]");

    // Standalone formatter check
    const standalone = formatTeamAaDeveloperMessage("TEAM-01", "team1-b", members);
    expect(standalone).toContain("team1-b (you): Gemini 3 Pro [Google]");
  });
});
