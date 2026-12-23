/**
 * Magpie (`yetone/magpie`) backend adapter for oiaic.
 *
 * Delegates API keys, subscription pooling, rate-limit failover, and model
 * routing to a local Magpie gateway (default `http://127.0.0.1:3425`), and
 * pulls live model metadata directly from Magpie's `/v1/models` catalog
 * (`context_window`, `max_output_tokens`, `modalities`, `reasoning`,
 * `reasoning_levels`, `tool_call`, `pricing`, routing groups, etc.).
 *
 * Precedence for model fields:
 *   explicit seat override > live Magpie `/v1/models` metadata > pi-ai catalog fallback > safe defaults
 *
 * Protocol routing preserves native provider features:
 *   - Claude models   -> `anthropic-messages`   at `<origin>`
 *   - Gemini models   -> `google-generative-ai` at `<origin>/v1beta`
 *   - OpenAI models   -> `openai-responses`     at `<origin>/v1`
 *   - Other / groups  -> `openai-completions`   at `<origin>/v1` (or explicit `api` override)
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { streamSimple as streamAnthropic } from "@earendil-works/pi-ai/api/anthropic-messages";
import { streamSimple as streamOpenaiResponses } from "@earendil-works/pi-ai/api/openai-responses";
import { streamSimple as streamOpenaiCompletions } from "@earendil-works/pi-ai/api/openai-completions";
import { streamSimple as streamGoogle } from "@earendil-works/pi-ai/api/google-generative-ai";

export type MagpieWireApi =
  | "anthropic-messages"
  | "openai-responses"
  | "openai-completions"
  | "google-generative-ai";

export interface MagpieModelMeta {
  id: string;
  displayName?: string;
  label?: string;
  ownedBy?: string;
  contextWindow?: number;
  maxTokens?: number;
  inputModalities?: ("text" | "image")[];
  rawInputModalities?: string[];
  reasoning?: boolean;
  reasoningLevels?: string[];
  toolCall?: boolean;
  /** Billed cost in USD per 1M tokens (converted from Magpie's USD/token pricing strings). */
  cost?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  };
}

export interface MagpieDriverOptions {
  /** Model ID exposed by Magpie (e.g. "claude-opus-4-6", "auto/gemini-4-carbon", "group/never-stuck"). */
  model: string;
  /** Gateway origin, e.g. "http://127.0.0.1:3425". Auto-detected if omitted. */
  baseUrl?: string;
  /** Optional bearer/API key if the local Magpie instance requires auth. */
  apiKey?: string;
  /** Override inferred wire protocol. */
  api?: MagpieWireApi;
  /** Pre-fetched Magpie model metadata (avoids an extra `/v1/models` request). */
  meta?: MagpieModelMeta;
  /** Override contextWindow (tokens). */
  contextWindow?: number;
  /** Override maxTokens (output). */
  maxTokens?: number;
  /** Override reasoning capability flag. */
  reasoning?: boolean;
}

export interface MagpieHealth {
  origin: string;
  name?: string;
  version?: string;
  /** Sorted list of model IDs. */
  models: string[];
  /** Full parsed metadata entries from `/v1/models`. */
  entries: MagpieModelMeta[];
  /** Fast lookup map by model ID. */
  catalog: Map<string, MagpieModelMeta>;
}

export const DEFAULT_MAGPIE_ORIGIN = "http://127.0.0.1:3425";

let staticCatalogIndex: Map<string, Model<any>> | null = null;

function getStaticCatalogIndex(): Map<string, Model<any>> {
  if (staticCatalogIndex) return staticCatalogIndex;
  const map = new Map<string, Model<any>>();
  for (const provider of [anthropicProvider(), openaiProvider(), googleProvider()]) {
    for (const m of provider.getModels()) {
      if (!map.has(m.id)) map.set(m.id, m);
    }
  }
  staticCatalogIndex = map;
  return map;
}

function normalizeOrigin(url: string): string {
  return url
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/(v1|v1beta)$/, "");
}

/**
 * Resolve the Magpie gateway origin:
 *   1. explicit `baseUrl`
 *   2. `MAGPIE_URL` environment variable
 *   3. local Magpie settings.json (`host` / `port` only — never reads secrets)
 *   4. default `http://127.0.0.1:3425`
 */
export function resolveMagpieOrigin(explicitBaseUrl?: string): string {
  if (explicitBaseUrl?.trim()) return normalizeOrigin(explicitBaseUrl);
  if (process.env.MAGPIE_URL?.trim()) return normalizeOrigin(process.env.MAGPIE_URL);

  const candidates = [
    process.env.XDG_CONFIG_HOME
      ? join(process.env.XDG_CONFIG_HOME, "magpie", "settings.json")
      : undefined,
    join(homedir(), ".config", "magpie", "settings.json"),
    process.env.APPDATA ? join(process.env.APPDATA, "magpie", "settings.json") : undefined,
  ].filter((p): p is string => Boolean(p));

  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as {
        host?: unknown;
        port?: unknown;
      };
      const port = typeof raw.port === "number" && raw.port > 0 ? raw.port : undefined;
      if (port !== undefined) {
        const host =
          typeof raw.host === "string" && raw.host.trim() && raw.host !== "0.0.0.0"
            ? raw.host.trim()
            : "127.0.0.1";
        return `http://${host}:${port}`;
      }
    } catch {
      // Ignore unreadable or non-JSON settings; fall back cleanly.
    }
  }

  return DEFAULT_MAGPIE_ORIGIN;
}

function positiveNum(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
}

function parsePerMillionCost(v: unknown): number {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  if (!Number.isFinite(n) || n < 0) return 0;
  // Magpie reports OpenRouter-style USD/token (e.g. "0.000004" = $4 / 1M tokens).
  return Number((n * 1_000_000).toPrecision(10));
}

/** Parse one raw `/v1/models` item from Magpie into typed `MagpieModelMeta`. */
export function parseMagpieModelEntry(raw: Record<string, unknown>): MagpieModelMeta | null {
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id) return null;

  const contextWindow =
    positiveNum(raw.context_window) ??
    positiveNum(raw.context_length) ??
    positiveNum(raw.max_context_window) ??
    positiveNum(raw.max_input_tokens);

  const maxTokens =
    positiveNum(raw.max_output_tokens) ??
    positiveNum(raw.max_tokens) ??
    positiveNum(raw.max_completion_tokens);

  let rawInputModalities: string[] | undefined;
  let inputModalities: ("text" | "image")[] | undefined;
  const modalities = raw.modalities as { input?: unknown } | undefined;
  if (modalities && Array.isArray(modalities.input)) {
    rawInputModalities = modalities.input.filter((x): x is string => typeof x === "string");
    const mapped = rawInputModalities.filter(
      (m): m is "text" | "image" => m === "text" || m === "image",
    );
    if (mapped.length > 0) inputModalities = mapped;
  }

  const supportedParams = Array.isArray(raw.supported_parameters)
    ? raw.supported_parameters.filter((x): x is string => typeof x === "string")
    : undefined;

  let reasoningLevels: string[] | undefined;
  if (Array.isArray(raw.reasoning_levels)) {
    reasoningLevels = raw.reasoning_levels.filter((x): x is string => typeof x === "string");
  } else if (Array.isArray(raw.supported_reasoning_levels)) {
    reasoningLevels = raw.supported_reasoning_levels
      .map((item) =>
        item && typeof item === "object" && "effort" in item
          ? (item as { effort?: unknown }).effort
          : undefined,
      )
      .filter((x): x is string => typeof x === "string");
  }

  const reasoning =
    typeof raw.reasoning === "boolean"
      ? raw.reasoning
      : supportedParams?.includes("reasoning") || (reasoningLevels && reasoningLevels.length > 0)
        ? true
        : undefined;

  const toolCall =
    typeof raw.tool_call === "boolean"
      ? raw.tool_call
      : supportedParams?.includes("tools")
        ? true
        : undefined;

  let cost: MagpieModelMeta["cost"];
  const pricing = raw.pricing as Record<string, unknown> | undefined;
  if (pricing && typeof pricing === "object") {
    cost = {
      input: parsePerMillionCost(pricing.prompt ?? pricing.input),
      output: parsePerMillionCost(pricing.completion ?? pricing.output),
      cacheRead: parsePerMillionCost(pricing.input_cache_read ?? pricing.cache_read),
      cacheWrite: parsePerMillionCost(pricing.input_cache_write ?? pricing.cache_write),
    };
  }

  return {
    id,
    ...(typeof raw.display_name === "string" && raw.display_name ? { displayName: raw.display_name } : {}),
    ...(typeof raw.magpie_label === "string" && raw.magpie_label ? { label: raw.magpie_label } : {}),
    ...(typeof raw.owned_by === "string" && raw.owned_by ? { ownedBy: raw.owned_by } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(inputModalities ? { inputModalities } : {}),
    ...(rawInputModalities ? { rawInputModalities } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(reasoningLevels && reasoningLevels.length > 0 ? { reasoningLevels } : {}),
    ...(toolCall !== undefined ? { toolCall } : {}),
    ...(cost ? { cost } : {}),
  };
}

/** Fallback lookup against pi-ai's static model catalog (used only when live Magpie metadata is absent). */
export function lookupCatalogModel(modelId: string): Model<any> | undefined {
  const index = getStaticCatalogIndex();
  const exact = index.get(modelId);
  if (exact) return exact;
  const slash = modelId.indexOf("/");
  if (slash >= 0) {
    return index.get(modelId.slice(slash + 1));
  }
  return undefined;
}

/** Pick the native wire protocol for a model routed through Magpie. */
export function inferMagpieWireApi(modelId: string, meta?: MagpieModelMeta): MagpieWireApi {
  const staticEntry = lookupCatalogModel(modelId);
  if (
    staticEntry &&
    (staticEntry.api === "anthropic-messages" ||
      staticEntry.api === "openai-responses" ||
      staticEntry.api === "openai-completions" ||
      staticEntry.api === "google-generative-ai")
  ) {
    return staticEntry.api;
  }

  const lower = modelId.toLowerCase();
  const bare = lower.includes("/") ? lower.slice(lower.indexOf("/") + 1) : lower;
  const owner = meta?.ownedBy?.toLowerCase() ?? "";

  if (bare.startsWith("claude") || owner === "anthropic") return "anthropic-messages";
  if (bare.startsWith("gemini") || owner === "google") return "google-generative-ai";
  if (
    bare.startsWith("gpt-") ||
    bare.startsWith("o1") ||
    bare.startsWith("o3") ||
    bare.startsWith("o4") ||
    bare.includes("codex") ||
    owner === "openai"
  ) {
    return "openai-responses";
  }
  return "openai-completions";
}

export function magpieEndpointBaseUrl(origin: string, api: MagpieWireApi): string {
  const clean = normalizeOrigin(origin);
  switch (api) {
    case "anthropic-messages":
      return clean;
    case "google-generative-ai":
      return `${clean}/v1beta`;
    case "openai-responses":
    case "openai-completions":
      return `${clean}/v1`;
  }
}

function providerNameForApi(api: MagpieWireApi): string {
  switch (api) {
    case "anthropic-messages":
      return "anthropic";
    case "google-generative-ai":
      return "google";
    case "openai-responses":
    case "openai-completions":
      return "openai";
  }
}

/**
 * Synchronously construct a pi-agent-core `{ model, streamFn }` pair backed by
 * Magpie using any supplied `meta` (from `probeMagpie()`), falling back to
 * pi-ai's static catalog and safe defaults.
 */
export function buildMagpieDriver(options: MagpieDriverOptions): {
  model: Model<MagpieWireApi>;
  streamFn: StreamFn;
  meta?: MagpieModelMeta;
} {
  const origin = resolveMagpieOrigin(options.baseUrl);
  const live = options.meta;
  const fallback = lookupCatalogModel(options.model);
  const api = options.api ?? inferMagpieWireApi(options.model, live);
  const baseUrl = magpieEndpointBaseUrl(origin, api);
  const apiKey = options.apiKey ?? process.env.MAGPIE_API_KEY ?? "magpie-local";

  const model: Model<MagpieWireApi> = {
    id: options.model,
    name: live?.displayName ?? fallback?.name ?? options.model,
    api,
    provider: fallback?.provider ?? providerNameForApi(api),
    baseUrl,
    reasoning: options.reasoning ?? live?.reasoning ?? fallback?.reasoning ?? true,
    input: live?.inputModalities ?? fallback?.input ?? ["text", "image"],
    cost: live?.cost ?? fallback?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: options.contextWindow ?? live?.contextWindow ?? fallback?.contextWindow ?? 200_000,
    maxTokens: options.maxTokens ?? live?.maxTokens ?? fallback?.maxTokens ?? 32_768,
  };

  const streamFn: StreamFn = (m, context, streamOptions) => {
    const merged: SimpleStreamOptions = {
      ...(streamOptions as SimpleStreamOptions | undefined),
      apiKey: (streamOptions as SimpleStreamOptions | undefined)?.apiKey ?? apiKey,
    };
    switch (m.api) {
      case "anthropic-messages":
        return streamAnthropic(m as Model<"anthropic-messages">, context, merged);
      case "openai-responses":
        return streamOpenaiResponses(m as Model<"openai-responses">, context, merged);
      case "openai-completions":
        return streamOpenaiCompletions(m as Model<"openai-completions">, context, merged);
      case "google-generative-ai":
        return streamGoogle(m as Model<"google-generative-ai">, context, merged);
      default:
        throw new Error(`unsupported Magpie wire API: ${String(m.api)}`);
    }
  };

  return { model, streamFn, meta: live };
}

/**
 * Resolve live metadata from Magpie's `/v1/models` endpoint and construct the
 * driver. Falls back cleanly to `buildMagpieDriver` if `/v1/models` is
 * temporarily unreachable.
 */
export async function resolveMagpieDriver(
  options: MagpieDriverOptions & { timeoutMs?: number },
): Promise<{
  model: Model<MagpieWireApi>;
  streamFn: StreamFn;
  meta?: MagpieModelMeta;
}> {
  if (options.meta) {
    return buildMagpieDriver(options);
  }
  let meta: MagpieModelMeta | undefined;
  try {
    const health = await probeMagpie({
      baseUrl: options.baseUrl,
      apiKey: options.apiKey,
      timeoutMs: options.timeoutMs ?? 5000,
    });
    meta = health.catalog.get(options.model);
  } catch {
    // Offline or gateway without /v1/models: fall back to static/explicit config.
  }
  return buildMagpieDriver({ ...options, meta });
}

/** Probe a running Magpie gateway for health info and its live model metadata catalog. */
export async function probeMagpie(
  options: { baseUrl?: string; apiKey?: string; timeoutMs?: number } = {},
): Promise<MagpieHealth> {
  const origin = resolveMagpieOrigin(options.baseUrl);
  const apiKey = options.apiKey ?? process.env.MAGPIE_API_KEY;
  const headers: Record<string, string> = {};
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;

  const signal = AbortSignal.timeout(options.timeoutMs ?? 5000);

  let name: string | undefined;
  let version: string | undefined;
  try {
    const helloRes = await fetch(`${origin}/api/hello`, { headers, signal });
    if (helloRes.ok) {
      const hello = (await helloRes.json()) as { name?: string; version?: string };
      name = hello.name;
      version = hello.version;
    }
  } catch {
    // /api/hello is optional; /v1/models is the hard liveness check.
  }

  const modelsRes = await fetch(`${origin}/v1/models`, { headers, signal });
  if (!modelsRes.ok) {
    throw new Error(`Magpie at ${origin}/v1/models returned HTTP ${modelsRes.status}`);
  }
  const body = (await modelsRes.json()) as { data?: Record<string, unknown>[] };
  const entries: MagpieModelMeta[] = [];
  const catalog = new Map<string, MagpieModelMeta>();
  for (const item of body.data ?? []) {
    if (!item || typeof item !== "object") continue;
    const parsed = parseMagpieModelEntry(item);
    if (!parsed) continue;
    entries.push(parsed);
    catalog.set(parsed.id, parsed);
  }
  entries.sort((a, b) => a.id.localeCompare(b.id));
  const models = entries.map((e) => e.id);

  return { origin, name, version, models, entries, catalog };
}
