/**
 * Tests for Magpie (`yetone/magpie`) backend adapter & minimal contest config.
 *
 * Spins up a real local mock Magpie HTTP gateway supporting `/api/hello`,
 * `/v1/models`, and streaming `/v1/chat/completions` to verify protocol
 * routing, baseUrl construction, catalog contextWindow enrichment, live SSE
 * streaming through `buildMagpieDriver`, and config parsing.
 */
import { test, expect, beforeAll, afterAll } from "bun:test";
import { normalizeContext } from "@earendil-works/pi-ai";
import {
  buildMagpieDriver,
  inferMagpieWireApi,
  magpieEndpointBaseUrl,
  parseContestConfig,
  probeMagpie,
  resolveMagpieDriver,
} from "../src/proctor/index";

let mockMagpie: ReturnType<typeof Bun.serve>;
let origin: string;
let lastAuthHeader: string | null = null;
let lastPath: string | null = null;

beforeAll(() => {
  mockMagpie = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      lastPath = url.pathname;
      lastAuthHeader = req.headers.get("authorization");

      if (url.pathname === "/api/hello") {
        return Response.json({ name: "magpie", version: "0.9.0-test" });
      }
      if (url.pathname === "/v1/models") {
        return Response.json({
          object: "list",
          data: [
            {
              id: "claude-opus-4-6",
              display_name: "Claude Opus 4.6",
              context_window: 1000000,
              max_output_tokens: 128000,
              modalities: { input: ["text", "image", "pdf"], output: ["text"] },
              owned_by: "anthropic",
              reasoning: true,
              reasoning_levels: ["low", "medium", "high", "max"],
              tool_call: true,
              pricing: {
                prompt: "0.000005",
                completion: "0.000025",
                input_cache_read: "0.0000005",
              },
            },
            {
              id: "auto/gemini-4-carbon",
              display_name: "Gemini 4 Carbon",
              magpie_label: "Gemini 4 Carbon · routing group",
              context_window: 1048576,
              max_output_tokens: 1000000,
              modalities: { input: ["text", "image", "audio", "video", "pdf"], output: ["text"] },
              owned_by: "xigong",
              reasoning: true,
              reasoning_levels: ["low", "medium", "high"],
              tool_call: true,
              pricing: {
                prompt: "0.000004",
                completion: "0.00002",
                input_cache_read: "0.0000002",
              },
            },
            { id: "gpt-5.4", context_window: 400000, max_output_tokens: 128000 },
            {
              id: "glm-5",
              display_name: "GLM 5",
              context_window: 256000,
              max_output_tokens: 65536,
              modalities: { input: ["text", "image"], output: ["text"] },
              reasoning: true,
              tool_call: true,
              pricing: { prompt: "0.000001", completion: "0.000003" },
            },
          ],
        });
      }
      if (url.pathname === "/v1/chat/completions") {
        const sse = [
          `data: ${JSON.stringify({
            id: "chatcmpl-test",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: "glm-5",
            choices: [{ index: 0, delta: { role: "assistant", content: "Hello from " }, finish_reason: null }],
          })}\n\n`,
          `data: ${JSON.stringify({
            id: "chatcmpl-test",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: "glm-5",
            choices: [{ index: 0, delta: { content: "Magpie!" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
          })}\n\n`,
          "data: [DONE]\n\n",
        ].join("");
        return new Response(sse, {
          headers: { "content-type": "text/event-stream; charset=utf-8" },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  origin = `http://127.0.0.1:${mockMagpie.port}`;
});

afterAll(() => {
  mockMagpie.stop(true);
});

test("probeMagpie discovers gateway version and full live model metadata", async () => {
  const health = await probeMagpie({ baseUrl: origin });
  expect(health.origin).toBe(origin);
  expect(health.name).toBe("magpie");
  expect(health.version).toBe("0.9.0-test");
  expect(health.models).toEqual([
    "auto/gemini-4-carbon",
    "claude-opus-4-6",
    "glm-5",
    "gpt-5.4",
  ]);

  const geminiGroup = health.catalog.get("auto/gemini-4-carbon")!;
  expect(geminiGroup.displayName).toBe("Gemini 4 Carbon");
  expect(geminiGroup.contextWindow).toBe(1_048_576);
  expect(geminiGroup.maxTokens).toBe(1_000_000);
  expect(geminiGroup.inputModalities).toEqual(["text", "image"]);
  expect(geminiGroup.reasoning).toBe(true);
  expect(geminiGroup.reasoningLevels).toEqual(["low", "medium", "high"]);
  expect(geminiGroup.toolCall).toBe(true);
  expect(geminiGroup.cost).toEqual({
    input: 4,
    output: 20,
    cacheRead: 0.2,
    cacheWrite: 0,
  });
});

test("resolveMagpieDriver pulls live Magpie metadata (including routing groups) over static defaults", async () => {
  const { model } = await resolveMagpieDriver({
    model: "auto/gemini-4-carbon",
    baseUrl: origin,
  });
  expect(model.name).toBe("Gemini 4 Carbon");
  expect(model.api).toBe("google-generative-ai");
  expect(model.baseUrl).toBe(`${origin}/v1beta`);
  expect(model.contextWindow).toBe(1_048_576);
  expect(model.maxTokens).toBe(1_000_000);
  expect(model.input).toEqual(["text", "image"]);
  expect(model.cost).toEqual({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 });

  const { model: glm } = await resolveMagpieDriver({
    model: "glm-5",
    baseUrl: origin,
  });
  expect(glm.contextWindow).toBe(256_000);
  expect(glm.maxTokens).toBe(65_536);
  expect(glm.cost).toEqual({ input: 1, output: 3, cacheRead: 0, cacheWrite: 0 });
});

test("inferMagpieWireApi and baseUrl preserve native provider protocols", () => {
  expect(inferMagpieWireApi("claude-opus-4-6")).toBe("anthropic-messages");
  expect(magpieEndpointBaseUrl(origin, "anthropic-messages")).toBe(origin);

  expect(inferMagpieWireApi("gemini-2.5-pro")).toBe("google-generative-ai");
  expect(magpieEndpointBaseUrl(origin, "google-generative-ai")).toBe(`${origin}/v1beta`);

  expect(inferMagpieWireApi("gpt-5.4")).toBe("openai-responses");
  expect(magpieEndpointBaseUrl(origin, "openai-responses")).toBe(`${origin}/v1`);

  expect(inferMagpieWireApi("glm-5")).toBe("openai-completions");
  expect(magpieEndpointBaseUrl(origin, "openai-completions")).toBe(`${origin}/v1`);
});

test("buildMagpieDriver streams live responses through local Magpie gateway", async () => {
  const { model, streamFn } = buildMagpieDriver({
    model: "glm-5",
    baseUrl: origin,
    apiKey: "test-magpie-token",
  });

  expect(model.api).toBe("openai-completions");
  expect(model.baseUrl).toBe(`${origin}/v1`);
  expect(model.contextWindow).toBe(200_000);

  const stream = await streamFn(
    model,
    normalizeContext({
      messages: [{ role: "user", content: "Say hi", timestamp: Date.now() }],
    }),
  );
  const final = await stream.result();
  const text = final.content
    .filter((b) => b.type === "text")
    .map((b) => (b.type === "text" ? b.text : ""))
    .join("");

  expect(text).toBe("Hello from Magpie!");
  expect(lastPath).toBe("/v1/chat/completions");
  expect(lastAuthHeader).toBe("Bearer test-magpie-token");
});

test("parseContestConfig builds Magpie-backed ProctorConfig without provider boilerplate", () => {
  const loaded = parseContestConfig({
    durationMinutes: 180,
    reminderMinutes: [30, 5],
    magpie: { baseUrl: `${origin}/v1` },
    proctor: { port: 9610, maxWorkerRssMb: 768 },
    seats: [
      {
        contestantId: "TST-00001",
        model: "claude-opus-4-6",
        rfb: { password: "pw1" },
        submissionDir: "D:/oiaic/TST-00001",
      },
      {
        contestantId: "TST-00002",
        model: "gemini-2.5-pro",
        rfb: { port: 5901, password: "pw2" },
      },
    ],
  });

  expect(loaded.magpieOrigin).toBe(origin);
  expect(loaded.serverOptions).toEqual({ host: "127.0.0.1", port: 9610 });
  expect(loaded.proctorConfig.durationSeconds).toBe(180 * 60);
  expect(loaded.proctorConfig.reminderSeconds).toEqual([1800, 300]);
  expect(loaded.proctorConfig.maxWorkerRssMb).toBe(768);
  expect(loaded.proctorConfig.seats).toHaveLength(2);
  expect(loaded.proctorConfig.seats[0].driver).toEqual({
    kind: "magpie",
    model: "claude-opus-4-6",
    baseUrl: origin,
  });
  expect(loaded.proctorConfig.seats[1].rfb).toEqual({
    host: "127.0.0.1",
    port: 5901,
    password: "pw2",
  });
});
