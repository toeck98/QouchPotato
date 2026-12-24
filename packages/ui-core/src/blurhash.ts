/**
 * BlurHash decoder (https://blurha.sh, algorithm published by Wolt under the MIT license), written from the format
 * description without a runtime dependency. A BlurHash is a base-83 string holding the DC colour and a few AC
 * components of a 2D cosine transform – enough for a blurred placeholder while the real image loads.
 */

const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~";
/** Placeholders are tiny; anything larger is a caller mistake that would block the UI thread. */
const MAX_SIZE = 256;

/** Value of a base-83 string, `-1` if it contains a foreign character. */
function decode83(text: string): number {
  let value = 0;
  for (const char of text) {
    const digit = ALPHABET.indexOf(char);
    if (digit < 0) return -1;
    value = value * 83 + digit;
  }
  return value;
}

function srgbToLinear(value: number): number {
  const v = value / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

function linearToSrgb(value: number): number {
  const v = Math.min(1, Math.max(0, value));
  return Math.round((v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055) * 255);
}

const signedSquare = (value: number): number => Math.sign(value) * value * value;

const isSize = (n: number): boolean => Number.isInteger(n) && n > 0 && n <= MAX_SIZE;

/** RGBA pixels (row by row) of a BlurHash; `null` for an invalid hash or size. `punch` > 1 raises the contrast. */
export function decodeBlurHash(hash: string, width: number, height: number, punch = 1): Uint8ClampedArray | null {
  if (typeof hash !== "string" || hash.length < 6 || !isSize(width) || !isSize(height)) return null;
  if (decode83(hash) < 0) return null;
  const sizeFlag = decode83(hash.slice(0, 1));
  const componentsX = (sizeFlag % 9) + 1;
  const componentsY = Math.floor(sizeFlag / 9) + 1;
  if (componentsY > 9 || hash.length !== 4 + 2 * componentsX * componentsY) return null;

  const maxAc = ((decode83(hash.slice(1, 2)) + 1) / 166) * punch;
  const dc = decode83(hash.slice(2, 6));
  if (dc > 0xffffff) return null;
  const colors: [number, number, number][] = [
    [srgbToLinear(dc >> 16), srgbToLinear((dc >> 8) & 255), srgbToLinear(dc & 255)],
  ];
  for (let i = 1; i < componentsX * componentsY; i++) {
    const ac = decode83(hash.slice(4 + i * 2, 6 + i * 2));
    if (ac >= 19 ** 3) return null;
    const channel = (quantized: number): number => signedSquare((quantized - 9) / 9) * maxAc;
    colors.push([channel(Math.floor(ac / 361)), channel(Math.floor(ac / 19) % 19), channel(ac % 19)]);
  }

  const basis = (components: number, size: number): number[][] =>
    Array.from({ length: size }, (_p, pos) =>
      Array.from({ length: components }, (_c, k) => Math.cos((Math.PI * k * pos) / size)),
    );
  const cosX = basis(componentsX, width);
  const cosY = basis(componentsY, height);

  const pixels = new Uint8ClampedArray(width * height * 4);
  let offset = 0;
  for (const rowCos of cosY) {
    for (const colCos of cosX) {
      let r = 0;
      let g = 0;
      let b = 0;
      let i = 0;
      for (const cy of rowCos) {
        for (const cx of colCos) {
          const color = colors[i++] as [number, number, number];
          const weight = cx * cy;
          r += color[0] * weight;
          g += color[1] * weight;
          b += color[2] * weight;
        }
      }
      pixels[offset++] = linearToSrgb(r);
      pixels[offset++] = linearToSrgb(g);
      pixels[offset++] = linearToSrgb(b);
      pixels[offset++] = 255;
    }
  }
  return pixels;
}

const BMP_HEADER_BYTES = 54;

/** Uncompressed 24-bit BMP: needs no canvas, so it also works before the first paint and in jsdom. */
function encodeBmp(pixels: Uint8ClampedArray, width: number, height: number): Uint8Array {
  const stride = Math.ceil((width * 3) / 4) * 4;
  const bytes = new Uint8Array(BMP_HEADER_BYTES + stride * height);
  const view = new DataView(bytes.buffer);
  bytes[0] = 0x42; // "BM"
  bytes[1] = 0x4d;
  view.setUint32(2, bytes.length, true);
  view.setUint32(10, BMP_HEADER_BYTES, true);
  view.setUint32(14, 40, true); // BITMAPINFOHEADER
  view.setInt32(18, width, true);
  view.setInt32(22, -height, true); // negative: rows from top to bottom
  view.setUint16(26, 1, true);
  view.setUint16(28, 24, true);
  view.setUint32(34, stride * height, true);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const from = (y * width + x) * 4;
      const to = BMP_HEADER_BYTES + y * stride + x * 3;
      bytes[to] = pixels[from + 2] as number;
      bytes[to + 1] = pixels[from + 1] as number;
      bytes[to + 2] = pixels[from] as number;
    }
  }
  return bytes;
}

const URL_CACHE_SIZE = 200;
const urlCache = new Map<string, string>();

/** `data:` URL of the blurred placeholder (default 32 × 18); `null` for a missing or invalid hash. Memoised. */
export function blurHashToDataUrl(hash: string | null | undefined, width = 32, height = 18): string | null {
  if (!hash) return null;
  const key = `${width}x${height}:${hash}`;
  const cached = urlCache.get(key);
  if (cached !== undefined) return cached;
  const pixels = decodeBlurHash(hash, width, height);
  if (!pixels || typeof btoa !== "function") return null;
  let binary = "";
  for (const byte of encodeBmp(pixels, width, height)) binary += String.fromCharCode(byte);
  const url = `data:image/bmp;base64,${btoa(binary)}`;
  for (const oldest of urlCache.keys()) {
    if (urlCache.size < URL_CACHE_SIZE) break;
    urlCache.delete(oldest);
  }
  urlCache.set(key, url);
  return url;
}
