import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AppManager,
  createDaemon,
  loadConfig,
  type QouchPotatoDaemon,
  SimulatedProcessRunner,
  SimulatedWindowController,
  StateStore,
} from "../src/index.js";
import { DaemonApiServer, type DaemonApiDeps } from "../src/api/server.js";
import { DeviceStore, PairingService } from "../src/security/pairing.js";
import { SteamGameWatcher } from "../src/services/steam-game-watcher.js";

/** „Zum Windows-Desktop“ and „QouchPotato beenden“ (`POST /api/v1/system/app`). */

const CONFIG_PATH = fileURLToPath(new URL("../../../config/default.yaml", import.meta.url));
const TOKEN = "system-app-test-token-0123456789";
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

describe("Windows desktop (AppManager)", () => {
  let state: StateStore;
  let windows: SimulatedWindowController;
  let runner: SimulatedProcessRunner;
  let mgr: AppManager;

  beforeEach(() => {
    state = new StateStore();
    windows = new SimulatedWindowController();
    runner = new SimulatedProcessRunner(windows);
    mgr = new AppManager({
      config: loadConfig({ path: CONFIG_PATH }),
      state,
      windows,
      runner,
      options: { windowTimeoutMs: 50, windowPollMs: 5, autoStartFocusGuard: false, ensureDir: () => {} },
    });
  });
  afterEach(async () => {
    await mgr.dispose();
  });

  it("closes the launcher and keeps it closed", async () => {
    await mgr.launch("launcher");
    await expect(mgr.launch("desktop")).resolves.toMatchObject({ app: "desktop" as const, started: false });
    await flush();

    expect(state.getState().active_app).toBe("desktop");
    expect(mgr.isRunning("launcher")).toBe(false);
    expect(windows.listWindows()).toEqual([]);
    expect(runner.spawned).toHaveLength(1);
    expect(mgr.focusGuard.getTarget()).toBeNull();
    await expect(mgr.restoreFocus()).resolves.toBe(false);
    expect(runner.spawned).toHaveLength(1);
  });

  it("comes back when the launcher is launched", async () => {
    await mgr.launch("launcher");
    await mgr.launch("desktop");
    await expect(mgr.launch("launcher")).resolves.toMatchObject({ started: true, focused: true });
    expect(state.getState().active_app).toBe("launcher");
    expect(mgr.focusGuard.getTarget()).not.toBeNull();
  });

  it("closes YouTube and only minimizes what keeps running", async () => {
    await mgr.launch("youtube");
    await mgr.launch("steam");
    const steam = windows.findWindowByPid(mgr.getPid("steam")!)!;
    await mgr.launch("desktop");

    expect(mgr.isRunning("youtube")).toBe(false);
    expect(mgr.isRunning("steam")).toBe(true);
    expect(windows.isMinimized(steam)).toBe(true);
    expect(state.getState().active_app).toBe("desktop");
  });

  it("stays on the desktop when an app that kept running exits", async () => {
    await mgr.launch("emulationstation");
    await mgr.launch("desktop");
    await mgr.stop("emulationstation");

    expect(state.getState().active_app).toBe("desktop");
    expect(mgr.isRunning("launcher")).toBe(false);
  });

  it("is not left for the launcher when a game started on the desktop ends", async () => {
    let appid = 440;
    const returnToApp = vi.fn(async () => {});
    const watcher = new SteamGameWatcher({
      helper: { getSteamRunningAppId: async () => ({ supported: true, steamInstalled: true, runningAppId: appid }) },
      state,
      focusGuard: mgr.focusGuard,
      activity: { setInhibitor: vi.fn() },
      describeGame: async () => ({ title: "Portal", accountId: null }),
      returnTo: "launcher",
      returnToApp,
      timers: { setTimeout: () => 0, clearTimeout: () => {} },
    });
    await mgr.launch("desktop");

    await watcher.poll();
    expect(state.getState().active_app).toBe("desktop");
    expect(state.getState().gaming).toMatchObject({ running_appid: 440 });
    appid = 0;
    await watcher.poll();
    expect(state.getState().active_app).toBe("desktop");
    expect(returnToApp).not.toHaveBeenCalled();
  });
});

describe("POST /api/v1/system/app", () => {
  let api: DaemonApiServer;
  let launch: ReturnType<typeof vi.fn<DaemonApiDeps["apps"]["launch"]>>;
  let quit: ReturnType<typeof vi.fn<() => void>>;
  let pairing: PairingService;

  function server(extra: Partial<DaemonApiDeps> = {}): void {
    launch = vi.fn<DaemonApiDeps["apps"]["launch"]>(async () => ({
      app: "desktop" as const,
      started: false,
      focused: false,
      pid: undefined,
    }));
    quit = vi.fn<() => void>();
    pairing = new PairingService({ store: new DeviceStore({ file: null }) });
    api = new DaemonApiServer(
      { server: { host: "127.0.0.1", port: 0, auth_token: TOKEN } },
      {
        state: new StateStore(),
        apps: { launch },
        input: { routeKey: vi.fn(), sendText: vi.fn() },
        vpn: { connect: vi.fn(), disconnect: vi.fn() },
        ambilight: { applyState: vi.fn(), handleTvStandby: vi.fn(), handleTvWake: vi.fn() },
        cec: { powerOnTv: vi.fn(), standbyTv: vi.fn() },
        pairing,
        quit,
        ...extra,
      },
    );
  }
  afterEach(async () => {
    await api.stop();
  });

  const send = (action: string, headers: Record<string, string> = bearer(TOKEN), remoteAddress?: string) =>
    api.app.inject({
      method: "POST",
      url: "/api/v1/system/app",
      headers,
      payload: { action },
      ...(remoteAddress ? { remoteAddress } : {}),
    });

  const pair = async (role: "device" | "ha"): Promise<string> => {
    const { code } = pairing.start();
    return (await pairing.complete({ code, device_name: role, role })).token;
  };

  it("lets the phone and Home Assistant choose the desktop", async () => {
    server();
    for (const role of ["device", "ha"] as const) {
      const res = await send("desktop", bearer(await pair(role)), "192.168.1.50");
      expect(res.json()).toEqual({ ok: true, action: "desktop" });
    }
    expect(launch.mock.calls).toEqual([["desktop"], ["desktop"]]);
    expect(quit).not.toHaveBeenCalled();
  });

  it("quits for the launcher on this PC", async () => {
    server();
    expect((await send("quit")).statusCode).toBe(200);
    expect(quit).toHaveBeenCalledOnce();
  });

  it("refuses to quit for anybody else", async () => {
    server();
    const answers = [
      await send("quit", bearer(await pair("device"))),
      await send("quit", bearer(await pair("ha"))),
      await send("quit", bearer(TOKEN), "192.168.1.50"),
      await send("quit", { ...bearer(TOKEN), "x-qp-update-source": "remote" }),
    ];
    expect(answers.map((a) => a.statusCode)).toEqual([403, 403, 403, 403]);
    expect(quit).not.toHaveBeenCalled();
  });

  it.each(["downloading", "verifying", "installing"])("does not quit while an update is %s", async (updating) => {
    server({ updates: { status: () => ({ state: updating }) } as unknown as NonNullable<DaemonApiDeps["updates"]> });
    const res = await send("quit");
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: "update_in_progress" });
    expect(quit).not.toHaveBeenCalled();
  });

  it("answers 503 without a way to quit and rejects unknown actions", async () => {
    server({ quit: undefined as unknown as () => void });
    expect((await send("quit")).statusCode).toBe(503);
    expect((await send("restart")).statusCode).toBe(400);
  });
});

describe("quitting the daemon", () => {
  let daemon: QouchPotatoDaemon | null = null;
  afterEach(async () => {
    await daemon?.stop();
  });

  it("stops everything, closes the running apps and then reports it", async () => {
    const config = loadConfig({ path: CONFIG_PATH });
    const windows = new SimulatedWindowController();
    const onQuit = vi.fn();
    daemon = createDaemon({
      config: {
        ...config,
        server: { ...config.server, host: "127.0.0.1", port: 0, auth_token: TOKEN, tls: { ...config.server.tls } },
        apps: { ...config.apps, launcher: { ...config.apps.launcher, auto_launch: false } },
      },
      simulate: true,
      windows,
      appRunner: new SimulatedProcessRunner(windows),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      onQuit,
    });
    const { url } = await daemon.start();
    await daemon.appManager.launch("launcher");
    await daemon.appManager.launch("steam");

    const res = await fetch(`${url}/api/v1/system/app`, {
      method: "POST",
      headers: { ...bearer(TOKEN), "content-type": "application/json" },
      body: JSON.stringify({ action: "quit" }),
    });
    expect(res.status).toBe(200);

    await vi.waitFor(() => expect(onQuit).toHaveBeenCalledOnce(), { timeout: 5000 });
    expect(windows.listWindows()).toEqual([]);
    await expect(fetch(`${url}/health`)).rejects.toThrow();
  });
});
