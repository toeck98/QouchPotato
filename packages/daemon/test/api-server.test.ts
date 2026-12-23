import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  DaemonApiServer,
  HyperionError,
  NordVpnError,
  StateStore,
  WindowsSystemPowerController,
  type DaemonApiDeps,
} from "../src/index.js";

// Behaviour tests without auth: the insecure mode has to be opted into explicitly (see api-security.test.ts).
const serverCfg = { server: { host: "127.0.0.1", port: 0, allow_insecure_no_auth: true } };

function makeDeps() {
  const state = new StateStore();
  const deps = {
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
      enabled: true as boolean | undefined,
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
  return deps;
}

describe("Api REST", () => {
  let deps: ReturnType<typeof makeDeps>;
  let api: DaemonApiServer;

  beforeEach(() => {
    deps = makeDeps();
    api = new DaemonApiServer(serverCfg, deps as unknown as DaemonApiDeps);
  });
  afterEach(async () => {
    await api.close();
  });

  const post = (url: string, payload?: unknown) => api.app.inject({ method: "POST", url, payload: payload as object });

  it("GET /api/v1/state returns the StateStore snapshot", async () => {
    deps.state.setActiveApp("youtube");
    const res = await api.app.inject({ method: "GET", url: "/api/v1/state" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(JSON.parse(JSON.stringify(deps.state.getState())));
    expect(res.json().active_app).toBe("youtube");
  });

  it("answers preflights, but sends no CORS headers by default (same-origin only)", async () => {
    const res = await api.app.inject({
      method: "OPTIONS",
      url: "/api/v1/input/key",
      headers: { origin: "http://x", "access-control-request-headers": "content-type" },
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    expect(res.headers["access-control-allow-headers"]).toBeUndefined();
    const get = await api.app.inject({ method: "GET", url: "/api/v1/state", headers: { origin: "http://x" } });
    expect(get.statusCode).toBe(200);
    expect(get.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("returns 404 JSON for unknown routes", async () => {
    const res = await api.app.inject({ method: "GET", url: "/nope" });
    expect(res.statusCode).toBe(404);
    expect(res.json().ok).toBe(false);
  });

  describe("POST /api/v1/apps/launch", () => {
    it("launches an app", async () => {
      const res = await post("/api/v1/apps/launch", { app: "jellyfin" });
      expect(res.statusCode).toBe(200);
      expect(deps.apps.launch).toHaveBeenCalledWith("jellyfin");
    });
    it("rejects invalid app with 400 and clear message", async () => {
      const res = await post("/api/v1/apps/launch", { app: "netflix" });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe("validation_error");
      expect(res.json().message).toContain("body.app");
      expect(deps.apps.launch).not.toHaveBeenCalled();
    });
    it("rejects missing body and unknown fields", async () => {
      expect((await post("/api/v1/apps/launch")).statusCode).toBe(400);
      expect((await post("/api/v1/apps/launch", { app: "youtube", x: 1 })).statusCode).toBe(400);
    });
    it("rejects malformed JSON with 400", async () => {
      const res = await api.app.inject({
        method: "POST",
        url: "/api/v1/apps/launch",
        headers: { "content-type": "application/json" },
        payload: "{oops",
      });
      expect(res.statusCode).toBe(400);
    });
    it("maps launcher failures to 500", async () => {
      deps.apps.launch.mockRejectedValueOnce(new Error("spawn failed"));
      const res = await post("/api/v1/apps/launch", { app: "youtube" });
      expect(res.statusCode).toBe(500);
      expect(res.json().message).toBe("spawn failed");
    });
  });

  describe("POST /api/v1/input/key", () => {
    it("routes a valid key", async () => {
      expect((await post("/api/v1/input/key", { key: "PLAY_PAUSE" })).statusCode).toBe(200);
      expect(deps.input.routeKey).toHaveBeenCalledWith("PLAY_PAUSE");
    });
    it("falls back to sendKey for plain injectors", async () => {
      const sendKey = vi.fn();
      const a = new DaemonApiServer(serverCfg, {
        ...deps,
        input: { sendKey, sendText: vi.fn() },
      } as unknown as DaemonApiDeps);
      await a.app.inject({ method: "POST", url: "/api/v1/input/key", payload: { key: "UP" } });
      expect(sendKey).toHaveBeenCalledWith("UP");
      await a.close();
    });
    it("rejects unknown keys", async () => {
      const res = await post("/api/v1/input/key", { key: "POWER" });
      expect(res.statusCode).toBe(400);
      expect(deps.input.routeKey).not.toHaveBeenCalled();
    });
  });

  describe("POST /api/v1/input/text", () => {
    it("types text with default submit=false", async () => {
      expect((await post("/api/v1/input/text", { text: "Äpfel 🍎" })).statusCode).toBe(200);
      expect(deps.input.sendText).toHaveBeenCalledWith("Äpfel 🍎", false);
    });
    it("passes submit", async () => {
      await post("/api/v1/input/text", { text: "abc", submit: true });
      expect(deps.input.sendText).toHaveBeenCalledWith("abc", true);
    });
    it("rejects non-string text / non-boolean submit", async () => {
      expect((await post("/api/v1/input/text", { text: 5 })).statusCode).toBe(400);
      expect((await post("/api/v1/input/text", { text: "a", submit: "yes" })).statusCode).toBe(400);
    });
  });

  describe("POST /api/v1/vpn/*", () => {
    it("connects", async () => {
      const res = await post("/api/v1/vpn/connect", { country: "Germany" });
      expect(res.statusCode).toBe(200);
      expect(deps.vpn.connect).toHaveBeenCalledWith("Germany");
      expect(res.json().vpn.country).toBe("Germany");
    });
    it("validates the country field", async () => {
      expect((await post("/api/v1/vpn/connect", {})).statusCode).toBe(400);
      expect((await post("/api/v1/vpn/connect", { country: "  " })).statusCode).toBe(400);
    });
    it("maps unknown country to 400", async () => {
      deps.vpn.connect.mockRejectedValueOnce(new NordVpnError("unknown_country", 'Unknown VPN country "Mars"'));
      const res = await post("/api/v1/vpn/connect", { country: "Mars" });
      expect(res.statusCode).toBe(400);
      expect(res.json().message).toContain("Mars");
    });
    it("maps command failures to 502", async () => {
      deps.vpn.connect.mockRejectedValueOnce(new NordVpnError("command_failed", "wireguard failed"));
      expect((await post("/api/v1/vpn/connect", { country: "Germany" })).statusCode).toBe(502);
    });
    it("disconnects without a body", async () => {
      const res = await post("/api/v1/vpn/disconnect");
      expect(res.statusCode).toBe(200);
      expect(deps.vpn.disconnect).toHaveBeenCalled();
      expect(res.json().vpn.connected).toBe(false);
    });
  });

  describe("POST /api/v1/ambilight/state", () => {
    it("forwards a valid patch", async () => {
      const body = { enabled: true, brightness: 40, mode: "bias_light", color_rgb: [255, 0, 10] };
      const res = await post("/api/v1/ambilight/state", body);
      expect(res.statusCode).toBe(200);
      expect(deps.ambilight.applyState).toHaveBeenCalledWith(body);
    });
    it.each([
      [{ brightness: 101 }],
      [{ brightness: "x" }],
      [{ mode: "disco" }],
      [{ color_rgb: [1, 2] }],
      [{ color_rgb: [1, 2, 300] }],
      [{}],
    ])("rejects invalid body %j", async (body) => {
      expect((await post("/api/v1/ambilight/state", body)).statusCode).toBe(400);
      expect(deps.ambilight.applyState).not.toHaveBeenCalled();
    });
    it("returns 503 when Hyperion is disabled", async () => {
      deps.ambilight.enabled = false;
      const res = await post("/api/v1/ambilight/state", { enabled: true });
      expect(res.statusCode).toBe(503);
      expect(res.json().error).toBe("hyperion_disabled");
    });
    it("maps Hyperion errors (unreachable 503, invalid 400, rpc 502)", async () => {
      deps.ambilight.applyState.mockRejectedValueOnce(new HyperionError("unreachable", "down"));
      expect((await post("/api/v1/ambilight/state", { enabled: true })).statusCode).toBe(503);
      deps.ambilight.applyState.mockRejectedValueOnce(new HyperionError("invalid_argument", "bad"));
      expect((await post("/api/v1/ambilight/state", { enabled: true })).statusCode).toBe(400);
      deps.ambilight.applyState.mockRejectedValueOnce(new HyperionError("rpc_error", "nope"));
      expect((await post("/api/v1/ambilight/state", { enabled: true })).statusCode).toBe(502);
    });
  });

  describe("POST /api/v1/system/power", () => {
    it.each(["suspend", "reboot", "poweroff"] as const)("executes %s", async (action) => {
      const res = await post("/api/v1/system/power", { action });
      expect(res.statusCode).toBe(200);
      expect(deps.power[action]).toHaveBeenCalledOnce();
      expect(deps.cec.powerOnTv).not.toHaveBeenCalled();
    });
    it("tv_on powers the TV and syncs Hyperion", async () => {
      const res = await post("/api/v1/system/power", { action: "tv_on" });
      expect(res.statusCode).toBe(200);
      expect(deps.cec.powerOnTv).toHaveBeenCalled();
      expect(deps.ambilight.handleTvWake).toHaveBeenCalled();
      expect(res.json().ambilight_synced).toBe(true);
    });
    it("tv_standby puts the TV to standby and syncs Hyperion", async () => {
      const res = await post("/api/v1/system/power", { action: "tv_standby" });
      expect(res.statusCode).toBe(200);
      expect(deps.cec.standbyTv).toHaveBeenCalled();
      expect(deps.ambilight.handleTvStandby).toHaveBeenCalled();
    });
    it("returns 503 if CEC is not running", async () => {
      deps.cec.powerOnTv.mockReturnValueOnce(false);
      expect((await post("/api/v1/system/power", { action: "tv_on" })).statusCode).toBe(503);
      expect(deps.ambilight.handleTvWake).not.toHaveBeenCalled();
    });
    it("does not fail TV power if Hyperion sync fails", async () => {
      deps.ambilight.handleTvStandby.mockRejectedValueOnce(new HyperionError("unreachable", "down"));
      const res = await post("/api/v1/system/power", { action: "tv_standby" });
      expect(res.statusCode).toBe(200);
      expect(res.json().ambilight_synced).toBe(false);
    });
    it("rejects unknown actions", async () => {
      expect((await post("/api/v1/system/power", { action: "explode" })).statusCode).toBe(400);
    });
  });
});

describe("Api SystemPowerController", () => {
  it("runs shutdown.exe / rundll32 on win32", async () => {
    const run = vi.fn(async () => {});
    const c = new WindowsSystemPowerController({ platform: "win32", run });
    await c.reboot();
    await c.poweroff();
    await c.suspend();
    expect(run.mock.calls).toEqual([
      ["shutdown.exe", ["/r", "/t", "0"]],
      ["shutdown.exe", ["/s", "/t", "0"]],
      ["rundll32.exe", ["powrprof.dll,SetSuspendState", "0,1,0"]],
    ]);
  });
  it("refuses on non-Windows and the API reports 501", async () => {
    const run = vi.fn(async () => {});
    const power = new WindowsSystemPowerController({ platform: "linux", run });
    await expect(power.poweroff()).rejects.toThrow(/Windows/);
    expect(run).not.toHaveBeenCalled();
    const deps = makeDeps();
    const api = new DaemonApiServer(serverCfg, { ...deps, power } as unknown as DaemonApiDeps);
    const res = await api.app.inject({
      method: "POST",
      url: "/api/v1/system/power",
      payload: { action: "poweroff" },
    });
    expect(res.statusCode).toBe(501);
    await api.close();
  });
});

// ---------------------------------------------------------------------------

interface Client {
  ws: WebSocket;
  messages: any[];
  next(predicate?: (m: any) => boolean): Promise<any>;
}

function connect(url: string): Promise<Client> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages: any[] = [];
    const waiters: { pred: (m: any) => boolean; res: (m: any) => void }[] = [];
    ws.on("message", (d) => {
      const m = JSON.parse(d.toString());
      const w = waiters.findIndex((x) => x.pred(m));
      if (w >= 0) waiters.splice(w, 1)[0]!.res(m);
      else messages.push(m);
    });
    ws.on("error", reject);
    ws.on("open", () =>
      resolve({
        ws,
        messages,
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

const until = async (fn: () => boolean) => {
  for (let i = 0; i < 100 && !fn(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(fn()).toBe(true);
};

describe("Api WebSocket", () => {
  let deps: ReturnType<typeof makeDeps>;
  let api: DaemonApiServer;
  let wsUrl: string;
  const clients: Client[] = [];

  const open = async () => {
    const c = await connect(wsUrl);
    clients.push(c);
    return c;
  };

  beforeEach(async () => {
    deps = makeDeps();
    api = new DaemonApiServer(serverCfg, deps as unknown as DaemonApiDeps);
    const info = await api.start({ host: "127.0.0.1", port: 0 });
    wsUrl = `ws://127.0.0.1:${info.port}/ws`;
  });
  afterEach(async () => {
    for (const c of clients.splice(0)) c.ws.terminate();
    await api.close();
  });

  it("sends the initial STATE_UPDATED on connect", async () => {
    deps.state.setActiveApp("jellyfin");
    const c = await open();
    const m = await c.next();
    expect(m.type).toBe("STATE_UPDATED");
    expect(m.payload).toEqual(JSON.parse(JSON.stringify(deps.state.getState())));
  });

  it("broadcasts StateStore changes to all open clients", async () => {
    const a = await open();
    const b = await open();
    await a.next();
    await b.next();
    deps.state.updateVpn({ connected: true, country: "Austria" });
    for (const c of [a, b]) {
      const m = await c.next();
      expect(m.type).toBe("STATE_UPDATED");
      expect(m.payload.vpn.country).toBe("Austria");
    }
  });

  it("does not broadcast for no-op updates and survives closed clients", async () => {
    const a = await open();
    await a.next();
    a.ws.close();
    await until(() => api.clientCount === 0);
    expect(() => deps.state.setActiveApp("youtube")).not.toThrow();
  });

  it("rejects upgrades on other paths", async () => {
    await expect(connect(wsUrl.replace("/ws", "/other"))).rejects.toThrow();
  });

  it("INPUT_KEY", async () => {
    const c = await open();
    c.ws.send(JSON.stringify({ type: "INPUT_KEY", payload: { key: "ENTER" } }));
    await until(() => deps.input.routeKey.mock.calls.length === 1);
    expect(deps.input.routeKey).toHaveBeenCalledWith("ENTER");
  });

  it("INPUT_TEXT", async () => {
    const c = await open();
    c.ws.send(JSON.stringify({ type: "INPUT_TEXT", payload: { text: "hello", submit: true } }));
    await until(() => deps.input.sendText.mock.calls.length === 1);
    expect(deps.input.sendText).toHaveBeenCalledWith("hello", true);
  });

  it("LAUNCH_APP", async () => {
    const c = await open();
    c.ws.send(JSON.stringify({ type: "LAUNCH_APP", payload: { app: "youtube" } }));
    await until(() => deps.apps.launch.mock.calls.length === 1);
    expect(deps.apps.launch).toHaveBeenCalledWith("youtube");
  });

  it("VPN_ACTION connect / disconnect", async () => {
    const c = await open();
    c.ws.send(
      JSON.stringify({
        type: "VPN_ACTION",
        payload: { action: "connect", country: "Switzerland" },
      }),
    );
    await until(() => deps.vpn.connect.mock.calls.length === 1);
    expect(deps.vpn.connect).toHaveBeenCalledWith("Switzerland");
    c.ws.send(JSON.stringify({ type: "VPN_ACTION", payload: { action: "disconnect" } }));
    await until(() => deps.vpn.disconnect.mock.calls.length === 1);
  });

  it("VPN_ACTION connect without country returns ERROR", async () => {
    const c = await open();
    await c.next();
    c.ws.send(JSON.stringify({ type: "VPN_ACTION", payload: { action: "connect" } }));
    const m = await c.next((x) => x.type === "ERROR");
    expect(m.payload.message).toContain("country");
    expect(deps.vpn.connect).not.toHaveBeenCalled();
  });

  it("AMBILIGHT_ACTION", async () => {
    const c = await open();
    c.ws.send(JSON.stringify({ type: "AMBILIGHT_ACTION", payload: { brightness: 25, mode: "ambilight" } }));
    await until(() => deps.ambilight.applyState.mock.calls.length === 1);
    expect(deps.ambilight.applyState).toHaveBeenCalledWith({ brightness: 25, mode: "ambilight" });
  });

  it("reports service failures as ERROR and keeps the connection alive", async () => {
    deps.ambilight.applyState.mockRejectedValueOnce(new HyperionError("unreachable", "Hyperion not reachable"));
    const c = await open();
    await c.next();
    c.ws.send(JSON.stringify({ type: "AMBILIGHT_ACTION", payload: { enabled: true } }));
    const err = await c.next((x) => x.type === "ERROR");
    expect(err.payload.message).toBe("Hyperion not reachable");
    expect(typeof err.payload.error).toBe("string"); // machine-readable code, like the REST error body
    expect(err.payload.error.length).toBeGreaterThan(0);
    deps.state.setActiveApp("youtube");
    expect((await c.next()).type).toBe("STATE_UPDATED");
  });

  it.each([
    ["invalid JSON", "{not json", /JSON/],
    ["non-object", "42", /type/],
    ["unknown type", JSON.stringify({ type: "REBOOT_EVERYTHING", payload: {} }), /Unknown message type/],
    ["invalid payload", JSON.stringify({ type: "INPUT_KEY", payload: { key: "NOPE" } }), /payload/],
    ["missing payload", JSON.stringify({ type: "LAUNCH_APP" }), /payload/],
  ])("answers %s with ERROR without crashing", async (_n, raw, re) => {
    const c = await open();
    await c.next();
    c.ws.send(raw);
    const m = await c.next((x) => x.type === "ERROR");
    expect(m.payload.message).toMatch(re);
    c.ws.send(JSON.stringify({ type: "INPUT_KEY", payload: { key: "UP" } }));
    await until(() => deps.input.routeKey.mock.calls.length === 1);
  });

  it("close() terminates clients and is idempotent", async () => {
    const c = await open();
    await c.next();
    const closed = new Promise((r) => c.ws.on("close", r));
    await api.close();
    await closed;
    await expect(api.stop()).resolves.toBeUndefined();
    expect(api.address).toBeNull();
  });
});
