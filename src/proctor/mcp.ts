/**
 * Stateless MCP (Model Context Protocol) Streamable HTTP handler for remote
 * OIAIC contestant seats (`/mcp/seats/:id`).
 *
 * Implements JSON-RPC 2.0 over HTTP POST with zero external dependencies:
 *   - `initialize`
 *   - `notifications/initialized` (202 Accepted)
 *   - `ping`
 *   - `tools/list`
 *   - `tools/call`
 *
 * Plus optional side-channels:
 *   - `POST /mcp/seats/:id/challenge` : issue single-use nonce for HMAC client attestation
 *   - `POST /mcp/seats/:id/trace`     : stream `{ thinking?, text? }` to dashboard & OBS
 *
 * Every request requires the seat's scoped bearer token (`Authorization: Bearer <token>`
 * or `x-oiaic-seat-token`). When `clientLock: "tinadec-core"` is enabled, only the
 * official `oiaic-tinadec-core-harness` client that completes challenge-response
 * HMAC attestation during `initialize` may call `tools/list`, `tools/call`, or `/trace`.
 */
import type { ContestProctor } from "./proctor.js";

export const MCP_PROTOCOL_VERSION = "2025-03-26";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers":
    "content-type, authorization, x-oiaic-seat-token, mcp-protocol-version, mcp-session-id",
  "access-control-expose-headers": "mcp-session-id",
  "cache-control": "no-store",
};

function jsonRpcResponse(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS_HEADERS,
      ...(extraHeaders ?? {}),
      "content-type": "application/json; charset=utf-8",
    },
  });
}

function jsonRpcError(
  id: string | number | null | undefined,
  code: number,
  message: string,
  status = 200,
): Response {
  return jsonRpcResponse(
    {
      jsonrpc: "2.0",
      id: id ?? null,
      error: { code, message },
    },
    status,
  );
}

function extractSeatToken(req: Request): string | null {
  const auth = req.headers.get("authorization");
  if (auth) {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (m) return m[1].trim();
  }
  const alt = req.headers.get("x-oiaic-seat-token");
  return alt?.trim() || null;
}

export async function handleMcpSeatRequest(
  req: Request,
  proctor: ContestProctor,
  contestantId: string,
  subPath: "rpc" | "trace" | "challenge",
): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (req.method !== "POST") {
    return new Response(
      JSON.stringify({ error: "method not allowed; use HTTP POST" }),
      {
        status: 405,
        headers: {
          ...CORS_HEADERS,
          allow: "POST, OPTIONS",
          "content-type": "application/json; charset=utf-8",
        },
      },
    );
  }

  const token = extractSeatToken(req);
  if (!token || !proctor.verifyRemoteToken(contestantId, token)) {
    return jsonRpcError(null, -32001, "unauthorized: invalid or revoked seat token", 401);
  }

  if (subPath === "challenge") {
    try {
      const challenge = proctor.issueMcpChallenge(contestantId);
      return jsonRpcResponse(challenge);
    } catch (err) {
      return jsonRpcError(
        null,
        -32002,
        err instanceof Error ? err.message : String(err),
        409,
      );
    }
  }

  const sessionId = req.headers.get("mcp-session-id")?.trim() || null;

  if (subPath === "trace") {
    if (!proctor.verifyMcpSession(contestantId, sessionId)) {
      return jsonRpcError(
        null,
        -32003,
        "forbidden: verified client session required (complete attested initialize handshake)",
        403,
      );
    }
    let body: { thinking?: unknown; text?: unknown };
    try {
      body = (await req.json()) as { thinking?: unknown; text?: unknown };
    } catch {
      return jsonRpcError(null, -32700, "invalid JSON payload", 400);
    }
    try {
      proctor.pushSeatTrace(contestantId, {
        ...(typeof body.thinking === "string" ? { thinking: body.thinking } : {}),
        ...(typeof body.text === "string" ? { text: body.text } : {}),
      });
      return jsonRpcResponse({ ok: true });
    } catch (err) {
      return jsonRpcError(
        null,
        -32002,
        err instanceof Error ? err.message : String(err),
        409,
      );
    }
  }

  let msg: JsonRpcRequest;
  try {
    msg = (await req.json()) as JsonRpcRequest;
  } catch {
    return jsonRpcError(null, -32700, "Parse error", 400);
  }

  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return jsonRpcError(msg?.id, -32600, "Invalid Request", 400);
  }

  const isNotification = msg.id === undefined;

  switch (msg.method) {
    case "initialize": {
      const requestedVersion =
        typeof msg.params?.protocolVersion === "string"
          ? msg.params.protocolVersion
          : MCP_PROTOCOL_VERSION;
      const protocolVersion = requestedVersion || MCP_PROTOCOL_VERSION;
      const clientInfo = msg.params?.clientInfo as Record<string, unknown> | undefined;
      const clientName = typeof clientInfo?.name === "string" ? clientInfo.name : undefined;
      const meta = msg.params?._meta as Record<string, unknown> | undefined;
      const attestation = meta?.oiaicAttestation as
        | { nonce?: unknown; timestamp?: unknown; signature?: unknown }
        | undefined;

      const check = proctor.verifyMcpInitialize(
        contestantId,
        clientName,
        protocolVersion,
        attestation,
      );
      if (!check.ok) {
        return jsonRpcError(msg.id, -32003, check.error, 403);
      }

      return jsonRpcResponse(
        {
          jsonrpc: "2.0",
          id: msg.id ?? null,
          result: {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
            },
            serverInfo: {
              name: "oiaic-seat-gateway",
              version: "0.1.0",
            },
            instructions:
              `OIAIC contest seat ${contestantId}. All tool calls execute against the authoritative VM, rate-limited HID queue, and contest clock.`,
          },
        },
        200,
        { "mcp-session-id": check.sessionId },
      );
    }

    case "notifications/initialized":
    case "notifications/cancelled":
      return new Response(null, { status: 202, headers: CORS_HEADERS });

    case "ping":
      if (isNotification) {
        return new Response(null, { status: 202, headers: CORS_HEADERS });
      }
      return jsonRpcResponse({ jsonrpc: "2.0", id: msg.id, result: {} });

    case "tools/list": {
      if (!proctor.verifyMcpSession(contestantId, sessionId)) {
        return jsonRpcError(
          msg.id,
          -32003,
          "forbidden: verified client session required (complete attested initialize handshake)",
          403,
        );
      }
      try {
        const tools = await proctor.listSeatTools(contestantId);
        return jsonRpcResponse({
          jsonrpc: "2.0",
          id: msg.id ?? null,
          result: { tools },
        });
      } catch (err) {
        return jsonRpcError(
          msg.id,
          -32002,
          err instanceof Error ? err.message : String(err),
          409,
        );
      }
    }

    case "tools/call": {
      if (!proctor.verifyMcpSession(contestantId, sessionId)) {
        return jsonRpcError(
          msg.id,
          -32003,
          "forbidden: verified client session required (complete attested initialize handshake)",
          403,
        );
      }
      const name = typeof msg.params?.name === "string" ? msg.params.name : "";
      const rawArgs = msg.params?.arguments;
      if (!name) {
        return jsonRpcError(msg.id, -32602, "tools/call requires params.name", 400);
      }
      if (rawArgs !== undefined && (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs))) {
        return jsonRpcError(msg.id, -32602, "tools/call params.arguments must be an object", 400);
      }
      try {
        const result = await proctor.callSeatTool(
          contestantId,
          name,
          (rawArgs as Record<string, unknown> | undefined) ?? {},
        );
        return jsonRpcResponse({
          jsonrpc: "2.0",
          id: msg.id ?? null,
          result,
        });
      } catch (err) {
        return jsonRpcError(
          msg.id,
          -32002,
          err instanceof Error ? err.message : String(err),
          409,
        );
      }
    }

    default:
      if (isNotification) {
        return new Response(null, { status: 202, headers: CORS_HEADERS });
      }
      return jsonRpcError(msg.id, -32601, `Method not found: ${msg.method}`, 404);
  }
}
