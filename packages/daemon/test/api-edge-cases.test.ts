import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  ApiError,
  DaemonApiServer,
  HyperionError,
  NordVpnError,
  StateStore,
  SystemPowerError,
  mapError,
  type DaemonApiDeps,
} from "../src/index.js";
import { waitFor } from "./helpers/fakes.js";

// Behaviour tests without auth: the insecure mode has to be opted into explicitly (see api-security.test.ts).
const HA_ORIGIN = "http://ha.local:8123";
const serverCfg = { server: { host: "127.0.0.1", port: 0, allow_insecure_no_auth: true, cors_origins: [HA_ORIGIN] } };

function makeDeps() {
  const state = new StateStore();
  return {
    state,
    apps: { launch: vi.fn(async (app: string) => ({ app, started: true, focused: true, pid: 1 })) },
    input: { routeKey: vi.fn(), sendText: vi.fn() } as Record<string, any>,
    vpn: {
      connect: vi.fn(async (country: string) => ({
        ...state.getState().vpn,
        connected: true,
        country,
      })),
      disconnect: vi.fn(async () => ({ ...state.getState().vpn, connected: false })),
    },
    ambilight: {
      enabled: true as boolean | undefined,
      applyState: vi.fn(async (patch: Record<string, unknown>) => {
        state.updateAmbilight({
          ...(patch.brightness !== undefined ? { brightness: patch.brightness as number } : {}),
          enabled: true,
        });
        return null;
      }),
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

describe("Api mapError", () => {
  it.each([
    [new ApiError(418, "teapot", "short and stout", { a: 1 }), 418, "teapot"],
    [new NordVpnError("unknown_country", "x"), 400, "unknown_country"],
    [new NordVpnError("command_failed", "x"), 502, "command_failed"],
    [new NordVpnError("disposed", "x"), 503, "disposed"],
    [new HyperionError("invalid_argument", "x"), 400, "invalid_argument"],
    [new HyperionError("rpc_error", "x"), 502, "rpc_error"],
    [new HyperionError("unreachable", "x"), 503, "unreachable"],
    [new HyperionError("disabled", "x"), 503, "disabled"],
    [new HyperionError("disposed", "x"), 503, "disposed"],
    [new SystemPowerError("x"), 501, "unsupported"],
    [new Error("boom"), 500, "internal_error"],
    ["plain string", 500, "internal_error"],
  ])("maps %s → %i %s", (err, status, code) => {
    expect(mapError(err)).toMatchObject({ status, code });
  });

  it("keeps ApiError details and stringifies non-Error values", () => {
    expect(mapError(new ApiError(400, "v", "m", [1]))).toEqual({
      status: 400,
      code: "v",
      message: "m",
      details: [1],
    });
    expect(mapError(42).message).toBe("42");
  });
});

describe("Api REST edge cases", () => {
  let deps: ReturnType<typeof makeDeps>;
  let api: DaemonApiServer;
  beforeEach(() => {
    deps = makeDeps();
    api = new DaemonApiServer(serverCfg, deps as unknown as DaemonApiDeps);
  });
  afterEach(async () => {
    await api.close();
  });
  const post = (url: string, payload?: unknown, headers?: Record<string, string>) =>
    api.app.inject({ method: "POST", url, payload: payload as object, headers });

  it("accepts text up to 4000 characters and rejects longer text", async () => {
    expect((await post("/api/v1/input/text", { text: "x".repeat(4000) })).statusCode).toBe(200);
    const res = await post("/api/v1/input/text", { text: "x".repeat(4001) });
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toContain("body.text");
    expect(deps.input.sendText).toHaveBeenCalledTimes(1);
  });

  it("forwards unicode text and an explicit submit flag unchanged", async () => {
    await post("/api/v1/input/text", { text: "Grüße 🎬\nZeile 2", submit: true });
    expect(deps.input.sendText).toHaveBeenCalledWith("Grüße 🎬\nZeile 2", true);
  });

  it("trims the VPN country and rejects whitespace-only countries", async () => {
    await post("/api/v1/vpn/connect", { country: "  Germany  " });
    expect(deps.vpn.connect).toHaveBeenCalledWith("Germany");
    const res = await post("/api/v1/vpn/connect", { country: "   " });
    expect(res.statusCode).toBe(400);
    expect(deps.vpn.connect).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{}, "at least one field is required"],
    [{ brightness: 100.5 }, "body.brightness"],
    [{ brightness: -1 }, "body.brightness"],
    [{ color_rgb: [1, 2] }, "body.color_rgb"],
    [{ color_rgb: [1, 2, 3, 4] }, "body.color_rgb"],
    [{ color_rgb: [1.5, 2, 3] }, "body.color_rgb"],
    [{ color_rgb: [0, 0, 256] }, "body.color_rgb"],
    [{ mode: "disco" }, "body.mode"],
    [{ effect: "  " }, "body.effect"],
    [{ enabled: "yes" }, "body.enabled"],
    [{ brightness: 50, extra: true }, "Unrecognized key"],
  ])("rejects the ambilight patch %j", async (payload, message) => {
    const res = await post("/api/v1/ambilight/state", payload);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ ok: false, error: "validation_error" });
    expect(res.json().message).toContain(message);
    expect(Array.isArray(res.json().details)).toBe(true);
    expect(deps.ambilight.applyState).not.toHaveBeenCalled();
  });

  it("returns the ambilight state as it is *after* applying the patch", async () => {
    const res = await post("/api/v1/ambilight/state", { brightness: 33 });
    expect(res.statusCode).toBe(200);
    expect(res.json().ambilight).toMatchObject({ brightness: 33, enabled: true });
  });

  it("treats an ambilight service without the `enabled` flag as enabled", async () => {
    deps.ambilight.enabled = undefined;
    expect((await post("/api/v1/ambilight/state", { enabled: true })).statusCode).toBe(200);
  });

  it("rejects non-object JSON bodies (null, arrays, strings) with 400", async () => {
    for (const raw of ["null", "[]", '"youtube"', "42"]) {
      const res = await post("/api/v1/apps/launch", raw, { "content-type": "application/json" });
      expect(res.statusCode, raw).toBe(400);
      expect(res.json().ok).toBe(false);
    }
    expect(deps.apps.launch).not.toHaveBeenCalled();
  });

  it("rejects an empty body declared as JSON with bad_request", async () => {
    const res = await post("/api/v1/apps/launch", "", { "content-type": "application/json" });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ ok: false, error: "bad_request" });
  });

  it("rejects unsupported content types with 415 and oversized bodies with 413", async () => {
    // Fastify parses text/plain natively: the raw string then fails the object schema.
    const text = await post("/api/v1/input/text", "hello", { "content-type": "text/plain" });
    expect(text.statusCode).toBe(400);
    expect(text.json()).toMatchObject({ ok: false, error: "validation_error" });

    const xml = await post("/api/v1/input/text", "<text>hello</text>", {
      "content-type": "application/xml",
    });
    expect(xml.statusCode).toBe(415);
    expect(xml.json()).toMatchObject({ ok: false, error: "request_error" });

    const huge = await post("/api/v1/input/text", JSON.stringify({ text: "x".repeat(1_100_000) }), {
      "content-type": "application/json",
    });
    expect(huge.statusCode).toBe(413);
    expect(deps.input.sendText).not.toHaveBeenCalled();
  });

  it("answers wrong HTTP methods with a JSON 404 that still carries CORS headers", async () => {
    const res = await api.app.inject({ method: "GET", url: "/api/v1/apps/launch", headers: { origin: HA_ORIGIN } });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({
      ok: false,
      error: "not_found",
      message: "Route GET /api/v1/apps/launch not found",
    });
    expect(res.headers["access-control-allow-origin"]).toBe(HA_ORIGIN);
  });

  it("adds CORS headers to validation and internal errors too", async () => {
    deps.apps.launch.mockRejectedValueOnce("string failure");
    const bad = await post("/api/v1/apps/launch", { app: "nope" }, { origin: HA_ORIGIN });
    const failed = await post("/api/v1/apps/launch", { app: "youtube" }, { origin: HA_ORIGIN });
    expect(bad.headers["access-control-allow-origin"]).toBe(HA_ORIGIN);
    expect(failed.statusCode).toBe(500);
    expect(failed.json()).toMatchObject({ error: "internal_error", message: "string failure" });
    expect(failed.headers["access-control-allow-origin"]).toBe(HA_ORIGIN);
  });

  it("answers preflights of listed origins with a fixed allow-headers list (no reflection)", async () => {
    const res = await api.app.inject({
      method: "OPTIONS",
      url: "/api/v1/system/power",
      headers: { origin: HA_ORIGIN, "access-control-request-headers": "x-evil, content-type" },
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers["access-control-allow-headers"]).toBe("Content-Type, Authorization, X-API-Token");
    expect(res.headers["access-control-allow-methods"]).toBe("GET, POST, PUT, PATCH, DELETE, OPTIONS");
  });

  it("returns 500 when no key handler is configured, and surfaces injector failures", async () => {
    deps.input = { sendText: vi.fn() };
    const api2 = new DaemonApiServer(serverCfg, deps as unknown as DaemonApiDeps);
    const res = await api2.app.inject({
      method: "POST",
      url: "/api/v1/input/key",
      payload: { key: "UP" },
    });
    expect(res.statusCode).toBe(500);
    expect(res.json().message).toBe("no input handler configured");
    await api2.close();

    deps.input = {
      routeKey: vi.fn(() => {
        throw new Error("SendInput injected 0 of 2 events (blocked by UIPI / secure desktop?)");
      }),
      sendText: vi.fn(),
    };
    const api3 = new DaemonApiServer(serverCfg, deps as unknown as DaemonApiDeps);
    const blocked = await api3.app.inject({
      method: "POST",
      url: "/api/v1/input/key",
      payload: { key: "UP" },
    });
    expect(blocked.statusCode).toBe(500);
    expect(blocked.json().message).toContain("UIPI");
    await api3.close();
  });

  it("maps a disposed VPN service to 503 and a Hyperion RPC error during TV sync to ambilight_synced=false", async () => {
    deps.vpn.disconnect.mockRejectedValueOnce(new NordVpnError("disposed", "NordVpnService is disposed"));
    expect((await post("/api/v1/vpn/disconnect")).statusCode).toBe(503);

    deps.ambilight.handleTvWake.mockRejectedValueOnce(new HyperionError("rpc_error", "nope"));
    const res = await post("/api/v1/system/power", { action: "tv_on" });
    expect(res.json()).toEqual({ ok: true, action: "tv_on", ambilight_synced: false });
  });

  it("does not sync Hyperion when the TV power command was not sent", async () => {
    deps.cec.standbyTv.mockReturnValueOnce(false);
    expect((await post("/api/v1/system/power", { action: "tv_standby" })).statusCode).toBe(503);
    expect(deps.ambilight.handleTvStandby).not.toHaveBeenCalled();
  });

  it.each(["suspend", "reboot", "poweroff"] as const)("power action %s calls the power controller", async (action) => {
    const res = await post("/api/v1/system/power", { action });
    expect(res.json()).toEqual({ ok: true, action });
    expect(deps.power[action]).toHaveBeenCalledTimes(1);
  });

  it("rejects extra fields on the power body", async () => {
    expect((await post("/api/v1/system/power", { action: "reboot", delay: 5 })).statusCode).toBe(400);
    expect(deps.power.reboot).not.toHaveBeenCalled();
  });
});

describe("Api server lifecycle", () => {
  it("start() is idempotent, reports the address and refuses to restart after stop()", async () => {
    const deps = makeDeps();
    const api = new DaemonApiServer(serverCfg, deps as unknown as DaemonApiDeps);
    expect(api.address).toBeNull();
    const a = await api.start({ host: "127.0.0.1", port: 0 });
    const b = await api.start();
    expect(b).toBe(a);
    expect(a.url).toBe(`http://127.0.0.1:${a.port}`);
    await api.stop();
    await expect(api.start()).rejects.toThrow("DaemonApiServer is closed");
  });

  it("shows 127.0.0.1 in the URL when bound to all interfaces", async () => {
    const api = new DaemonApiServer(serverCfg, makeDeps() as unknown as DaemonApiDeps);
    const info = await api.start({ host: "0.0.0.0", port: 0 });
    expect(info.host).toBe("0.0.0.0");
    expect(info.url).toBe(`http://127.0.0.1:${info.port}`);
    await api.close();
  });

  it("unsubscribes from the StateStore on stop()", async () => {
    const deps = makeDeps();
    const api = new DaemonApiServer(serverCfg, deps as unknown as DaemonApiDeps);
    await api.close();
    const spy = vi.spyOn(api.wss.clients, "forEach");
    deps.state.setActiveApp("youtube");
    expect(spy).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------

describe("Api WebSocket edge cases", () => {
  let deps: ReturnType<typeof makeDeps>;
  let api: DaemonApiServer;
  let port: number;
  const sockets: WebSocket[] = [];

  async function open(path = "/ws") {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
    sockets.push(ws);
    const messages: any[] = [];
    ws.on("message", (d) => messages.push(JSON.parse(d.toString())));
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    await waitFor(() => messages.length > 0); // initial STATE_UPDATED
    const errors = () => messages.filter((m) => m.type === "ERROR").map((m) => m.payload.message as string);
    return { ws, messages, errors };
  }

  beforeEach(async () => {
    deps = makeDeps();
    api = new DaemonApiServer(serverCfg, deps as unknown as DaemonApiDeps);
    port = (await api.start({ host: "127.0.0.1", port: 0 })).port;
  });
  afterEach(async () => {
    for (const s of sockets.splice(0)) s.terminate();
    await api.close();
  });

  it("accepts the /ws path with a query string", async () => {
    const c = await open("/ws?client=pwa&v=1");
    expect(c.messages[0].type).toBe("STATE_UPDATED");
    expect(api.clientCount).toBe(1);
  });

  it("rejects binary frames", async () => {
    const c = await open();
    c.ws.send(Buffer.from(JSON.stringify({ type: "INPUT_KEY", payload: { key: "UP" } })), {
      binary: true,
    });
    await waitFor(() => c.errors().length === 1);
    expect(c.errors()[0]).toBe("binary messages are not supported");
    expect(deps.input.routeKey).not.toHaveBeenCalled();
  });

  it.each([["null"], ["[]"], ['"INPUT_KEY"'], [JSON.stringify({ type: 7 })], [JSON.stringify({ payload: {} })]])(
    "rejects %s as a message without string type",
    async (raw) => {
      const c = await open();
      c.ws.send(raw);
      await waitFor(() => c.errors().length === 1);
      expect(c.errors()[0]).toBe("Message must be an object with a string 'type'");
    },
  );

  it("applies the strict payload schemas (unknown fields, text limit, disabled Hyperion)", async () => {
    const c = await open();
    c.ws.send(JSON.stringify({ type: "LAUNCH_APP", payload: { app: "youtube", fullscreen: true } }));
    c.ws.send(JSON.stringify({ type: "INPUT_TEXT", payload: { text: "x".repeat(4001) } }));
    c.ws.send(JSON.stringify({ type: "VPN_ACTION", payload: { action: "reconnect" } }));
    c.ws.send(JSON.stringify({ type: "AMBILIGHT_ACTION", payload: {} }));
    await waitFor(() => c.errors().length === 4);
    expect(c.errors()[0]).toMatch(/payload.*Unrecognized key/);
    expect(c.errors()[1]).toContain("payload.text");
    expect(c.errors()[2]).toContain("payload.action");
    expect(c.errors()[3]).toContain("at least one field is required");

    deps.ambilight.enabled = false;
    c.ws.send(JSON.stringify({ type: "AMBILIGHT_ACTION", payload: { enabled: true } }));
    await waitFor(() => c.errors().length === 5);
    expect(c.errors()[4]).toBe("Hyperion integration is disabled");
    expect(deps.apps.launch).not.toHaveBeenCalled();
    expect(deps.ambilight.applyState).not.toHaveBeenCalled();
  });

  it("sends ERROR only to the client that caused it, while STATE_UPDATED is broadcast to all", async () => {
    const a = await open();
    const b = await open();
    deps.apps.launch.mockRejectedValueOnce(new Error("msedge.exe not found"));
    a.ws.send(JSON.stringify({ type: "LAUNCH_APP", payload: { app: "youtube" } }));
    await waitFor(() => a.errors().length === 1);
    deps.state.setActiveApp("jellyfin");
    await waitFor(() => a.messages.length === 3 && b.messages.length === 2);
    expect(a.errors()).toEqual(["msedge.exe not found"]);
    expect(b.errors()).toEqual([]);
    expect(b.messages.map((m) => m.type)).toEqual(["STATE_UPDATED", "STATE_UPDATED"]);
  });

  it("broadcasts one STATE_UPDATED per effective change carrying the full snapshot", async () => {
    const c = await open();
    deps.state.update({ active_app: "youtube", vpn: { connected: true, country: "Germany" } });
    deps.state.updateVpn({ connected: true }); // no-op
    deps.state.updateMedia({ state: "playing" });
    await waitFor(() => c.messages.length === 3);
    await new Promise((r) => setTimeout(r, 20));
    expect(c.messages).toHaveLength(3);
    expect(c.messages[1].payload).toMatchObject({
      active_app: "youtube",
      vpn: { connected: true, country: "Germany" },
    });
    expect(c.messages[2].payload).toEqual(JSON.parse(JSON.stringify(deps.state.getState())));
  });

  it("keeps serving the remaining clients after one disconnects abruptly", async () => {
    const a = await open();
    const b = await open();
    a.ws.terminate();
    await waitFor(() => api.clientCount === 1);
    deps.state.setActiveApp("youtube");
    await waitFor(() => b.messages.length === 2);
    expect(b.messages[1].payload.active_app).toBe("youtube");
  });

  it("processes a burst of messages from one client without dropping any", async () => {
    const c = await open();
    const keys = ["UP", "UP", "RIGHT", "ENTER", "BACK", "DOWN", "LEFT", "PLAY_PAUSE"];
    for (const key of keys) c.ws.send(JSON.stringify({ type: "INPUT_KEY", payload: { key } }));
    await waitFor(() => deps.input.routeKey.mock.calls.length === keys.length);
    expect(deps.input.routeKey.mock.calls.map((x: unknown[]) => x[0])).toEqual(keys);
    expect(c.errors()).toEqual([]);
  });
});
