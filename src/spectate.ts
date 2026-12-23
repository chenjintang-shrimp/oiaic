/**
 * Spectator transports: how the outside world reads the harness bus.
 *
 * Two transports, both pure subscribers — they cannot affect the contest:
 *
 *   1. WebSocket fan-out for live consumers (the 赛博斗蛐蛐 broadcast).
 *      One JSON message per event; late joiners get nothing retroactive,
 *      this is a live feed not a database.
 *   2. JSONL recording for replay and postmortem. One line per event,
 *      flushed per write — a crash mid-contest loses at most one event.
 *
 * Plus opt-in screen frames: the framebuffer encoded as PNG on a
 * throttle. Deliberately separate from the event stream — frames are
 * heavy, events are cheap, and mixing them would punish pure-log
 * consumers.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { HarnessBus, HarnessEvent } from "./events.js";
import type { RfbClient } from "./rfb.js";

export interface SpectatorServer {
  port: number;
  close(): void;
}

interface WsData {
  spectator: true;
}

/**
 * Broadcast every bus event as one JSON text message to all connected
 * WebSocket clients. Bun-native, zero dependencies.
 */
export function startSpectatorServer(
  bus: HarnessBus,
  options: { port?: number; host?: string } = {},
): SpectatorServer {
  const clients = new Set<{ send: (msg: string) => void }>();

  // Tracked separately: Bun types server.port as optional even though a
  // fixed port can never come back undefined here.
  const port = options.port ?? 9595;
  const server = Bun.serve<WsData>({
    // Fixed default: spectators bookmark a port, not a moving target.
    port,
    hostname: options.host ?? "127.0.0.1",
    fetch(req, srv) {
      if (new URL(req.url).pathname === "/ws" && srv.upgrade(req, { data: { spectator: true } })) {
        return undefined;
      }
      return new Response("oiaic spectator feed — connect at /ws\n", { status: 200 });
    },
    websocket: {
      open(ws) {
        clients.add(ws);
      },
      close(ws) {
        clients.delete(ws);
      },
      // Spectators are read-only; anything they send is noise.
      message() {},
    },
  });

  const unsubscribe = bus.subscribe((event) => {
    if (clients.size === 0) return;
    const msg = JSON.stringify(event);
    for (const client of clients) client.send(msg);
  });

  return {
    port,
    close() {
      unsubscribe();
      server.stop(true);
    },
  };
}

/**
 * Append every event as one JSON line to a file. The file is the durable
 * artifact: replay it for post-match analysis, or feed it to a renderer
 * that rebuilds the match as a video.
 */
export function recordJsonl(bus: HarnessBus, path: string): () => void {
  // Bare filenames have dirname "." — mkdir'ing it throws EEXIST on
  // win32 even recursive, and it exists by definition anyway.
  const dir = dirname(path);
  if (dir !== "." && dir !== "") mkdirSync(dir, { recursive: true });
  return bus.subscribe((event) => {
    appendFileSync(path, JSON.stringify(event) + "\n");
  });
}

/**
 * Emit screen.frame events on a throttle. Cheap insurance against
 * bankrupting the bus: encoding happens only when the interval lapses
 * AND at least one bus observer exists.
 *
 * A fresh frame is taken straight from the live framebuffer — spectators
 * see what the contestant sees, with zero additional screen reads.
 */
export function streamScreenFrames(
  bus: HarnessBus,
  rfb: RfbClient,
  options: { intervalMs?: number } = {},
): () => void {
  const intervalMs = options.intervalMs ?? 2000;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const tick = () => {
    if (stopped) return;
    if (bus.observerCount > 0 && rfb.width > 0) {
      bus.emit({
        type: "screen.frame",
        width: rfb.width,
        height: rfb.height,
        pngBase64: rfb.screenshot().toString("base64"),
        at: Date.now(),
      });
    }
    timer = setTimeout(tick, intervalMs);
  };
  timer = setTimeout(tick, intervalMs);

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
