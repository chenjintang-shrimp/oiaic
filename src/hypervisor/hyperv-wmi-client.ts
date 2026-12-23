/**
 * Hyper-V WMI v2 (`root\virtualization\v2`) implementation of `DisplayHidClient`.
 *
 * Drives a single persistent PowerShell/.NET sidecar (`hyperv-wmi-sidecar.ps1`)
 * over NDJSON stdio so keystrokes (PS/2 Set 1 scancodes via `Msvm_Keyboard`),
 * mouse moves/clicks/scrolls (`Msvm_SyntheticMouse`), and framebuffer captures
 * (`GetVirtualSystemThumbnailImage` RGB565 → RGBA PNG) all execute directly at
 * the Hyper-V hypervisor boundary with zero guest agent and zero guest network.
 */
import { fileURLToPath } from "node:url";
import type { DisplayHidClient } from "../display-hid.js";
import { encodePng } from "../png.js";
import { keysymToPs2Scancodes } from "./scancodes.js";
import { readNdjsonStream } from "../proctor/protocol.js";

export type HypervCoordMode = "logical32767" | "pixels";

export interface HypervWmiClientOptions {
  vmName: string;
  width?: number;
  height?: number;
  /**
   * Coordinate axis mode for `Msvm_SyntheticMouse.SetAbsolutePosition`.
   * - `"pixels"` (default, empirically verified on Windows Hyper-V + Linux `hid_hyperv`): sends raw pixel coordinates directly
   * - `"logical32767"`: scales pixel coords to 0..32767 VMBus HID range
   */
  coordMode?: HypervCoordMode;
  /** Scroll wheel delta per notch (default +1 up / -1 down). */
  scrollStep?: number;
  /** PowerShell executable (default `"powershell.exe"` for Windows PowerShell 5.1 System.Management). */
  powershellPath?: string;
  /** Optional custom transport (for unit testing without a live Hyper-V host). */
  transport?: HypervSidecarTransport;
}

export type SidecarCommand =
  | { type: "scancodes"; id?: string; bytes: number[] }
  | { type: "move"; id?: string; x: number; y: number }
  | { type: "button"; id?: string; buttonIndex: number; isDown: boolean }
  | { type: "scroll"; id?: string; delta: number }
  | { type: "screenshot"; id: string; width: number; height: number }
  | { type: "quit"; id?: string };

export interface SidecarReply {
  type?: "ready" | "fatal";
  id?: string;
  ok?: boolean;
  returnValue?: number;
  rgb565Base64?: string;
  width?: number;
  height?: number;
  error?: string;
}

export interface HypervSidecarTransport {
  send(cmd: SidecarCommand): void;
  request(cmd: SidecarCommand, timeoutMs?: number): Promise<SidecarReply>;
  close(): void;
}

const DEFAULT_SIDECAR_SCRIPT = fileURLToPath(
  new URL("./hyperv-wmi-sidecar.ps1", import.meta.url),
);

/**
 * Convert little-endian 16-bit RGB565 bytes (from Hyper-V's
 * `GetVirtualSystemThumbnailImage`) into a standard RGBA PNG Buffer.
 */
export function rgb565ToPng(rgb565: Uint8Array, width: number, height: number): Buffer {
  const expectedBytes = width * height * 2;
  if (rgb565.length < expectedBytes) {
    throw new Error(
      `RGB565 buffer too short: got ${rgb565.length} bytes, expected ${expectedBytes} for ${width}x${height}`,
    );
  }
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, p = 0; i < width * height; i++, p += 2) {
    const px = rgb565[p] | (rgb565[p + 1] << 8);
    const r5 = (px >> 11) & 0x1f;
    const g6 = (px >> 5) & 0x3f;
    const b5 = px & 0x1f;
    const o = i * 4;
    rgba[o] = (r5 << 3) | (r5 >> 2);
    rgba[o + 1] = (g6 << 2) | (g6 >> 4);
    rgba[o + 2] = (b5 << 3) | (b5 >> 2);
    rgba[o + 3] = 255;
  }
  return encodePng(width, height, rgba);
}

export function mapPointerCoords(
  x: number,
  y: number,
  width: number,
  height: number,
  coordMode: HypervCoordMode = "pixels",
): { x: number; y: number } {
  const cx = Math.max(0, Math.min(width - 1, Math.round(x)));
  const cy = Math.max(0, Math.min(height - 1, Math.round(y)));
  if (coordMode === "pixels") {
    return { x: cx, y: cy };
  }
  const maxX = Math.max(1, width - 1);
  const maxY = Math.max(1, height - 1);
  return {
    x: Math.round((cx / maxX) * 32767),
    y: Math.round((cy / maxY) * 32767),
  };
}

class ProcessSidecarTransport implements HypervSidecarTransport {
  private readonly proc: ReturnType<typeof Bun.spawn>;
  private readonly pending = new Map<
    string,
    { resolve: (r: SidecarReply) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private closed = false;

  private constructor(proc: ReturnType<typeof Bun.spawn>) {
    this.proc = proc;
  }

  static async spawn(
    vmName: string,
    powershellPath = "powershell.exe",
    startupTimeoutMs = 20_000,
  ): Promise<ProcessSidecarTransport> {
    const proc = Bun.spawn(
      [
        powershellPath,
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        DEFAULT_SIDECAR_SCRIPT,
        "-VmName",
        vmName,
      ],
      {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    const transport = new ProcessSidecarTransport(proc);

    let resolveReady!: () => void;
    let rejectReady!: (err: Error) => void;
    const readyPromise = new Promise<void>((res, rej) => {
      resolveReady = res;
      rejectReady = rej;
    });
    const startupTimer = setTimeout(() => {
      rejectReady(new Error(`Hyper-V WMI sidecar timed out waiting for ready (${vmName})`));
    }, startupTimeoutMs);

    if (proc.stdout && typeof proc.stdout !== "number") {
      void readNdjsonStream<SidecarReply>(proc.stdout, (msg) => {
        if (msg.type === "ready") {
          clearTimeout(startupTimer);
          resolveReady();
          return;
        }
        if (msg.type === "fatal") {
          clearTimeout(startupTimer);
          rejectReady(new Error(msg.error ?? "Hyper-V WMI sidecar fatal error"));
          return;
        }
        if (msg.id) {
          const entry = transport.pending.get(msg.id);
          if (entry) {
            transport.pending.delete(msg.id);
            clearTimeout(entry.timer);
            entry.resolve(msg);
          }
        }
      });
    }

    void proc.exited.then((code) => {
      clearTimeout(startupTimer);
      const err = new Error(`Hyper-V WMI sidecar exited (code ${code})`);
      rejectReady(err);
      for (const [id, entry] of transport.pending) {
        clearTimeout(entry.timer);
        entry.reject(err);
        transport.pending.delete(id);
      }
    });

    await readyPromise;
    return transport;
  }

  send(cmd: SidecarCommand): void {
    if (this.closed) return;
    const stdin = this.proc.stdin;
    if (!stdin || typeof stdin === "number") return;
    stdin.write(`${JSON.stringify(cmd)}\n`);
    void stdin.flush?.();
  }

  request(cmd: SidecarCommand, timeoutMs = 10_000): Promise<SidecarReply> {
    if (!cmd.id) {
      return Promise.reject(new Error("sidecar request requires an id"));
    }
    const id = cmd.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Hyper-V WMI sidecar request ${cmd.type} (${id}) timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.send(cmd);
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      const stdin = this.proc.stdin;
      if (stdin && typeof stdin !== "number") {
        stdin.write(`${JSON.stringify({ type: "quit" })}\n`);
        void stdin.end?.();
      }
    } catch {
      // ignore
    }
    try {
      this.proc.kill();
    } catch {
      // ignore
    }
  }
}

export class HypervWmiClient implements DisplayHidClient {
  readonly width: number;
  readonly height: number;
  cursorX = 0;
  cursorY = 0;

  private lastButtonMask = 0;
  private reqSeq = 1;
  private readonly coordMode: HypervCoordMode;
  private readonly scrollStep: number;
  private readonly transport: HypervSidecarTransport;

  constructor(
    options: HypervWmiClientOptions & { transport: HypervSidecarTransport },
  ) {
    this.width = options.width ?? 1920;
    this.height = options.height ?? 1080;
    this.coordMode = options.coordMode ?? "pixels";
    this.scrollStep = options.scrollStep ?? 1;
    this.transport = options.transport;
  }

  static async connect(options: HypervWmiClientOptions): Promise<HypervWmiClient> {
    const transport =
      options.transport ??
      (await ProcessSidecarTransport.spawn(options.vmName, options.powershellPath));
    return new HypervWmiClient({ ...options, transport });
  }

  async screenshot(): Promise<Buffer> {
    const id = `shot-${this.reqSeq++}`;
    const reply = await this.transport.request({
      type: "screenshot",
      id,
      width: this.width,
      height: this.height,
    });
    if (!reply.ok || !reply.rgb565Base64) {
      throw new Error(reply.error ?? "Hyper-V screenshot failed");
    }
    const rgb565 = Buffer.from(reply.rgb565Base64, "base64");
    return rgb565ToPng(rgb565, reply.width ?? this.width, reply.height ?? this.height);
  }

  sendKeyEvent(keysym: number, down: boolean): void {
    const bytes = keysymToPs2Scancodes(keysym, down);
    if (!bytes) {
      throw new Error(`no PS/2 Set 1 scancode mapping for X11 keysym 0x${keysym.toString(16)}`);
    }
    this.transport.send({ type: "scancodes", bytes });
  }

  sendPointerEvent(x: number, y: number, buttonMask: number): void {
    this.cursorX = x;
    this.cursorY = y;
    const mapped = mapPointerCoords(x, y, this.width, this.height, this.coordMode);
    this.transport.send({ type: "move", x: mapped.x, y: mapped.y });

    // Translate RFB button bitmask (1=left, 2=middle, 4=right) diffs into
    // Hyper-V 1-based Msvm_SyntheticMouse.SetButtonState calls (1=left, 2=right, 3=middle).
    const prev = this.lastButtonMask;
    this.lastButtonMask = buttonMask & 0x7;
    const bits: [number, number][] = [
      [1, 1], // left -> primary
      [4, 2], // right -> secondary
      [2, 3], // middle -> middle
    ];
    for (const [bit, buttonIndex] of bits) {
      const wasDown = (prev & bit) !== 0;
      const nowDown = (buttonMask & bit) !== 0;
      if (wasDown !== nowDown) {
        this.transport.send({ type: "button", buttonIndex, isDown: nowDown });
      }
    }
  }

  sendScrollEvent(direction: "up" | "down"): void {
    const delta = direction === "up" ? this.scrollStep : -this.scrollStep;
    this.transport.send({ type: "scroll", delta });
  }

  stop(): void {
    this.transport.close();
  }
}
