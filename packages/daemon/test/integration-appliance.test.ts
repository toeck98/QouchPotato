import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  SimulatedWindowController,
  VK,
  createDaemon,
  loadConfig,
  type HotkeyMessage,
  type QouchPotatoDaemon,
  type Win32HotkeyApi,
} from "../src/index.js";
import { FakeAppRunner, FakeCecRunner, waitFor } from "./helpers/fakes.js";

/**
 * End-to-end appliance flows through the real bootstrap (`createDaemon`): auto-launch, token-protected
 * REST/WebSocket, Bluetooth hotkeys via the native adapter and the blue key opening the launcher's VPN overlay.
 * Describe blocks start with "Integration" so `--grep Integration` selects them.
 */

const TOKEN = "appliance-token-123";

class FakeHotkeyBackend implements Win32HotkeyApi {
  readonly registered = new Map<number, number>();
  readonly queue: HotkeyMessage[] = [];
  RegisterHotKey(id: number, _m: number, vk: number): boolean {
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
    const id = [...this.registered.entries()].find(([, v]) => v === vk)![0];
    this.queue.push({ id, vk, modifiers: 0x4000 });
  }
}

interface Env {
  d: QouchPotatoDaemon;
  url: string;
  runner: FakeAppRunner;
  windows: SimulatedWindowController;
  hotkeys: FakeHotkeyBackend;
  cecRunner: FakeCecRunner;
  log: {
    info: ReturnType<typeof vi.fn>;
    warn: ReturnType<typeof vi.fn>;
    error: ReturnType<typeof vi.fn>;
  };
}

const daemons: QouchPotatoDaemon[] = [];
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const ws of sockets.splice(0)) {
    ws.on("error", () => {});
    ws.terminate();
  }
  await Promise.all(daemons.splice(0).map((d) => d.stop()));
});

async function boot(opts: { token?: string; cec?: boolean } = {}): Promise<Env> {
  const base = loadConfig();
  const config = {
    ...base,
    server: {
      ...base.server,
      host: "127.0.0.1",
      port: 0,
      auth_token: opts.token ?? "",
      // Flows without a token opt into the insecure mode explicitly (the secure default is tested separately).
      allow_insecure_no_auth: !opts.token,
    },
    cec: { ...base.cec, enabled: opts.cec ?? false },
    hyperion: { ...base.hyperion, enabled: false },
    mqtt: { ...base.mqtt, enabled: false },
    vpn: { ...base.vpn, mode: "nordvpn_cli" as const },
  };
  const windows = new SimulatedWindowController();
  const runner = new FakeAppRunner(windows);
  const hotkeys = new FakeHotkeyBackend();
  const cecRunner = new FakeCecRunner();
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const d = createDaemon({
    config,
    simulate: true,
    logger: log,
    staticUi: {},
    windows,
    appRunner: runner,
    cecRunner,
    hotkeyApi: hotkeys,
    env: {},
    appOptions: { windowTimeoutMs: 50, windowPollMs: 5, autoStartFocusGuard: false },
  });
  daemons.push(d);
  const info = await d.start();
  return { d, url: info.url, runner, windows, hotkeys, cecRunner, log };
}

async function openWs(url: string, query = "") {
  const ws = new WebSocket(`${url.replace(/^http/, "ws")}/ws${query}`);
  sockets.push(ws);
  const messages: any[] = [];
  ws.on("message", (data) => messages.push(JSON.parse(data.toString())));
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    ws.once("error", reject);
  });
  return messages;
}

const post = (url: string, path: string, body: unknown, token?: string) =>
  fetch(`${url}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });

const launcherSpawns = (e: Env) =>
  e.runner.spawned.filter((s) => s.args.some((a) => a.startsWith("--app=http://127.0.0.1:8080/")));

describe("Integration: appliance boot (auto-launch + token auth)", () => {
  it("boots straight into the focused launcher kiosk, authenticated via ?token=", async () => {
    const e = await boot({ token: TOKEN });
    await waitFor(() => e.d.appManager.isRunning("launcher"));
    expect(launcherSpawns(e)).toHaveLength(1);
    expect(launcherSpawns(e)[0]!.args).toContain(`--app=http://127.0.0.1:8080/?token=${TOKEN}`);
    expect(e.windows.getForegroundWindow()).toBe(e.windows.findWindowByPid(e.d.appManager.getPid("launcher")!));
    expect(e.d.state.getState().active_app).toBe("launcher");
    expect(e.log.error).not.toHaveBeenCalled();
  });

  it("locks REST and WebSocket behind the token while /health stays public", async () => {
    const e = await boot({ token: TOKEN });
    expect((await fetch(`${e.url}/health`)).status).toBe(200);
    expect((await post(e.url, "/api/v1/apps/launch", { app: "youtube" })).status).toBe(401);
    await expect(openWs(e.url)).rejects.toThrow(/401/);
    await expect(openWs(e.url, "?token=nope")).rejects.toThrow(/401/);
    expect(e.runner.spawned.filter((s) => s.args.includes(`--app=${e.d.config.apps.youtube.url}`))).toHaveLength(0);

    const messages = await openWs(e.url, `?token=${TOKEN}`);
    expect((await post(e.url, "/api/v1/apps/launch", { app: "youtube" }, TOKEN)).status).toBe(200);
    await waitFor(() => messages.some((m) => m.type === "STATE_UPDATED" && m.payload.active_app === "youtube"));
  });

  it("a second daemon start with auto_launch reuses the running launcher instead of spawning twice", async () => {
    const e = await boot();
    await waitFor(() => e.d.appManager.isRunning("launcher"));
    await e.d.start(); // idempotent
    await new Promise((r) => setTimeout(r, 20));
    expect(launcherSpawns(e)).toHaveLength(1);
  });
});

describe("Integration: Bluetooth remote → native hotkeys → apps", () => {
  it("HOME (VK_BROWSER_HOME) brings the launcher back from YouTube; every client sees the switch", async () => {
    const e = await boot({ token: TOKEN });
    await waitFor(() => e.d.appManager.isRunning("launcher"));
    const messages = await openWs(e.url, `?token=${TOKEN}`);
    await post(e.url, "/api/v1/apps/launch", { app: "youtube" }, TOKEN);
    expect(e.d.state.getState().active_app).toBe("youtube");

    e.hotkeys.press(VK.VK_BROWSER_HOME);
    await waitFor(() => e.d.state.getState().active_app === "launcher");
    expect(e.windows.getForegroundWindow()).toBe(e.windows.findWindowByPid(e.d.appManager.getPid("launcher")!));
    await waitFor(() => messages.filter((m) => m.type === "STATE_UPDATED").at(-1)?.payload.active_app === "launcher");
    expect(launcherSpawns(e)).toHaveLength(1); // focused, not respawned
  });

  it("hotkeys are released when the daemon stops", async () => {
    const e = await boot();
    expect(e.hotkeys.registered.size).toBeGreaterThan(0);
    await e.d.stop();
    expect(e.hotkeys.registered.size).toBe(0);
  });
});

describe("Integration: blue key → launcher VPN overlay", () => {
  it("blue on the mobile remote (REST INPUT_KEY BLUE) switches back to the launcher and pushes toggle_vpn_overlay", async () => {
    const e = await boot({ token: TOKEN });
    const launcherClient = await openWs(e.url, `?token=${TOKEN}`);
    await post(e.url, "/api/v1/apps/launch", { app: "jellyfin" }, TOKEN);
    expect(e.d.state.getState().active_app).toBe("jellyfin");

    // PR 12: launching Jellyfin first asked the (v1) launcher to release its previews (PREVIEW_RELEASE + request_id).
    expect(launcherClient.filter((m) => m.type === "UI_COMMAND")).toEqual([
      { type: "UI_COMMAND", payload: { command: "PREVIEW_RELEASE", request_id: expect.any(String) } },
    ]);
    const isToggle = (m: { type: string; payload?: { command?: string } }) =>
      m.type === "UI_COMMAND" && m.payload?.command === "toggle_vpn_overlay";

    expect((await post(e.url, "/api/v1/input/key", { key: "BLUE" }, TOKEN)).status).toBe(200);
    await waitFor(() => launcherClient.some(isToggle));
    expect(e.d.state.getState().active_app).toBe("launcher");
    expect(launcherClient.filter(isToggle)).toEqual([
      { type: "UI_COMMAND", payload: { command: "toggle_vpn_overlay" } },
    ]);
    // The overlay command arrives after the launcher became active again.
    const idxCmd = launcherClient.findIndex(isToggle);
    const idxLauncher = launcherClient.findLastIndex(
      (m) => m.type === "STATE_UPDATED" && m.payload.active_app === "launcher",
    );
    expect(idxLauncher).toBeLessThan(idxCmd);
  });

  it("blue on the WebSocket (INPUT_KEY) and on LG SIMPLINK (CEC F1 blue) toggle the overlay each time", async () => {
    const e = await boot({ cec: true });
    const client = await openWs(e.url);
    const ws = sockets.at(-1)!;
    ws.send(JSON.stringify({ type: "INPUT_KEY", payload: { key: "BLUE" } }));
    await waitFor(() => client.filter((m) => m.type === "UI_COMMAND").length === 1);

    const cec = e.cecRunner.last;
    cec.stdout("key pressed: F1 (blue) (71)");
    await waitFor(() => client.filter((m) => m.type === "UI_COMMAND").length === 2);
    cec.stdout("key released: F1 (blue) (71)");
    cec.stdout("key pressed: F1 (blue) (71)");
    await waitFor(() => client.filter((m) => m.type === "UI_COMMAND").length === 3);
    expect(e.d.state.getState().active_app).toBe("launcher");
  });

  it("unauthenticated clients never receive UI commands", async () => {
    const e = await boot({ token: TOKEN });
    const authed = await openWs(e.url, `?token=${TOKEN}`);
    await expect(openWs(e.url)).rejects.toThrow(/401/);
    e.d.inputRouter.routeKey("BLUE");
    await waitFor(() => authed.some((m) => m.type === "UI_COMMAND"));
    expect(e.d.api.clientCount).toBe(1);
  });
});
