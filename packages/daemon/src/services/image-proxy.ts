import { createHash } from "node:crypto";
import { promises as dns } from "node:dns";
import * as nodeFs from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net, { type LookupFunction } from "node:net";
import path from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import type { CacheImageCategory } from "@qouchpotato/protocol";
import { atomicWriteFile } from "../core/atomic-write.js";
import { type CachedFile, ImageIndex, type ImageMeta, type ImageRecord } from "./cache/image-index.js";

/**
 * Signed image proxy (PR 10): `GET /img/v1/:provider/:ref?exp=&sig=` serves artwork (posters, game covers,
 * photos) to the UIs without exposing provider API keys and without becoming an open proxy.
 *
 * - Only registered providers can be proxied; a provider maps a validated `ref` to an upstream URL. There is no
 *   way to proxy an arbitrary URL.
 * - SSRF guard: `http(s)` only, no userinfo, the host must be on the provider's allow-list, and IP literals as
 *   well as DNS results in loopback / private / link-local / metadata / multicast ranges are refused unless the
 *   provider was registered with `allowPrivateNetwork: true` (LAN servers such as Jellyfin or Immich). The request
 *   then connects to exactly the addresses that were checked (a second lookup could answer differently). Redirects
 *   are followed manually (max 2 hops) and every hop is checked again; provider headers (API keys) are only sent
 *   to the original origin.
 * - Only raster images are served (`image/jpeg|png|webp|avif|gif`, verified by magic bytes – never SVG or HTML),
 *   at most 10 MiB, with a 10 s upstream timeout.
 * - Disk LRU cache under `<dataDir>/cache/images/` (SHA-256 file names, no path traversal possible), with an index
 *   of what the files are (`cache/image-index.ts`).
 *
 * - Local providers (Steam artwork) serve files of their own `allowedLocalDirs` without any HTTP request: both the
 *   directory and the file are resolved with `realpath()` and the file must stay inside; same type and size limits.
 *
 * The registry is empty by default: providers (Jellyfin, Steam, Immich, …) register themselves in later PRs.
 */

export const ALLOWED_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/avif", "image/gif"] as const;
export type ImageContentType = (typeof ALLOWED_IMAGE_TYPES)[number];

export const DEFAULT_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const DEFAULT_IMAGE_TIMEOUT_MS = 10_000;
export const DEFAULT_IMAGE_CACHE_BYTES = 256 * 1024 * 1024;
export const MAX_IMAGE_REDIRECTS = 2;

/** Provider names: lower-case, URL-safe. */
export const PROVIDER_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const MAX_IMAGE_REF_LENGTH = 512;

export type ImageProxyErrorCode =
  | "unknown_provider"
  | "not_found"
  | "upstream_blocked"
  | "upstream_error"
  | "unsupported_type"
  | "too_large"
  | "upstream_timeout";

const ERROR_STATUS: Readonly<Record<ImageProxyErrorCode, number>> = Object.freeze({
  unknown_provider: 404,
  not_found: 404,
  upstream_blocked: 502,
  upstream_error: 502,
  unsupported_type: 502,
  too_large: 502,
  upstream_timeout: 504,
});

export class ImageProxyError extends Error {
  readonly status: number;
  constructor(
    readonly code: ImageProxyErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ImageProxyError";
    this.status = ERROR_STATUS[code];
  }
}

// ---------------------------------------------------------------------------
// SSRF: address classification
// ---------------------------------------------------------------------------

function ipv4ToInt(ip: string): number {
  const p = ip.split(".").map(Number);
  return (((p[0] ?? 0) << 24) | ((p[1] ?? 0) << 16) | ((p[2] ?? 0) << 8) | (p[3] ?? 0)) >>> 0;
}

/** [network, prefix length] of IPv4 ranges that must never be reached from the proxy. */
const BLOCKED_V4: readonly [string, number][] = [
  ["0.0.0.0", 8], // "this network", 0.0.0.0
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local incl. cloud metadata 169.254.169.254
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved + broadcast
];
const BLOCKED_V4_INT = BLOCKED_V4.map(([net4, bits]) => {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  // `>>> 0`: bitwise AND yields a signed int32, which would never match for networks ≥ 128.0.0.0.
  return { base: (ipv4ToInt(net4) & mask) >>> 0, mask };
});

function isBlockedIpv4(ip: string): boolean {
  const n = ipv4ToInt(ip);
  return BLOCKED_V4_INT.some(({ base, mask }) => (n & mask) >>> 0 === base);
}

/** 8 hextets of an IPv6 address (`null` if unparsable). Handles `::` and a trailing dotted IPv4 part. */
function parseIpv6(input: string): number[] | null {
  let ip = input.replace(/%.*$/, "").toLowerCase();
  const tail: number[] = [];
  const dotted = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
  if (dotted?.[1]) {
    if (!net.isIPv4(dotted[1])) return null;
    const n = ipv4ToInt(dotted[1]);
    tail.push(n >>> 16, n & 0xffff);
    ip = ip.slice(0, -dotted[1].length);
    if (ip.endsWith(":") && !ip.endsWith("::")) ip = ip.slice(0, -1);
  }
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const parse = (s: string): number[] | null => {
    if (s === "") return [];
    const parts = s.split(":");
    const out: number[] = [];
    for (const p of parts) {
      if (!/^[0-9a-f]{1,4}$/.test(p)) return null;
      out.push(Number.parseInt(p, 16));
    }
    return out;
  };
  const head = parse(halves[0] ?? "");
  const rest = halves.length === 2 ? parse(halves[1] ?? "") : [];
  if (!head || !rest) return null;
  const total = head.length + rest.length + tail.length;
  if (halves.length === 1 && total !== 8) return null;
  if (total > 8) return null;
  const zeros = new Array<number>(8 - total).fill(0);
  return [...head, ...zeros, ...rest, ...tail];
}

const v4FromHextets = (hi: number, lo: number): string => `${hi >>> 8}.${hi & 0xff}.${lo >>> 8}.${lo & 0xff}`;

function isBlockedIpv6(ip: string): boolean {
  const h = parseIpv6(ip);
  if (!h) return true; // unparsable: fail closed
  const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0, g = 0, i = 0] = h;
  const zero96 = a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0;
  if (zero96 && g === 0 && (i === 0 || i === 1)) return true; // :: and ::1
  if (zero96) return isBlockedIpv4(v4FromHextets(g, i)); // IPv4-compatible (deprecated)
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0xffff) return isBlockedIpv4(v4FromHextets(g, i)); // mapped
  if (a === 0x64 && b === 0xff9b && c === 0 && d === 0 && e === 0 && f === 0) return isBlockedIpv4(v4FromHextets(g, i)); // NAT64
  if (a === 0x2002) return isBlockedIpv4(v4FromHextets(b, c)); // 6to4
  if ((a & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((a & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((a & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
  if ((a & 0xff00) === 0xff00) return true; // multicast
  if (a === 0x2001 && b === 0x0db8) return true; // documentation
  if (a === 0x0100 && b === 0 && c === 0 && d === 0) return true; // discard prefix
  return false;
}

/**
 * True if `ip` is loopback, private, link-local (incl. the cloud metadata address), CGNAT, multicast, reserved or
 * unspecified – i.e. must not be reached by the proxy without `allowPrivateNetwork`. Non-IP input → `true`.
 */
export function isPrivateAddress(ip: string): boolean {
  const bare = ip.startsWith("[") && ip.endsWith("]") ? ip.slice(1, -1) : ip;
  const family = net.isIP(bare.replace(/%.*$/, ""));
  if (family === 4) return isBlockedIpv4(bare);
  if (family === 6) return isBlockedIpv6(bare);
  return true;
}

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

export interface ImageProviderTarget {
  /** Absolute `http(s)` URL of the image. */
  url: string;
  /** Extra request headers (e.g. an API key) – only sent to the origin of `url`, never to redirect targets. */
  headers?: Record<string, string>;
  /** Tried (same headers) if `url` answers 404, e.g. the route of an older server version. */
  fallbackUrl?: string;
}

export interface ImageProvider {
  /** Maps a ref to the upstream image; `null` (or a throw) for refs the provider does not accept → 404. */
  resolve(ref: string): ImageProviderTarget | null | Promise<ImageProviderTarget | null>;
  /** Host names the provider may fetch from (exact match, or `*.example.com` for sub-domains). Required. */
  allowedHosts: readonly string[] | (() => readonly string[]);
  /** Allow private/LAN addresses (local Jellyfin/Immich servers). Default `false`. */
  allowPrivateNetwork?: boolean;
  /** Asked before the disk cache as well: `false` → 404 even for an image that was fetched earlier. */
  accepts?(ref: string): boolean;
  /** Keep fetched images in the disk cache (default `true`), or in one of the provider's own. */
  cache?: boolean | DiskImageCache;
  /** Name and owners of an image for the cache menu; `null` = not known (right now). */
  describe?(ref: string): ImageDescription | null;
}

export type ImageDescription = Pick<ImageMeta, "title" | "profileIds">;

/** Provider of files on this machine: no URLs, no network, nothing outside `allowedLocalDirs`. */
export interface LocalImageProvider {
  /** Directories files may be served from. */
  allowedLocalDirs: readonly string[] | (() => readonly string[]);
  /** Maps a ref to an absolute file path; `null` (or a throw) for unknown refs → 404. */
  resolveLocalPath(ref: string): string | null | Promise<string | null>;
}

const isLocalProvider = (p: ImageProvider | LocalImageProvider): p is LocalImageProvider => "resolveLocalPath" in p;

export type LookupFn = (hostname: string) => Promise<readonly { address: string; family: number }[]>;

const defaultLookup: LookupFn = (hostname) => dns.lookup(hostname, { all: true, verbatim: true });

type CheckedAddress = { address: string; family: number };

/** GET that connects to one of `addresses` whatever the DNS says by now; `Host` and TLS still use the URL's name. */
export function pinnedGet(
  url: URL,
  init: { headers: Record<string, string>; signal: AbortSignal },
  addresses: readonly CheckedAddress[],
): Promise<Response> {
  const lookup: LookupFunction = (_hostname, options, callback) => {
    const wanted = addresses.filter((a) => !options.family || a.family === Number(options.family));
    const [first] = wanted;
    if (!first) callback(Object.assign(new Error("no address of this family"), { code: "ENOTFOUND" }), "");
    else if (options.all)
      callback(
        null,
        wanted.map(({ address, family }) => ({ address, family })),
      );
    else callback(null, first.address, first.family);
  };
  return new Promise((resolve, reject) => {
    // `agent: false`: a pooled connection might belong to an earlier lookup.
    const request = (url.protocol === "https:" ? https : http).get(url, { ...init, lookup, agent: false }, (res) => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(res.headers)) {
        if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
      }
      const status = res.statusCode ?? 502;
      const empty = status === 204 || status === 205 || status === 304;
      if (empty) res.resume();
      resolve(
        new Response(empty ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array<ArrayBuffer>>), {
          status,
          headers,
        }),
      );
    });
    request.on("error", reject);
  });
}

export interface ImageProxyOptions {
  /** `<dataDir>/cache/images`; `null` = no disk cache (memory-only runs). */
  cacheDir: string | null;
  maxCacheBytes?: number;
  maxBytes?: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
  /** DNS resolution used for the SSRF check (tests inject a fake). */
  lookup?: LookupFn;
  /** Disk cache file system (tests). */
  fs?: CacheFs;
  platform?: NodeJS.Platform;
}

export interface ProxiedImage {
  body: Buffer;
  contentType: ImageContentType;
  fromCache: boolean;
}

/** Content type from the leading bytes, or `null` for anything that is not an allowed raster image. */
export function sniffImageType(buf: Uint8Array): ImageContentType | null {
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png";
  }
  if (b.length >= 6 && /^GIF8[79]a$/.test(b.subarray(0, 6).toString("latin1"))) return "image/gif";
  if (
    b.length >= 12 &&
    b.subarray(0, 4).toString("latin1") === "RIFF" &&
    b.subarray(8, 12).toString("latin1") === "WEBP"
  ) {
    return "image/webp";
  }
  if (b.length >= 12 && b.subarray(4, 8).toString("latin1") === "ftyp") {
    const boxSize = Math.min(b.readUInt32BE(0), b.length, 64);
    const brands = b.subarray(8, Math.max(12, boxSize)).toString("latin1");
    if (/avif|avis/.test(brands)) return "image/avif";
  }
  return null;
}

function hostMatches(host: string, allowed: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return allowed.some((entry) => {
    const e = entry.trim().toLowerCase().replace(/\.$/, "");
    if (e === "") return false;
    if (e.startsWith("*.")) return h.endsWith(e.slice(1)) && h.length > e.length - 1;
    return h === e;
  });
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** True if `file` lies below `root` (both canonical). Also false for another drive / UNC share on Windows. */
export function isInside(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

export class ImageProxy {
  private readonly providers = new Map<string, ImageProvider | LocalImageProvider>();
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly lookup: LookupFn;
  readonly maxBytes: number;
  readonly timeoutMs: number;
  readonly cache: DiskImageCache | null;
  private readonly inflight = new Map<string, Promise<ProxiedImage>>();
  /** Caches of providers that are emptied together with the shared one. */
  private readonly reloadable = new Set<DiskImageCache>();
  /** Upstream requests made (incl. redirect hops) – diagnostics and tests. */
  upstreamRequests = 0;

  constructor(options: ImageProxyOptions) {
    this.fetchImpl = options.fetch;
    this.lookup = options.lookup ?? defaultLookup;
    this.maxBytes = options.maxBytes ?? DEFAULT_IMAGE_MAX_BYTES;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_IMAGE_TIMEOUT_MS;
    this.cache = options.cacheDir
      ? new DiskImageCache(options.cacheDir, {
          maxBytes: options.maxCacheBytes ?? DEFAULT_IMAGE_CACHE_BYTES,
          ...(options.fs ? { fs: options.fs } : {}),
          ...(options.platform ? { platform: options.platform } : {}),
        })
      : null;
  }

  /** Registers (or replaces) a provider. Names are lower-case `[a-z0-9_-]`, at most 32 characters. */
  registerProvider(name: string, provider: ImageProvider | LocalImageProvider): void {
    if (!PROVIDER_NAME_PATTERN.test(name)) throw new TypeError(`invalid image provider name "${name}"`);
    if (provider && isLocalProvider(provider)) {
      if (typeof provider.resolveLocalPath !== "function") {
        throw new TypeError("image provider needs a resolveLocalPath() function");
      }
      if (!provider.allowedLocalDirs) throw new TypeError("image provider needs allowedLocalDirs");
    } else {
      if (typeof provider?.resolve !== "function") throw new TypeError("image provider needs a resolve() function");
      if (!provider.allowedHosts) throw new TypeError("image provider needs allowedHosts");
    }
    this.providers.set(name, provider);
  }

  unregisterProvider(name: string): boolean {
    return this.providers.delete(name);
  }

  hasProvider(name: string): boolean {
    return this.providers.has(name);
  }

  get providerNames(): string[] {
    return [...this.providers.keys()];
  }

  /** Image for `provider` + `ref` from the cache or upstream. Throws {@link ImageProxyError}. */
  get(providerName: string, ref: string, options: { touch?: boolean } = {}): Promise<ProxiedImage> {
    const provider = this.providers.get(providerName);
    if (!provider) return Promise.reject(new ImageProxyError("unknown_provider", "Unknown image provider"));
    if (typeof ref !== "string" || ref === "" || ref.length > MAX_IMAGE_REF_LENGTH) {
      return Promise.reject(new ImageProxyError("not_found", "Invalid image reference"));
    }
    const key = imageKey(providerName, ref);
    const running = this.inflight.get(key);
    if (running) return running;
    const job = this.load(key, providerName, provider, ref, options).finally(() => this.inflight.delete(key));
    this.inflight.set(key, job);
    return job;
  }

  /** Loads a cached image from upstream again; the old file stays if that fails. */
  async refresh(providerName: string, ref: string): Promise<void> {
    const provider = this.providers.get(providerName);
    if (!provider) throw new ImageProxyError("unknown_provider", "Unknown image provider");
    await this.load(imageKey(providerName, ref), providerName, provider, ref, { force: true });
  }

  describe(providerName: string, ref: string): ImageDescription | null {
    const provider = this.providers.get(providerName);
    return provider && !isLocalProvider(provider) ? (provider.describe?.(ref) ?? null) : null;
  }

  /**
   * Empties the shared disk cache and those registered with {@link clearAlso} (not the other caches providers keep
   * for themselves); returns how many images.
   */
  async clearCache(): Promise<number> {
    const caches = [this.cache, ...this.reloadable].filter((c) => c !== null);
    const removed = await Promise.all(caches.map((cache) => cache.clear()));
    return removed.reduce((sum, n) => sum + n, 0);
  }

  /** A provider's own cache that {@link clearCache} empties too. */
  clearAlso(cache: DiskImageCache): void {
    this.reloadable.add(cache);
  }

  /** Where the images of a provider are kept right now, `null`: nowhere. */
  cacheFor(providerName: string): DiskImageCache | null {
    const provider = this.providers.get(providerName);
    return provider && !isLocalProvider(provider) ? this.cacheOf(provider) : null;
  }

  /**
   * If the image is in the cache: marks it as wanted, so that it is not evicted soon, and returns its size. `null`:
   * it would have to be loaded.
   */
  async keep(providerName: string, ref: string): Promise<number | null> {
    const cache = this.cacheFor(providerName);
    if (!cache) return null;
    const key = imageKey(providerName, ref);
    const bytes = await cache.keep(key);
    if (bytes !== null) await cache.describe(key, { provider: providerName, ref, ...this.describe(providerName, ref) });
    return bytes;
  }

  private cacheOf(provider: ImageProvider): DiskImageCache | null {
    if (provider.cache === false) return null;
    return typeof provider.cache === "object" ? provider.cache : this.cache;
  }

  /** A file of a local provider. It is local already, so it never goes through the disk cache. */
  private async loadLocal(provider: LocalImageProvider, ref: string): Promise<ProxiedImage> {
    const notFound = (): ImageProxyError => new ImageProxyError("not_found", "Image not found");
    let requested: string | null;
    try {
      requested = await provider.resolveLocalPath(ref);
    } catch {
      requested = null;
    }
    if (!requested || requested.includes("\0") || requested.split(/[\\/]/).includes("..")) throw notFound();
    const { allowedLocalDirs } = provider;
    const roots = typeof allowedLocalDirs === "function" ? allowedLocalDirs() : allowedLocalDirs;
    let body: Buffer;
    try {
      const file = await nodeFs.realpath(path.resolve(requested));
      let contained = false;
      for (const root of roots) {
        // A directory that does not exist contains nothing.
        const real = root === "" ? null : await nodeFs.realpath(path.resolve(root)).catch(() => null);
        contained ||= real !== null && isInside(real, file);
      }
      // Checked before opening: opening a FIFO would block.
      if (!contained || !(await nodeFs.stat(file)).isFile()) throw notFound();
      body = await this.readLocal(file);
    } catch (e) {
      throw e instanceof ImageProxyError ? e : notFound();
    }
    const contentType = sniffImageType(body);
    if (!contentType) throw new ImageProxyError("unsupported_type", "File is not an allowed image");
    return { body, contentType, fromCache: false };
  }

  private async readLocal(file: string): Promise<Buffer> {
    const handle = await nodeFs.open(file, "r");
    try {
      const { size } = await handle.stat();
      if (size > this.maxBytes) throw new ImageProxyError("too_large", "Image is too large");
      const buffer = Buffer.alloc(size);
      let read = 0;
      while (read < size) {
        const { bytesRead } = await handle.read(buffer, read, size - read, read);
        if (bytesRead === 0) break;
        read += bytesRead;
      }
      return buffer.subarray(0, read);
    } finally {
      await handle.close();
    }
  }

  private async load(
    key: string,
    name: string,
    provider: ImageProvider | LocalImageProvider,
    ref: string,
    { force = false, touch = true }: { force?: boolean; touch?: boolean },
  ): Promise<ProxiedImage> {
    if (isLocalProvider(provider)) return this.loadLocal(provider, ref);
    if (provider.accepts?.(ref) === false) throw new ImageProxyError("not_found", "Image not found");
    const cache = this.cacheOf(provider);
    const meta = (): ImageMeta => ({ provider: name, ref, ...provider.describe?.(ref) });
    const hit = force ? null : await cache?.get(key, { touch });
    if (hit) {
      if (touch) await cache?.describe(key, meta());
      return { ...hit, fromCache: true };
    }
    let target: ImageProviderTarget | null;
    try {
      target = await provider.resolve(ref);
    } catch {
      target = null;
    }
    if (!target) throw new ImageProxyError("not_found", "Image not found");
    const { fallbackUrl } = target;
    const sourceUrl = target.url;
    const image = await this.fetchUpstream(provider, target)
      .catch((e: unknown) => {
        if (!fallbackUrl || !(e instanceof ImageProxyError) || e.code !== "not_found") throw e;
        return this.fetchUpstream(provider, { ...target, url: fallbackUrl });
      })
      .catch(async (e: unknown) => {
        if (e instanceof ImageProxyError) await cache?.failed(key, { ...meta(), sourceUrl }, e.code).catch(() => {});
        throw e;
      });
    try {
      await cache?.put(key, image.contentType, image.body);
      await cache?.describe(key, { ...meta(), sourceUrl });
    } catch {
      /* caching is best effort */
    }
    return { ...image, fromCache: false };
  }

  /**
   * Throws `upstream_blocked` unless `url` is an allowed http(s) URL of the provider (incl. DNS check). Returns the
   * checked addresses the request must use, `null` if no lookup was needed.
   */
  async assertAllowedUrl(provider: ImageProvider, url: URL): Promise<readonly CheckedAddress[] | null> {
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new ImageProxyError("upstream_blocked", "Only http(s) upstream URLs are allowed");
    }
    if (url.username !== "" || url.password !== "") {
      throw new ImageProxyError("upstream_blocked", "Upstream URLs must not contain credentials");
    }
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const allowed = typeof provider.allowedHosts === "function" ? provider.allowedHosts() : provider.allowedHosts;
    if (!hostMatches(host, allowed)) {
      throw new ImageProxyError("upstream_blocked", "Upstream host is not allowed for this provider");
    }
    if (provider.allowPrivateNetwork === true) return null;
    if (net.isIP(host) !== 0) {
      if (isPrivateAddress(host)) throw new ImageProxyError("upstream_blocked", "Upstream address is not public");
      return null;
    }
    const lower = host.toLowerCase();
    if (lower === "localhost" || lower.endsWith(".localhost") || lower.endsWith(".local")) {
      throw new ImageProxyError("upstream_blocked", "Upstream address is not public");
    }
    let addresses: readonly CheckedAddress[];
    try {
      addresses = await this.lookup(host);
    } catch {
      throw new ImageProxyError("upstream_error", "Upstream host cannot be resolved");
    }
    if (addresses.length === 0 || addresses.some((a) => isPrivateAddress(a.address))) {
      throw new ImageProxyError("upstream_blocked", "Upstream address is not public");
    }
    return addresses;
  }

  private async fetchUpstream(
    provider: ImageProvider,
    target: ImageProviderTarget,
  ): Promise<{ body: Buffer; contentType: ImageContentType }> {
    let url: URL;
    try {
      url = new URL(target.url);
    } catch {
      throw new ImageProxyError("upstream_blocked", "Invalid upstream URL");
    }
    const origin = url.origin;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();
    try {
      for (let hop = 0; ; hop++) {
        const addresses = await this.assertAllowedUrl(provider, url);
        this.upstreamRequests++;
        const headers: Record<string, string> = {
          Accept: ALLOWED_IMAGE_TYPES.join(", "),
          ...(url.origin === origin ? target.headers : {}),
        };
        let res: Response;
        try {
          const init = { signal: controller.signal, headers };
          res =
            addresses && !this.fetchImpl
              ? await pinnedGet(url, init, addresses)
              : await (this.fetchImpl ?? globalThis.fetch)(url.toString(), { ...init, redirect: "manual" });
        } catch {
          if (controller.signal.aborted) throw new ImageProxyError("upstream_timeout", "Upstream timed out");
          throw new ImageProxyError("upstream_error", "Upstream request failed");
        }
        if (REDIRECT_STATUSES.has(res.status)) {
          await res.body?.cancel().catch(() => {});
          const location = res.headers.get("location");
          if (!location || hop >= MAX_IMAGE_REDIRECTS) {
            throw new ImageProxyError("upstream_error", "Too many or invalid upstream redirects");
          }
          try {
            url = new URL(location, url);
          } catch {
            throw new ImageProxyError("upstream_error", "Invalid upstream redirect");
          }
          continue;
        }
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          throw new ImageProxyError(
            res.status === 404 ? "not_found" : "upstream_error",
            `Upstream answered ${res.status}`,
          );
        }
        const declared = (res.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
        if (!(ALLOWED_IMAGE_TYPES as readonly string[]).includes(declared)) {
          await res.body?.cancel().catch(() => {});
          throw new ImageProxyError("unsupported_type", "Upstream content type is not an allowed image type");
        }
        const length = Number(res.headers.get("content-length"));
        if (Number.isFinite(length) && length > this.maxBytes) {
          await res.body?.cancel().catch(() => {});
          throw new ImageProxyError("too_large", "Upstream image is too large");
        }
        const body = await this.readLimited(res, controller);
        // The bytes must really be an allowed raster image: a mislabelled HTML/SVG document is never served.
        const sniffed = sniffImageType(body);
        if (!sniffed) throw new ImageProxyError("unsupported_type", "Upstream body is not an allowed image");
        return { body, contentType: sniffed };
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private async readLimited(res: Response, controller: AbortController): Promise<Buffer> {
    const reader = res.body?.getReader();
    if (!reader) return Buffer.alloc(0);
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > this.maxBytes) {
          await reader.cancel().catch(() => {});
          throw new ImageProxyError("too_large", "Upstream image is too large");
        }
        chunks.push(value);
      }
    } catch (e) {
      if (e instanceof ImageProxyError) throw e;
      if (controller.signal.aborted) throw new ImageProxyError("upstream_timeout", "Upstream timed out");
      throw new ImageProxyError("upstream_error", "Reading the upstream image failed");
    }
    return Buffer.concat(chunks, total);
  }
}

// ---------------------------------------------------------------------------
// Disk LRU cache
// ---------------------------------------------------------------------------

export type CacheFs = Pick<
  typeof nodeFs,
  "readFile" | "readdir" | "stat" | "unlink" | "mkdir" | "utimes" | "open" | "rename"
>;

const EXT_BY_TYPE: Readonly<Record<ImageContentType, string>> = Object.freeze({
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/gif": "gif",
});
const TYPE_BY_EXT: Readonly<Record<string, ImageContentType>> = Object.freeze(
  Object.fromEntries(Object.entries(EXT_BY_TYPE).map(([t, e]) => [e, t as ImageContentType])),
);
const CACHE_FILE_PATTERN = /^([0-9a-f]{64})\.(jpg|png|webp|avif|gif)$/;
const CACHE_FILE_MODE = 0o600;

interface CacheEntry {
  file: string;
  size: number;
  contentType: ImageContentType;
  mtime: number;
}

const asCached = ({ size, contentType, mtime }: CacheEntry): CachedFile => ({
  bytes: size,
  mimeType: contentType,
  mtime,
});

const imageKey = (provider: string, ref: string): string =>
  createHash("sha256").update(`${provider}\u0000${ref}`, "utf8").digest("hex");

/** A file of the cache, or a download that failed (`record.error`, no bytes). */
export interface CachedImage {
  key: string;
  category: CacheImageCategory;
  record: ImageRecord | null;
  bytes: number;
  mimeType: string | null;
  createdAt: number;
  lastAccessedAt: number;
}

/**
 * Size-bounded LRU cache of image files. File names are `<sha256 hex>.<ext>` (the key is a hash, so neither the
 * provider nor the ref can influence the path). The LRU order survives restarts via the files' mtime, which is
 * refreshed on every hit.
 */
export class DiskImageCache {
  readonly dir: string;
  private limit: number;
  private readonly fs: CacheFs;
  private readonly platform: NodeJS.Platform | undefined;
  /** Insertion order = LRU order (oldest first). */
  private readonly index = new Map<string, CacheEntry>();
  private total = 0;
  private ready: Promise<void> | null = null;
  private readonly meta: ImageIndex;
  private readonly category: CacheImageCategory;

  constructor(
    dir: string,
    options: { maxBytes?: number; fs?: CacheFs; platform?: NodeJS.Platform; category?: CacheImageCategory } = {},
  ) {
    this.dir = dir;
    this.limit = options.maxBytes ?? DEFAULT_IMAGE_CACHE_BYTES;
    this.fs = options.fs ?? nodeFs;
    this.platform = options.platform;
    this.category = options.category ?? "other_images";
    this.meta = new ImageIndex({
      dir,
      category: this.category,
      fs: this.fs,
      ...(options.platform ? { platform: options.platform } : {}),
    });
  }

  get maxBytes(): number {
    return this.limit;
  }

  /** A smaller limit deletes the least recently used images right away. */
  async setMaxBytes(maxBytes: number): Promise<void> {
    if (maxBytes === this.limit) return;
    this.limit = maxBytes;
    // Not read yet: reading evicts by itself.
    if (!this.ready) return;
    await this.ready;
    await this.evict();
  }

  /** Makes an image the most recently used one without reading it; returns its size, `null` if it is not there. */
  async keep(key: string): Promise<number | null> {
    await this.init();
    const entry = this.index.get(key);
    if (!entry) return null;
    this.index.delete(key);
    this.index.set(key, entry);
    const now = new Date();
    await this.fs.utimes(entry.file, now, now).catch(() => {});
    entry.mtime = now.getTime();
    return entry.size;
  }

  get totalBytes(): number {
    return this.total;
  }

  get size(): number {
    return this.index.size;
  }

  keys(): string[] {
    return [...this.index.keys()];
  }

  private init(): Promise<void> {
    this.ready ??= (async () => {
      await this.fs.mkdir(this.dir, { recursive: true });
      const found: { key: string; entry: CacheEntry }[] = [];
      for (const name of (await this.fs.readdir(this.dir)).map(String)) {
        const m = CACHE_FILE_PATTERN.exec(name);
        const file = path.join(this.dir, name);
        if (!m) {
          // Left-over temp files of an interrupted write.
          if (name.endsWith(".tmp")) await this.fs.unlink(file).catch(() => {});
          continue;
        }
        try {
          const st = await this.fs.stat(file);
          if (!st.isFile()) continue;
          const contentType = TYPE_BY_EXT[m[2] as string] as ImageContentType;
          found.push({ key: m[1] as string, entry: { file, size: st.size, contentType, mtime: st.mtimeMs } });
        } catch {
          /* vanished */
        }
      }
      found.sort((a, b) => a.entry.mtime - b.entry.mtime);
      for (const f of found) {
        const old = this.index.get(f.key);
        if (old) this.total -= old.size;
        this.index.set(f.key, f.entry);
        this.total += f.entry.size;
      }
      await this.meta.load(new Map([...this.index].map(([key, entry]) => [key, asCached(entry)])));
      await this.evict();
    })();
    return this.ready;
  }

  /** `touch: false` (previews of the cache menu) leaves the order of use as it is. */
  async get(
    key: string,
    { touch = true }: { touch?: boolean } = {},
  ): Promise<{ body: Buffer; contentType: ImageContentType } | null> {
    await this.init();
    const entry = this.index.get(key);
    if (!entry) return null;
    let body: Buffer;
    try {
      body = await this.fs.readFile(entry.file);
    } catch {
      this.index.delete(key);
      this.total -= entry.size;
      this.meta.delete(key);
      return null;
    }
    if (!touch) return { body, contentType: entry.contentType };
    // Most recently used: move to the end, persist the order via mtime (best effort).
    this.index.delete(key);
    this.index.set(key, entry);
    const now = new Date();
    await this.fs.utimes(entry.file, now, now).catch(() => {});
    const writtenAt = entry.mtime;
    entry.mtime = now.getTime();
    this.meta.used(key, asCached(entry), writtenAt);
    return { body, contentType: entry.contentType };
  }

  async put(key: string, contentType: ImageContentType, body: Buffer): Promise<void> {
    if (!/^[0-9a-f]{64}$/.test(key)) throw new TypeError("cache key must be a sha256 hex digest");
    await this.init();
    if (body.length > this.maxBytes) return;
    const file = path.join(this.dir, `${key}.${EXT_BY_TYPE[contentType]}`);
    await atomicWriteFile(file, body, {
      mode: CACHE_FILE_MODE,
      fs: this.fs,
      ...(this.platform ? { platform: this.platform } : {}),
    });
    const old = this.index.get(key);
    if (old) {
      this.index.delete(key);
      this.total -= old.size;
      if (old.file !== file) await this.fs.unlink(old.file).catch(() => {});
    }
    const entry = { file, size: body.length, contentType, mtime: Date.now() };
    this.index.set(key, entry);
    this.total += body.length;
    this.meta.stored(key, asCached(entry));
    await this.evict();
  }

  /** Deletes every image; returns how many there were. */
  async clear(): Promise<number> {
    await this.init();
    const count = this.index.size;
    await this.evict(-1);
    for (const key of [...this.meta.entries().keys()]) this.meta.delete(key);
    return count;
  }

  /** Everything in the cache, and the downloads that failed. */
  async list(): Promise<CachedImage[]> {
    await this.init();
    const files = [...this.index].map(([key, entry]): CachedImage => {
      const record = this.meta.get(key) ?? null;
      return {
        key,
        category: record?.category ?? this.category,
        record,
        bytes: entry.size,
        mimeType: entry.contentType,
        createdAt: record?.created_at ?? entry.mtime,
        lastAccessedAt: record?.last_accessed_at ?? entry.mtime,
      };
    });
    const failed = [...this.meta.entries()]
      .filter(([key, record]) => record.error !== null && !this.index.has(key))
      .map(([key, record]) => ({
        key,
        category: record.category,
        record,
        bytes: 0,
        mimeType: null,
        createdAt: record.created_at,
        lastAccessedAt: record.last_accessed_at,
      }));
    return [...files, ...failed];
  }

  /** Deletes one image; `false`: the file is in use and stays. */
  async remove(key: string): Promise<boolean> {
    await this.init();
    const entry = this.index.get(key);
    if (entry) {
      try {
        await this.fs.unlink(entry.file);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") return false;
      }
      this.index.delete(key);
      this.total -= entry.size;
    }
    this.meta.delete(key);
    return true;
  }

  async describe(key: string, meta: ImageMeta): Promise<void> {
    await this.init();
    this.meta.describe(key, meta);
  }

  /** Remembers a download that failed; a file that is there already stays what it is. */
  async failed(key: string, meta: ImageMeta, error: string): Promise<void> {
    await this.init();
    if (!this.index.has(key)) this.meta.failed(key, meta, error);
  }

  /** Writes pending changes of the index now. */
  flush(): Promise<void> {
    return this.meta.flush();
  }

  private async evict(maxBytes = this.maxBytes): Promise<void> {
    while (this.total > maxBytes) {
      const oldest = this.index.keys().next();
      if (oldest.done) break;
      const entry = this.index.get(oldest.value) as CacheEntry;
      this.index.delete(oldest.value);
      this.total -= entry.size;
      this.meta.delete(oldest.value);
      await this.fs.unlink(entry.file).catch(() => {});
    }
  }
}
