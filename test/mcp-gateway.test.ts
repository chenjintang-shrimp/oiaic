import { test, expect } from "bun:test";
import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startMockRfbServer } from "./mock-rfb.js";
import {
  ContestProctor,
  parseContestConfig,
  startProctorServer,
  TINADEC_HARNESS_CLIENT_NAME,
} from "../src/proctor/index.js";

async function mcpPost(
  url: string,
  token: string | undefined,
  body: unknown,
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

test("parseContestConfig accepts remote MCP seats without model or Magpie metadata", () => {
  const loaded = parseContestConfig({
    durationMinutes: 120,
    seats: [
      {
        contestantId: "MCP-001",
        driver: "remote",
        remoteToken: "secret-seat-token",
        rfb: { port: 5910, password: "pw" },
      },
    ],
  });
  expect(loaded.seatModels).toHaveLength(0);
  expect(loaded.proctorConfig.seats).toHaveLength(1);
  expect(loaded.proctorConfig.seats[0].driver).toEqual({
    kind: "remote",
    token: "secret-seat-token",
  });
});

test("remote seat exposes standard MCP Streamable HTTP gateway, enforces auth/phase, streams trace, and cuts off HID + token on finish", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "oiaic-mcp-"));
  const rfb = await startMockRfbServer({ width: 320, height: 240, password: "pw" });

  const proctor = new ContestProctor({
    durationSeconds: 300,
    shutdownGraceMs: 1500,
    seats: [
      {
        contestantId: "REM-001",
        rfb: { host: "127.0.0.1", port: rfb.port, password: "pw" },
        driver: { kind: "remote", label: "sponsor-cluster/local-70b" },
        submissionDir: tmpDir,
        inputLimits: {
          keyboardEventsPerSecond: 20,
          keyboardBurst: 4,
          mousePixelsPerSecond: 1000,
          mouseEmitHz: 60,
          scrollClicksPerSecond: 10,
        },
        metricsIntervalMs: 500,
      },
    ],
  });
  const server = startProctorServer(proctor, { port: 0 });

  try {
    // Auto-generated bearer token exposed on seat status
    const initialStatus = proctor.getStatus();
    const seatStatus = initialStatus.seats[0];
    expect(seatStatus.driverKind).toBe("remote");
    expect(seatStatus.model).toBe("sponsor-cluster/local-70b");
    expect(seatStatus.remote?.mcpPath).toBe("/mcp/seats/REM-001");
    expect(seatStatus.remote?.token.length).toBeGreaterThanOrEqual(32);
    expect(seatStatus.remote?.revoked).toBe(false);

    const token = seatStatus.remote!.token;
    const mcpUrl = `${server.url}${seatStatus.remote!.mcpPath}`;
    const traceUrl = `${mcpUrl}/trace`;

    // Auth required
    const noAuth = await mcpPost(mcpUrl, undefined, {
      jsonrpc: "2.0",
      id: 1,
      method: "ping",
    });
    expect(noAuth.status).toBe(401);

    const badAuth = await mcpPost(mcpUrl, "wrong-token", {
      jsonrpc: "2.0",
      id: 1,
      method: "ping",
    });
    expect(badAuth.status).toBe(401);

    // GET returns 405 Method Not Allowed (stateless Streamable HTTP)
    const getRes = await fetch(mcpUrl, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(getRes.status).toBe(405);

    // Prepare worker without starting clock
    await proctor.prepare();

    // Standard MCP handshake
    const initRes = await mcpPost(mcpUrl, token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
    });
    expect(initRes.status).toBe(200);
    expect(initRes.json.result.serverInfo.name).toBe("oiaic-seat-gateway");

    const notifyRes = await mcpPost(mcpUrl, token, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(notifyRes.status).toBe(202);

    // tools/list returns all 12 official contest tools
    const listRes = await mcpPost(mcpUrl, token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    });
    expect(listRes.status).toBe(200);
    const toolNames = (listRes.json.result.tools as { name: string }[]).map((t) => t.name);
    expect(toolNames).toHaveLength(12);
    expect(toolNames).toContain("look");
    expect(toolNames).toContain("type");
    expect(toolNames).toContain("cancel_input");
    expect(toolNames).toContain("raise_hand");
    expect(toolNames).toContain("suspend");

    // Pre-start phase gate blocks tools/call
    const earlyCall = await mcpPost(mcpUrl, token, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "look", arguments: {} },
    });
    expect(earlyCall.status).toBe(409);
    expect(earlyCall.json.error.code).toBe(-32002);

    // Start contest
    await proctor.start();

    // First tool call (`look`) returns PNG image + authoritative start prompt event
    const lookRes = await mcpPost(mcpUrl, token, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "look", arguments: { reason: "initial frame" } },
    });
    expect(lookRes.status).toBe(200);
    const lookContent = lookRes.json.result.content as any[];
    expect(lookContent.some((c) => c.type === "image" && c.mimeType === "image/png")).toBe(true);
    expect(
      lookContent.some(
        (c) => c.type === "text" && c.text.includes("REM-001"),
      ),
    ).toBe(true);

    // Broadcast arrives on the next tool call automatically
    proctor.broadcast("Problem PDF password is xyz", { from: "proctor" });
    const noteRes = await mcpPost(mcpUrl, token, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "notepad", arguments: { action: "write", content: "plan v1" } },
    });
    expect(noteRes.status).toBe(200);
    const noteText = noteRes.json.result.content.map((c: any) => c.text).join("\n");
    expect(noteText).toContain("notepad updated");
    expect(noteText).toContain("Problem PDF password is xyz");

    // Trace side-channel streams thinking/text into live transcript
    const traceRes = await mcpPost(traceUrl, token, {
      thinking: "Analyzing sample 1 offline",
      text: "Starting implementation now.",
    });
    expect(traceRes.status).toBe(200);
    // Allow NDJSON IPC flush
    await new Promise((r) => setTimeout(r, 80));
    const transcript = proctor.getTranscript("REM-001");
    expect(transcript.entries.some((e) => e.kind === "thinking" && e.content.includes("Analyzing sample 1"))).toBe(true);
    expect(transcript.entries.some((e) => e.kind === "text" && e.content.includes("Starting implementation now."))).toBe(true);

    // Enqueue a long slow typing action (~20s at 20 events/s) and immediately finish contest
    const keysBefore = rfb.captured.filter((e) => e.type === "key").length;
    const typeRes = await mcpPost(mcpUrl, token, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "type", arguments: { text: "a".repeat(200) } },
    });
    expect(typeRes.status).toBe(200);
    expect(typeRes.json.result.content[0].text).toContain("queued type 200 chars");

    // Hard cutoff immediately blasts cancel_input and revokes remote token
    await proctor.finish("time_up");
    const keysAfterCutoff = rfb.captured.filter((e) => e.type === "key").length - keysBefore;
    // Wait briefly to verify no queued keys leak after finish()
    await new Promise((r) => setTimeout(r, 150));
    const keysAfterWait = rfb.captured.filter((e) => e.type === "key").length - keysBefore;
    expect(keysAfterCutoff).toBeLessThan(80);
    expect(keysAfterWait).toBe(keysAfterCutoff);

    // Token is revoked after cutoff
    const postFinishCall = await mcpPost(mcpUrl, token, {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "look", arguments: {} },
    });
    expect(postFinishCall.status).toBe(401);
  } finally {
    server.close();
    await proctor.dispose();
    rfb.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("clientLock: tinadec-core rejects non-official MCP clients, forged signatures, missing sessions, and replayed nonces", async () => {
  const rfb = await startMockRfbServer({ width: 320, height: 240, password: "pw" });
  const proctor = new ContestProctor({
    durationSeconds: 300,
    shutdownGraceMs: 1500,
    seats: [
      {
        contestantId: "TDC-001",
        rfb: { host: "127.0.0.1", port: rfb.port, password: "pw" },
        driver: {
          kind: "remote",
          clientLock: "tinadec-core",
          label: "tinadec-core/single-agent",
        },
        metricsIntervalMs: 500,
      },
    ],
  });
  const server = startProctorServer(proctor, { port: 0 });

  try {
    const seat = proctor.getStatus().seats[0];
    expect(seat.remote?.clientLock).toBe("tinadec-core");
    expect(seat.remote?.allowedClientName).toBe(TINADEC_HARNESS_CLIENT_NAME);
    expect(seat.remote?.harnessSecret?.length).toBeGreaterThanOrEqual(32);

    const token = seat.remote!.token;
    const secret = seat.remote!.harnessSecret!;
    const mcpUrl = `${server.url}${seat.remote!.mcpPath}`;

    await proctor.prepare();
    await proctor.start();

    // 1. Generic client rejected on initialize
    const genericInit = await mcpPost(mcpUrl, token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "claude-code", version: "1.0" },
      },
    });
    expect(genericInit.status).toBe(403);
    expect(genericInit.json.error.code).toBe(-32003);

    // 2. Spoofed client name without attestation rejected
    const spoofNoSig = await mcpPost(mcpUrl, token, {
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: TINADEC_HARNESS_CLIENT_NAME, version: "0.1.0" },
      },
    });
    expect(spoofNoSig.status).toBe(403);

    // 3. Direct tools/list & /trace without verified Mcp-Session-Id rejected
    const bypassList = await mcpPost(mcpUrl, token, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/list",
    });
    expect(bypassList.status).toBe(403);

    const bypassTrace = await mcpPost(`${mcpUrl}/trace`, token, { text: "sneaky" });
    expect(bypassTrace.status).toBe(403);

    // 4. Valid challenge-response succeeds, replaying same nonce fails
    const chRes = await mcpPost(`${mcpUrl}/challenge`, token, {});
    expect(chRes.status).toBe(200);
    const nonce = chRes.json.nonce as string;
    const ts = Date.now();
    const sig = createHmac("sha256", secret)
      .update(`TDC-001\n${TINADEC_HARNESS_CLIENT_NAME}\n${nonce}\n${ts}\n2025-03-26`, "utf8")
      .digest("hex");

    const validInit = await fetch(mcpUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: TINADEC_HARNESS_CLIENT_NAME, version: "0.1.0" },
          _meta: { oiaicAttestation: { nonce, timestamp: ts, signature: sig } },
        },
      }),
    });
    expect(validInit.status).toBe(200);
    const sessionId = validInit.headers.get("mcp-session-id");
    expect(sessionId).toBeTruthy();

    // Replay same nonce -> rejected
    const replayInit = await mcpPost(mcpUrl, token, {
      jsonrpc: "2.0",
      id: 5,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: TINADEC_HARNESS_CLIENT_NAME, version: "0.1.0" },
        _meta: { oiaicAttestation: { nonce, timestamp: ts, signature: sig } },
      },
    });
    expect(replayInit.status).toBe(403);

    // Authenticated session can list tools
    const okList = await fetch(mcpUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        "mcp-session-id": sessionId!,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 6, method: "tools/list" }),
    });
    expect(okList.status).toBe(200);
    const listJson = (await okList.json()) as any;
    expect(listJson.result.tools).toHaveLength(12);

    // 5. Real compiled .NET 11 harness binary live handshake (when built)
    const dllPath = join(
      process.cwd(),
      "harnesses",
      "tinadec-core",
      "bin",
      "Release",
      "net11.0",
      "oiaic-tinadec-core-harness.dll",
    );
    if (existsSync(dllPath)) {
      const proc = Bun.spawn(
        [
          "dotnet",
          dllPath,
          "--mcp-url",
          mcpUrl,
          "--seat-token",
          token,
          "--harness-secret",
          secret,
          "--handshake-only",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
      expect(stdout).toContain("HANDSHAKE_OK seat=TDC-001");
      expect(stdout).toContain("tools=12");
    }
  } finally {
    server.close();
    await proctor.dispose();
    rfb.close();
  }
});
