/**
 * End-to-end RFB test over the shared mock server: verifies the client
 * path — handshake, DES auth, update parsing, screenshot conversion,
 * input event wire format — minus the hypervisor, which VM bring-up
 * covers.
 */
import { test, expect, beforeAll, afterAll } from "bun:test";
import { RfbClient } from "../src/rfb";
import { startMockRfbServer, type MockRfbServer } from "./mock-rfb";

const WIDTH = 8;
const HEIGHT = 4;
const PASSWORD = "noipwins";

let mock: MockRfbServer;

beforeAll(async () => {
  mock = await startMockRfbServer({ width: WIDTH, height: HEIGHT, password: PASSWORD });
});

afterAll(() => {
  mock.close();
});

test("handshake, auth, screenshot round-trip", async () => {
  const rfb = await RfbClient.connect({ host: "127.0.0.1", port: mock.port, password: PASSWORD });
  expect(rfb.width).toBe(WIDTH);
  expect(rfb.height).toBe(HEIGHT);
  rfb.start();
  await rfb.nextUpdate();

  const png = await rfb.screenshot();
  expect(png.subarray(1, 4).toString("ascii")).toBe("PNG");

  // Framebuffer content: pixel (x,y) blue channel == (x + y*WIDTH) & 0xff.
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const off = (y * WIDTH + x) * 4;
      expect(rfb.framebuffer[off]).toBe((x + y * WIDTH) & 0xff);
    }
  }
  rfb.stop();
});

test("input events hit the wire in RFB format", async () => {
  mock.captured.length = 0;
  const rfb = await RfbClient.connect({ host: "127.0.0.1", port: mock.port, password: PASSWORD });
  rfb.start();
  await rfb.nextUpdate();

  rfb.sendKeyEvent(0x61, true);
  rfb.sendKeyEvent(0x61, false);
  rfb.sendPointerEvent(3, 2, 0);
  rfb.sendPointerEvent(3, 2, 1);
  rfb.sendPointerEvent(3, 2, 0);

  await mock.waitForInputs(5);

  expect(mock.captured).toEqual([
    { type: "key", down: true, keysym: 0x61 },
    { type: "key", down: false, keysym: 0x61 },
    { type: "pointer", x: 3, y: 2, mask: 0 },
    { type: "pointer", x: 3, y: 2, mask: 1 },
    { type: "pointer", x: 3, y: 2, mask: 0 },
  ]);
  rfb.stop();
});
