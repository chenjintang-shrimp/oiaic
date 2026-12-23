import { test, expect } from "bun:test";
import { desEncryptBlock, vncDesKey, vncEncryptChallenge } from "../src/des";
import { encodePng } from "../src/png";
import { decomposeChar } from "../src/keysyms";
import { TokenBucket } from "../src/ratelimit";

test("DES classic vector", () => {
  // The canonical FIPS test vector: key 133457799BBCDFF1,
  // plaintext 0123456789ABCDEF → ciphertext 85E813540F0AB405.
  const key = Buffer.from("133457799BBCDFF1", "hex");
  const plain = Buffer.from("0123456789ABCDEF", "hex");
  const cipher = Buffer.from(desEncryptBlock(key, plain)).toString("hex").toUpperCase();
  expect(cipher).toBe("85E813540F0AB405");
});

test("VNC DES key bit-reversal", () => {
  // VNC reverses the bits of each password byte. "a" = 0x61 = 01100001
  // reversed = 10000110 = 0x86.
  const key = vncDesKey("a");
  expect(key[0]).toBe(0x86);
  // Remaining bytes are zero-padded (and reversed zero is still zero).
  for (let i = 1; i < 8; i++) expect(key[i]).toBe(0);
});

test("VNC challenge encryption shape", () => {
  const challenge = new Uint8Array(16).fill(0x42);
  const encrypted = vncEncryptChallenge("noipwins", challenge);
  expect(encrypted.length).toBe(16);
  // Deterministic: same inputs, same output.
  expect(Buffer.from(vncEncryptChallenge("noipwins", challenge))).toEqual(Buffer.from(encrypted));
});

test("PNG structure", () => {
  const width = 4;
  const height = 2;
  const rgba = new Uint8Array(width * height * 4).fill(255);
  const png = encodePng(width, height, rgba);
  // Signature
  expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  // First chunk is IHDR of length 13
  expect(png.readUInt32BE(8)).toBe(13);
  expect(png.subarray(12, 16).toString("ascii")).toBe("IHDR");
  expect(png.readUInt32BE(16)).toBe(width);
  expect(png.readUInt32BE(20)).toBe(height);
  // Last chunk is IEND
  expect(png.subarray(png.length - 8, png.length - 4).toString("ascii")).toBe("IEND");
});

test("keysym decomposition", () => {
  expect(decomposeChar("a")).toEqual({ keysym: 0x61, shift: false });
  expect(decomposeChar("A")).toEqual({ keysym: 0x61, shift: true });
  expect(decomposeChar("5")).toEqual({ keysym: 0x35, shift: false });
  expect(decomposeChar("%")).toEqual({ keysym: 0x35, shift: true });
  expect(decomposeChar(" ")).toEqual({ keysym: 0x20, shift: false });
  expect(decomposeChar("你")).toBeNull();
});

test("token bucket pacing", () => {
  // Virtual clock: deterministic, no sleeping.
  let now = 0;
  const bucket = new TokenBucket(10, 20, () => now);

  // Full capacity available at start.
  expect(bucket.waitTime(20)).toBe(0);
  bucket.consume(20);
  expect(bucket.waitTime(1)).toBeCloseTo(100); // 1 token at 10/s = 100ms

  now += 100;
  expect(bucket.waitTime(1)).toBe(0);
  bucket.consume(1);

  // 5 tokens at 10/s after full drain = 500ms.
  now += 0; // no time passes
  expect(bucket.waitTime(5)).toBeCloseTo(500);
});

test("token bucket caps at capacity", () => {
  let now = 0;
  const bucket = new TokenBucket(10, 5, () => now);
  bucket.consume(5);
  now += 10000; // way past full refill time
  expect(bucket.waitTime(5)).toBe(0);
  expect(bucket.waitTime(6)).toBeCloseTo(100); // burst can't exceed capacity
});
