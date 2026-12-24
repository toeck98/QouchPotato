import { describe, expect, it } from "vitest";
import { blurHashToDataUrl, decodeBlurHash } from "../src/index.js";

const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~";

function encode83(value: number, length: number): string {
  let out = "";
  for (let i = 1; i <= length; i++) out += ALPHABET[Math.floor(value / 83 ** (length - i)) % 83];
  return out;
}

/** Hash from its parts: AC values are quantised triples (0–18, 9 = zero). */
function makeHash(x: number, y: number, maxAc: number, rgb: number, ac: [number, number, number][] = []): string {
  const zero: [number, number, number] = [9, 9, 9];
  const parts = Array.from({ length: x * y - 1 }, (_v, i) => ac[i] ?? zero);
  return (
    encode83(x - 1 + (y - 1) * 9, 1) +
    encode83(maxAc, 1) +
    encode83(rgb, 4) +
    parts.map(([r, g, b]) => encode83(r * 361 + g * 19 + b, 2)).join("")
  );
}

const pixel = (data: Uint8ClampedArray | null, index: number) =>
  Array.from(data?.slice(index * 4, index * 4 + 4) ?? []);

describe("decodeBlurHash", () => {
  it("a single component is a flat colour (sRGB round trip)", () => {
    const data = decodeBlurHash(makeHash(1, 1, 0, 0x336699), 4, 3);
    expect(data).toBeInstanceOf(Uint8ClampedArray);
    expect(data).toHaveLength(4 * 3 * 4);
    for (let i = 0; i < 12; i++) expect(pixel(data, i)).toEqual([0x33, 0x66, 0x99, 255]);
  });

  it("zero AC components do not change the colour", () => {
    const data = decodeBlurHash(makeHash(4, 3, 82, 0x808080), 8, 5);
    for (let i = 0; i < 40; i++) expect(pixel(data, i)).toEqual([128, 128, 128, 255]);
  });

  it("horizontal and vertical components run along the right axis, per channel", () => {
    // Red falls from left to right, green and blue stay flat.
    const horizontal = decodeBlurHash(makeHash(2, 1, 40, 0x808080, [[18, 9, 9]]), 8, 2);
    const reds = Array.from({ length: 8 }, (_v, x) => pixel(horizontal, x)[0] as number);
    expect([...reds].sort((a, b) => b - a)).toEqual(reds);
    expect(reds[0]).toBeGreaterThan(128);
    expect(reds[7]).toBeLessThan(128);
    expect(pixel(horizontal, 0).slice(1, 3)).toEqual([128, 128]);
    expect(pixel(horizontal, 8)).toEqual(pixel(horizontal, 0)); // second row
    // Exact value at x = 0 (cos 0 = 1): linear 0x80 plus the full amplitude (40 + 1) / 166.
    const linear = ((128 / 255 + 0.055) / 1.055) ** 2.4 + 41 / 166;
    expect(reds[0]).toBe(Math.round((1.055 * linear ** (1 / 2.4) - 0.055) * 255));

    const vertical = decodeBlurHash(makeHash(1, 2, 40, 0x808080, [[9, 9, 0]]), 2, 8);
    expect(pixel(vertical, 0)[2]).toBeLessThan(128);
    expect(pixel(vertical, 15)[2]).toBeGreaterThan(128);
    expect(pixel(vertical, 1)).toEqual(pixel(vertical, 0));
  });

  it("punch scales the contrast and out-of-range colours are clamped", () => {
    const hash = makeHash(2, 1, 20, 0x808080, [[18, 18, 18]]);
    const [soft, hard] = [decodeBlurHash(hash, 8, 1), decodeBlurHash(hash, 8, 1, 3)];
    expect(pixel(hard, 0)[0]).toBeGreaterThan(pixel(soft, 0)[0] as number);
    expect(pixel(decodeBlurHash(hash, 8, 1, 1000), 0)).toEqual([255, 255, 255, 255]);
    expect(pixel(decodeBlurHash(hash, 8, 1, 1000), 7)).toEqual([0, 0, 0, 255]);
  });

  it.each([
    ["empty", ""],
    ["too short", "00000"],
    ["wrong length for its component count", `${makeHash(1, 1, 0, 0)}0`],
    ["missing components", makeHash(4, 3, 0, 0).slice(0, -2)],
    ["foreign characters", '00000"'],
    ["non-ASCII characters", "00000ä"],
    ["an impossible size flag", `~${"0".repeat(5)}`],
    ["a colour beyond 24 bit", "00~~~~"],
    ["an AC value out of range", `${makeHash(2, 1, 0, 0).slice(0, 6)}~~`],
  ])("rejects a hash that is %s", (_name, hash) => {
    expect(decodeBlurHash(hash, 4, 4)).toBeNull();
    expect(blurHashToDataUrl(hash)).toBeNull();
  });

  it("rejects invalid sizes and non-strings", () => {
    const hash = makeHash(1, 1, 0, 0);
    for (const [w, h] of [
      [0, 4],
      [4, -1],
      [1.5, 4],
      [Number.NaN, 4],
      [257, 4],
    ] as const) {
      expect(decodeBlurHash(hash, w, h)).toBeNull();
    }
    expect(decodeBlurHash(undefined as unknown as string, 4, 4)).toBeNull();
  });
});

describe("blurHashToDataUrl", () => {
  it("encodes a top-down 24-bit BMP without a canvas (works in jsdom)", () => {
    const url = blurHashToDataUrl(makeHash(1, 1, 0, 0x112233), 3, 2);
    expect(url).toMatch(/^data:image\/bmp;base64,/);
    const bytes = Uint8Array.from(atob((url as string).split(",")[1] as string), (c) => c.charCodeAt(0));
    const view = new DataView(bytes.buffer);
    expect(String.fromCharCode(bytes[0] as number, bytes[1] as number)).toBe("BM");
    expect(view.getUint32(2, true)).toBe(bytes.length);
    expect([view.getInt32(18, true), view.getInt32(22, true)]).toEqual([3, -2]);
    expect(bytes.length).toBe(54 + 12 * 2); // rows are padded to 4 bytes
    expect([...bytes.slice(54, 57)]).toEqual([0x33, 0x22, 0x11]); // BGR
    expect([...bytes.slice(66, 69)]).toEqual([0x33, 0x22, 0x11]); // second row
  });

  it("defaults to 32 × 18, memoises and tolerates a missing hash", () => {
    const hash = makeHash(1, 1, 0, 0x445566);
    const url = blurHashToDataUrl(hash);
    expect(blurHashToDataUrl(hash, 32, 18)).toBe(url);
    expect(blurHashToDataUrl(hash, 16, 9)).not.toBe(url);
    expect(blurHashToDataUrl(undefined)).toBeNull();
    expect(blurHashToDataUrl(null)).toBeNull();
  });
});
