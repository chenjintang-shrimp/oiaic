/**
 * Minimal RFB (VNC) client, purpose-built for VMware Workstation's
 * hypervisor-level built-in VNC server.
 *
 * Scope: exactly what the perception-action loop needs —
 *   - handshake with VNC DES authentication (security type 2)
 *   - continuous incremental framebuffer maintenance (Raw + CopyRect)
 *   - DesktopSize pseudo-encoding for boot-time resolution changes
 *   - KeyEvent / PointerEvent injection
 *
 * Deliberately absent: Tight/ZRLE/Hextile decoding. This is loopback
 * traffic to localhost; Raw bandwidth is a non-issue, and every encoding
 * we don't implement is a decoder bug we don't have.
 */
import net from "node:net";
import { EventEmitter } from "node:events";
import { vncEncryptChallenge } from "./des.js";
import { encodePng } from "./png.js";

export interface PixelFormat {
  bitsPerPixel: number;
  depth: number;
  bigEndian: boolean;
  trueColor: boolean;
  redMax: number;
  greenMax: number;
  blueMax: number;
  redShift: number;
  greenShift: number;
  blueShift: number;
}

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
  encoding: number;
}

/** Buffered exact-length reader over a socket stream. */
class Reader {
  private chunks: Buffer[] = [];
  private buffered = 0;
  private waiters: Array<{
    n: number;
    resolve: (b: Buffer) => void;
    reject: (e: Error) => void;
  }> = [];
  private error: Error | null = null;
  private ended = false;

  constructor(private socket: net.Socket) {
    socket.on("data", (data: Buffer) => {
      this.chunks.push(data);
      this.buffered += data.length;
      this.pump();
    });
    socket.on("error", (err) => {
      this.error = err;
      this.pump();
    });
    socket.on("close", () => {
      this.ended = true;
      this.pump();
    });
  }

  private pump() {
    while (this.waiters.length > 0) {
      const w = this.waiters[0];
      if (this.buffered >= w.n) {
        this.waiters.shift();
        const out = Buffer.alloc(w.n);
        let offset = 0;
        while (offset < w.n) {
          const head = this.chunks[0];
          const take = Math.min(head.length, w.n - offset);
          head.copy(out, offset, 0, take);
          offset += take;
          this.buffered -= take;
          if (take === head.length) this.chunks.shift();
          else this.chunks[0] = head.subarray(take);
        }
        w.resolve(out);
      } else if (this.error) {
        this.waiters.shift();
        w.reject(this.error);
      } else if (this.ended) {
        this.waiters.shift();
        w.reject(new Error("RFB connection closed"));
      } else {
        break;
      }
    }
  }

  read(n: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      this.waiters.push({ n, resolve, reject });
      this.pump();
    });
  }
}

export interface RfbOptions {
  host?: string;
  port?: number;
  password: string;
  shared?: boolean;
}

export class RfbClient extends EventEmitter {
  width = 0;
  height = 0;
  framebuffer!: Buffer; // raw server-format pixels, width*height*bytesPerPixel
  pixelFormat!: PixelFormat;
  private bytesPerPixel = 4;

  private socket!: net.Socket;
  private reader!: Reader;
  private running = false;
  private updateResolvers: Array<() => void> = [];

  /** Cursor position as last reported to the server (harness-owned). */
  cursorX = 0;
  cursorY = 0;

  static async connect(options: RfbOptions): Promise<RfbClient> {
    const client = new RfbClient();
    await client.open(options);
    return client;
  }

  private async open(options: RfbOptions) {
    const host = options.host ?? "127.0.0.1";
    const port = options.port ?? 5900;
    this.socket = await new Promise<net.Socket>((resolve, reject) => {
      const sock = net.createConnection({ host, port }, () => resolve(sock));
      sock.once("error", reject);
    });
    this.socket.setNoDelay(true);
    this.reader = new Reader(this.socket);

    // --- Protocol version handshake ---
    const serverVersion = (await this.reader.read(12)).toString("ascii");
    const match = serverVersion.match(/^RFB (\d{3})\.(\d{3})\n$/);
    if (!match) throw new Error(`Bad RFB greeting: ${JSON.stringify(serverVersion)}`);
    // We speak 3.8 regardless of what the server offers (3.3/3.7 differences
    // only affect the security handshake shape, handled below).
    this.socket.write("RFB 003.008\n");
    const serverMajor = Number(match[1]);
    const serverMinor = Number(match[2]);

    // --- Security negotiation ---
    let securityTypes: number[];
    if (serverMajor === 3 && serverMinor < 7) {
      const type = (await this.reader.read(4)).readUInt32BE(0);
      securityTypes = [type];
    } else {
      const count = (await this.reader.read(1))[0];
      if (count === 0) {
        const len = (await this.reader.read(4)).readUInt32BE(0);
        const reason = (await this.reader.read(len)).toString("ascii");
        throw new Error(`RFB server refused connection: ${reason}`);
      }
      securityTypes = [...(await this.reader.read(count))];
    }

    if (securityTypes.includes(2)) {
      if (serverMajor === 3 && serverMinor >= 7) {
        this.socket.write(Buffer.from([2]));
      }
      await this.vncAuth(options.password);
    } else if (securityTypes.includes(1)) {
      if (serverMajor === 3 && serverMinor >= 7) {
        this.socket.write(Buffer.from([1]));
      }
    } else {
      throw new Error(`No supported security type (server offers ${securityTypes})`);
    }

    if (!(serverMajor === 3 && serverMinor < 7)) {
      const result = (await this.reader.read(4)).readUInt32BE(0);
      if (result !== 0) throw new Error("VNC authentication failed");
    }

    // --- ClientInit / ServerInit ---
    this.socket.write(Buffer.from([options.shared === false ? 0 : 1]));
    const init = await this.reader.read(24);
    this.width = init.readUInt16BE(0);
    this.height = init.readUInt16BE(2);
    this.pixelFormat = {
      bitsPerPixel: init[4],
      depth: init[5],
      bigEndian: init[6] !== 0,
      trueColor: init[7] !== 0,
      redMax: init.readUInt16BE(8),
      greenMax: init.readUInt16BE(10),
      blueMax: init.readUInt16BE(12),
      redShift: init[14],
      greenShift: init[15],
      blueShift: init[16],
    };
    this.bytesPerPixel = this.pixelFormat.bitsPerPixel / 8;
    const nameLen = init.readUInt32BE(20);
    await this.reader.read(nameLen); // desktop name, unused

    this.framebuffer = Buffer.alloc(this.width * this.height * this.bytesPerPixel);

    // Request the server's native format as-is (zero conversion surprises)
    // and advertise exactly the encodings we implement.
    this.setEncodings([0, 1, -223, -224]); // Raw, CopyRect, DesktopSize, ExtendedDesktopSize
  }

  /** Security type 2: DES-encrypt the 16-byte challenge with the password. */
  private async vncAuth(password: string) {
    const challenge = await this.reader.read(16);
    this.socket.write(vncEncryptChallenge(password, challenge));
    if (password.length > 8) {
      // RFB truncates silently; say so loudly instead of debugging ghosts.
      console.warn("[rfb] password longer than 8 chars — server truncates it");
    }
  }

  private sendMessage(parts: Buffer[]) {
    this.socket.write(Buffer.concat(parts));
  }

  private setEncodings(encodings: number[]) {
    const body = Buffer.alloc(4 + encodings.length * 4);
    body[0] = 2; // SetEncodings
    body.writeUInt16BE(encodings.length, 2);
    encodings.forEach((enc, i) => body.writeInt32BE(enc, 4 + i * 4));
    this.socket.write(body);
  }

  sendFramebufferUpdateRequest(incremental: boolean, x = 0, y = 0, w?: number, h?: number) {
    const msg = Buffer.alloc(10);
    msg[0] = 3;
    msg[1] = incremental ? 1 : 0;
    msg.writeUInt16BE(x, 2);
    msg.writeUInt16BE(y, 4);
    msg.writeUInt16BE(w ?? this.width, 6);
    msg.writeUInt16BE(h ?? this.height, 8);
    this.socket.write(msg);
  }

  /** press=true → KeyEvent down, false → up. */
  sendKeyEvent(keysym: number, press: boolean) {
    const msg = Buffer.alloc(8);
    msg[0] = 4;
    msg[1] = press ? 1 : 0;
    msg.writeUInt32BE(keysym >>> 0, 4);
    this.socket.write(msg);
  }

  /** buttonMask: bit0=left, bit1=middle, bit2=right. x/y absolute. */
  sendPointerEvent(x: number, y: number, buttonMask: number) {
    this.cursorX = x;
    this.cursorY = y;
    const msg = Buffer.alloc(6);
    msg[0] = 5;
    msg[1] = buttonMask;
    msg.writeUInt16BE(Math.max(0, Math.min(this.width - 1, Math.round(x))), 2);
    msg.writeUInt16BE(Math.max(0, Math.min(this.height - 1, Math.round(y))), 4);
    this.socket.write(msg);
  }

  /** Start the background incremental-update loop. */
  start() {
    if (this.running) return;
    this.running = true;
    void this.messageLoop().catch((err) => {
      if (!this.running) return; // deliberate stop() — not an error
      this.running = false;
      this.emit("error", err);
    });
  }

  stop() {
    this.running = false;
    // end(), not destroy(): writes sit in a userspace buffer and flush
    // asynchronously, so destroying here can discard the final HID events
    // of a just-finished input sequence — the bytes are committed to the
    // stream before FIN, then the socket is reaped once the peer closes.
    this.socket.end();
    const reaper = setTimeout(() => this.socket.destroy(), 1000);
    reaper.unref?.();
  }

  private async messageLoop() {
    // Kick off with a full-screen non-incremental request.
    this.sendFramebufferUpdateRequest(false);
    while (this.running) {
      const type = (await this.reader.read(1))[0];
      switch (type) {
        case 0:
          await this.handleFramebufferUpdate();
          break;
        case 1: {
          // SetColorMapEntries: padding(1) first(2) count(2) then count*6
          const header = await this.reader.read(5);
          const count = header.readUInt16BE(3);
          await this.reader.read(count * 6);
          break;
        }
        case 2:
          break; // Bell, nothing to read
        case 3: {
          // ServerCutText: padding(3) length(4) text(length)
          const header = await this.reader.read(7);
          const len = header.readUInt32BE(3);
          await this.reader.read(len);
          break;
        }
        default:
          throw new Error(`Unknown server message type ${type}`);
      }
    }
  }

  private async handleFramebufferUpdate() {
    const header = await this.reader.read(3);
    const rectCount = header.readUInt16BE(1);
    for (let i = 0; i < rectCount; i++) {
      // RFB interleaves each rectangle header with that rectangle's payload.
      // Reading all headers first would consume Raw pixel bytes as headers.
      const rectHeader = await this.reader.read(12);
      const rect: Rect = {
        x: rectHeader.readUInt16BE(0),
        y: rectHeader.readUInt16BE(2),
        width: rectHeader.readUInt16BE(4),
        height: rectHeader.readUInt16BE(6),
        encoding: rectHeader.readInt32BE(8),
      };
      await this.applyRect(rect);
    }

    const resolvers = this.updateResolvers.splice(0);
    for (const resolve of resolvers) resolve();

    // Keep exactly one incremental request outstanding. VMware may hold it
    // until a screen change, so a timer here would create an unbounded queue.
    if (this.running) this.sendFramebufferUpdateRequest(true);
  }

  private async applyRect(rect: Rect) {
    const { x, y, width, height, encoding } = rect;
    if (encoding === 0) {
      // Raw
      const bytes = width * height * this.bytesPerPixel;
      const data = await this.reader.read(bytes);
      const rowBytes = width * this.bytesPerPixel;
      for (let row = 0; row < height; row++) {
        const srcStart = row * rowBytes;
        const dstStart = ((y + row) * this.width + x) * this.bytesPerPixel;
        data.copy(this.framebuffer, dstStart, srcStart, srcStart + rowBytes);
      }
    } else if (encoding === 1) {
      // CopyRect: src-x(2) src-y(2)
      const pos = await this.reader.read(4);
      const srcX = pos.readUInt16BE(0);
      const srcY = pos.readUInt16BE(2);
      const rowBytes = width * this.bytesPerPixel;
      for (let row = 0; row < height; row++) {
        const src = ((srcY + row) * this.width + srcX) * this.bytesPerPixel;
        const dst = ((y + row) * this.width + x) * this.bytesPerPixel;
        this.framebuffer.copy(this.framebuffer, dst, src, src + rowBytes);
      }
    } else if (encoding === -223 || encoding === -224) {
      // DesktopSize / ExtendedDesktopSize: geometry is in the rect header itself.
      // ExtendedDesktopSize carries per-screen data after a 1-byte count; we
      // size the buffer for the new geometry first, then drain whatever
      // layout bytes the encoding demands (4 bytes per screen).
      if (encoding === -224) {
        const screenCount = (await this.reader.read(1))[0];
        await this.reader.read(3 + screenCount * 16);
      }
      this.resizeFramebuffer(width, height);
    } else {
      throw new Error(`Unsupported encoding ${encoding} — raw-only client, server misbehaved`);
    }
  }

  private resizeFramebuffer(width: number, height: number) {
    const next = Buffer.alloc(width * height * this.bytesPerPixel);
    const copyRows = Math.min(height, this.height);
    const copyBytes = Math.min(width, this.width) * this.bytesPerPixel;
    for (let row = 0; row < copyRows; row++) {
      this.framebuffer.copy(
        next,
        row * width * this.bytesPerPixel,
        row * this.width * this.bytesPerPixel,
        row * this.width * this.bytesPerPixel + copyBytes,
      );
    }
    this.width = width;
    this.height = height;
    this.framebuffer = next;
  }

  /** Wait for the next completed FramebufferUpdate message. */
  nextUpdate(): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.updateResolvers.push(resolve);
    return promise;
  }

  /** Encode the framebuffer currently maintained by the incremental loop. */
  screenshot(): Buffer {
    return this.framebufferToPng();
  }

  /** Convert the current framebuffer (server pixel format) to PNG. */
  framebufferToPng(): Buffer {
    const pf = this.pixelFormat;
    if (!pf.trueColor) throw new Error("Palette framebuffer conversion not implemented");
    const rgba = Buffer.alloc(this.width * this.height * 4);
    const fb = this.framebuffer;
    const bpp = this.bytesPerPixel;
    const rScale = 255 / pf.redMax;
    const gScale = 255 / pf.greenMax;
    const bScale = 255 / pf.blueMax;
    for (let i = 0; i < this.width * this.height; i++) {
      const off = i * bpp;
      let pixel: number;
      if (bpp === 4) pixel = fb.readUInt32LE(off);
      else if (bpp === 2) pixel = fb.readUInt16LE(off);
      else pixel = fb[off];
      rgba[i * 4] = Math.round(((pixel >>> pf.redShift) & pf.redMax) * rScale);
      rgba[i * 4 + 1] = Math.round(((pixel >>> pf.greenShift) & pf.greenMax) * gScale);
      rgba[i * 4 + 2] = Math.round(((pixel >>> pf.blueShift) & pf.blueMax) * bScale);
      rgba[i * 4 + 3] = 255;
    }
    return encodePng(this.width, this.height, rgba);
  }
}
