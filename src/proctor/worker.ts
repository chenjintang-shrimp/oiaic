/**
 * Isolated contestant seat worker subprocess.
 *
 * Spawned by `ContestProctor` (one OS process per contestant seat) so each
 * contestant's VNC framebuffer, SnapCompact rasterizer, LLM stream, and V8/JSC
 * heap are completely isolated.
 *
 * Protocol:
 * - Reads MasterCommand NDJSON lines from stdin.
 * - Writes WorkerMessage NDJSON lines to stdout.
 * - Redirects console.log/info to stderr so nothing can corrupt stdout framing.
 */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  createModels,
  type Context,
  type Model,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { resolveMagpieDriver } from "./magpie.js";
import type { DisplayHidClient } from "../display-hid.js";
import { RfbClient } from "../rfb.js";
import { HypervWmiClient } from "../hypervisor/hyperv-wmi-client.js";
import { InputShaper } from "../input.js";
import { HarnessBus } from "../events.js";
import { recordJsonl } from "../spectate.js";
import { createContestAgent, type ContestAgent } from "../contest/runtime.js";
import {
  createRemoteContestSession,
  type RemoteContestSession,
} from "../contest/remote-session.js";
import { estimateContextTokens } from "../contest/compaction.js";
import { formatAsyncEvents } from "../contest/async-events.js";
import { renderPrompt } from "../contest/prompt.js";
import {
  encodeNdjson,
  readNdjsonStream,
  sanitizeEventForIpc,
  type MasterCommand,
  type SeatMetrics,
  type WorkerDriverConfig,
  type WorkerInitConfig,
  type WorkerMessage,
} from "./protocol.js";

// Keep stdout strictly reserved for NDJSON protocol frames.
console.log = (...args: unknown[]) => console.error(...args);
console.info = (...args: unknown[]) => console.error(...args);

function send(msg: WorkerMessage): void {
  process.stdout.write(encodeNdjson(msg));
}

async function resolveDriver(
  driver: WorkerDriverConfig,
): Promise<{ model: Model<any>; streamFn: StreamFn }> {
  if (driver.kind === "magpie") {
    return await resolveMagpieDriver({
      model: driver.model,
      baseUrl: driver.baseUrl,
      apiKey: driver.apiKey,
      api: driver.api,
      contextWindow: driver.contextWindow,
      maxTokens: driver.maxTokens,
      reasoning: driver.reasoning,
    });
  }

  if (driver.kind === "module") {
    const abs = resolve(driver.modulePath);
    const mod = (await import(pathToFileURL(abs).href)) as {
      createDriver?: (
        options?: Record<string, unknown>,
      ) =>
        | { model: Model<any>; streamFn: StreamFn }
        | Promise<{ model: Model<any>; streamFn: StreamFn }>;
    };
    if (typeof mod.createDriver !== "function") {
      throw new Error(`driver module ${abs} does not export createDriver()`);
    }
    return await mod.createDriver(driver.options);
  }

  if (driver.kind === "remote") {
    throw new Error("remote driver does not use an in-worker LLM");
  }

  const models = createModels();
  models.setProvider(anthropicProvider());
  models.setProvider(openaiProvider());
  models.setProvider(googleProvider());
  const model = models.getModel(driver.provider as any, driver.modelId as any);
  if (!model) {
    throw new Error(`model not found: ${driver.provider}/${driver.modelId}`);
  }
  const streamFn: StreamFn = (m, context, options) =>
    models.streamSimple(
      m as Model<string>,
      context as Context,
      {
        ...(options as SimpleStreamOptions | undefined),
        ...(driver.apiKey ? { apiKey: driver.apiKey } : {}),
      },
    );
  return { model, streamFn };
}

interface WorkerRuntime {
  config: WorkerInitConfig;
  rfb: DisplayHidClient;
  contest?: ContestAgent;
  remote?: RemoteContestSession;
  bus: HarnessBus;
  stopRecording?: () => void;
  metricsTimer?: ReturnType<typeof setInterval>;
  activePrompt: Promise<void> | null;
  stopped: boolean;
  suspended: boolean;
  suspendNote?: string;
  toolCalls: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCost: number;
}

let runtime: WorkerRuntime | null = null;

function collectMetrics(rt: WorkerRuntime): SeatMetrics {
  const mem = process.memoryUsage();
  const hidQueue = rt.contest?.hidQueue ?? rt.remote!.hidQueue;
  const events = rt.contest?.events ?? rt.remote!.events;
  const notepad = rt.contest?.notepad ?? rt.remote!.notepad;
  const q = hidQueue.status();
  const contextTokens = rt.contest
    ? estimateContextTokens(rt.contest.agent.state.messages)
    : 0;
  const contextWindow = rt.contest
    ? rt.contest.compactor.resolveContextWindow(rt.contest.agent.state.model)
    : 0;
  return {
    rssBytes: mem.rss,
    heapUsedBytes: mem.heapUsed,
    heapTotalBytes: mem.heapTotal,
    externalBytes: mem.external,
    hidRemainingKeys: q.remainingKeys,
    hidRemainingActions: q.remainingActions,
    hidEstimatedRemainingMs: q.estimatedRemainingMs,
    activeTimers: events.activeTimerCount,
    notepadChars: notepad.length,
    toolCalls: rt.toolCalls,
    compactions: rt.contest?.compactor.compactionsRun ?? 0,
    contextTokens,
    contextWindow,
    contextRatio: contextWindow > 0 ? contextTokens / contextWindow : 0,
    totalInputTokens: rt.totalInputTokens,
    totalOutputTokens: rt.totalOutputTokens,
    totalCost: rt.totalCost,
    at: Date.now(),
  };
}

function sendMetrics(rt: WorkerRuntime): void {
  if (rt.stopped) return;
  send({
    type: "metrics",
    contestantId: rt.config.contestantId,
    metrics: collectMetrics(rt),
  });
}

function runPromptLoop(rt: WorkerRuntime, initialMessage: string): void {
  if (rt.stopped || rt.activePrompt || !rt.contest) return;
  const contest = rt.contest;

  send({
    type: "state",
    contestantId: rt.config.contestantId,
    state: "running",
    at: Date.now(),
  });

  const task = (async () => {
    let nextMessage: string | null = initialMessage;
    try {
      while (nextMessage !== null && !rt.stopped) {
        const msg = nextMessage;
        nextMessage = null;
        await contest.agent.prompt(msg);
        await contest.agent.waitForIdle();

        if (rt.stopped || rt.suspended) break;
        // If a broadcast or timer arrived right as the turn ended, consume
        // and continue immediately without flashing a spurious idle state.
        if (contest.events.hasPending()) {
          const drained = contest.events.drainPending();
          nextMessage = renderPrompt("async-events.md", {
            events: formatAsyncEvents(drained),
          });
        }
      }
    } catch (err) {
      if (!rt.stopped && !rt.suspended) {
        send({
          type: "state",
          contestantId: rt.config.contestantId,
          state: "error",
          reason: err instanceof Error ? err.message : String(err),
          at: Date.now(),
        });
      }
      return;
    } finally {
      rt.activePrompt = null;
    }

    if (!rt.stopped && rt.suspended) {
      send({
        type: "state",
        contestantId: rt.config.contestantId,
        state: "suspended",
        reason: rt.suspendNote ?? "early_submit",
        at: Date.now(),
      });
      sendMetrics(rt);
      return;
    }

    if (!rt.stopped) {
      // Contest is still running, but the agent stopped calling tools and did
      // not call `wait`: mark as early idle so the proctor flags [值得注意].
      send({
        type: "state",
        contestantId: rt.config.contestantId,
        state: "idle",
        reason: "early_idle",
        at: Date.now(),
      });
      sendMetrics(rt);
    }
  })();

  rt.activePrompt = task;
}

async function connectDisplayWithRetry(
  config: WorkerInitConfig,
  timeoutMs = 60_000,
): Promise<DisplayHidClient> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (true) {
    try {
      if (config.transport?.kind === "hyperv-wmi") {
        return await HypervWmiClient.connect({
          vmName: config.transport.vmName,
          width: config.transport.width,
          height: config.transport.height,
          coordMode: config.transport.coordMode,
        });
      }
      const rfbCfg = config.transport?.kind === "rfb" ? config.transport : config.rfb;
      const client = await RfbClient.connect({
        host: rfbCfg.host,
        port: rfbCfg.port,
        password: rfbCfg.password,
      });
      client.start();
      await client.nextUpdate();
      return client;
    } catch (err) {
      lastError = err;
      if (Date.now() >= deadline) {
        throw lastError instanceof Error ? lastError : new Error(String(lastError));
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

async function handleInit(config: WorkerInitConfig): Promise<void> {
  if (runtime) throw new Error("worker already initialized");
  const isRemote = config.driver.kind === "remote";
  const resolved = isRemote ? null : await resolveDriver(config.driver);
  const rfb = await connectDisplayWithRetry(config, config.vm ? 75_000 : 10_000);

  const bus = new HarnessBus();
  const stopRecording = config.recordJsonlPath
    ? recordJsonl(bus, config.recordJsonlPath)
    : undefined;

  bus.subscribe((event) => {
    if (event.type === "contest.context" && event.action === "compact") {
      // Nudge GC after compaction releases superseded screenshots and frames.
      try {
        (globalThis as { Bun?: { gc?: (sync?: boolean) => void } }).Bun?.gc?.(false);
      } catch {
        // ignore if GC hook is unavailable
      }
    }
    const safe = sanitizeEventForIpc(event, {
      forwardRawHid: config.forwardRawHid === true,
    });
    if (safe) {
      send({ type: "event", contestantId: config.contestantId, event: safe });
    }
  });

  const input = new InputShaper(rfb, config.inputLimits, (event) => bus.emit(event));
  let rtRef: WorkerRuntime | null = null;

  let contest: ContestAgent | undefined;
  let remote: RemoteContestSession | undefined;

  if (isRemote) {
    remote = createRemoteContestSession({
      rfb,
      input,
      contestantId: config.contestantId,
      notepadMaxChars: config.notepadMaxChars,
      bus,
      onSuspend: (note) => {
        if (!rtRef || rtRef.stopped) return;
        rtRef.suspended = true;
        rtRef.suspendNote = note;
      },
    });
  } else {
    contest = createContestAgent({
      rfb,
      input,
      model: resolved!.model,
      streamFn: resolved!.streamFn,
      contestantId: config.contestantId,
      durationMinutes: config.durationMinutes,
      thinkingLevel: config.thinkingLevel,
      systemPrompt: config.systemPrompt,
      notepadMaxChars: config.notepadMaxChars,
      compaction: config.compaction,
      bus,
      onAsyncEvent: () => {
        // If the contestant went idle early and a timer or broadcast fires later,
        // wake the agent automatically so it receives the event. Suspended seats
        // stay suspended until contest cutoff.
        if (!rtRef || rtRef.stopped || rtRef.suspended || rtRef.activePrompt || !rtRef.contest) {
          return;
        }
        const drained = rtRef.contest.events.drainPending();
        if (drained.length === 0) return;
        const wakeup = renderPrompt("async-events.md", {
          events: formatAsyncEvents(drained),
        });
        runPromptLoop(rtRef, wakeup);
      },
      onSuspend: (note) => {
        if (!rtRef || rtRef.stopped) return;
        rtRef.suspended = true;
        rtRef.suspendNote = note;
      },
    });
  }

  const rt: WorkerRuntime = {
    config,
    rfb,
    contest,
    remote,
    bus,
    stopRecording,
    activePrompt: null,
    stopped: false,
    suspended: false,
    toolCalls: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCost: 0,
  };
  rtRef = rt;
  runtime = rt;

  if (contest) {
    contest.agent.subscribe((ev) => {
      if (ev.type === "tool_execution_start") {
        rt.toolCalls += 1;
      } else if (ev.type === "tool_execution_end" && ev.toolName === "suspend") {
        // Stop the agent loop immediately after suspend returns so no extra LLM turn fires.
        contest!.agent.abort();
      } else if (ev.type === "message_end" && ev.message.role === "assistant") {
        const usage = ev.message.usage;
        if (usage) {
          rt.totalInputTokens += (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
          rt.totalOutputTokens += usage.output ?? 0;
          rt.totalCost += usage.cost?.total ?? 0;
        }
      }
    });
  }

  const intervalMs = Math.max(250, config.metricsIntervalMs ?? 5000);
  rt.metricsTimer = setInterval(() => sendMetrics(rt), intervalMs);

  send({
    type: "ready",
    contestantId: config.contestantId,
    pid: process.pid,
    screenWidth: rfb.width,
    screenHeight: rfb.height,
    metrics: collectMetrics(rt),
    at: Date.now(),
  });
}

async function handleStop(reason: string): Promise<void> {
  const rt = runtime;
  if (!rt) {
    process.exit(0);
    return;
  }
  if (rt.stopped) return;
  rt.stopped = true;

  if (rt.metricsTimer) {
    clearInterval(rt.metricsTimer);
    rt.metricsTimer = undefined;
  }

  // Physical cutoff first: stop keyboard/mouse immediately and release held keys.
  const hidQueue = rt.contest?.hidQueue ?? rt.remote?.hidQueue;
  hidQueue?.cancel();
  rt.contest?.agent.abort();
  rt.contest?.dispose();
  rt.remote?.dispose();
  rt.stopRecording?.();
  rt.rfb.stop();

  send({
    type: "stopped",
    contestantId: rt.config.contestantId,
    reason,
    at: Date.now(),
  });

  // Flush stdout before exit.
  await new Promise((r) => setTimeout(r, 20));
  process.exit(0);
}

async function handleCommand(cmd: MasterCommand): Promise<void> {
  switch (cmd.type) {
    case "init":
      await handleInit(cmd.config);
      break;
    case "start": {
      if (!runtime) throw new Error("start received before init");
      if (runtime.remote) {
        runtime.remote.events.emit({
          kind: "broadcast",
          from: "contest",
          message: cmd.prompt,
          sentAt: cmd.startedAt,
        });
        send({
          type: "state",
          contestantId: runtime.config.contestantId,
          state: "running",
          at: Date.now(),
        });
        sendMetrics(runtime);
      } else {
        runPromptLoop(runtime, cmd.prompt);
      }
      break;
    }
    case "broadcast": {
      if (!runtime || runtime.stopped) return;
      const ev = {
        kind: "broadcast" as const,
        from: cmd.from,
        message: cmd.message,
        sentAt: cmd.sentAt,
      };
      runtime.bus.emit({
        type: "contest.broadcast",
        from: cmd.from,
        message: cmd.message,
        at: cmd.sentAt,
      });
      // Emit through AsyncEventHub:
      // - if inside `wait`, wakes immediately
      // - if busy (or remote MCP seat), queues for next tool reply / turn
      // - if idle in built-in mode, onAsyncEvent drains and wakes runPromptLoop
      const events = runtime.contest?.events ?? runtime.remote?.events;
      events?.emit(ev);
      break;
    }
    case "cancel_input": {
      if (!runtime || runtime.stopped) return;
      const hidQueue = runtime.contest?.hidQueue ?? runtime.remote?.hidQueue;
      hidQueue?.cancel();
      sendMetrics(runtime);
      break;
    }
    case "list_tools": {
      if (!runtime || runtime.stopped || !runtime.remote) {
        send({
          type: "tools",
          contestantId: runtime?.config.contestantId ?? "unknown",
          requestId: cmd.requestId,
          tools: [],
          at: Date.now(),
        });
        return;
      }
      send({
        type: "tools",
        contestantId: runtime.config.contestantId,
        requestId: cmd.requestId,
        tools: runtime.remote.toolDefinitions,
        at: Date.now(),
      });
      break;
    }
    case "call_tool": {
      if (!runtime || runtime.stopped || !runtime.remote) {
        send({
          type: "tool_result",
          contestantId: runtime?.config.contestantId ?? "unknown",
          requestId: cmd.requestId,
          content: [],
          isError: true,
          error: "remote session not active",
          at: Date.now(),
        });
        return;
      }
      if (runtime.suspended) {
        send({
          type: "tool_result",
          contestantId: runtime.config.contestantId,
          requestId: cmd.requestId,
          content: [{ type: "text", text: "contest session is suspended" }],
          isError: true,
          at: Date.now(),
        });
        return;
      }
      runtime.toolCalls += 1;
      const res = await runtime.remote.callTool(cmd.name, cmd.args);
      send({
        type: "tool_result",
        contestantId: runtime.config.contestantId,
        requestId: cmd.requestId,
        content: res.content,
        ...(res.isError ? { isError: true } : {}),
        at: Date.now(),
      });
      if (runtime.suspended && !runtime.stopped) {
        send({
          type: "state",
          contestantId: runtime.config.contestantId,
          state: "suspended",
          reason: runtime.suspendNote ?? "early_submit",
          at: Date.now(),
        });
      }
      sendMetrics(runtime);
      break;
    }
    case "trace": {
      if (!runtime || runtime.stopped || !runtime.remote) return;
      runtime.remote.emitTrace({
        thinking: cmd.thinking,
        text: cmd.text,
        at: cmd.at,
      });
      break;
    }
    case "screenshot": {
      if (!runtime || runtime.stopped) {
        send({
          type: "screenshot",
          contestantId: runtime?.config.contestantId ?? "unknown",
          requestId: cmd.requestId,
          error: "worker not running",
          at: Date.now(),
        });
        return;
      }
      try {
        const png = await runtime.rfb.screenshot();
        send({
          type: "screenshot",
          contestantId: runtime.config.contestantId,
          requestId: cmd.requestId,
          pngBase64: png.toString("base64"),
          width: runtime.rfb.width,
          height: runtime.rfb.height,
          at: Date.now(),
        });
      } catch (err) {
        send({
          type: "screenshot",
          contestantId: runtime.config.contestantId,
          requestId: cmd.requestId,
          error: err instanceof Error ? err.message : String(err),
          at: Date.now(),
        });
      }
      break;
    }
    case "stop":
      await handleStop(cmd.reason);
      break;
  }
}

async function main(): Promise<void> {
  const stdinStream = Bun.stdin.stream();
  await readNdjsonStream<MasterCommand>(
    stdinStream,
    async (cmd) => {
      try {
        await handleCommand(cmd);
      } catch (err) {
        send({
          type: "fatal",
          contestantId: runtime?.config.contestantId,
          error: err instanceof Error ? err.message : String(err),
          at: Date.now(),
        });
      }
    },
    (line, err) => {
      console.error(`[worker] malformed command (${err.message}): ${line.slice(0, 120)}`);
    },
  );
  // Master closed stdin: shut down cleanly so no orphan process remains.
  await handleStop("stdin_closed");
}

main().catch((err) => {
  send({
    type: "fatal",
    contestantId: runtime?.config.contestantId,
    error: err instanceof Error ? err.message : String(err),
    at: Date.now(),
  });
  process.exit(1);
});
