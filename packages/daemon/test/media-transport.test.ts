/**
 * PR 17: media transport API (REST + WebSocket v2), manual inhibitor, CEC volume, `system.power` over WebSocket,
 * `media.source`, `capabilities.integrations` / `capabilities.network` and the `remote_key` event.
 */
import type os from "node:os";
import { type MediaTransportActionName, REMOTE_KEY_EVENT } from "@qouchpotato/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  createDaemon,
  type DaemonApiDeps,
  DaemonApiServer,
  JellyfinMediaAdapter,
  loadConfig,
  type MediaTelemetrySnapshot,
  normalizeMac,
  type QouchPotatoDaemon,
  resolveWolMac,
  SimulatedMediaAdapter,
  StateStore,
  WindowsSmtcAdapter,
} from "../src/index.js";

// Low-entropy, runtime-built test credential (never a realistic secret in the git history).
const TOKEN = ["media", "transport", "test"].join("-");
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const AUTH = bearer(TOKEN);

const MOVIE: MediaTelemetrySnapshot = {
  state: "playing",
  title: "Movie",
  artist_or_series: null,
  position_sec: 10,
  duration_sec: 100,
};

function makeDeps(extra: Partial<DaemonApiDeps> = {}) {
  const state = new StateStore();
  const deps = {
    state,
    apps: { launch: vi.fn(async (app: string) => ({ app, started: true, focused: true, pid: 1 })) },
    input: { routeKey: vi.fn(), sendText: vi.fn() },
    vpn: { connect: vi.fn(async () => state.getState().vpn), disconnect: vi.fn(async () => state.getState().vpn) },
    ambilight: {
      enabled: true,
      applyState: vi.fn(async () => null),
      handleTvStandby: vi.fn(async () => true),
      handleTvWake: vi.fn(async () => true),
    },
    cec: { powerOnTv: vi.fn(() => true), standbyTv: vi.fn(() => true), sendVolumeKey: vi.fn(() => true) },
    media: { transport: vi.fn(async (_action: string, _positionSec?: number) => true) },
    activity: { recordActivity: vi.fn(), setInhibitor: vi.fn() },
    power: { suspend: vi.fn(async () => {}), reboot: vi.fn(async () => {}), poweroff: vi.fn(async () => {}) },
  };
  return { ...deps, ...extra } as typeof deps;
}

const servers: DaemonApiServer[] = [];
const sockets: WebSocket[] = [];
const daemons: QouchPotatoDaemon[] = [];
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  await Promise.all(servers.splice(0).map((s) => s.close()));
  await Promise.all(daemons.splice(0).map((d) => d.stop()));
});

function makeApi(deps = makeDeps()) {
  const api = new DaemonApiServer(
    { server: { host: "127.0.0.1", port: 0, auth_token: TOKEN } },
    deps as unknown as DaemonApiDeps,
  );
  servers.push(api);
  const post = (url: string, payload: unknown, headers: Record<string, string> = AUTH) =>
    api.app.inject({ method: "POST", url, payload: payload as object, headers });
  const pair = async (role: "device" | "ha") => {
    const { code } = api.pairing.start();
    return (await api.pairing.complete({ code, device_name: role, role })).token;
  };
  return { api, deps, post, pair };
}

/** Minimal v2 client: resolves REQUESTs by id and collects events. */
async function openV2(api: DaemonApiServer, token = TOKEN) {
  const info = await api.start({ host: "127.0.0.1", port: 0 });
  const ws = new WebSocket(`ws://127.0.0.1:${info.port}/ws`, { headers: bearer(token) });
  sockets.push(ws);
  const messages: any[] = [];
  ws.on("message", (d) => messages.push(JSON.parse(d.toString())));
  await new Promise((resolve, reject) => {
    ws.on("open", resolve);
    ws.on("error", reject);
  });
  const find = (pred: (m: any) => boolean) => vi.waitFor(() => messages.find(pred) ?? expect.fail("no message yet"));
  ws.send(JSON.stringify({ type: "HELLO", protocol_version: 2 }));
  const ack = await find((m) => m.type === "HELLO_ACK");
  ws.send(JSON.stringify({ type: "SUBSCRIBE", topics: ["state", "events"] }));
  await find((m) => m.type === "SNAPSHOT");
  let id = 0;
  const request = async (method: string, params?: unknown) => {
    const rid = ++id;
    ws.send(JSON.stringify({ type: "REQUEST", id: rid, method, ...(params !== undefined ? { params } : {}) }));
    return find((m) => m.type === "RESPONSE" && m.id === rid);
  };
  return { ack, messages, find, request };
}

const TRANSPORT = "/api/v1/media/transport";

describe("POST /api/v1/media/transport", () => {
  it("delegates every action to the media bridge", async () => {
    const { deps, post } = makeApi();
    for (const action of ["play", "pause", "toggle", "stop", "next", "previous"]) {
      const res = await post(TRANSPORT, { action });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true, action, via: "media" });
      expect(deps.media.transport).toHaveBeenLastCalledWith(action, undefined);
    }
    expect((await post(TRANSPORT, { action: "seek", position_s: 42.5 })).json()).toMatchObject({ via: "media" });
    expect(deps.media.transport).toHaveBeenLastCalledWith("seek", 42.5);
    expect(deps.input.routeKey).not.toHaveBeenCalled();
    expect(deps.activity.recordActivity).toHaveBeenCalledWith("api");
  });

  it("falls back to the media keys when no player handles the action", async () => {
    const { deps, post } = makeApi();
    deps.media.transport.mockResolvedValue(false);
    for (const [action, key] of [
      ["play", "PLAY_PAUSE"],
      ["pause", "PLAY_PAUSE"],
      ["toggle", "PLAY_PAUSE"],
      ["stop", "STOP"],
      ["next", "NEXT"],
      ["previous", "PREV"],
    ]) {
      expect((await post(TRANSPORT, { action })).json()).toEqual({ ok: true, action, via: "key" });
      expect(deps.input.routeKey).toHaveBeenLastCalledWith(key);
    }
    const seek = await post(TRANSPORT, { action: "seek", position_s: 1 });
    expect(seek.statusCode).toBe(501);
    expect(seek.json().error).toBe("seek_unsupported");
  });

  it("does not press the toggle key if the player already is in the requested state", async () => {
    const { deps, post } = makeApi(makeDeps({ media: undefined }));
    deps.state.updateMedia({ state: "playing" });
    expect((await post(TRANSPORT, { action: "play" })).json().via).toBe("none");
    expect(deps.input.routeKey).not.toHaveBeenCalled();
    expect((await post(TRANSPORT, { action: "pause" })).json().via).toBe("key");
    deps.state.updateMedia({ state: "paused" });
    expect((await post(TRANSPORT, { action: "pause" })).json().via).toBe("none");
    expect(deps.input.routeKey).toHaveBeenCalledTimes(1);
  });

  it("validates the body", async () => {
    const { deps, post } = makeApi();
    for (const body of [
      {},
      { action: "rewind" },
      { action: "seek" },
      { action: "seek", position_s: -1 },
      { action: "play", position_s: 3 },
      { action: "play", foo: 1 },
    ]) {
      const res = await post(TRANSPORT, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json().error).toBe("validation_error");
    }
    expect(deps.media.transport).not.toHaveBeenCalled();
  });

  it("requires a token and is open to master, device and ha", async () => {
    const { post, pair } = makeApi();
    expect((await post(TRANSPORT, { action: "play" }, {})).statusCode).toBe(401);
    for (const token of [TOKEN, await pair("device"), await pair("ha")]) {
      expect((await post(TRANSPORT, { action: "play" }, bearer(token))).statusCode).toBe(200);
    }
  });
});

describe("volume keys via HDMI-CEC", () => {
  it("target 'cec' goes to the TV, the default stays on the appliance", async () => {
    const { deps, post } = makeApi();
    expect((await post("/api/v1/input/key", { key: "VOL_UP", target: "cec" })).statusCode).toBe(200);
    expect(deps.cec.sendVolumeKey).toHaveBeenCalledWith("VOL_UP");
    expect(deps.input.routeKey).not.toHaveBeenCalled();
    await post("/api/v1/input/key", { key: "VOL_UP" });
    expect(deps.input.routeKey).toHaveBeenCalledWith("VOL_UP");
    expect((await post("/api/v1/input/key", { key: "HOME", target: "cec" })).statusCode).toBe(400);
    deps.cec.sendVolumeKey.mockReturnValue(false);
    const res = await post("/api/v1/input/key", { key: "MUTE", target: "cec" });
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toBe("cec_unavailable");
  });
});

describe("POST /api/v1/activity/manual-inhibitor", () => {
  const URL = "/api/v1/activity/manual-inhibitor";

  it("sets the hard inhibitor, mirrors it in the state and is open to every role", async () => {
    const { deps, post, pair } = makeApi();
    expect(deps.state.getState().activity).toBeUndefined();
    const res = await post(URL, { active: true, reason: "Party" }, bearer(await pair("ha")));
    expect(res.json()).toEqual({ ok: true, manual_inhibitor: true });
    expect(deps.activity.setInhibitor).toHaveBeenCalledWith("manual", true, "Party");
    expect(deps.state.getState().activity).toEqual({ manual_inhibitor: true });
    await post(URL, { active: false }, bearer(await pair("device")));
    expect(deps.state.getState().activity).toEqual({ manual_inhibitor: false });
    expect((await post(URL, { active: "yes" })).statusCode).toBe(400);
  });

  it("answers 503 without an activity tracker", async () => {
    const { post } = makeApi(makeDeps({ activity: undefined }));
    expect((await post(URL, { active: true })).json().error).toBe("activity_unavailable");
  });
});

describe("WebSocket v2 REQUEST methods", () => {
  it("cover every control the HA integration needs, with an ha token", async () => {
    const { api, deps, pair } = makeApi();
    const { request } = await openV2(api, await pair("ha"));
    const ok = async (method: string, params?: unknown) => {
      const res = await request(method, params);
      expect(res, method).toMatchObject({ ok: true });
      return res.result;
    };
    expect(await ok("media.transport", { action: "seek", position_s: 5 })).toEqual({ action: "seek", via: "media" });
    await ok("vpn.connect", { country: "Germany" });
    await ok("vpn.disconnect");
    await ok("ambilight.set", { brightness: 40 });
    await ok("apps.launch", { app: "youtube" });
    await ok("input.key", { key: "MUTE", target: "cec" });
    await ok("input.text", { text: "hi", submit: true });
    expect(await ok("activity.set_manual_inhibitor", { active: true })).toEqual({ manual_inhibitor: true });
    expect(await ok("system.power", { action: "tv_on" })).toEqual({ action: "tv_on", ambilight_synced: true });
    await ok("system.power", { action: "suspend" });

    expect(deps.media.transport).toHaveBeenCalledWith("seek", 5);
    expect(deps.cec.sendVolumeKey).toHaveBeenCalledWith("MUTE");
    expect(deps.input.sendText).toHaveBeenCalledWith("hi", true);
    expect(deps.activity.setInhibitor).toHaveBeenCalledWith("manual", true, undefined);
    expect(deps.power.suspend).toHaveBeenCalledTimes(1);
  });

  it("use the REST validators", async () => {
    const { api } = makeApi();
    const { request } = await openV2(api);
    for (const [method, params] of [
      ["media.transport", { action: "seek" }],
      ["media.transport", undefined],
      ["activity.set_manual_inhibitor", {}],
      ["system.power", { action: "explode" }],
      ["input.key", { key: "UP", target: "cec" }],
    ] as const) {
      expect(await request(method, params), method).toMatchObject({ ok: false, error: { code: "validation_error" } });
    }
  });

  it("system.power has the same budget as the REST route; invalid requests cost nothing", async () => {
    const { api, deps } = makeApi(makeDeps({ rateLimit: { power: 2 } }));
    const { request } = await openV2(api);
    await request("system.power", { action: "nope" });
    expect((await request("system.power", { action: "tv_on" })).ok).toBe(true);
    expect((await request("system.power", { action: "tv_on" })).ok).toBe(true);
    expect(await request("system.power", { action: "poweroff" })).toMatchObject({
      ok: false,
      error: { code: "rate_limited" },
    });
    expect(deps.power.poweroff).not.toHaveBeenCalled();
  });
});

describe("capabilities.integrations / capabilities.network", () => {
  it("are reported on REST and in HELLO_ACK for the address the client is connected to", async () => {
    const wolMac = vi.fn((_localAddress?: string) => "02:00:00:00:00:01");
    const { api } = makeApi(makeDeps({ integrations: { mqtt_discovery: true }, wolMac }));
    const res = await api.app.inject({ method: "GET", url: "/api/v1/capabilities", headers: AUTH });
    expect(res.json()).toMatchObject({
      integrations: { mqtt_discovery: true },
      network: { wol_mac: "02:00:00:00:00:01" },
    });
    const { ack } = await openV2(api);
    expect(ack.capabilities).toMatchObject({
      integrations: { mqtt_discovery: true },
      network: { wol_mac: "02:00:00:00:00:01" },
    });
    expect(wolMac).toHaveBeenLastCalledWith("127.0.0.1");
  });
});

describe("resolveWolMac", () => {
  const iface = (address: string, mac: string, patch: Partial<os.NetworkInterfaceInfo> = {}) =>
    ({ address, mac, family: "IPv4", internal: false, netmask: "", cidr: null, ...patch }) as os.NetworkInterfaceInfo;
  const interfaces = () => ({
    lo: [iface("127.0.0.1", "00:00:00:00:00:00", { internal: true })],
    tunnel: [iface("10.5.0.2", "00:00:00:00:00:00")],
    lan: [iface("192.168.1.20", "02:00:00:00:00:0A"), iface("fd00::20", "02:00:00:00:00:0A", { family: "IPv6" })],
    wifi: [iface("192.168.1.21", "02:00:00:00:00:0B")],
  });

  it("prefers the configured MAC in any notation", () => {
    expect(resolveWolMac({ configured: "02-00-00-00-00-FF", networkInterfaces: interfaces })).toBe("02:00:00:00:00:ff");
    expect(normalizeMac("0200.0000.00ff")).toBe("02:00:00:00:00:ff");
    for (const bad of ["", "nope", "02:00", "00:00:00:00:00:00", null]) expect(normalizeMac(bad)).toBeNull();
  });

  it("detects the interface of the connection, else the first private one with a MAC", () => {
    const detect = (localAddress?: string) => resolveWolMac({ localAddress, networkInterfaces: interfaces });
    expect(detect("::ffff:192.168.1.21")).toBe("02:00:00:00:00:0b");
    expect(detect("fd00::20%eth0")).toBe("02:00:00:00:00:0a");
    expect(detect("127.0.0.1")).toBe("02:00:00:00:00:0a");
    expect(detect()).toBe("02:00:00:00:00:0a");
  });

  it("is null instead of failing when nothing is known", () => {
    expect(resolveWolMac({ networkInterfaces: () => ({}) })).toBeNull();
    expect(
      resolveWolMac({
        networkInterfaces: () => {
          throw new Error("EPERM");
        },
      }),
    ).toBeNull();
  });
});

describe("player adapters: seek", () => {
  it("SMTC passes integer ticks and reports what the player answered", async () => {
    const run = vi.fn(async (_script: string) => "true");
    const smtc = new WindowsSmtcAdapter({ platform: "win32", run });
    expect(await smtc.seek(12.5)).toBe(true);
    expect(run.mock.calls[0]?.[0]).toContain("TryChangePlaybackPositionAsync([long]125000000)");
    run.mockResolvedValue("false");
    expect(await smtc.seek(1)).toBe(false);
    expect(await new WindowsSmtcAdapter({ platform: "linux", run }).seek(1)).toBe(false);
  });

  it("Jellyfin posts Seek with ticks to the mirrored session", async () => {
    const fetchFn = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === "POST"
        ? new Response(null, { status: 204 })
        : Response.json([{ Id: "s1", NowPlayingItem: { Name: "Movie" }, PlayState: {} }]),
    );
    const jellyfin = new JellyfinMediaAdapter({ server_url: "http://jf:8096", fetch: fetchFn });
    expect(await jellyfin.seek(3)).toBe(false); // nothing mirrored yet
    await jellyfin.poll();
    expect(await jellyfin.seek(3)).toBe(true);
    expect(fetchFn.mock.calls.at(-1)?.[0]).toBe("http://jf:8096/Sessions/s1/Playing/Seek?seekPositionTicks=30000000");
  });
});

describe("daemon in simulate mode", () => {
  let simulated: SimulatedMediaAdapter;
  beforeEach(() => {
    simulated = new SimulatedMediaAdapter();
  });

  const boot = (patch: (base: ReturnType<typeof loadConfig>) => object = () => ({})) => {
    const base = loadConfig();
    const daemon = createDaemon({
      config: {
        ...base,
        server: { ...base.server, host: "127.0.0.1", port: 0, auth_token: TOKEN },
        cec: { ...base.cec, enabled: false },
        hyperion: { ...base.hyperion, enabled: false },
        mqtt: { ...base.mqtt, enabled: false },
        ...patch(base),
      },
      simulate: true,
      autoLaunch: false,
      staticUi: {},
      env: {},
      logger: { info() {}, warn() {}, error() {} },
      mediaAdapters: [simulated],
    });
    daemons.push(daemon);
    return daemon;
  };
  const transport = async (daemon: QouchPotatoDaemon, action: MediaTransportActionName, position_s?: number) =>
    (
      await daemon.api.app.inject({
        method: "POST",
        url: TRANSPORT,
        headers: AUTH,
        payload: { action, ...(position_s !== undefined ? { position_s } : {}) },
      })
    ).json();

  it("controls the simulated player and publishes the result right away", async () => {
    const daemon = boot();
    const media = () => daemon.state.getState().media;
    simulated.setNowPlaying(MOVIE);
    await daemon.media.pollNow();
    expect(media()).toMatchObject({ state: "playing", source: "none" }); // "simulated" is not a public source

    expect(await transport(daemon, "pause")).toEqual({ ok: true, action: "pause", via: "media" });
    await vi.waitFor(() => expect(media().state).toBe("paused"));
    await transport(daemon, "seek", 60);
    await vi.waitFor(() => expect(media().position_sec).toBe(60));
    await transport(daemon, "seek", 5000);
    await vi.waitFor(() => expect(media().position_sec).toBe(100)); // clamped to the duration
    await transport(daemon, "toggle");
    await vi.waitFor(() => expect(media().state).toBe("playing"));
    await transport(daemon, "next");
    await transport(daemon, "previous");
    await transport(daemon, "stop");
    await vi.waitFor(() => expect(media().state).toBe("idle"));
    await transport(daemon, "play");
    expect(simulated.sentCommands).toEqual(["pause", "play_pause", "next", "prev", "stop", "play"]);
    expect(simulated.seeks).toEqual([60, 5000]);
  });

  it("media.source follows the active backend and returns to 'none'", async () => {
    const daemon = boot();
    for (const source of ["smtc", "jellyfin"]) {
      simulated.setNowPlaying({ ...MOVIE, source });
      await daemon.media.pollNow();
      expect(daemon.state.getState().media.source).toBe(source);
    }
    simulated.clear();
    await daemon.media.pollNow();
    expect(daemon.state.getState().media).toMatchObject({ state: "idle", source: "none" });
  });

  it("the manual inhibitor reaches the activity tracker", async () => {
    const daemon = boot();
    const res = await daemon.api.app.inject({
      method: "POST",
      url: "/api/v1/activity/manual-inhibitor",
      headers: AUTH,
      payload: { active: true },
    });
    expect(res.statusCode).toBe(200);
    expect(daemon.activity.getSnapshot().hard_inhibitors.map((h) => h.kind)).toContain("manual");
  });

  it("reports MQTT discovery and the configured Wake-on-LAN MAC", () => {
    const quiet = boot((base) => ({
      network: { wol_mac: "02-00-00-00-00-0C" },
      mqtt: { ...base.mqtt, enabled: false },
    }));
    expect(quiet.api.capabilities()).toMatchObject({
      integrations: { mqtt_discovery: false },
      network: { wol_mac: "02:00:00:00:00:0c" },
    });
    // Never started: no broker connection is attempted.
    const legacy = boot((base) => ({ mqtt: { ...base.mqtt, enabled: true } }));
    expect(legacy.api.capabilities().integrations).toEqual({ mqtt_discovery: true });
  });

  it("forwards keys of the TV remote as EVENT remote_key to master and ha, not to phones", async () => {
    const daemon = boot();
    const broadcast = vi.spyOn(daemon.api, "broadcastEvent");
    for (const line of ["key pressed: up (1)", "key pressed: F1 (blue) (71)", "key released: up (1)"]) {
      daemon.cec.handleLine(line);
    }
    expect(broadcast.mock.calls.map(([name, payload]) => [name, payload])).toEqual([
      [REMOTE_KEY_EVENT, { key: "UP", source: "cec" }],
      [REMOTE_KEY_EVENT, { key: "BLUE", source: "cec" }],
    ]);
    const filter = broadcast.mock.calls[0]?.[2];
    const client = (role: "master" | "device" | "ha") =>
      ({ protocol: 2, topics: new Set<never>(), role, deviceId: null }) as const;
    expect([filter?.(client("master")), filter?.(client("ha")), filter?.(client("device"))]).toEqual([
      true,
      true,
      false,
    ]);
  });
});
