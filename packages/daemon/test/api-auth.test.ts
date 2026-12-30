import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  API_TOKEN_ENV,
  DAEMON_VERSION,
  DaemonApiServer,
  MissingApiTokenError,
  StateStore,
  UI_COMMANDS,
  extractRequestToken,
  isOriginAllowed,
  normalizeCorsOrigins,
  resolveApiToken,
  tokensEqual,
  type DaemonApiDeps,
} from "../src/index.js";

/** Optional API token auth, configurable CORS origins, /health and server → UI commands. */

const TOKEN = "s3cr3t-T0ken";

function makeDeps() {
  const state = new StateStore();
  return {
    state,
    apps: { launch: vi.fn(async (app: string) => ({ app, started: true, focused: true, pid: 1 })) },
    input: { routeKey: vi.fn(), sendText: vi.fn() },
    vpn: {
      connect: vi.fn(async (country: string) => ({
        ...state.getState().vpn,
        connected: true,
        country,
      })),
      disconnect: vi.fn(async () => ({ ...state.getState().vpn, connected: false })),
    },
    ambilight: {
      enabled: true,
      applyState: vi.fn(async () => null),
      handleTvStandby: vi.fn(async () => true),
      handleTvWake: vi.fn(async () => true),
    },
    cec: { powerOnTv: vi.fn(() => true), standbyTv: vi.fn(() => true) },
    power: {
      suspend: vi.fn(async () => {}),
      reboot: vi.fn(async () => {}),
      poweroff: vi.fn(async () => {}),
    },
  };
}

const servers: DaemonApiServer[] = [];
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const ws of sockets.splice(0)) {
    ws.on("error", () => {}); // terminating a socket that is still connecting emits an error
    ws.terminate();
  }
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

/**
 * Without an `auth_token` these tests opt into the insecure mode explicitly (the secure default itself is
 * covered below and in api-security.test.ts); with a token, auth is on regardless of that flag.
 */
function makeServer(
  server: { auth_token?: string; cors_origins?: string[]; allow_insecure_no_auth?: boolean } = {},
  staticUi?: DaemonApiDeps["staticUi"],
) {
  const deps = makeDeps();
  const api = new DaemonApiServer(
    { server: { host: "127.0.0.1", port: 0, allow_insecure_no_auth: true, ...server } },
    { ...(deps as unknown as DaemonApiDeps), ...(staticUi ? { staticUi } : {}) },
  );
  servers.push(api);
  return { api, deps };
}

type Handshake = { opened: true; ws: WebSocket; messages: any[] } | { opened: false; status: number };

/** Attempts a WebSocket handshake and reports either the open socket or the HTTP rejection status. */
async function handshake(api: DaemonApiServer, query = "", headers: Record<string, string> = {}): Promise<Handshake> {
  const info = api.address ?? (await api.start({ host: "127.0.0.1", port: 0 }));
  const ws = new WebSocket(`ws://127.0.0.1:${info.port}/ws${query}`, { headers });
  sockets.push(ws);
  const messages: any[] = [];
  ws.on("message", (d) => messages.push(JSON.parse(d.toString())));
  return new Promise<Handshake>((resolve, reject) => {
    ws.once("open", () => resolve({ opened: true, ws, messages }));
    ws.once("unexpected-response", (_req, res) => {
      resolve({ opened: false, status: res.statusCode ?? 0 });
      res.resume();
      ws.terminate();
    });
    ws.once("error", reject);
  });
}

const waitUntil = async (fn: () => boolean, ms = 2000): Promise<void> => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 5));
  }
};

describe("API auth helpers", () => {
  it("resolveApiToken: a non-empty env token overrides the config, both are trimmed", () => {
    expect(resolveApiToken("", {})).toBe("");
    expect(resolveApiToken(undefined, {})).toBe("");
    expect(resolveApiToken("  cfg  ", {})).toBe("cfg");
    expect(resolveApiToken("cfg", { [API_TOKEN_ENV]: " env " })).toBe("env");
    expect(resolveApiToken("cfg", { [API_TOKEN_ENV]: "   " })).toBe("cfg");
    expect(resolveApiToken("", { [API_TOKEN_ENV]: "env" })).toBe("env");
    expect(API_TOKEN_ENV).toBe("QOUCHPOTATO_API_TOKEN");
  });

  it("extractRequestToken: Bearer (case-insensitive scheme) wins over X-API-Token", () => {
    expect(extractRequestToken({})).toBeUndefined();
    expect(extractRequestToken({ authorization: "Bearer abc" })).toBe("abc");
    expect(extractRequestToken({ authorization: "bearer   abc  " })).toBe("abc");
    expect(extractRequestToken({ authorization: "Basic dXNlcjpwdw==" })).toBeUndefined();
    expect(extractRequestToken({ authorization: "Bearer " })).toBeUndefined();
    expect(extractRequestToken({ "x-api-token": " xyz " })).toBe("xyz");
    expect(extractRequestToken({ "x-api-token": ["first", "second"] })).toBe("first");
    expect(extractRequestToken({ authorization: "Bearer abc", "x-api-token": "xyz" })).toBe("abc");
    expect(extractRequestToken({ authorization: "Basic x", "x-api-token": "xyz" })).toBe("xyz");
  });

  it("tokensEqual: exact match only, never for an empty expected token", () => {
    expect(tokensEqual(TOKEN, TOKEN)).toBe(true);
    expect(tokensEqual(`${TOKEN}x`, TOKEN)).toBe(false);
    expect(tokensEqual(TOKEN.slice(0, -1), TOKEN)).toBe(false);
    expect(tokensEqual(TOKEN.toLowerCase(), TOKEN)).toBe(false);
    expect(tokensEqual(undefined, TOKEN)).toBe(false);
    expect(tokensEqual(null, TOKEN)).toBe(false);
    expect(tokensEqual("", "")).toBe(false);
    expect(tokensEqual("ä😀", "ä😀")).toBe(true);
  });

  it("normalizeCorsOrigins / isOriginAllowed: empty list = no foreign origin, '*' = any; matching ignores case and a trailing slash", () => {
    expect([...normalizeCorsOrigins(undefined)!]).toEqual([]);
    expect([...normalizeCorsOrigins([])!]).toEqual([]);
    expect(isOriginAllowed("http://anything", normalizeCorsOrigins([]))).toBe(false);
    expect(normalizeCorsOrigins(["http://a:1", "*"])).toBeNull();
    const allowed = normalizeCorsOrigins(["http://HA.local:8123/", " https://x.example "]);
    expect([...allowed!]).toEqual(["http://ha.local:8123", "https://x.example"]);
    expect(isOriginAllowed("http://ha.local:8123", allowed)).toBe(true);
    expect(isOriginAllowed("https://X.example", allowed)).toBe(true);
    expect(isOriginAllowed("http://ha.local:8124", allowed)).toBe(false);
    expect(isOriginAllowed("http://evil.example", allowed)).toBe(false);
    expect(isOriginAllowed(undefined, allowed)).toBe(false);
    expect(isOriginAllowed(undefined, null)).toBe(true);
  });
});

describe("API token auth (REST)", () => {
  it("refuses to run without a token (empty or whitespace-only) unless the insecure mode is opted into", () => {
    for (const auth_token of [undefined, "", "   "]) {
      expect(() =>
        makeServer({ allow_insecure_no_auth: false, ...(auth_token !== undefined ? { auth_token } : {}) }),
      ).toThrow(MissingApiTokenError);
    }
    expect(() => new DaemonApiServer({ server: { host: "127.0.0.1", port: 0 } }, makeDeps() as never)).toThrow(
      /allow_insecure_no_auth/,
    );
  });

  it("allow_insecure_no_auth: true disables auth explicitly (tests / trusted setups only)", async () => {
    const { api } = makeServer({ auth_token: "   ", allow_insecure_no_auth: true });
    expect(api.authEnabled).toBe(false);
    expect((await api.app.inject({ method: "GET", url: "/api/v1/state" })).statusCode).toBe(200);
    expect(
      (await api.app.inject({ method: "POST", url: "/api/v1/input/key", payload: { key: "UP" } })).statusCode,
    ).toBe(200);
  });

  it("a configured token always wins over allow_insecure_no_auth", async () => {
    const { api } = makeServer({ auth_token: TOKEN, allow_insecure_no_auth: true });
    expect(api.authEnabled).toBe(true);
    expect((await api.app.inject({ method: "GET", url: "/api/v1/state" })).statusCode).toBe(401);
  });

  it("rejects /api/v1/* without or with a wrong token with a 401 JSON error and does not run the handler", async () => {
    const { api, deps } = makeServer({ auth_token: TOKEN });
    expect(api.authEnabled).toBe(true);
    for (const headers of [
      {},
      { authorization: "Bearer wrong" },
      { "x-api-token": "wrong" },
      { authorization: `Basic ${TOKEN}` },
    ]) {
      const res = await api.app.inject({
        method: "POST",
        url: "/api/v1/apps/launch",
        payload: { app: "youtube" },
        headers,
      });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({
        ok: false,
        error: "unauthorized",
        message: "Missing or invalid API token",
      });
      expect(res.headers["www-authenticate"]).toBe('Bearer realm="QouchPotato"');
    }
    expect(deps.apps.launch).not.toHaveBeenCalled();
  });

  it("accepts Authorization: Bearer and X-API-Token", async () => {
    const { api, deps } = makeServer({ auth_token: TOKEN });
    const bearer = await api.app.inject({
      method: "GET",
      url: "/api/v1/state",
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(bearer.statusCode).toBe(200);
    const header = await api.app.inject({
      method: "POST",
      url: "/api/v1/apps/launch",
      payload: { app: "jellyfin" },
      headers: { "x-api-token": TOKEN },
    });
    expect(header.statusCode).toBe(200);
    expect(deps.apps.launch).toHaveBeenCalledWith("jellyfin");
  });

  it("does not accept the token as a query parameter for REST (tokens in URLs leak into logs)", async () => {
    const { api } = makeServer({ auth_token: TOKEN });
    expect((await api.app.inject({ method: "GET", url: `/api/v1/state?token=${TOKEN}` })).statusCode).toBe(401);
  });

  it("protects unknown and percent-encoded API paths too (401, not 404 / bypass)", async () => {
    const { api } = makeServer({ auth_token: TOKEN });
    for (const url of ["/api/v1/does-not-exist", "/api", "/%61pi/v1/state", "/api/v1/%73tate"]) {
      const res = await api.app.inject({ method: "GET", url });
      expect(res.statusCode, url).toBe(401);
    }
    const ok = await api.app.inject({
      method: "GET",
      url: "/api/v1/%73tate",
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect([200, 404]).toContain(ok.statusCode);
  });

  it("keeps GET /health public and answers CORS preflights without a token", async () => {
    const { api } = makeServer({ auth_token: TOKEN, cors_origins: ["http://x"] });
    const health = await api.app.inject({ method: "GET", url: "/health" });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toMatchObject({ ok: true, status: "ok" });
    expect(typeof health.json().uptime_sec).toBe("number");
    // Identity for the Home Assistant config flow – and nothing else (no install mode, platform, paths, token).
    expect(health.json()).toMatchObject({ version: DAEMON_VERSION, instance_id: api.instanceId, protocol_version: 2 });
    expect(Object.keys(health.json()).sort()).toEqual(
      ["instance_id", "ok", "protocol_version", "status", "uptime_sec", "version"].sort(),
    );
    expect(health.body).not.toContain(TOKEN);
    const preflight = await api.app.inject({
      method: "OPTIONS",
      url: "/api/v1/apps/launch",
      headers: { origin: "http://x" },
    });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers["access-control-allow-headers"]).toBe("Content-Type, Authorization, X-API-Token");
  });

  it("tells the holder of the token whether a launcher page is up (native splash)", async () => {
    const { api } = makeServer({ auth_token: TOKEN });
    const url = "/api/v1/apps/launcher";
    expect((await api.app.inject({ method: "GET", url })).statusCode).toBe(401);
    const res = await api.app.inject({ method: "GET", url, headers: { authorization: `Bearer ${TOKEN}` } });
    expect(res.json()).toEqual({ connected: false, ui_ready: false, window: "front" });
  });

  it("GET /health also works without auth", async () => {
    const { api } = makeServer();
    expect((await api.app.inject({ method: "GET", url: "/health" })).json().ok).toBe(true);
  });

  it("serves the static UIs (/, /remote/, SPA routes, assets) without a token", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const root = mkdtempSync(path.join(tmpdir(), "qp-auth-ui-"));
    try {
      const launcher = path.join(root, "launcher");
      const remote = path.join(root, "remote");
      for (const dir of [launcher, remote]) {
        mkdirSync(path.join(dir, "assets"), { recursive: true });
        writeFileSync(path.join(dir, "index.html"), `<html>${path.basename(dir)}</html>`);
        writeFileSync(path.join(dir, "assets", "app.js"), "console.log(1)");
      }
      const { api } = makeServer({ auth_token: TOKEN }, { launcherDistDir: launcher, remoteDistDir: remote });
      for (const url of ["/", "/remote/", "/settings", "/remote/touchpad", "/assets/app.js", "/remote/assets/app.js"]) {
        expect((await api.app.inject({ method: "GET", url })).statusCode, url).toBe(200);
      }
      expect((await api.app.inject({ method: "GET", url: "/remote/" })).body).toContain("remote");
      const redirect = await api.app.inject({ method: "GET", url: `/remote?token=${TOKEN}` });
      expect(redirect.statusCode).toBe(301);
      expect(redirect.headers.location).toBe(`/remote/?token=${TOKEN}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("API token auth (WebSocket /ws)", () => {
  it("accepts ?token= and Authorization: Bearer, and sends the initial state", async () => {
    const { api } = makeServer({ auth_token: TOKEN });
    const viaQuery = await handshake(api, `?token=${encodeURIComponent(TOKEN)}`);
    expect(viaQuery.opened).toBe(true);
    const viaHeader = await handshake(api, "", { authorization: `Bearer ${TOKEN}` });
    expect(viaHeader.opened).toBe(true);
    if (viaHeader.opened) await waitUntil(() => viaHeader.messages.some((m) => m.type === "STATE_UPDATED"));
    expect(api.clientCount).toBe(2);
  });

  it("rejects missing or wrong tokens with HTTP 401 before upgrading", async () => {
    const { api } = makeServer({ auth_token: TOKEN });
    expect(await handshake(api)).toEqual({ opened: false, status: 401 });
    expect(await handshake(api, "?token=wrong")).toEqual({ opened: false, status: 401 });
    expect(await handshake(api, "", { authorization: "Bearer wrong" })).toEqual({
      opened: false,
      status: 401,
    });
    expect(api.clientCount).toBe(0);
  });

  it("stays open without a token when auth is disabled", async () => {
    const { api } = makeServer();
    expect((await handshake(api)).opened).toBe(true);
  });

  it("still answers unknown upgrade paths with 404", async () => {
    const { api } = makeServer({ auth_token: TOKEN });
    const info = await api.start({ host: "127.0.0.1", port: 0 });
    const ws = new WebSocket(`ws://127.0.0.1:${info.port}/other?token=${TOKEN}`);
    sockets.push(ws);
    const status = await new Promise<number>((resolve) =>
      ws.once("unexpected-response", (_q, res) => resolve(res.statusCode ?? 0)),
    );
    expect(status).toBe(404);
  });
});

describe("Configurable CORS origins", () => {
  it("default ([]) is same-origin only: no Access-Control-* headers for any origin", async () => {
    const { api } = makeServer({ cors_origins: [] });
    const res = await api.app.inject({
      method: "GET",
      url: "/api/v1/state",
      headers: { origin: "http://anything" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    expect(res.headers["access-control-allow-methods"]).toBeUndefined();
    expect(res.headers.vary).toContain("Origin");
  });

  it("an explicit '*' entry opts into any origin (no Vary needed)", async () => {
    const { api } = makeServer({ cors_origins: ["*"] });
    const res = await api.app.inject({
      method: "GET",
      url: "/api/v1/state",
      headers: { origin: "http://anything" },
    });
    expect(res.headers["access-control-allow-origin"]).toBe("*");
    expect(res.headers.vary).toBeUndefined();
    // Every method of the API, e.g. PUT for the music favorites.
    expect(res.headers["access-control-allow-methods"]).toBe("GET, POST, PUT, PATCH, DELETE, OPTIONS");
  });

  it("echoes only matching origins and always sets Vary: Origin", async () => {
    const { api } = makeServer({ cors_origins: ["http://ha.local:8123", "https://dash.example/"] });
    const ok = await api.app.inject({
      method: "GET",
      url: "/api/v1/state",
      headers: { origin: "http://ha.local:8123" },
    });
    expect(ok.headers["access-control-allow-origin"]).toBe("http://ha.local:8123");
    expect(ok.headers.vary).toContain("Origin");

    const slash = await api.app.inject({
      method: "GET",
      url: "/api/v1/state",
      headers: { origin: "https://dash.example" },
    });
    expect(slash.headers["access-control-allow-origin"]).toBe("https://dash.example");

    const denied = await api.app.inject({
      method: "GET",
      url: "/api/v1/state",
      headers: { origin: "http://evil.example" },
    });
    expect(denied.headers["access-control-allow-origin"]).toBeUndefined();
    expect(denied.headers.vary).toContain("Origin");

    const none = await api.app.inject({ method: "GET", url: "/api/v1/state" });
    expect(none.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("answers preflights from foreign origins without Allow-Origin (the browser then blocks)", async () => {
    const { api } = makeServer({ cors_origins: ["http://ha.local:8123"] });
    const res = await api.app.inject({
      method: "OPTIONS",
      url: "/api/v1/input/key",
      headers: { origin: "http://evil.example", "access-control-request-method": "POST" },
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    const good = await api.app.inject({
      method: "OPTIONS",
      url: "/api/v1/input/key",
      headers: { origin: "http://ha.local:8123" },
    });
    expect(good.headers["access-control-allow-origin"]).toBe("http://ha.local:8123");
  });

  it("CORS headers are present on 401 responses so browsers can read the error", async () => {
    const { api } = makeServer({ auth_token: TOKEN, cors_origins: ["http://ha.local:8123"] });
    const res = await api.app.inject({
      method: "GET",
      url: "/api/v1/state",
      headers: { origin: "http://ha.local:8123" },
    });
    expect(res.statusCode).toBe(401);
    expect(res.headers["access-control-allow-origin"]).toBe("http://ha.local:8123");
  });

  it("guards /ws against foreign browser origins, but allows listed, same-host and non-browser clients", async () => {
    const { api } = makeServer({ cors_origins: ["http://ha.local:8123"] });
    expect(await handshake(api, "", { origin: "http://evil.example" })).toEqual({
      opened: false,
      status: 403,
    });
    expect((await handshake(api, "", { origin: "http://ha.local:8123" })).opened).toBe(true);
    const info = api.address!;
    expect((await handshake(api, "", { origin: `http://127.0.0.1:${info.port}` })).opened).toBe(true); // daemon-served UI
    expect((await handshake(api)).opened).toBe(true); // no Origin header (Home Assistant, scripts)
  });

  it("guards /ws against foreign browser origins with the same-origin default too", async () => {
    const { api } = makeServer();
    expect(await handshake(api, "", { origin: "http://evil.example" })).toEqual({ opened: false, status: 403 });
    const info = api.address!;
    expect((await handshake(api, "", { origin: `http://127.0.0.1:${info.port}` })).opened).toBe(true);
    expect((await handshake(api)).opened).toBe(true);
  });

  it("an explicit '*' entry also opens /ws to any origin", async () => {
    const { api } = makeServer({ cors_origins: ["*"] });
    expect((await handshake(api, "", { origin: "http://evil.example" })).opened).toBe(true);
  });
});

describe("Server → UI commands (UI_COMMAND)", () => {
  it("broadcastUiCommand pushes { type: UI_COMMAND } to every open client and returns the count", async () => {
    const { api } = makeServer();
    expect(UI_COMMANDS).toEqual([
      "toggle_vpn_overlay",
      "PREVIEW_RELEASE",
      "open_jellyfin_profile_picker",
      "UI_REVEAL",
      "PREVIEW_MUTE",
    ]);
    expect(api.broadcastUiCommand("toggle_vpn_overlay")).toBe(0); // no clients yet: no-op
    const a = await handshake(api);
    const b = await handshake(api);
    if (!a.opened || !b.opened) throw new Error("handshake failed");
    await waitUntil(() => a.messages.length > 0 && b.messages.length > 0);
    expect(api.broadcastUiCommand("toggle_vpn_overlay")).toBe(2);
    const isCmd = (m: any) => m.type === "UI_COMMAND";
    await waitUntil(() => a.messages.some(isCmd) && b.messages.some(isCmd));
    expect(a.messages.filter(isCmd)).toEqual([{ type: "UI_COMMAND", payload: { command: "toggle_vpn_overlay" } }]);
    expect(b.messages.filter(isCmd)).toHaveLength(1);
  });

  it("rejects unknown commands", () => {
    const { api } = makeServer();
    expect(() => api.broadcastUiCommand("format_c" as never)).toThrow(/Unknown UI command/);
  });

  it("clients cannot send UI_COMMAND themselves (it is server → client only)", async () => {
    const { api } = makeServer();
    const c = await handshake(api);
    if (!c.opened) throw new Error("handshake failed");
    c.ws.send(JSON.stringify({ type: "UI_COMMAND", payload: { command: "toggle_vpn_overlay" } }));
    await waitUntil(() => c.messages.some((m) => m.type === "ERROR"));
    expect(c.messages.find((m) => m.type === "ERROR").payload.message).toMatch(/Unknown message type "UI_COMMAND"/);
  });
});
