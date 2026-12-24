import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { NetworkInterfaceInfo } from "node:os";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  DEFAULT_RATE_LIMITS,
  DaemonApiServer,
  HostAllowlist,
  SECURITY_HEADERS,
  StateStore,
  UI_CONTENT_SECURITY_POLICY,
  WS_HEARTBEAT_MS,
  WS_MAX_PAYLOAD,
  normalizeHost,
  type DaemonApiDeps,
} from "../src/index.js";

/** Secure-by-default HTTP/WebSocket hardening of the daemon API. */

const TOKEN = "security-test-token";
const AUTH = { authorization: `Bearer ${TOKEN}` };
const LAN_IP = "192.168.1.50";

const iface = (address: string, family: "IPv4" | "IPv6", internal = false): NetworkInterfaceInfo =>
  ({
    address,
    family,
    internal,
    netmask: "",
    mac: "",
    cidr: null,
    ...(family === "IPv6" ? { scopeid: 0 } : {}),
  }) as NetworkInterfaceInfo;

/** Deterministic interfaces / hostname for the Host allow-list. */
const fakeNetwork = {
  networkInterfaces: () => ({
    lo: [iface("127.0.0.1", "IPv4", true), iface("::1", "IPv6", true)],
    eth0: [iface(LAN_IP, "IPv4"), iface("fe80::a00:27ff:fe4e:66a1", "IPv6")],
  }),
  hostname: "HTPC",
};

function makeDeps() {
  const state = new StateStore();
  return {
    state,
    apps: { launch: vi.fn(async (app: string) => ({ app, started: true, focused: true, pid: 1 })) },
    input: { routeKey: vi.fn(), sendText: vi.fn() },
    vpn: { connect: vi.fn(), disconnect: vi.fn() },
    ambilight: {
      enabled: true,
      applyState: vi.fn(async () => null),
      handleTvStandby: vi.fn(async () => true),
      handleTvWake: vi.fn(async () => true),
    },
    cec: { powerOnTv: vi.fn(() => true), standbyTv: vi.fn(() => true) },
    bluetooth: {
      enabled: true,
      refresh: vi.fn(async () => state.getState().bluetooth),
      startScan: vi.fn(async () => state.getState().bluetooth),
      stopScan: vi.fn(async () => state.getState().bluetooth),
      pair: vi.fn(async () => state.getState().bluetooth),
      connect: vi.fn(async () => state.getState().bluetooth),
      disconnect: vi.fn(async () => state.getState().bluetooth),
      remove: vi.fn(async () => state.getState().bluetooth),
    },
    power: { suspend: vi.fn(async () => {}), reboot: vi.fn(async () => {}), poweroff: vi.fn(async () => {}) },
  };
}

type ServerPatch = {
  auth_token?: string;
  allow_insecure_no_auth?: boolean;
  cors_origins?: string[];
  allowed_hosts?: string[];
  max_ws_per_ip?: number;
};

const servers: DaemonApiServer[] = [];
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const ws of sockets.splice(0)) {
    ws.on("error", () => {});
    ws.terminate();
  }
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

function makeServer(server: ServerPatch = {}, extra: Partial<DaemonApiDeps> = {}) {
  const deps = makeDeps();
  const api = new DaemonApiServer(
    { server: { host: "127.0.0.1", port: 0, auth_token: TOKEN, ...server } },
    { ...(deps as unknown as DaemonApiDeps), hostAllowlist: fakeNetwork, ...extra },
  );
  servers.push(api);
  return { api, deps };
}

type Handshake = { opened: true; ws: WebSocket } | { opened: false; status: number };

async function handshake(
  api: DaemonApiServer,
  opts: { query?: string; headers?: Record<string, string>; autoPong?: boolean } = {},
): Promise<Handshake> {
  const info = api.address ?? (await api.start({ host: "127.0.0.1", port: 0 }));
  const ws = new WebSocket(`ws://127.0.0.1:${info.port}/ws${opts.query ?? `?token=${TOKEN}`}`, {
    headers: opts.headers ?? {},
    autoPong: opts.autoPong ?? true,
  });
  sockets.push(ws);
  return new Promise<Handshake>((resolve, reject) => {
    ws.once("open", () => resolve({ opened: true, ws }));
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      resolve({ opened: false, status: res.statusCode ?? 0 });
      ws.terminate();
    });
    ws.once("error", reject);
  });
}

const closed = (ws: WebSocket): Promise<number> =>
  ws.readyState === WebSocket.CLOSED
    ? Promise.resolve(1006)
    : new Promise((resolve) => ws.once("close", (code) => resolve(code)));

const waitUntil = async (fn: () => boolean, ms = 3000): Promise<void> => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 5));
  }
};

// ---------------------------------------------------------------------------------------------------------

describe("Host header allow-list (DNS rebinding)", () => {
  it("normalizeHost strips ports, IPv6 brackets/zones and trailing dots, lower-cases, rejects junk", () => {
    expect(normalizeHost("LocalHost:8080")).toBe("localhost");
    expect(normalizeHost("127.0.0.1")).toBe("127.0.0.1");
    expect(normalizeHost("[::1]:8080")).toBe("::1");
    expect(normalizeHost("[::1]")).toBe("::1");
    expect(normalizeHost("::1")).toBe("::1");
    expect(normalizeHost("[fe80::1%25eth0]:80")).toBe("fe80::1");
    expect(normalizeHost("htpc.local.")).toBe("htpc.local");
    for (const bad of [undefined, null, "", "  ", "[::1", "[::1]x", "host:port", "a/b", "user@host", "h:99999999"]) {
      expect(normalizeHost(bad), String(bad)).toBeUndefined();
    }
  });

  it("allows loopback, interface addresses, the hostname (+ .local) and configured hosts – nothing else", () => {
    const hosts = new HostAllowlist({ ...fakeNetwork, allowedHosts: ["TV.example.org:8080", "[2001:db8::5]"] });
    for (const ok of [
      "localhost",
      "localhost:8080",
      "127.0.0.1:8080",
      "[::1]:8080",
      "::1",
      `${LAN_IP}:8080`,
      "[fe80::a00:27ff:fe4e:66a1]:8080",
      "htpc:8080",
      "HTPC.local",
      "tv.example.org",
      "[2001:db8::5]:443",
    ]) {
      expect(hosts.isAllowed(ok), ok).toBe(true);
    }
    for (const bad of [undefined, "", "evil.example", "evil.example:8080", "192.168.1.51", "localhost.evil.example"]) {
      expect(hosts.isAllowed(bad), String(bad)).toBe(false);
    }
    expect(hosts.allowsAnyHost).toBe(false);
  });

  it('"*" in allowed_hosts disables the check explicitly', () => {
    const hosts = new HostAllowlist({ ...fakeNetwork, allowedHosts: ["*"] });
    expect(hosts.allowsAnyHost).toBe(true);
    expect(hosts.isAllowed("evil.example")).toBe(true);
  });

  it("picks up new interface addresses (DHCP) on a miss, rate limited", () => {
    let now = 0;
    let addresses = [iface(LAN_IP, "IPv4")];
    const networkInterfaces = vi.fn(() => ({ eth0: addresses }));
    const hosts = new HostAllowlist({ networkInterfaces, hostname: "htpc", refreshIntervalMs: 1000, now: () => now });
    expect(networkInterfaces).toHaveBeenCalledTimes(1);
    addresses = [iface("10.0.0.7", "IPv4")];
    now = 500;
    expect(hosts.isAllowed("10.0.0.7")).toBe(false); // still within the refresh interval
    expect(networkInterfaces).toHaveBeenCalledTimes(1);
    now = 1500;
    expect(hosts.isAllowed("10.0.0.7")).toBe(true);
    expect(hosts.isAllowed(LAN_IP)).toBe(false); // the old address is gone
    expect(networkInterfaces).toHaveBeenCalledTimes(2);
  });

  it("survives a failing os.networkInterfaces() (loopback still works)", () => {
    const hosts = new HostAllowlist({
      networkInterfaces: () => {
        throw new Error("EPERM");
      },
      hostname: "htpc",
    });
    expect(hosts.isAllowed("127.0.0.1")).toBe(true);
    expect(hosts.isAllowed(LAN_IP)).toBe(false);
  });

  it("rejects /api/v1/*, /health and the UIs with 400 invalid_host for foreign Host headers – even with a valid token", async () => {
    const { api, deps } = makeServer();
    for (const url of ["/api/v1/state", "/api/v1/apps/launch", "/health", "/"]) {
      const res = await api.app.inject({
        method: url === "/api/v1/apps/launch" ? "POST" : "GET",
        url,
        headers: { ...AUTH, host: "evil.example:8080" },
        ...(url === "/api/v1/apps/launch" ? { payload: { app: "youtube" } } : {}),
      });
      expect(res.statusCode, url).toBe(400);
      expect(res.json(), url).toMatchObject({ ok: false, error: "invalid_host" });
      expect(res.headers["x-frame-options"], url).toBe("DENY");
    }
    expect(deps.apps.launch).not.toHaveBeenCalled();
  });

  it("accepts localhost, 127.0.0.1, [::1], the LAN IP, the hostname and allowed_hosts entries", async () => {
    const { api } = makeServer({ allowed_hosts: ["tv.example.org"] });
    for (const host of [
      "localhost:8080",
      "127.0.0.1:8080",
      "[::1]:8080",
      `${LAN_IP}:8080`,
      "htpc.local:8080",
      "TV.EXAMPLE.ORG",
    ]) {
      const res = await api.app.inject({ method: "GET", url: "/api/v1/state", headers: { ...AUTH, host } });
      expect(res.statusCode, host).toBe(200);
    }
  });

  it("rejects WebSocket upgrades with a foreign Host header (400) before checking the token", async () => {
    const { api } = makeServer();
    expect(await handshake(api, { headers: { host: "evil.example" } })).toEqual({ opened: false, status: 400 });
    expect((await handshake(api, { headers: { host: `${LAN_IP}:8080` } })).opened).toBe(true);
    expect(api.clientCount).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------------------

describe("CORS: same-origin by default", () => {
  it("never sends Access-Control-Allow-Origin: * with the default (empty) list – not even on preflights", async () => {
    const { api } = makeServer();
    for (const method of ["GET", "OPTIONS"] as const) {
      const res = await api.app.inject({
        method,
        url: "/api/v1/state",
        headers: { ...AUTH, origin: "http://evil.example", "access-control-request-method": "GET" },
      });
      expect(res.headers["access-control-allow-origin"], method).toBeUndefined();
      expect(res.headers["access-control-allow-headers"], method).toBeUndefined();
    }
    // same-origin requests of the daemon's own UIs need no CORS at all
    const same = await api.app.inject({ method: "GET", url: "/api/v1/state", headers: AUTH });
    expect(same.statusCode).toBe(200);
    expect(same.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("gives listed origins CORS headers on preflights (OPTIONS) and actual requests", async () => {
    const { api } = makeServer({ cors_origins: ["http://ha.local:8123"] });
    const pre = await api.app.inject({
      method: "OPTIONS",
      url: "/api/v1/input/key",
      headers: { origin: "http://ha.local:8123", "access-control-request-method": "POST" },
    });
    expect(pre.statusCode).toBe(204);
    expect(pre.headers["access-control-allow-origin"]).toBe("http://ha.local:8123");
    // DELETE since PR 10 (`DELETE /api/v1/pairing/devices/:id`).
    expect(pre.headers["access-control-allow-methods"]).toBe("GET, POST, PUT, PATCH, DELETE, OPTIONS");
    expect(pre.headers["access-control-allow-headers"]).toBe("Content-Type, Authorization, X-API-Token");
    const get = await api.app.inject({
      method: "GET",
      url: "/api/v1/state",
      headers: { ...AUTH, origin: "http://ha.local:8123" },
    });
    expect(get.headers["access-control-allow-origin"]).toBe("http://ha.local:8123");
    const other = await api.app.inject({
      method: "OPTIONS",
      url: "/api/v1/input/key",
      headers: { origin: "http://ha.local:9999" },
    });
    expect(other.headers["access-control-allow-origin"]).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------------------

describe("Security headers & CSP", () => {
  let root: string;
  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), "qp-sec-ui-"));
    for (const name of ["launcher", "remote"]) {
      mkdirSync(path.join(root, name, "assets"), { recursive: true });
      writeFileSync(path.join(root, name, "index.html"), `<!doctype html><html><body>${name}</body></html>`);
      writeFileSync(path.join(root, name, "assets", "app.js"), "console.log(1)");
    }
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const staticUi = () => ({
    staticUi: { launcherDistDir: path.join(root, "launcher"), remoteDistDir: path.join(root, "remote") },
  });

  const expectBaseHeaders = (headers: Record<string, unknown>, label: string) => {
    expect(headers["x-content-type-options"], label).toBe("nosniff");
    expect(headers["x-frame-options"], label).toBe("DENY");
    expect(headers["referrer-policy"], label).toBe("no-referrer");
  };

  it("sends nosniff / DENY / no-referrer on API, health, error and preflight responses (without CSP)", async () => {
    expect(SECURITY_HEADERS).toEqual({
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
    });
    const { api } = makeServer();
    const responses = {
      health: await api.app.inject({ method: "GET", url: "/health" }),
      state: await api.app.inject({ method: "GET", url: "/api/v1/state", headers: AUTH }),
      unauthorized: await api.app.inject({ method: "GET", url: "/api/v1/state" }),
      notFound: await api.app.inject({ method: "GET", url: "/nope.js" }),
      validation: await api.app.inject({ method: "POST", url: "/api/v1/apps/launch", headers: AUTH, payload: {} }),
      preflight: await api.app.inject({ method: "OPTIONS", url: "/api/v1/state" }),
    };
    for (const [label, res] of Object.entries(responses)) {
      expectBaseHeaders(res.headers, label);
      expect(res.headers["content-security-policy"], label).toBeUndefined();
    }
  });

  it("adds the UI Content-Security-Policy to the HTML documents (/, /remote/, SPA routes), not to assets", async () => {
    expect(UI_CONTENT_SECURITY_POLICY).toBe(
      "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; " +
        "connect-src 'self' ws: wss:; frame-ancestors 'none'",
    );
    const { api } = makeServer({}, staticUi());
    for (const url of ["/", "/remote/", "/settings", "/remote/touchpad"]) {
      const res = await api.app.inject({ method: "GET", url });
      expect(res.statusCode, url).toBe(200);
      expect(res.headers["content-type"], url).toMatch(/^text\/html/);
      expect(res.headers["content-security-policy"], url).toBe(UI_CONTENT_SECURITY_POLICY);
      expectBaseHeaders(res.headers, url);
    }
    const asset = await api.app.inject({ method: "GET", url: "/assets/app.js" });
    expect(asset.statusCode).toBe(200);
    expectBaseHeaders(asset.headers, "asset");
    expect(asset.headers["content-security-policy"]).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------------------

describe("WebSocket hardening", () => {
  it("limits messages to 64 KiB: larger ones close the socket (1009) without reaching a handler", async () => {
    expect(WS_MAX_PAYLOAD).toBe(65536);
    const { api, deps } = makeServer();
    const ok = await handshake(api);
    if (!ok.opened) throw new Error("handshake failed");
    const replies: any[] = [];
    ok.ws.on("message", (d) => replies.push(JSON.parse(d.toString())));
    // just below the limit: accepted (and answered as invalid JSON)
    ok.ws.send("x".repeat(WS_MAX_PAYLOAD - 1024));
    await waitUntil(() => replies.some((m) => m.type === "ERROR"));
    expect(replies.find((m) => m.type === "ERROR").payload.error).toBe("invalid_json");

    const big = JSON.stringify({ type: "INPUT_TEXT", payload: { text: "y".repeat(WS_MAX_PAYLOAD) } });
    const code = closed(ok.ws);
    ok.ws.send(big);
    expect([1009, 1006]).toContain(await code);
    await waitUntil(() => api.clientCount === 0);
    expect(deps.input.sendText).not.toHaveBeenCalled();
  });

  it("pings every interval and terminates clients that did not answer with a pong", async () => {
    expect(WS_HEARTBEAT_MS).toBe(30_000);
    const { api } = makeServer({}, { wsHeartbeatMs: 40 });
    const alive = await handshake(api);
    const dead = await handshake(api, { autoPong: false });
    if (!alive.opened || !dead.opened) throw new Error("handshake failed");
    let pings = 0;
    alive.ws.on("ping", () => pings++);
    await closed(dead.ws);
    await waitUntil(() => pings >= 3); // the healthy client survives several rounds
    expect(alive.ws.readyState).toBe(WebSocket.OPEN);
    expect(api.clientCount).toBe(1);
  });

  it("checkHeartbeat(): first tick pings, the next one terminates silent clients", async () => {
    const { api } = makeServer({}, { wsHeartbeatMs: 0 }); // no automatic interval
    const dead = await handshake(api, { autoPong: false });
    if (!dead.opened) throw new Error("handshake failed");
    await waitUntil(() => api.clientCount === 1);
    expect(api.checkHeartbeat()).toBe(0);
    await new Promise((r) => setTimeout(r, 30));
    expect(api.checkHeartbeat()).toBe(1);
    await closed(dead.ws);
    expect(api.clientCount).toBe(0);
  });

  it("limits concurrent connections per client IP (HTTP 429) and frees slots when sockets close", async () => {
    const { api } = makeServer({ max_ws_per_ip: 2 });
    const a = await handshake(api);
    const b = await handshake(api);
    expect(a.opened && b.opened).toBe(true);
    expect(await handshake(api)).toEqual({ opened: false, status: 429 });
    if (!a.opened) throw new Error("handshake failed");
    a.ws.close();
    await closed(a.ws);
    await waitUntil(() => api.clientCount === 1);
    // The server-side TCP socket may close a tick after the client saw the close frame.
    let retry: Handshake = { opened: false, status: 0 };
    for (let i = 0; i < 50 && !retry.opened; i++) {
      retry = await handshake(api);
      if (!retry.opened) await new Promise((r) => setTimeout(r, 10));
    }
    expect(retry.opened).toBe(true);
  });

  it("rejected handshakes (401) do not consume connection slots", async () => {
    const { api } = makeServer({ max_ws_per_ip: 1 });
    for (let i = 0; i < 3; i++)
      expect(await handshake(api, { query: "?token=wrong" })).toEqual({ opened: false, status: 401 });
    expect((await handshake(api)).opened).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------

describe("Rate limiting (@fastify/rate-limit)", () => {
  const power = (api: DaemonApiServer) =>
    api.app.inject({ method: "POST", url: "/api/v1/system/power", headers: AUTH, payload: { action: "suspend" } });

  it("throttles /api/v1/system/power with a JSON 429 { error, message } and Retry-After", async () => {
    expect(DEFAULT_RATE_LIMITS).toMatchObject({ timeWindowMs: 60_000, power: 10 });
    const { api, deps } = makeServer();
    for (let i = 0; i < DEFAULT_RATE_LIMITS.power; i++) expect((await power(api)).statusCode).toBe(200);
    const res = await power(api);
    expect(res.statusCode).toBe(429);
    expect(res.json()).toEqual({
      ok: false,
      error: "rate_limited",
      message: expect.stringMatching(/Too many requests/),
    });
    expect(Number(res.headers["retry-after"])).toBeGreaterThan(0);
    expectSecurityHeaders(res.headers);
    expect(deps.power.suspend).toHaveBeenCalledTimes(DEFAULT_RATE_LIMITS.power);
  });

  it("shares one budget across /api/v1/input/* and one across /api/v1/bluetooth/*", async () => {
    const { api, deps } = makeServer({}, { rateLimit: { input: 3, bluetooth: 2 } });
    const key = () =>
      api.app.inject({ method: "POST", url: "/api/v1/input/key", headers: AUTH, payload: { key: "UP" } });
    const text = () =>
      api.app.inject({ method: "POST", url: "/api/v1/input/text", headers: AUTH, payload: { text: "a" } });
    expect((await key()).statusCode).toBe(200);
    expect((await text()).statusCode).toBe(200);
    expect((await key()).statusCode).toBe(200);
    expect((await text()).statusCode).toBe(429);
    expect((await key()).statusCode).toBe(429);
    expect(deps.input.routeKey).toHaveBeenCalledTimes(2);

    const devices = () => api.app.inject({ method: "GET", url: "/api/v1/bluetooth/devices", headers: AUTH });
    const pair = () =>
      api.app.inject({ method: "POST", url: "/api/v1/bluetooth/pair", headers: AUTH, payload: { id: "x" } });
    expect((await devices()).statusCode).toBe(200);
    expect((await pair()).statusCode).toBe(200);
    const limited = await pair();
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error).toBe("rate_limited");
  });

  it("resets after the time window", async () => {
    const { api } = makeServer({}, { rateLimit: { power: 1, timeWindowMs: 150 } });
    expect((await power(api)).statusCode).toBe(200);
    expect((await power(api)).statusCode).toBe(429);
    await new Promise((r) => setTimeout(r, 250));
    expect((await power(api)).statusCode).toBe(200);
  });

  it("does not throttle /health, the state endpoint or unauthenticated requests (401 first)", async () => {
    const { api } = makeServer({}, { rateLimit: { power: 1, input: 1, bluetooth: 1 } });
    for (let i = 0; i < 30; i++) {
      expect((await api.app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
      expect((await api.app.inject({ method: "GET", url: "/api/v1/state", headers: AUTH })).statusCode).toBe(200);
      const anon = await api.app.inject({
        method: "POST",
        url: "/api/v1/system/power",
        payload: { action: "suspend" },
      });
      expect(anon.statusCode).toBe(401);
    }
    expect((await power(api)).statusCode).toBe(200); // the 401s did not eat the budget
  });

  it("rateLimit: false disables the limits (embedders / tests)", async () => {
    const { api } = makeServer({}, { rateLimit: false });
    for (let i = 0; i < DEFAULT_RATE_LIMITS.power + 5; i++) expect((await power(api)).statusCode).toBe(200);
  });
});

function expectSecurityHeaders(headers: Record<string, unknown>): void {
  expect(headers["x-content-type-options"]).toBe("nosniff");
  expect(headers["x-frame-options"]).toBe("DENY");
  expect(headers["referrer-policy"]).toBe("no-referrer");
}
