import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  ACTION_SWITCH_TO_LAUNCHER,
  ACTION_TOGGLE_VPN_OVERLAY,
  SimulatedProcessRunner,
  SimulatedWindowController,
  VK,
  applyConfigDefaults,
  createDaemon,
  loadConfig,
  withTokenQuery,
  type CreateDaemonOptions,
  type HotkeyMessage,
  type QouchPotatoDaemon,
  type Win32HotkeyApi,
} from "../src/index.js";
import { FakeAppRunner, waitFor } from "./helpers/fakes.js";

/** Bootstrap wiring of auto-launch, API token, native hotkeys and the blue-key VPN overlay. */

const logger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

function testConfig(patch: { auto_launch?: boolean; auth_token?: string; allow_insecure_no_auth?: boolean } = {}) {
  const config = loadConfig();
  return {
    ...config,
    server: {
      ...config.server,
      host: "127.0.0.1",
      port: 0,
      auth_token: patch.auth_token ?? "",
      // Wiring tests opt into the insecure mode explicitly; the secure default is tested with `false`.
      allow_insecure_no_auth: patch.allow_insecure_no_auth ?? true,
    },
    apps: {
      ...config.apps,
      launcher: { ...config.apps.launcher, auto_launch: patch.auto_launch ?? true },
    },
    cec: { ...config.cec, enabled: false },
    hyperion: { ...config.hyperion, enabled: false },
    mqtt: { ...config.mqtt, enabled: false },
    vpn: { ...config.vpn, mode: "nordvpn_cli" as const },
  };
}

class FakeHotkeyApi implements Win32HotkeyApi {
  readonly registered = new Map<number, number>();
  readonly queue: HotkeyMessage[] = [];
  RegisterHotKey(id: number, _modifiers: number, vk: number): boolean {
    if (vk === VK.VK_F12) return false; // reserved for debuggers on real Windows
    this.registered.set(id, vk);
    return true;
  }
  UnregisterHotKey(id: number): boolean {
    return this.registered.delete(id);
  }
  PeekHotkeyMessage(): HotkeyMessage | null {
    return this.queue.shift() ?? null;
  }
  press(vk: number): void {
    const id = [...this.registered.entries()].find(([, v]) => v === vk)?.[0];
    if (id === undefined) throw new Error(`not registered: ${vk}`);
    this.queue.push({ id, vk, modifiers: 0x4000 });
  }
}

const daemons: QouchPotatoDaemon[] = [];
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const ws of sockets.splice(0)) {
    ws.on("error", () => {});
    ws.terminate();
  }
  await Promise.all(daemons.splice(0).map((d) => d.stop()));
  vi.restoreAllMocks();
});

function make(opts: CreateDaemonOptions = {}) {
  const log = logger();
  const windows = new SimulatedWindowController();
  const d = createDaemon({
    config: testConfig(),
    simulate: true,
    logger: log,
    staticUi: {},
    windows,
    env: {},
    appOptions: { windowTimeoutMs: 50, windowPollMs: 5, autoStartFocusGuard: false },
    ...opts,
  });
  daemons.push(d);
  return { d, log, windows };
}

async function openWs(url: string, query = "") {
  const ws = new WebSocket(`${url.replace(/^http/, "ws")}/ws${query}`);
  sockets.push(ws);
  const messages: any[] = [];
  ws.on("message", (data) => messages.push(JSON.parse(data.toString())));
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  return messages;
}

describe("config defaults for the new fields", () => {
  it("default.yaml enables auto-launch and ships secure server defaults (auth on, same-origin CORS)", () => {
    const cfg = loadConfig();
    expect(cfg.apps.launcher.auto_launch).toBe(true);
    expect(cfg.server.auth_token).toBe(""); // → generated token file
    expect(cfg.server.allow_insecure_no_auth).toBe(false);
    expect(cfg.server.cors_origins).toEqual([]);
    expect(cfg.server.allowed_hosts).toEqual([]);
    expect(cfg.server.max_ws_per_ip).toBe(20);
  });

  it("applyConfigDefaults fills omitted fields of hand-built configs", () => {
    const cfg = loadConfig();
    const legacy = {
      ...cfg,
      server: { host: "127.0.0.1", port: 0 },
      apps: { ...cfg.apps, launcher: { url: cfg.apps.launcher.url } },
    };
    const filled = applyConfigDefaults(legacy);
    expect(filled.server).toEqual({
      host: "127.0.0.1",
      port: 0,
      auth_token: "",
      allow_insecure_no_auth: false,
      cors_origins: [],
      allowed_hosts: [],
      max_ws_per_ip: 20,
      tls: { enabled: false, port: 8443, cert_file: "", key_file: "", hostnames: [], reload: "watch" },
      trusted_proxies: [],
    });
    expect(filled.apps.launcher.auto_launch).toBe(true);
    const explicit = applyConfigDefaults({
      ...legacy,
      apps: { ...legacy.apps, launcher: { url: cfg.apps.launcher.url, auto_launch: false } },
    });
    expect(explicit.apps.launcher.auto_launch).toBe(false);
  });

  it("withTokenQuery appends (and URL-encodes) ?token= only for non-empty tokens", () => {
    expect(withTokenQuery("http://127.0.0.1:8080/", "")).toBe("http://127.0.0.1:8080/");
    expect(withTokenQuery("http://127.0.0.1:8080/", "a b&c")).toBe("http://127.0.0.1:8080/?token=a+b%26c");
    expect(withTokenQuery("http://h/?x=1", "t")).toBe("http://h/?x=1&token=t");
  });
});

describe("SimulatedProcessRunner", () => {
  it("never spawns a real process, opens a simulated window per process and closes it on kill", () => {
    const windows = new SimulatedWindowController();
    const runner = new SimulatedProcessRunner(windows);
    const proc = runner.spawn("C:\\msedge.exe", ["--kiosk"]);
    expect(runner.spawned).toEqual([{ command: "C:\\msedge.exe", args: ["--kiosk"], pid: proc.pid }]);
    expect(windows.findWindowByPid(proc.pid!)).not.toBeNull();
    const exits: unknown[] = [];
    proc.onExit((e) => exits.push(e));
    proc.kill();
    proc.kill();
    expect(exits).toEqual([{ code: null, signal: "SIGTERM" }]);
    expect(windows.findWindowByPid(proc.pid!)).toBeNull();
  });

  it("works without a window host and supports unsubscribing", () => {
    const runner = new SimulatedProcessRunner();
    const a = runner.spawn("a", []);
    const b = runner.spawn("b", []);
    expect(b.pid).toBe(a.pid! + 1);
    const listener = vi.fn();
    const off = a.onExit(listener);
    off();
    a.kill();
    expect(listener).not.toHaveBeenCalled();
  });
});

describe("createDaemon: experimental YouTube user agent", () => {
  it("starts YouTube with the chosen preset and reports the configured one", async () => {
    const windows = new SimulatedWindowController();
    const runner = new FakeAppRunner(windows);
    const { d } = make({ windows, appRunner: runner, autoLaunch: false });
    const info = await d.start();
    const configured = d.config.apps.youtube.user_agent;
    const userAgentArg = () => runner.spawned.at(-1)!.args.filter((a) => a.startsWith("--user-agent"));

    const body = await (await fetch(`${info.url}/api/v1/apps/youtube/user-agent`)).json();
    expect(body).toEqual({ ok: true, configured });

    await d.appManager.launch("youtube");
    expect(userAgentArg()).toEqual([`--user-agent=${configured}`]);
    await d.appManager.stop("youtube");

    const patch = await fetch(`${info.url}/api/v1/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ experimental: { youtube_user_agent_preset: "webos" } }),
    });
    expect(patch.status).toBe(200);
    await d.appManager.launch("youtube");
    expect(userAgentArg()).toEqual([expect.stringContaining("Web0S")]);
  });
});

describe("createDaemon: launcher auto-launch", () => {
  it("launches the launcher after the API is up (simulate mode: simulated process + window, no real browser)", async () => {
    const { d, windows } = make();
    const launch = vi.spyOn(d.appManager, "launch");
    let apiUpAtLaunch = false;
    launch.mockImplementation(async function (this: unknown, ...args) {
      apiUpAtLaunch = d.api.address !== null;
      launch.mockRestore();
      return d.appManager.launch(...args);
    });
    await d.start();
    await waitFor(() => d.appManager.isRunning("launcher"));
    expect(apiUpAtLaunch).toBe(true);
    expect(d.state.getState().active_app).toBe("launcher");
    expect(windows.getForegroundWindow()).toBe(windows.findWindowByPid(d.appManager.getPid("launcher")!));
  });

  it("opens the configured launcher URL in kiosk mode", async () => {
    const windows = new SimulatedWindowController();
    const runner = new FakeAppRunner(windows);
    const { d } = make({ windows, appRunner: runner });
    await d.start();
    await waitFor(() => runner.spawned.length === 1);
    expect(runner.spawned[0]!.args).toEqual(expect.arrayContaining(["--kiosk", `--app=${d.config.apps.launcher.url}`]));
  });

  it("is skipped when apps.launcher.auto_launch is false", async () => {
    const { d } = make({ config: testConfig({ auto_launch: false }) });
    const launch = vi.spyOn(d.appManager, "launch");
    await d.start();
    await new Promise((r) => setTimeout(r, 20));
    expect(launch).not.toHaveBeenCalled();
    expect(d.appManager.isRunning("launcher")).toBe(false);
  });

  it("is skipped with the autoLaunch: false option even if the config enables it", async () => {
    const { d } = make({ autoLaunch: false });
    const launch = vi.spyOn(d.appManager, "launch");
    await d.start();
    expect(launch).not.toHaveBeenCalled();
  });

  it("only logs a failing launch; the daemon keeps serving", async () => {
    const { d, log } = make();
    vi.spyOn(d.appManager, "launch").mockRejectedValue(new Error("msedge.exe not found"));
    const info = await d.start();
    await waitFor(() => log.error.mock.calls.length > 0);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining("auto-launch failed: msedge.exe not found"));
    expect((await fetch(`${info.url}/api/v1/state`)).status).toBe(200);
  });

  it("does not block start() while the launcher window is still loading", async () => {
    const { d } = make();
    vi.spyOn(d.appManager, "launch").mockReturnValue(new Promise(() => {})); // never settles
    await expect(d.start()).resolves.toMatchObject({ port: expect.any(Number) });
  });

  it("launches only once even if start() is called repeatedly", async () => {
    const { d } = make();
    const launch = vi
      .spyOn(d.appManager, "launch")
      .mockResolvedValue({ app: "launcher", started: true, focused: true, pid: 1 });
    await d.start();
    await d.start();
    expect(launch).toHaveBeenCalledTimes(1);
  });
});

describe("createDaemon: API token", () => {
  it("protects the API with server.auth_token and hands the token to the kiosk launcher", async () => {
    const windows = new SimulatedWindowController();
    const runner = new FakeAppRunner(windows);
    const { d, log } = make({
      config: testConfig({ auth_token: "cfg-token" }),
      windows,
      appRunner: runner,
    });
    const info = await d.start();
    expect(d.api.authEnabled).toBe(true);
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining("token authentication enabled"));
    expect((await fetch(`${info.url}/api/v1/state`)).status).toBe(401);
    expect((await fetch(`${info.url}/api/v1/state`, { headers: { authorization: "Bearer cfg-token" } })).status).toBe(
      200,
    );
    expect((await fetch(`${info.url}/health`)).status).toBe(200);
    await waitFor(() => runner.spawned.length === 1);
    expect(runner.spawned[0]!.args).toContain("--app=http://127.0.0.1:8080/?token=cfg-token");
  });

  it("QOUCHPOTATO_API_TOKEN overrides the config token", async () => {
    const { d } = make({
      config: testConfig({ auth_token: "cfg-token" }),
      env: { QOUCHPOTATO_API_TOKEN: "env-token" },
      autoLaunch: false,
    });
    const info = await d.start();
    expect((await fetch(`${info.url}/api/v1/state`, { headers: { "x-api-token": "cfg-token" } })).status).toBe(401);
    expect((await fetch(`${info.url}/api/v1/state`, { headers: { "x-api-token": "env-token" } })).status).toBe(200);
  });

  it("QOUCHPOTATO_API_TOKEN alone enables auth", async () => {
    const { d } = make({ env: { QOUCHPOTATO_API_TOKEN: "only-env" }, autoLaunch: false });
    const info = await d.start();
    expect((await fetch(`${info.url}/api/v1/state`)).status).toBe(401);
  });

  it("allow_insecure_no_auth: true is the only way to run without a token (no token file, warning logged)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "qp-insecure-"));
    try {
      const windows = new SimulatedWindowController();
      const runner = new FakeAppRunner(windows);
      const tokenFile = path.join(dir, "secrets", "api-token");
      const { d, log } = make({ windows, appRunner: runner, apiTokenFile: tokenFile });
      const info = await d.start();
      expect(d.api.authEnabled).toBe(false);
      expect(d.apiToken).toEqual({ source: "disabled" });
      expect(existsSync(tokenFile)).toBe(false);
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("AUTHENTICATION DISABLED"));
      expect((await fetch(`${info.url}/api/v1/state`)).status).toBe(200);
      await waitFor(() => runner.spawned.length === 1);
      expect(runner.spawned[0]!.args).toContain("--app=http://127.0.0.1:8080/");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a hand-built config without the new fields gets the secure default (generated token file)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "qp-legacy-"));
    try {
      const cfg = testConfig();
      const tokenFile = path.join(dir, "api-token");
      const { d } = make({
        config: {
          ...cfg,
          server: { host: "127.0.0.1", port: 0 },
          apps: { ...cfg.apps, launcher: { url: cfg.apps.launcher.url } },
        },
        apiTokenFile: tokenFile,
        autoLaunch: false,
      });
      expect(d.config.server.auth_token).toBe("");
      expect(d.config.server.allow_insecure_no_auth).toBe(false);
      expect(d.config.apps.launcher.auto_launch).toBe(true);
      expect(d.apiToken).toEqual({ source: "file", path: tokenFile, created: true });
      const info = await d.start();
      expect((await fetch(`${info.url}/api/v1/state`)).status).toBe(401);
      const token = readFileSync(tokenFile, "utf8").trim();
      expect((await fetch(`${info.url}/api/v1/state`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(
        200,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("createDaemon: native global hotkeys", () => {
  it("has no hotkey adapter in simulate mode / on Linux (clean no-op)", async () => {
    const { d } = make({ autoLaunch: false });
    expect(d.hotkeyAdapter).toBeNull();
    await d.start();
    await d.stop();
  });

  it("hotkeyApi: null disables the adapter explicitly", () => {
    const { d } = make({ hotkeyApi: null });
    expect(d.hotkeyAdapter).toBeNull();
  });

  it("registers the configured VK_* keys on start, forwards presses as actions and unregisters on stop", async () => {
    const api = new FakeHotkeyApi();
    const { d, log } = make({ hotkeyApi: api, autoLaunch: false });
    expect(d.hotkeyAdapter).not.toBeNull();
    expect(d.hotkeyAdapter!.running).toBe(false); // nothing happens before start()
    const launch = vi
      .spyOn(d.appManager, "launch")
      .mockResolvedValue({ app: "launcher", started: false, focused: true, pid: 1 });
    const actions: string[] = [];
    d.inputRouter.on("action", (a) => actions.push(a));

    await d.start();
    expect([...api.registered.values()]).toEqual([VK.VK_BROWSER_HOME, VK.VK_H, VK.VK_HOME, VK.VK_F10]);
    expect(log.info).toHaveBeenCalledWith("[hotkeys] registered VK_BROWSER_HOME, CTRL+SHIFT+VK_H, ALT+VK_HOME, VK_F10");
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("could not register VK_F12"));

    api.press(VK.VK_BROWSER_HOME);
    d.hotkeyAdapter!.poll();
    expect(actions).toEqual([ACTION_SWITCH_TO_LAUNCHER]);
    expect(launch).toHaveBeenCalledWith("launcher");

    await d.stop();
    expect(api.registered.size).toBe(0);
    expect(d.hotkeyAdapter!.running).toBe(false);
  });

  it("polls automatically after start()", async () => {
    const api = new FakeHotkeyApi();
    const { d } = make({ hotkeyApi: api, autoLaunch: false });
    const launch = vi
      .spyOn(d.appManager, "launch")
      .mockResolvedValue({ app: "launcher", started: false, focused: true, pid: 1 });
    await d.start();
    api.press(VK.VK_BROWSER_HOME);
    await waitFor(() => launch.mock.calls.length > 0);
    expect(launch).toHaveBeenCalledWith("launcher");
  });

  it("a backend that cannot be created (koffi missing) only disables the hotkeys", async () => {
    const { d, log } = make({
      hotkeyApi: () => {
        throw new Error('Optional dependency "koffi" could not be loaded');
      },
      autoLaunch: false,
    });
    const info = await d.start();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("native hotkeys disabled"));
    expect((await fetch(`${info.url}/health`)).status).toBe(200);
  });

  it("logs hotkey backend errors as warnings", async () => {
    const api = new FakeHotkeyApi();
    const { d, log } = make({ hotkeyApi: api, autoLaunch: false });
    await d.start();
    vi.spyOn(api, "PeekHotkeyMessage").mockImplementation(() => {
      throw new Error("PeekMessageW failed");
    });
    d.hotkeyAdapter!.poll();
    expect(log.warn).toHaveBeenCalledWith("[hotkeys] PeekMessageW failed");
  });
});

describe("createDaemon: blue key → VPN overlay in the launcher", () => {
  const sources = {
    InputRouter: (d: QouchPotatoDaemon) => d.inputRouter.emit("action", ACTION_TOGGLE_VPN_OVERLAY, "remote_key"),
    CEC: (d: QouchPotatoDaemon) => d.cec.emit("action", ACTION_TOGGLE_VPN_OVERLAY, "CEC_USER_CONTROL_F1_BLUE"),
  };

  for (const [name, emit] of Object.entries(sources)) {
    it(`via ${name}: focuses the launcher, then broadcasts UI_COMMAND toggle_vpn_overlay`, async () => {
      const { d } = make({ autoLaunch: false });
      const order: string[] = [];
      vi.spyOn(d.appManager, "launch").mockImplementation(async (app) => {
        order.push(`launch:${app}`);
        return { app, started: false, focused: true, pid: 1 };
      });
      const broadcast = vi.spyOn(d.api, "broadcastUiCommand").mockImplementation((c) => {
        order.push(`broadcast:${c}`);
        return 1;
      });
      emit(d);
      await waitFor(() => broadcast.mock.calls.length > 0);
      expect(order).toEqual(["launch:launcher", "broadcast:toggle_vpn_overlay"]);
    });
  }

  it("delivers the command to connected launcher clients over the real WebSocket", async () => {
    const { d } = make({ autoLaunch: false });
    const info = await d.start();
    const messages = await openWs(info.url);
    d.inputRouter.routeKey("BLUE");
    await waitFor(() => messages.some((m) => m.type === "UI_COMMAND"));
    expect(messages.filter((m) => m.type === "UI_COMMAND")).toEqual([
      { type: "UI_COMMAND", payload: { command: "toggle_vpn_overlay" } },
    ]);
    expect(d.state.getState().active_app).toBe("launcher");
  });

  it("still broadcasts (and logs) when bringing the launcher forward fails", async () => {
    const { d, log } = make({ autoLaunch: false });
    vi.spyOn(d.appManager, "launch").mockRejectedValue(new Error("no window"));
    const broadcast = vi.spyOn(d.api, "broadcastUiCommand");
    d.inputRouter.routeKey("BLUE");
    await waitFor(() => broadcast.mock.calls.length > 0);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining("no window"));
  });

  it("a failing broadcast is logged, never thrown", async () => {
    const { d, log } = make({ autoLaunch: false });
    vi.spyOn(d.appManager, "launch").mockResolvedValue({
      app: "launcher",
      started: false,
      focused: true,
      pid: 1,
    });
    vi.spyOn(d.api, "broadcastUiCommand").mockImplementation(() => {
      throw new Error("socket exploded");
    });
    expect(() => d.inputRouter.routeKey("BLUE")).not.toThrow();
    await waitFor(() => log.warn.mock.calls.length > 0);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("socket exploded"));
  });

  it("input from elsewhere brings the menu of the launcher back, but only from cinema mode", () => {
    const { d } = make({ autoLaunch: false });
    const broadcast = vi.spyOn(d.api, "broadcastUiCommand");
    const preview = { item_id: "jellyfin:1", muted: true, since: "2026-01-01T00:00:00.000Z" };
    d.state.setPreview({ ...preview, phase: "playing" });
    d.activity.recordActivity("api");
    d.state.setPreview({ ...preview, phase: "cinema" });
    d.activity.recordActivity("ui");
    expect(broadcast).not.toHaveBeenCalled();
    d.activity.recordActivity("api");
    expect(broadcast.mock.calls).toEqual([["UI_REVEAL"]]);
  });

  it("ACTION_SWITCH_TO_LAUNCHER does not toggle the overlay", async () => {
    const { d } = make({ autoLaunch: false });
    vi.spyOn(d.appManager, "launch").mockResolvedValue({
      app: "launcher",
      started: false,
      focused: true,
      pid: 1,
    });
    const broadcast = vi.spyOn(d.api, "broadcastUiCommand");
    d.inputRouter.routeKey("HOME");
    await new Promise((r) => setTimeout(r, 10));
    expect(broadcast).not.toHaveBeenCalled();
  });
});
