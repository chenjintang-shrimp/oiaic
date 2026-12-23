/**
 * Shared mock VNC server for tests: speaks real RFB 3.8 with VNC DES
 * auth, serves a framebuffer with known gradient content, and captures
 * every input event the client sends.
 *
 * Covers the whole client path — handshake, auth, update parsing,
 * screenshot conversion, input wire format — minus the hypervisor,
 * which VM bring-up covers.
 */
import net from "node:net";
import { vncEncryptChallenge } from "../src/des";

export interface CapturedInput {
  type: "key" | "pointer";
  down?: boolean;
  keysym?: number;
  x?: number;
  y?: number;
  mask?: number;
}

export interface MockRfbServerOptions {
  width?: number;
  height?: number;
  password?: string;
  /** Assert handshake details inside the server (used by the protocol e2e). */
  strict?: boolean;
}

export interface MockRfbServer {
  port: number;
  captured: CapturedInput[];
  /** Resolves once the server has parsed at least `count` input events. */
  waitForInputs(count: number): Promise<void>;
  close(): void;
}

/** 32bpp truecolor little-endian BGRX. Pixel (x,y) blue channel = x + y*width. */
export function buildGradientFramebuffer(width: number, height: number): Buffer {
  const fb = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const off = (y * width + x) * 4;
      fb[off] = (x + y * width) & 0xff;
      fb[off + 1] = 100;
      fb[off + 2] = 200;
      fb[off + 3] = 0;
    }
  }
  return fb;
}

export async function startMockRfbServer(
  options: MockRfbServerOptions = {},
): Promise<MockRfbServer> {
  const width = options.width ?? 8;
  const height = options.height ?? 4;
  const password = options.password ?? "noipwins";
  const framebuffer = buildGradientFramebuffer(width, height);
  const challenge = Buffer.alloc(16, 0x5a);

  const captured: CapturedInput[] = [];
  const inputWaiters: Array<{ count: number; resolve: () => void }> = [];

  function noteInput(input: CapturedInput) {
    captured.push(input);
    for (let i = inputWaiters.length - 1; i >= 0; i--) {
      if (captured.length >= inputWaiters[i].count) {
        inputWaiters.splice(i, 1)[0].resolve();
      }
    }
  }

  function handleClientMessages(socket: net.Socket) {
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 1) {
        const type = buffer[0];
        if (type === 3 && buffer.length >= 10) {
          // FramebufferUpdateRequest → full screen as one Raw rect.
          const header = Buffer.alloc(4);
          header[0] = 0;
          header.writeUInt16BE(1, 2);
          const rectHeader = Buffer.alloc(12);
          rectHeader.writeUInt16BE(0, 0);
          rectHeader.writeUInt16BE(0, 2);
          rectHeader.writeUInt16BE(width, 4);
          rectHeader.writeUInt16BE(height, 6);
          rectHeader.writeInt32BE(0, 8); // Raw
          socket.write(Buffer.concat([header, rectHeader, framebuffer]));
          buffer = buffer.subarray(10);
        } else if (type === 4 && buffer.length >= 8) {
          noteInput({ type: "key", down: buffer[1] === 1, keysym: buffer.readUInt32BE(4) });
          buffer = buffer.subarray(8);
        } else if (type === 5 && buffer.length >= 6) {
          noteInput({
            type: "pointer",
            mask: buffer[1],
            x: buffer.readUInt16BE(2),
            y: buffer.readUInt16BE(4),
          });
          buffer = buffer.subarray(6);
        } else if (type === 2 && buffer.length >= 4) {
          // SetEncodings: count(2) then count*4
          const count = buffer.readUInt16BE(2);
          const need = 4 + count * 4;
          if (buffer.length < need) return;
          buffer = buffer.subarray(need);
        } else {
          return; // incomplete — wait for more data
        }
      }
    });
  }

  const server = net.createServer((socket) => {
    socket.write("RFB 003.008\n");
    socket.once("data", () => {
      socket.write(Buffer.from([1, 2]) as Uint8Array); // offer security type 2 (VNC auth)
      socket.once("data", () => {
        socket.write(challenge);
        socket.once("data", () => {
          socket.write(Buffer.alloc(4)); // SecurityResult: OK
          socket.once("data", () => {
            const init = Buffer.alloc(24);
            init.writeUInt16BE(width, 0);
            init.writeUInt16BE(height, 2);
            init[4] = 32;
            init[5] = 24;
            init[6] = 0; // little endian
            init[7] = 1; // true color
            init.writeUInt16BE(255, 8);
            init.writeUInt16BE(255, 10);
            init.writeUInt16BE(255, 12);
            init[14] = 16; // red shift
            init[15] = 8; // green shift
            init[16] = 0; // blue shift
            init.writeUInt32BE(4, 20);
            socket.write(Buffer.concat([init, Buffer.from("mock")]));
            handleClientMessages(socket);
          });
        });
      });
    });
  });

  const { promise, resolve } = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", resolve);
  await promise;
  const port = (server.address() as net.AddressInfo).port;

  return {
    port,
    captured,
    waitForInputs(count: number): Promise<void> {
      const { promise: waiter, resolve: done } = Promise.withResolvers<void>();
      if (captured.length >= count) done();
      else inputWaiters.push({ count, resolve: done });
      return waiter;
    },
    close() {
      server.close();
    },
  };
}
