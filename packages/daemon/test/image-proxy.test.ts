/** PR 10: signed image proxy – signature checks, provider registry, SSRF guard, MIME/size limits, disk LRU cache. */
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DaemonApiServer,
  ImageProxy,
  ImageProxyError,
  isPrivateAddress,
  pinnedGet,
  sniffImageType,
  StateStore,
  type DaemonApiDeps,
  type ImageProvider,
  type LookupFn,
} from "../src/index.js";

const MASTER = ["image", "proxy", "test"].join("-");
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 1)]);
const GIF = Buffer.concat([Buffer.from("GIF89a", "latin1"), Buffer.alloc(16, 2)]);
const WEBP = Buffer.concat([Buffer.from("RIFF", "latin1"), Buffer.alloc(4), Buffer.from("WEBPVP8 ", "latin1")]);
const AVIF = Buffer.concat([Buffer.from([0, 0, 0, 0x1c]), Buffer.from("ftypavif", "latin1"), Buffer.alloc(16)]);

let dir: string;
let api: DaemonApiServer | null = null;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "qp-img-"));
});
afterEach(async () => {
  vi.useRealTimers();
  await api?.stop();
  api = null;
  rmSync(dir, { recursive: true, force: true });
});

type Route = () => Response;

/** Fake upstream: URL → response factory; records every request. */
function fakeUpstream(routes: Record<string, Route>) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, headers: { ...(init?.headers as Record<string, string>) } });
    expect(init?.redirect).toBe("manual");
    const route = routes[url];
    return route ? route() : new Response("missing", { status: 404 });
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, calls, mock: fetch };
}

const image =
  (body: Buffer, type = "image/png", headers: Record<string, string> = {}) =>
  () =>
    new Response(new Uint8Array(body), { status: 200, headers: { "content-type": type, ...headers } });

/** DNS fake: public answer for everything except the listed names. */
const lookup: LookupFn = async (host) => {
  const table: Record<string, string> = {
    "rebind.example.com": "10.0.0.5",
    "metadata.example.com": "169.254.169.254",
    "v6local.example.com": "::1",
  };
  return [{ address: table[host] ?? "93.184.215.14", family: table[host]?.includes(":") ? 6 : 4 }];
};

/** Provider whose ref is the full upstream URL (tests only – real providers map ids to URLs). */
const urlProvider = (allowedHosts: string[], extra: Partial<ImageProvider> = {}): ImageProvider => ({
  resolve: (ref) => ({ url: ref }),
  allowedHosts,
  ...extra,
});

function makeProxy(routes: Record<string, Route>, options: { maxCacheBytes?: number; maxBytes?: number } = {}) {
  const upstream = fakeUpstream(routes);
  const proxy = new ImageProxy({
    cacheDir: path.join(dir, "cache", "images"),
    fetch: upstream.fetch,
    lookup,
    ...options,
  });
  return { proxy, upstream };
}

function makeApi(proxy: ImageProxy) {
  const state = new StateStore();
  api = new DaemonApiServer({ server: { host: "127.0.0.1", port: 0, auth_token: MASTER } }, {
    state,
    apps: { launch: vi.fn() },
    input: { routeKey: vi.fn(), sendText: vi.fn() },
    vpn: { connect: vi.fn(), disconnect: vi.fn() },
    ambilight: { applyState: vi.fn(), handleTvStandby: vi.fn(), handleTvWake: vi.fn() },
    cec: { powerOnTv: vi.fn(() => true), standbyTv: vi.fn(() => true) },
    power: { suspend: vi.fn(), reboot: vi.fn(), poweroff: vi.fn() },
    imageProxy: proxy,
    rateLimit: false,
  } as unknown as DaemonApiDeps);
  return api;
}

// ---------------------------------------------------------------------------
// Route: signatures and providers
// ---------------------------------------------------------------------------

describe("GET /img/v1/:provider/:ref", () => {
  const COVER = "https://img.example.com/covers/570.png";

  function setup() {
    const { proxy, upstream } = makeProxy({ [COVER]: image(PNG) });
    proxy.registerProvider("steam", {
      resolve: (ref) => (/^\d+$/.test(ref) ? { url: `https://img.example.com/covers/${ref}.png` } : null),
      allowedHosts: ["img.example.com"],
    });
    return { api: makeApi(proxy), upstream, proxy };
  }

  it("serves a signed image without a bearer token, with safe headers", async () => {
    const { api } = setup();
    const url = api.mediaSigner.buildSignedPath("img", "steam", "570", 600);
    const res = await api.app.inject({ method: "GET", url });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("image/png");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["content-security-policy"]).toBe("default-src 'none'; sandbox");
    const maxAge = Number(/^private, max-age=(\d+)$/.exec(String(res.headers["cache-control"]))?.[1]);
    expect(maxAge).toBeGreaterThan(590);
    expect(maxAge).toBeLessThanOrEqual(600);
    expect(res.rawPayload.equals(PNG)).toBe(true);
  });

  it("caps max-age at one day for long-lived signatures", async () => {
    const { api } = setup();
    const url = api.mediaSigner.buildSignedPath("img", "steam", "570", 3 * 86_400);
    const res = await api.app.inject({ method: "GET", url });
    expect(res.headers["cache-control"]).toBe("private, max-age=86400");
  });

  it("returns 403 for missing, invalid, tampered or expired signatures", async () => {
    const { api, upstream } = setup();
    const good = new URL(api.mediaSigner.buildSignedPath("img", "steam", "570", 60), "http://x");
    const exp = good.searchParams.get("exp") as string;
    const sig = good.searchParams.get("sig") as string;
    for (const url of [
      "/img/v1/steam/570",
      `/img/v1/steam/570?exp=${exp}`,
      `/img/v1/steam/570?sig=${sig}`,
      `/img/v1/steam/570?exp=${exp}&sig=${sig.slice(1)}A`,
      `/img/v1/steam/571?exp=${exp}&sig=${sig}`,
      `/img/v1/steam/570?exp=${Number(exp) + 1}&sig=${sig}`,
      `/img/v1/steam/570?exp=${exp}&sig=${sig}&exp=${exp}`,
    ]) {
      const res = await api.app.inject({ method: "GET", url });
      expect(res.statusCode, url).toBe(403);
      expect(res.json().error).toBe("invalid_signature");
    }
    // A video signature is no image signature.
    const v = api.mediaSigner.sign("video", "steam:570", 60);
    expect(
      (await api.app.inject({ method: "GET", url: `/img/v1/steam/570?exp=${v.exp}&sig=${v.sig}` })).statusCode,
    ).toBe(403);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 61_000);
    expect((await api.app.inject({ method: "GET", url: `${good.pathname}${good.search}` })).statusCode).toBe(403);
    expect(upstream.calls).toEqual([]);
  });

  it("returns 404 for unknown providers and refs the provider rejects", async () => {
    const { api } = setup();
    const unknown = await api.app.inject({ method: "GET", url: api.mediaSigner.buildSignedPath("img", "nope", "1") });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().error).toBe("unknown_provider");
    const rejected = await api.app.inject({
      method: "GET",
      url: api.mediaSigner.buildSignedPath("img", "steam", "../../etc/passwd"),
    });
    expect(rejected.statusCode).toBe(404);
    expect(rejected.json().error).toBe("not_found");
  });

  it("applies the Host allow-list", async () => {
    const { api } = setup();
    const res = await api.app.inject({
      method: "GET",
      url: api.mediaSigner.buildSignedPath("img", "steam", "570"),
      headers: { host: "evil.example" },
    });
    expect(res.statusCode).toBe(400);
  });

  it("has an empty provider registry by default (no network access)", () => {
    expect(new ImageProxy({ cacheDir: null }).providerNames).toEqual([]);
    expect(() => new ImageProxy({ cacheDir: null }).registerProvider("Bad Name", urlProvider(["x"]))).toThrow();
  });
});

// ---------------------------------------------------------------------------
// SSRF
// ---------------------------------------------------------------------------

describe("SSRF protection", () => {
  it.each([
    "127.0.0.1",
    "127.1.2.3",
    "0.0.0.0",
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.10",
    "169.254.169.254",
    "100.64.0.1",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "ff02::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:a9fe:a9fe",
    "64:ff9b::a00:1",
    "2002:c0a8:0101::1",
    "not-an-ip",
  ])("classifies %s as private", (ip) => {
    expect(isPrivateAddress(ip)).toBe(true);
  });

  it.each(["93.184.215.14", "8.8.8.8", "172.32.0.1", "2606:4700::1111", "::ffff:8.8.8.8"])(
    "classifies %s as public",
    (ip) => {
      expect(isPrivateAddress(ip)).toBe(false);
    },
  );

  const blocked = [
    ["loopback", "http://127.0.0.1/a.png"],
    ["metadata", "http://169.254.169.254/latest/meta-data"],
    ["10.x", "http://10.0.0.1/a.png"],
    ["192.168.x", "http://192.168.1.10/a.png"],
    ["IPv6 loopback", "http://[::1]/a.png"],
    ["IPv4 shorthand of loopback", "http://2130706433/a.png"],
    ["localhost", "http://localhost/a.png"],
    ["DNS rebinding to 10.x", "http://rebind.example.com/a.png"],
    ["DNS to metadata", "http://metadata.example.com/a.png"],
    ["DNS to ::1", "http://v6local.example.com/a.png"],
    ["ftp scheme", "ftp://img.example.com/a.png"],
    ["file scheme", "file:///etc/passwd"],
    ["userinfo", "http://user:pw@img.example.com/a.png"],
    ["host not on the allow-list", "https://other.example.org/a.png"],
  ] as const;

  it.each(blocked)("blocks %s", async (_label, url) => {
    const { proxy, upstream } = makeProxy({ [url]: image(PNG) });
    proxy.registerProvider(
      "t",
      urlProvider([
        "img.example.com",
        "127.0.0.1",
        "169.254.169.254",
        "10.0.0.1",
        "192.168.1.10",
        "::1",
        "127.0.0.1",
        "localhost",
        "rebind.example.com",
        "metadata.example.com",
        "v6local.example.com",
      ]),
    );
    await expect(proxy.get("t", url)).rejects.toMatchObject({ code: "upstream_blocked", status: 502 });
    expect(upstream.calls).toEqual([]);
  });

  it("blocks redirects to private addresses and to hosts off the allow-list, max 2 hops", async () => {
    const start = "https://img.example.com/a.png";
    const { proxy, upstream } = makeProxy({
      [start]: () => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest" } }),
      "https://img.example.com/b.png": () =>
        new Response(null, { status: 301, headers: { location: "https://evil.example.org/x.png" } }),
      "https://img.example.com/c.png": () => new Response(null, { status: 302, headers: { location: "/d.png" } }),
      "https://img.example.com/d.png": () =>
        new Response(null, { status: 307, headers: { location: "https://cdn.example.com/e.png" } }),
      "https://cdn.example.com/e.png": () =>
        new Response(null, { status: 308, headers: { location: "https://cdn.example.com/f.png" } }),
      "https://cdn.example.com/f.png": image(PNG),
    });
    proxy.registerProvider("t", urlProvider(["img.example.com", "*.example.com"], { cache: false }));
    await expect(proxy.get("t", start)).rejects.toMatchObject({ code: "upstream_blocked" });
    await expect(proxy.get("t", "https://img.example.com/b.png")).rejects.toMatchObject({ code: "upstream_blocked" });
    await expect(proxy.get("t", "https://img.example.com/c.png")).rejects.toMatchObject({ code: "upstream_error" });
    expect(upstream.calls.map((c) => c.url)).not.toContain("https://cdn.example.com/f.png");
  });

  it("follows up to 2 allowed redirects and sends provider headers only to the original origin", async () => {
    const { proxy, upstream } = makeProxy({
      "https://img.example.com/a.png": () =>
        new Response(null, { status: 302, headers: { location: "https://cdn.example.com/b.png" } }),
      "https://cdn.example.com/b.png": () => new Response(null, { status: 302, headers: { location: "/c.png" } }),
      "https://cdn.example.com/c.png": image(JPEG, "image/jpeg"),
    });
    const apiKey = `k-${"x".repeat(8)}`;
    proxy.registerProvider("t", {
      resolve: (ref) => ({ url: ref, headers: { "X-Api-Key": apiKey } }),
      allowedHosts: ["img.example.com", "cdn.example.com"],
    });
    const img = await proxy.get("t", "https://img.example.com/a.png");
    expect(img.contentType).toBe("image/jpeg");
    expect(upstream.calls.map((c) => [c.url, c.headers["X-Api-Key"]])).toEqual([
      ["https://img.example.com/a.png", apiKey],
      ["https://cdn.example.com/b.png", undefined],
      ["https://cdn.example.com/c.png", undefined],
    ]);
  });

  it("allows LAN servers with allowPrivateNetwork: true (still only allowed hosts, http(s), no userinfo)", async () => {
    const lan = "http://192.168.1.20:8096/Items/1/Images/Primary";
    const { proxy } = makeProxy({ [lan]: image(PNG) });
    proxy.registerProvider("jellyfin", urlProvider(["192.168.1.20"], { allowPrivateNetwork: true }));
    expect((await proxy.get("jellyfin", lan)).contentType).toBe("image/png");
    await expect(proxy.get("jellyfin", "http://192.168.1.21/x.png")).rejects.toMatchObject({
      code: "upstream_blocked",
    });
    await expect(proxy.get("jellyfin", "gopher://192.168.1.20/x")).rejects.toMatchObject({ code: "upstream_blocked" });
    await expect(proxy.get("jellyfin", "http://u:p@192.168.1.20/x")).rejects.toMatchObject({
      code: "upstream_blocked",
    });
  });
});

// ---------------------------------------------------------------------------
// Content checks
// ---------------------------------------------------------------------------

describe("content checks", () => {
  const U = "https://img.example.com/x";

  it.each([
    ["image/svg+xml", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
    ["text/html", Buffer.from("<html><script>alert(1)</script></html>")],
    ["application/octet-stream", PNG],
  ])("rejects %s", async (type, body) => {
    const { proxy } = makeProxy({ [U]: image(body, type) });
    proxy.registerProvider("t", urlProvider(["img.example.com"]));
    await expect(proxy.get("t", U)).rejects.toMatchObject({ code: "unsupported_type", status: 502 });
  });

  it("rejects HTML mislabelled as image/png (magic bytes are checked)", async () => {
    const { proxy } = makeProxy({ [U]: image(Buffer.from("<html>nope</html>"), "image/png") });
    proxy.registerProvider("t", urlProvider(["img.example.com"]));
    await expect(proxy.get("t", U)).rejects.toMatchObject({ code: "unsupported_type" });
  });

  it("serves the sniffed type of every allowed format", () => {
    expect(sniffImageType(PNG)).toBe("image/png");
    expect(sniffImageType(JPEG)).toBe("image/jpeg");
    expect(sniffImageType(GIF)).toBe("image/gif");
    expect(sniffImageType(WEBP)).toBe("image/webp");
    expect(sniffImageType(AVIF)).toBe("image/avif");
    expect(sniffImageType(Buffer.from("<svg"))).toBeNull();
  });

  it("enforces the byte limit via Content-Length and while streaming", async () => {
    const big = Buffer.concat([PNG, Buffer.alloc(2000)]);
    const { proxy } = makeProxy(
      {
        [`${U}/declared`]: image(PNG, "image/png", { "content-length": "5000" }),
        [`${U}/streamed`]: () =>
          new Response(
            new ReadableStream({
              start(c) {
                for (let i = 0; i < 4; i++) c.enqueue(new Uint8Array(big.subarray(i * 520, (i + 1) * 520)));
                c.close();
              },
            }),
            { status: 200, headers: { "content-type": "image/png" } },
          ),
        [`${U}/ok`]: image(PNG),
      },
      { maxBytes: 1024 },
    );
    proxy.registerProvider("t", urlProvider(["img.example.com"]));
    await expect(proxy.get("t", `${U}/declared`)).rejects.toMatchObject({ code: "too_large" });
    await expect(proxy.get("t", `${U}/streamed`)).rejects.toMatchObject({ code: "too_large" });
    expect((await proxy.get("t", `${U}/ok`)).body.equals(PNG)).toBe(true);
  });

  it("times out slow upstreams", async () => {
    const upstream = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
    );
    const proxy = new ImageProxy({
      cacheDir: null,
      fetch: upstream as unknown as typeof fetch,
      lookup,
      timeoutMs: 20,
    });
    proxy.registerProvider("t", urlProvider(["img.example.com"]));
    const err = await proxy.get("t", U).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ImageProxyError);
    expect(err).toMatchObject({ code: "upstream_timeout", status: 504 });
  });

  it("maps upstream errors", async () => {
    const { proxy } = makeProxy({ [`${U}/500`]: () => new Response("x", { status: 500 }) });
    proxy.registerProvider("t", urlProvider(["img.example.com"]));
    await expect(proxy.get("t", `${U}/500`)).rejects.toMatchObject({ code: "upstream_error" });
    await expect(proxy.get("t", `${U}/missing`)).rejects.toMatchObject({ code: "not_found", status: 404 });
  });
});

// ---------------------------------------------------------------------------
// Disk LRU cache
// ---------------------------------------------------------------------------

describe("disk LRU cache", () => {
  const url = (n: number) => `https://img.example.com/${n}.png`;
  const routes = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [url(i), image(PNG)]));

  it("serves the second request from disk without hitting upstream", async () => {
    const { proxy, upstream } = makeProxy(routes(1));
    proxy.registerProvider("t", urlProvider(["img.example.com"]));
    const api = makeApi(proxy);
    const signed = api.mediaSigner.buildSignedPath("img", "t", url(0));
    const first = await api.app.inject({ method: "GET", url: signed });
    const second = await api.app.inject({ method: "GET", url: signed });
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.rawPayload.equals(PNG)).toBe(true);
    expect(upstream.mock).toHaveBeenCalledTimes(1);
    const files = readdirSync(path.join(dir, "cache", "images"));
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^[0-9a-f]{64}\.png$/);
  });

  it("deduplicates concurrent requests for the same image", async () => {
    const { proxy, upstream } = makeProxy(routes(1));
    proxy.registerProvider("t", urlProvider(["img.example.com"]));
    await Promise.all([proxy.get("t", url(0)), proxy.get("t", url(0)), proxy.get("t", url(0))]);
    expect(upstream.mock).toHaveBeenCalledTimes(1);
  });

  it("evicts the least recently used entries when the budget is exceeded, also after a restart", async () => {
    const budget = PNG.length * 3;
    const { proxy, upstream } = makeProxy(routes(5), { maxCacheBytes: budget });
    proxy.registerProvider("t", urlProvider(["img.example.com"]));
    for (const i of [0, 1, 2]) await proxy.get("t", url(i));
    expect(proxy.cache?.size).toBe(3);
    await new Promise((r) => setTimeout(r, 20));
    await proxy.get("t", url(0)); // 0 becomes most recently used → 1 is the oldest
    await proxy.get("t", url(3)); // evicts 1
    expect(proxy.cache?.size).toBe(3);
    expect(proxy.cache?.totalBytes).toBeLessThanOrEqual(budget);
    upstream.mock.mockClear();
    await proxy.get("t", url(0));
    await new Promise((r) => setTimeout(r, 25));
    await proxy.get("t", url(2));
    expect(upstream.mock).not.toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 25));
    await proxy.get("t", url(1));
    expect(upstream.mock).toHaveBeenCalledTimes(1);

    // Restart: the index is rebuilt from the directory and the budget still holds.
    const restarted = new ImageProxy({
      cacheDir: path.join(dir, "cache", "images"),
      maxCacheBytes: PNG.length * 2,
      fetch: upstream.fetch,
      lookup,
    });
    restarted.registerProvider("t", urlProvider(["img.example.com"]));
    upstream.mock.mockClear();
    const again = await restarted.get("t", url(1)); // most recently written → kept
    expect(again.fromCache).toBe(true);
    expect(restarted.cache?.size).toBe(2);
    expect(readdirSync(path.join(dir, "cache", "images"))).toHaveLength(2);
    expect(upstream.mock).not.toHaveBeenCalled();
  });

  it("never writes with cacheDir: null or for providers with cache: false", async () => {
    const upstream = fakeUpstream(routes(1));
    const proxy = new ImageProxy({ cacheDir: null, fetch: upstream.fetch, lookup });
    proxy.registerProvider("t", urlProvider(["img.example.com"]));
    await proxy.get("t", url(0));
    await proxy.get("t", url(0));
    expect(upstream.mock).toHaveBeenCalledTimes(2);

    const { proxy: p2 } = makeProxy(routes(1));
    p2.registerProvider("nc", urlProvider(["img.example.com"], { cache: false }));
    await p2.get("nc", url(0));
    expect(existsSync(path.join(dir, "cache", "images"))).toBe(false);
  });
});

describe("DNS pinning", () => {
  it("connects to the checked address and keeps the name in the Host header", async () => {
    const hosts: (string | undefined)[] = [];
    const server = http.createServer((req, res) => {
      hosts.push(req.headers.host);
      if (req.url === "/moved") res.writeHead(302, { location: "/a.png" }).end();
      else res.writeHead(200, { "content-type": "image/png", "x-key": String(req.headers["x-key"]) }).end(PNG);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    // `.invalid` never resolves: only the given address can work.
    const load = (url: string, signal = new AbortController().signal) =>
      pinnedGet(new URL(`http://images.invalid:${port}${url}`), { headers: { "x-key": "k" }, signal }, [
        { address: "127.0.0.1", family: 4 },
      ]);
    try {
      const res = await load("/a.png");
      expect(res.status).toBe(200);
      expect(res.headers.get("x-key")).toBe("k");
      expect(Buffer.from(await res.arrayBuffer()).equals(PNG)).toBe(true);
      const moved = await load("/moved");
      expect([moved.status, moved.headers.get("location")]).toEqual([302, "/a.png"]);
      await moved.body?.cancel();
      expect(hosts).toEqual([`images.invalid:${port}`, `images.invalid:${port}`]);
      await expect(load("/a.png", AbortSignal.abort())).rejects.toThrow();
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("looks a public host up once and hands exactly that answer to the request", async () => {
    const lookups = vi.fn<LookupFn>(async () => [{ address: "93.184.216.34", family: 4 }]);
    const get = vi.spyOn(https, "get").mockImplementation((() => {
      throw new Error("stop here");
    }) as never);
    try {
      const proxy = new ImageProxy({ cacheDir: null, lookup: lookups });
      proxy.registerProvider("p", { allowedHosts: ["cdn.example"], resolve: () => ({ url: "https://cdn.example/a" }) });
      await expect(proxy.get("p", "x")).rejects.toMatchObject({ code: "upstream_error" });
      const options = get.mock.calls[0]?.[1] as unknown as https.RequestOptions;
      const answer = vi.fn();
      options.lookup?.("cdn.example", { all: true }, answer);
      expect(answer).toHaveBeenCalledWith(null, [{ address: "93.184.216.34", family: 4 }]);
      expect(lookups).toHaveBeenCalledTimes(1);
    } finally {
      get.mockRestore();
    }
  });
});

describe("POST /api/v1/images/reload", () => {
  const COVER = "https://img.example.com/a.png";
  const headers = { authorization: `Bearer ${MASTER}`, host: "localhost" };

  it("empties the cache, so that the image is fetched again", async () => {
    const { proxy, upstream } = makeProxy({ [COVER]: image(PNG) });
    proxy.registerProvider("web", urlProvider(["img.example.com"]));
    const target = makeApi(proxy);
    await proxy.get("web", COVER);
    expect((await proxy.get("web", COVER)).fromCache).toBe(true);
    const reload = () => target.app.inject({ method: "POST", url: "/api/v1/images/reload", headers });
    expect((await reload()).json()).toEqual({ ok: true, removed: 1 });
    expect((await proxy.get("web", COVER)).fromCache).toBe(false);
    expect(upstream.calls).toHaveLength(2);
  });

  it("needs a token and works without a disk cache", async () => {
    const target = makeApi(new ImageProxy({ cacheDir: null }));
    const url = "/api/v1/images/reload";
    expect((await target.app.inject({ method: "POST", url, headers: { host: "localhost" } })).statusCode).toBe(401);
    expect((await target.app.inject({ method: "POST", url, headers })).json()).toEqual({ ok: true, removed: 0 });
  });
});
