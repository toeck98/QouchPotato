/**
 * PR 10: device pairing (6-digit code → device token), roles (master / device / ha), persistent salted token
 * hashes in <dataDir>/state/devices.json and revocation incl. WebSocket BYE token_revoked.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { pairingStartResponseSchema } from "@qouchpotato/protocol";
import {
  DaemonApiServer,
  DEVICES_FILE_NAME,
  DeviceStore,
  FileSecretStore,
  LanFirewallError,
  MemorySecretStore,
  PairingService,
  ROUTE_PERMISSIONS,
  routePermission,
  StateStore,
  UPDATE_SOURCE_HEADER,
  createDaemon,
  hashDeviceToken,
  loadConfig,
  roleAllows,
  type DaemonApiDeps,
} from "../src/index.js";

// Low-entropy, runtime-built test credential (never a realistic secret in the git history).
const MASTER = ["pairing", "master", "test"].join("-");
const AUTH = { authorization: `Bearer ${MASTER}` };
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const POSIX = process.platform !== "win32";

let dir: string;
let api: DaemonApiServer | null = null;
const sockets: WebSocket[] = [];

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "qp-pairing-"));
});
afterEach(async () => {
  vi.useRealTimers();
  for (const s of sockets.splice(0)) s.terminate();
  await api?.stop();
  api = null;
  rmSync(dir, { recursive: true, force: true });
});

function makeDeps(pairingSettings?: { pin_ttl_s?: number; max_attempts?: number }) {
  const state = new StateStore();
  return {
    state,
    apps: { launch: vi.fn(async (app: string) => ({ app, started: true, focused: true, pid: 1 })) },
    input: { routeKey: vi.fn(), sendText: vi.fn() },
    vpn: {
      connect: vi.fn(async (country: string) => ({ ...state.getState().vpn, connected: true, country })),
      disconnect: vi.fn(async () => ({ ...state.getState().vpn, connected: false })),
    },
    ambilight: {
      enabled: true,
      applyState: vi.fn(async () => null),
      handleTvStandby: vi.fn(async () => true),
      handleTvWake: vi.fn(async () => true),
    },
    cec: { powerOnTv: vi.fn(() => true), standbyTv: vi.fn(() => true) },
    power: { suspend: vi.fn(async () => {}), reboot: vi.fn(async () => {}), poweroff: vi.fn(async () => {}) },
    settings: {
      get: vi.fn(() => ({ schema_version: 1, pairing: { pin_ttl_s: 120, max_attempts: 5, ...pairingSettings } })),
      patch: vi.fn(async (p: unknown) => p),
    },
    diagnostics: vi.fn(async () => ({ ok: "report" })),
  };
}

function makeApi(
  options: { pairingSettings?: { pin_ttl_s?: number; max_attempts?: number }; extra?: Partial<DaemonApiDeps> } = {},
) {
  const deps = makeDeps(options.pairingSettings);
  api = new DaemonApiServer({ server: { host: "127.0.0.1", port: 0, auth_token: MASTER } }, {
    ...deps,
    rateLimit: false,
    ...options.extra,
  } as unknown as DaemonApiDeps);
  return { api, deps };
}

async function startPairing(a: DaemonApiServer): Promise<string> {
  const res = await a.app.inject({ method: "POST", url: "/api/v1/pairing/start", headers: AUTH });
  expect(res.statusCode).toBe(200);
  return res.json().code as string;
}

function complete(a: DaemonApiServer, payload: Record<string, unknown>) {
  return a.app.inject({ method: "POST", url: "/api/v1/pairing/complete", payload });
}

async function pairDevice(a: DaemonApiServer, name = "Pixel", role?: "device" | "ha") {
  const code = await startPairing(a);
  const res = await complete(a, { code, device_name: name, ...(role ? { role } : {}) });
  expect(res.statusCode).toBe(201);
  return res.json() as { device_id: string; token: string; role: string; name: string; created_at: string };
}

/** A different 6-digit code than `code`. */
const wrongCode = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, "0");

// ---------------------------------------------------------------------------
// start → complete
// ---------------------------------------------------------------------------

describe("pairing flow", () => {
  it("start (master) returns a 6-digit code with TTL and attempt limit from settings.pairing", async () => {
    const { api } = makeApi({ pairingSettings: { pin_ttl_s: 300, max_attempts: 4 } });
    const before = Date.now();
    const res = await api.app.inject({ method: "POST", url: "/api/v1/pairing/start", headers: AUTH });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toEqual({
      ok: true,
      code: expect.stringMatching(/^\d{6}$/),
      expires_at: expect.any(String),
      ttl_s: 300,
      max_attempts: 4,
    });
    const expires = Date.parse(body.expires_at);
    expect(expires).toBeGreaterThanOrEqual(before + 300_000);
    expect(expires).toBeLessThanOrEqual(Date.now() + 300_000);
  });

  it("start tells where phones reach the remote; null if only this PC can", async () => {
    const urls = ["http://192.168.1.20:8080/remote", "http://htpc.local:8080/remote"];
    const start = async (remoteUrls: string[]) => {
      const { api } = makeApi({ extra: { remoteUrls: () => remoteUrls } });
      const res = await api.app.inject({ method: "POST", url: "/api/v1/pairing/start", headers: AUTH });
      await api.stop();
      return pairingStartResponseSchema.parse(res.json());
    };
    expect(await start(urls)).toMatchObject({ remote_url: urls[0], remote_urls: urls });
    expect(await start([])).toMatchObject({ remote_url: null, remote_urls: [] });
  });

  it("requires the master token for start; complete needs no token", async () => {
    const { api } = makeApi();
    expect((await api.app.inject({ method: "POST", url: "/api/v1/pairing/start" })).statusCode).toBe(401);
    const code = await startPairing(api);
    const res = await complete(api, { code, device_name: "Pixel 9" });
    expect(res.statusCode).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.json()).toEqual({
      ok: true,
      device_id: expect.any(String),
      token: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      role: "device",
      name: "Pixel 9",
      created_at: expect.any(String),
    });
  });

  it("happy path: the device token authenticates REST and is listed without salt/hash", async () => {
    const { api } = makeApi();
    const dev = await pairDevice(api, "Phone");
    const state = await api.app.inject({ method: "GET", url: "/api/v1/state", headers: bearer(dev.token) });
    expect(state.statusCode).toBe(200);
    const list = await api.app.inject({ method: "GET", url: "/api/v1/pairing/devices", headers: AUTH });
    expect(list.statusCode).toBe(200);
    const devices = list.json().devices;
    expect(devices).toEqual([
      {
        id: dev.device_id,
        name: "Phone",
        role: "device",
        created_at: dev.created_at,
        last_used_at: expect.any(String),
      },
    ]);
    expect(JSON.stringify(list.json())).not.toMatch(/salt|token_hash|token/);
  });

  it("a code is single-use", async () => {
    const { api } = makeApi();
    const code = await startPairing(api);
    expect((await complete(api, { code, device_name: "A" })).statusCode).toBe(201);
    const again = await complete(api, { code, device_name: "B" });
    expect(again.statusCode).toBe(401);
    expect(again.json().error).toBe("invalid_code");
  });

  it("a new start invalidates the previous code (one active code)", async () => {
    const { api } = makeApi();
    const first = await startPairing(api);
    let second = await startPairing(api);
    while (second === first) second = await startPairing(api);
    expect((await complete(api, { code: first, device_name: "A" })).statusCode).toBe(401);
    expect((await complete(api, { code: second, device_name: "A" })).statusCode).toBe(201);
  });

  it("wrong codes count down the remaining attempts and lock the code after max_attempts", async () => {
    const { api } = makeApi({ pairingSettings: { max_attempts: 3 } });
    const code = await startPairing(api);
    const bad = wrongCode(code);
    const r1 = await complete(api, { code: bad, device_name: "X" });
    expect(r1.statusCode).toBe(401);
    expect(r1.json()).toMatchObject({ error: "invalid_code", details: { remaining_attempts: 2 } });
    expect(JSON.stringify(r1.json())).not.toContain(code);
    const r2 = await complete(api, { code: bad, device_name: "X" });
    expect(r2.json().details).toEqual({ remaining_attempts: 1 });
    const r3 = await complete(api, { code: bad, device_name: "X" });
    expect(r3.statusCode).toBe(429);
    expect(r3.json().error).toBe("pairing_locked");
    // Locked: even the right code is dead now.
    const late = await complete(api, { code, device_name: "X" });
    expect(late.statusCode).toBe(401);
    expect(late.json().error).toBe("invalid_code");
  });

  it("rejects an expired code", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { api } = makeApi({ pairingSettings: { pin_ttl_s: 60 } });
    const code = await startPairing(api);
    vi.setSystemTime(Date.now() + 60_000);
    const res = await complete(api, { code, device_name: "Slow" });
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toBe("invalid_code");
  });

  it("accepts the code just before it expires", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { api } = makeApi({ pairingSettings: { pin_ttl_s: 60 } });
    const code = await startPairing(api);
    vi.setSystemTime(Date.now() + 59_000);
    expect((await complete(api, { code, device_name: "Quick" })).statusCode).toBe(201);
  });

  it.each([
    [{ role: "master" }, "role"],
    [{ role: "admin" }, "role"],
    [{ code: "12345" }, "code"],
    [{ code: "abcdef" }, "code"],
    [{ device_name: "" }, "device_name"],
    [{ device_name: "x".repeat(65) }, "device_name"],
    [{ device_name: "bad\u0007name" }, "device_name"],
    [{ extra: true }, ""],
  ])("rejects invalid bodies (%o) with 400 without consuming the code", async (patch, field) => {
    const { api } = makeApi();
    const code = await startPairing(api);
    const res = await complete(api, { code, device_name: "Phone", ...patch });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("validation_error");
    expect(res.json().message).toContain(field);
    expect((await complete(api, { code, device_name: "Phone" })).statusCode).toBe(201);
  });

  it("pairs Home Assistant with role ha", async () => {
    const { api } = makeApi();
    const ha = await pairDevice(api, "Home Assistant", "ha");
    expect(ha.role).toBe("ha");
  });

  it("rate limits complete per IP (10 / minute by default)", async () => {
    const deps = makeDeps({ max_attempts: 20 });
    api = new DaemonApiServer(
      { server: { host: "127.0.0.1", port: 0, auth_token: MASTER } },
      deps as unknown as DaemonApiDeps,
    );
    const code = await startPairing(api);
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      statuses.push((await complete(api, { code: wrongCode(code), device_name: "Brute" })).statusCode);
    }
    expect(statuses.slice(0, 10)).toEqual(new Array(10).fill(401));
    expect(statuses[10]).toBe(429);
    const limited = await complete(api, { code, device_name: "Brute" });
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error).toBe("rate_limited");
    // Other routes are not affected by the pairing budget.
    expect((await api.app.inject({ method: "GET", url: "/api/v1/state", headers: AUTH })).statusCode).toBe(200);
  });

  it("the Host allow-list applies to the public pairing route too", async () => {
    const { api } = makeApi();
    const code = await startPairing(api);
    const res = await api.app.inject({
      method: "POST",
      url: "/api/v1/pairing/complete",
      headers: { host: "evil.example" },
      payload: { code, device_name: "X" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("invalid_host");
  });

  it("revoking returns 404 for unknown devices", async () => {
    const { api } = makeApi();
    const res = await api.app.inject({ method: "DELETE", url: "/api/v1/pairing/devices/nope", headers: AUTH });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe("not_found");
  });

  it("a revoked token is rejected right away", async () => {
    const { api } = makeApi();
    const dev = await pairDevice(api);
    const del = await api.app.inject({
      method: "DELETE",
      url: `/api/v1/pairing/devices/${dev.device_id}`,
      headers: AUTH,
    });
    expect(del.statusCode).toBe(200);
    expect(del.json()).toEqual({ ok: true, revoked: true, device_id: dev.device_id, disconnected: 0 });
    const res = await api.app.inject({ method: "GET", url: "/api/v1/state", headers: bearer(dev.token) });
    expect(res.statusCode).toBe(401);
  });

  it("advertises features.pairing in the capabilities", async () => {
    const { api } = makeApi();
    const res = await api.app.inject({ method: "GET", url: "/api/v1/capabilities", headers: AUTH });
    expect(res.json().features.pairing).toBe(true);
  });

  it("allow_insecure_no_auth keeps working: everyone is master-equivalent", async () => {
    api = new DaemonApiServer({ server: { host: "127.0.0.1", port: 0, allow_insecure_no_auth: true } }, {
      ...makeDeps(),
      rateLimit: false,
    } as unknown as DaemonApiDeps);
    expect((await api.app.inject({ method: "GET", url: "/api/v1/state" })).statusCode).toBe(200);
    const start = await api.app.inject({ method: "POST", url: "/api/v1/pairing/start" });
    expect(start.statusCode).toBe(200);
    expect((await complete(api, { code: start.json().code, device_name: "P" })).statusCode).toBe(201);
    expect((await api.app.inject({ method: "GET", url: "/api/v1/pairing/devices" })).json().devices).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Firewall
// ---------------------------------------------------------------------------

describe("/api/v1/pairing/firewall", () => {
  const url = "/api/v1/pairing/firewall";
  const setup = () => {
    const firewall = {
      status: vi.fn(async () => ({ status: "missing" as const, method: "broker" as const })),
      allow: vi.fn(async () => ({ status: "active" as const, method: "broker" as const })),
    };
    return { ...makeApi({ extra: { firewall } }), firewall };
  };

  it("reports the status and opens the firewall from the TV", async () => {
    const { api, firewall } = setup();
    const status = await api.app.inject({ method: "GET", url, headers: AUTH });
    expect(status.json()).toEqual({ ok: true, status: "missing", method: "broker" });
    expect(firewall.allow).not.toHaveBeenCalled();
    const allowed = await api.app.inject({ method: "POST", url, headers: AUTH });
    expect(allowed.json()).toEqual({ ok: true, status: "active", method: "broker" });
  });

  it("takes no parameters and no requests from elsewhere", async () => {
    const { api, firewall } = setup();
    const post = async (options: object) => (await api.app.inject({ method: "POST", url, ...options })).statusCode;
    expect(await post({ headers: AUTH, payload: { port: 22 } })).toBe(400);
    expect(await post({ headers: AUTH, remoteAddress: "192.168.1.50" })).toBe(403);
    expect(await post({ headers: { ...AUTH, [UPDATE_SOURCE_HEADER]: "remote" } })).toBe(403);
    expect(await post({})).toBe(401);
    expect(firewall.allow).not.toHaveBeenCalled();
  });

  it("explains a failure", async () => {
    const { api, firewall } = setup();
    firewall.allow.mockRejectedValueOnce(new LanFirewallError("firewall_declined", "abgelehnt"));
    const res = await api.app.inject({ method: "POST", url, headers: AUTH });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: "firewall_declined", message: "abgelehnt" });
  });

  it.each([
    ["0.0.0.0", "active"],
    ["127.0.0.1", "unsupported"],
  ])("createDaemon wires LAN address and firewall (simulate, bound to %s)", async (host, status) => {
    const base = loadConfig();
    const daemon = createDaemon({
      config: { ...base, server: { ...base.server, host, port: 8181, auth_token: MASTER } },
      simulate: true,
      autoLaunch: false,
      staticUi: {},
      dataDir: path.join(dir, "data"),
      env: {},
      secretStore: new MemorySecretStore(),
      logger: { info() {}, warn() {}, error() {} },
    });
    try {
      const call = async (method: "GET" | "POST", route: string) =>
        (await daemon.api.app.inject({ method, url: route, headers: AUTH })).json();
      const { remote_url, remote_urls } = await call("POST", "/api/v1/pairing/start");
      if (host === "127.0.0.1") expect([remote_url, remote_urls]).toEqual([null, []]);
      else {
        // Depends on the computer: an address, or at least its name.
        expect(remote_url).toMatch(/^http:\/\/[^/]+:8181\/remote$/);
        expect(remote_url).not.toMatch(/127\.0\.0\.1|localhost/);
      }
      expect(await call("GET", url)).toMatchObject({ status });
    } finally {
      await daemon.stop();
    }
  });

  it("is unsupported without a firewall", async () => {
    const { api } = makeApi();
    const res = await api.app.inject({ method: "GET", url, headers: AUTH });
    expect(res.json()).toEqual({ ok: true, status: "unsupported", method: null });
  });
});

// ---------------------------------------------------------------------------
// Roles
// ---------------------------------------------------------------------------

describe("role enforcement", () => {
  const forbidden = [
    ["POST", "/api/v1/pairing/start", undefined],
    ["GET", "/api/v1/pairing/devices", undefined],
    ["DELETE", "/api/v1/pairing/devices/some-id", undefined],
    ["GET", "/api/v1/pairing/firewall", undefined],
    ["POST", "/api/v1/pairing/firewall", undefined],
    ["PATCH", "/api/v1/settings", { ui: { language: "en" } }],
  ] as const;

  it.each(["device", "ha"] as const)("%s tokens cannot manage pairing or write settings (403)", async (role) => {
    const { api, deps } = makeApi();
    const dev = await pairDevice(api, "Client", role);
    for (const [method, url, payload] of forbidden) {
      const res = await api.app.inject({ method, url, headers: bearer(dev.token), ...(payload ? { payload } : {}) });
      expect(res.statusCode, `${method} ${url}`).toBe(403);
      expect(res.json().error).toBe("forbidden");
    }
    expect(deps.settings.patch).not.toHaveBeenCalled();
    // The device list is untouched.
    const list = await api.app.inject({ method: "GET", url: "/api/v1/pairing/devices", headers: AUTH });
    expect(list.json().devices).toHaveLength(1);
  });

  it("device tokens use the normal remote endpoints", async () => {
    const { api, deps } = makeApi();
    const { token } = await pairDevice(api);
    const h = bearer(token);
    const ok = async (method: "GET" | "POST", url: string, payload?: object) => {
      const res = await api.app.inject({ method, url, headers: h, ...(payload ? { payload } : {}) });
      expect(res.statusCode, `${method} ${url}`).toBe(200);
    };
    await ok("GET", "/api/v1/state");
    await ok("GET", "/api/v1/capabilities");
    await ok("GET", "/api/v1/settings");
    await ok("POST", "/api/v1/input/key", { key: "UP" });
    await ok("POST", "/api/v1/input/text", { text: "hi" });
    await ok("POST", "/api/v1/apps/launch", { app: "youtube" });
    await ok("POST", "/api/v1/vpn/disconnect");
    await ok("POST", "/api/v1/ambilight/state", { brightness: 40 });
    await ok("POST", "/api/v1/system/power", { action: "tv_standby" });
    expect(deps.input.routeKey).toHaveBeenCalledWith("UP");
    // Diagnostics reveal paths and service internals: not for phones.
    const diag = await api.app.inject({ method: "GET", url: "/api/v1/diagnostics", headers: h });
    expect(diag.statusCode).toBe(403);
  });

  it("ha tokens use the Home Assistant endpoints incl. diagnostics, but not Bluetooth", async () => {
    const { api } = makeApi();
    const { token } = await pairDevice(api, "HA", "ha");
    const h = bearer(token);
    for (const [method, url, payload] of [
      ["GET", "/api/v1/state", undefined],
      ["GET", "/api/v1/capabilities", undefined],
      ["GET", "/api/v1/settings", undefined],
      ["GET", "/api/v1/diagnostics", undefined],
      ["POST", "/api/v1/system/power", { action: "tv_on" }],
      ["POST", "/api/v1/input/key", { key: "HOME" }],
      ["POST", "/api/v1/apps/launch", { app: "jellyfin" }],
      ["POST", "/api/v1/vpn/connect", { country: "Germany" }],
      ["POST", "/api/v1/ambilight/state", { enabled: false }],
    ] as const) {
      const res = await api.app.inject({ method, url, headers: h, ...(payload ? { payload } : {}) });
      expect(res.statusCode, `${method} ${url}`).toBe(200);
    }
    const bt = await api.app.inject({ method: "GET", url: "/api/v1/bluetooth/devices", headers: h });
    expect(bt.statusCode).toBe(403);
  });

  it("unknown tokens get 401, unknown routes still 404 for authenticated devices", async () => {
    const { api } = makeApi();
    const { token } = await pairDevice(api);
    const bad = await api.app.inject({ method: "GET", url: "/api/v1/state", headers: bearer(`${token}x`) });
    expect(bad.statusCode).toBe(401);
    const missing = await api.app.inject({ method: "GET", url: "/api/v1/nope", headers: bearer(token) });
    expect(missing.statusCode).toBe(404);
  });

  it("every policy entry names a registered route; unlisted routes are master-only", async () => {
    const { api } = makeApi();
    await api.app.ready();
    for (const key of Object.keys(ROUTE_PERMISSIONS)) {
      const [method, url] = key.split(" ") as [string, string];
      expect(api.app.hasRoute({ method: method as "GET", url }), key).toBe(true);
    }
    // docs/api.md lists the same routes and rights.
    const doc = readFileSync(fileURLToPath(new URL("../../../docs/api.md", import.meta.url)), "utf8");
    const rows = [...doc.matchAll(/^\| (GET|POST|PUT|PATCH|DELETE) +\| `([^`]+)` +\|.*\| +([✓–]) +\| +([✓–]) +\|$/gmu)];
    const documented = rows.map(([, method, url]) => `${method} ${url}`);
    expect(documented).toEqual(expect.arrayContaining(Object.keys(ROUTE_PERMISSIONS)));
    expect(new Set(documented).size).toBe(documented.length);
    for (const [, method, url, device, ha] of rows as unknown as [string, string, string, string, string][]) {
      expect(api.app.hasRoute({ method: method as "GET", url }), `${method} ${url}`).toBe(true);
      const permission = routePermission(method, url);
      expect([device === "✓", ha === "✓"], `${method} ${url}`).toEqual([
        roleAllows("device", permission),
        roleAllows("ha", permission),
      ]);
    }
    expect(roleAllows("master", null)).toBe(true);
    expect(roleAllows("device", null)).toBe(false);
    expect(roleAllows("ha", null)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

describe("devices.json", () => {
  it("stores only salt + hash (never the token), 0600 on POSIX, and survives a restart", async () => {
    const file = path.join(dir, "state", DEVICES_FILE_NAME);
    const service = new PairingService({ store: new DeviceStore({ file }) });
    await service.load();
    const { code } = service.start();
    const paired = await service.complete({ code, device_name: "Tablet", role: "ha" });

    const raw = readFileSync(file, "utf8");
    expect(raw).not.toContain(paired.token);
    const doc = JSON.parse(raw);
    expect(doc.version).toBe(1);
    expect(doc.devices).toHaveLength(1);
    const stored = doc.devices[0];
    expect(Object.keys(stored).sort()).toEqual(
      ["created_at", "id", "last_used_at", "name", "role", "salt", "token_hash"].sort(),
    );
    expect(stored.salt).toMatch(/^[0-9a-f]{32}$/);
    expect(stored.token_hash).toBe(hashDeviceToken(paired.token, stored.salt));
    if (POSIX) {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }

    // Restart: a new service loads the file and recognises the token.
    const restarted = new PairingService({ store: new DeviceStore({ file }) });
    expect(await restarted.load()).toEqual([]);
    expect(restarted.authenticate(paired.token)).toEqual({ role: "ha", deviceId: paired.device_id });
    expect(restarted.authenticate("not-the-token")).toBeNull();
    expect(restarted.list().map((d) => d.name)).toEqual(["Tablet"]);

    expect(await restarted.revoke(paired.device_id)).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf8")).devices).toEqual([]);
    expect(await restarted.revoke(paired.device_id)).toBe(false);
  });

  it("persists last_used_at debounced and at most once per minute", async () => {
    vi.useFakeTimers();
    const file = path.join(dir, DEVICES_FILE_NAME);
    const store = new DeviceStore({ file });
    const service = new PairingService({ store });
    const { code } = service.start();
    const { token } = await service.complete({ code, device_name: "P" });
    const writes = store.writeCount;
    for (let i = 0; i < 20; i++) service.authenticate(token);
    expect(store.writeCount).toBe(writes);
    await service.close();
    expect(store.writeCount).toBe(writes + 1);
    expect(JSON.parse(readFileSync(file, "utf8")).devices[0].last_used_at).toEqual(expect.any(String));
  });

  it("a corrupt file is backed up and pairing starts empty", async () => {
    const file = path.join(dir, DEVICES_FILE_NAME);
    const { writeFileSync, readdirSync } = await import("node:fs");
    writeFileSync(file, "{ not json");
    const service = new PairingService({ store: new DeviceStore({ file }) });
    const warnings = await service.load();
    expect(warnings.join()).toContain("invalid");
    expect(service.list()).toEqual([]);
    expect(readdirSync(dir).some((f) => f.startsWith(`${DEVICES_FILE_NAME}.corrupt-`))).toBe(true);
  });

  it("memory-only stores never touch the disk", async () => {
    const store = new DeviceStore({ file: null });
    const service = new PairingService({ store });
    const { code } = service.start();
    const { token } = await service.complete({ code, device_name: "Sim" });
    expect(service.authenticate(token)?.role).toBe("device");
    expect(store.writeCount).toBe(0);
  });

  it("createDaemon uses <dataDir>/state/devices.json, memory for the memory secret store (simulate)", async () => {
    const base = loadConfig();
    const opts = {
      config: { ...base, server: { ...base.server, auth_token: MASTER } },
      simulate: true,
      autoLaunch: false,
      staticUi: {},
      dataDir: path.join(dir, "data"),
      env: {},
      logger: { info() {}, warn() {}, error() {} },
    };
    const onDisk = createDaemon({ ...opts, secretStore: new FileSecretStore(path.join(dir, "data", "secrets")) });
    const inMemory = createDaemon({ ...opts, secretStore: new MemorySecretStore() });
    try {
      expect(onDisk.pairing.store.file).toBe(path.join(dir, "data", "state", DEVICES_FILE_NAME));
      expect(inMemory.pairing.store.memoryOnly).toBe(true);
      const { code } = inMemory.pairing.start();
      await inMemory.pairing.complete({ code, device_name: "Sim" });
      expect(existsSync(path.join(dir, "data", "state", DEVICES_FILE_NAME))).toBe(false);
    } finally {
      await Promise.all([onDisk.stop(), inMemory.stop()]);
    }
  });
});

// ---------------------------------------------------------------------------
// WebSocket: roles + revocation
// ---------------------------------------------------------------------------

interface Client {
  ws: WebSocket;
  messages: any[];
  closed: Promise<{ code: number; reason: string }>;
  send(msg: unknown): void;
  next(predicate?: (m: any) => boolean): Promise<any>;
}

function connect(url: string, token: string): Promise<Client> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: bearer(token) });
    sockets.push(ws);
    const messages: any[] = [];
    const waiters: { pred: (m: any) => boolean; res: (m: any) => void }[] = [];
    const closed = new Promise<{ code: number; reason: string }>((res) =>
      ws.on("close", (code, reason) => res({ code, reason: reason.toString() })),
    );
    ws.on("message", (d) => {
      const m = JSON.parse(d.toString());
      const w = waiters.findIndex((x) => x.pred(m));
      if (w >= 0) waiters.splice(w, 1)[0]?.res(m);
      else messages.push(m);
    });
    ws.on("error", reject);
    ws.on("open", () =>
      resolve({
        ws,
        messages,
        closed,
        send: (msg) => ws.send(JSON.stringify(msg)),
        next(pred = () => true) {
          const i = messages.findIndex(pred);
          if (i >= 0) return Promise.resolve(messages.splice(i, 1)[0]);
          return new Promise((res, rej) => {
            const t = setTimeout(() => rej(new Error("timeout waiting for ws message")), 2000);
            waiters.push({ pred, res: (m) => (clearTimeout(t), res(m)) });
          });
        },
      }),
    );
  });
}

const ofType = (type: string) => (m: any) => m.type === type;

async function openV2(url: string, token: string, topics?: string[]): Promise<Client> {
  const c = await connect(url, token);
  await c.next(ofType("STATE_UPDATED"));
  c.send({ type: "HELLO", protocol_version: 2 });
  await c.next(ofType("HELLO_ACK"));
  c.send({ type: "SUBSCRIBE", ...(topics ? { topics } : {}) });
  if (!topics || topics.includes("state")) await c.next(ofType("SNAPSHOT"));
  else c.send({ type: "PING", ts: 1 });
  if (topics && !topics.includes("state")) await c.next(ofType("PONG")); // SUBSCRIBE processed
  return c;
}

describe("WebSocket roles and revocation", () => {
  it("revoking a device sends BYE token_revoked and closes only that device's sockets", async () => {
    const { api } = makeApi();
    const a = await pairDevice(api, "Phone A");
    const b = await pairDevice(api, "Phone B");
    const info = await api.start({ host: "127.0.0.1", port: 0 });
    const url = `ws://127.0.0.1:${info.port}/ws`;

    const master = await openV2(url, MASTER, ["state", "events"]);
    const aV2 = await openV2(url, a.token);
    const aV1 = await connect(url, a.token);
    await aV1.next(ofType("STATE_UPDATED"));
    const bV2 = await openV2(url, b.token);

    expect(api.wsClientInfos().filter((c) => c.deviceId === a.device_id)).toHaveLength(2);
    expect(api.wsClientInfos().find((c) => c.deviceId === null)?.role).toBe("master");

    const del = await api.app.inject({
      method: "DELETE",
      url: `/api/v1/pairing/devices/${a.device_id}`,
      headers: AUTH,
    });
    expect(del.statusCode).toBe(200);
    expect(del.json()).toMatchObject({ revoked: true, device_id: a.device_id, disconnected: 2 });

    expect(await aV2.next(ofType("BYE"))).toEqual({
      type: "BYE",
      reason: "token_revoked",
      message: "device pairing revoked",
    });
    expect((await aV2.closed).code).toBe(1008);
    expect((await aV1.closed).code).toBe(1008);
    expect(aV1.messages.filter((m) => m.type === "BYE")).toEqual([]);

    // Other device and master stay connected; the master hears about the revocation.
    expect(bV2.ws.readyState).toBe(WebSocket.OPEN);
    expect(master.ws.readyState).toBe(WebSocket.OPEN);
    expect(await master.next((m) => m.type === "EVENT" && m.name === "pairing.revoked")).toMatchObject({
      payload: { device_id: a.device_id },
    });
    expect(bV2.messages.filter((m) => m.type === "EVENT")).toEqual([]);

    // The revoked token can no longer open a socket.
    await expect(connect(url, a.token)).rejects.toThrow(/401/);
  });

  it("device sockets may send remote commands; the master hears about new pairings", async () => {
    const { api, deps } = makeApi();
    const info = await api.start({ host: "127.0.0.1", port: 0 });
    const url = `ws://127.0.0.1:${info.port}/ws`;
    const master = await openV2(url, MASTER, ["events"]);
    const dev = await pairDevice(api, "Remote");
    expect(await master.next((m) => m.type === "EVENT" && m.name === "pairing.completed")).toMatchObject({
      payload: { device_id: dev.device_id, name: "Remote", role: "device" },
    });
    const c = await openV2(url, dev.token);
    c.send({ type: "INPUT_KEY", payload: { key: "LEFT" } });
    c.send({ type: "REQUEST", id: 1, method: "state.get" });
    expect(await c.next(ofType("RESPONSE"))).toMatchObject({ id: 1, ok: true });
    expect(deps.input.routeKey).toHaveBeenCalledWith("LEFT");
    // Unknown methods stay master-only (fail closed) instead of leaking "unknown_method".
    c.send({ type: "REQUEST", id: 2, method: "pairing.start" });
    expect(await c.next(ofType("RESPONSE"))).toMatchObject({ id: 2, ok: false, error: { code: "forbidden" } });
  });
});
