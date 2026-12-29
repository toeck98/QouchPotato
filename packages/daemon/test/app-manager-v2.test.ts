/**
 * PR 12: AppManager v2 – app types, typed launch parameters, beforeLaunch (PREVIEW_RELEASE + audio arbiter),
 * afterExit + return_to, persistent browser profiles and the launcher-only media key flag.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  APP_TYPES,
  AppLaunchError,
  AppManager,
  type AppManagerOptions,
  type AppAfterExitInfo,
  type AppLifecycleHooks,
  browserProfileDir,
  browserProfilesRootFor,
  buildSteamCommand,
  defaultBrowserProfilesRoot,
  LAUNCHER_MEDIA_KEY_FLAG,
  loadConfig,
  type ManagedProcess,
  type ProcessExit,
  type ProcessRunner,
  type QouchPotatoConfig,
  SimulatedWindowController,
  StateStore,
} from "../src/index.js";

const CONFIG_PATH = fileURLToPath(new URL("../../../config/default.yaml", import.meta.url));

class FakeProcess implements ManagedProcess {
  killed = false;
  private listeners = new Set<(e: ProcessExit) => void>();
  constructor(
    readonly pid: number,
    private readonly onKill: (p: FakeProcess) => void,
  ) {}
  kill(): void {
    this.killed = true;
    this.onKill(this);
    this.exit({ code: null, signal: "SIGTERM" });
  }
  onExit(l: (e: ProcessExit) => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  exit(e: ProcessExit): void {
    for (const l of [...this.listeners]) l(e);
  }
}

class FakeRunner implements ProcessRunner {
  readonly spawned: { command: string; args: readonly string[]; proc: FakeProcess; at: number }[] = [];
  nextPid = 100;
  createWindow = true;
  failCommands = new Set<string>();
  constructor(private readonly windows: SimulatedWindowController) {}
  spawn(command: string, args: readonly string[]): ManagedProcess {
    if (this.failCommands.has(command)) throw new Error(`ENOENT ${command}`);
    const pid = this.nextPid++;
    const proc = new FakeProcess(pid, (p) => this.windows.removeWindowsOfPid(p.pid));
    if (this.createWindow) this.windows.addWindow({ pid, title: `app-${pid}` });
    this.spawned.push({ command, args, proc, at: Date.now() });
    return proc;
  }
  last() {
    const s = this.spawned.at(-1);
    if (!s) throw new Error("nothing spawned");
    return s;
  }
  of(command: string) {
    return this.spawned.filter((s) => s.command === command);
  }
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
};

const FAST = { windowTimeoutMs: 50, windowPollMs: 5, autoStartFocusGuard: false } as const;

let config: QouchPotatoConfig;
let state: StateStore;
let windows: SimulatedWindowController;
let runner: FakeRunner;
let profilesRoot: string;
const managers: AppManager[] = [];

function manager(options: AppManagerOptions = {}, hooks?: AppLifecycleHooks): AppManager {
  const m = new AppManager({
    config,
    state,
    windows,
    runner,
    options: { ...FAST, profilesRoot, ...options },
    ...(hooks ? { hooks } : {}),
  });
  managers.push(m);
  return m;
}

beforeEach(() => {
  config = loadConfig({ path: CONFIG_PATH });
  state = new StateStore();
  windows = new SimulatedWindowController();
  runner = new FakeRunner(windows);
  profilesRoot = mkdtempSync(path.join(tmpdir(), "qp-profiles-"));
});
afterEach(async () => {
  await Promise.all(managers.splice(0).map((m) => m.dispose()));
  rmSync(profilesRoot, { recursive: true, force: true });
});

const userDataDir = (args: readonly string[]) => args.find((a) => a.startsWith("--user-data-dir="))?.slice(16);

// ---------------------------------------------------------------------------
// App types
// ---------------------------------------------------------------------------

describe("AppManager v2: app types", () => {
  it("knows the five app types and the built-in defaults", () => {
    expect(APP_TYPES).toEqual(["exe", "uri", "kiosk", "mpv", "background"]);
    const m = manager();
    expect(m.getAppType("launcher")).toBe("kiosk");
    expect(m.getAppType("youtube")).toBe("kiosk");
    expect(m.getAppType("jellyfin")).toBe("mpv");
    expect(m.getAppType("steam")).toBe("exe");
    expect(m.getAppType("emulationstation")).toBe("exe");
  });

  it("exe: configured executable + args + validated extra_args, focused like before", async () => {
    const m = manager({
      apps: { emulationstation: { type: "exe", command: "/opt/es-de/es-de", args: ["--no-splash"] } },
    });
    const res = await m.launch("emulationstation", { extra_args: ["--resolution", "1920", "--gamelist-only"] });
    expect(res).toMatchObject({ app: "emulationstation", started: true, focused: true });
    expect(runner.last()).toMatchObject({
      command: "/opt/es-de/es-de",
      args: ["--no-splash", "--resolution", "1920", "--gamelist-only"],
    });
    expect(state.getState().active_app).toBe("emulationstation");
  });

  it("uri: hands the deep link to the OS opener; the opener's exit is a hand-off, not a crash", async () => {
    const uriCommand = vi.fn((uri: string) => ({ command: "opener", args: [uri] }));
    const afterExit = vi.fn();
    const m = manager({ apps: { steam: { type: "uri", url: "steam://open/bigpicture" } }, uriCommand }, { afterExit });
    runner.createWindow = false;
    const crashed = vi.fn();
    m.on("crashed", crashed);
    const big = windows.addWindow({ pid: 7777, title: "Steam Big Picture Mode" });
    const res = await m.launch("steam", { deep_link: "steam://rungameid/570" });
    expect(uriCommand).toHaveBeenCalledWith("steam://rungameid/570");
    expect(runner.last()).toMatchObject({ command: "opener", args: ["steam://rungameid/570"] });
    expect(res.focused).toBe(true);
    expect(windows.getForegroundWindow()).toBe(big);
    // explorer.exe exits with code 1 even on success.
    runner.last().proc.exit({ code: 1, signal: null });
    await flush();
    expect(crashed).not.toHaveBeenCalled();
    expect(afterExit).not.toHaveBeenCalled();
    expect(state.getState().active_app).toBe("steam");
  });

  it("kiosk: own persistent profile, start URL, normal media keys (e.g. Twitch)", async () => {
    const m = manager({ apps: { youtube: { type: "kiosk", url: "https://www.twitch.tv/", profile: "twitch" } } });
    await m.launch("youtube", { url: "https://www.twitch.tv/directory" });
    const { command, args } = runner.last();
    expect(command).toBe(config.apps.youtube.executable);
    expect(args).toContain("--kiosk");
    expect(args).toContain("--app=https://www.twitch.tv/directory");
    expect(userDataDir(args)).toBe(path.join(profilesRoot, "twitch"));
    expect(args.some((a) => a.includes("HardwareMediaKeyHandling") && a.startsWith("--disable-features"))).toBe(false);
  });

  it("mpv: fullscreen player with a validated media URL as the last argument", async () => {
    const m = manager({ apps: { jellyfin: { type: "mpv", command: "/usr/bin/mpv", args: ["--hwdec=auto"] } } });
    await m.launch("jellyfin", { url: "https://media.local/stream/1.mkv", extra_args: ["--volume=80"] });
    expect(runner.last()).toMatchObject({
      command: "/usr/bin/mpv",
      args: ["--hwdec=auto", "--fullscreen", "--volume=80", "https://media.local/stream/1.mkv"],
    });
  });

  it("mpv (built-in Jellyfin Media Player) keeps --tv --fullscreen and appends the URL", async () => {
    const m = manager();
    await m.launch("jellyfin", { url: "https://jellyfin.local/web/" });
    const { args } = runner.last();
    expect(args).toEqual(expect.arrayContaining(["--tv", "--fullscreen"]));
    expect(args.at(-1)).toBe("https://jellyfin.local/web/");
  });

  it("background: spawned, but never active, never focused, no focus guard target", async () => {
    const m = manager({ apps: { emulationstation: { type: "background", command: "/opt/helper" } } });
    await m.launch("youtube");
    const fg = windows.getForegroundWindow();
    const res = await m.launch("emulationstation");
    expect(res).toMatchObject({ app: "emulationstation", started: true, focused: false });
    expect(m.isRunning("emulationstation")).toBe(true);
    expect(state.getState().active_app).toBe("youtube");
    expect(windows.getForegroundWindow()).toBe(fg);
    // Exiting never touches the active app.
    runner.last().proc.exit({ code: 1, signal: null });
    await flush();
    expect(state.getState().active_app).toBe("youtube");
  });

  it("closes the YouTube kiosk as soon as the launcher takes the screen", async () => {
    const m = manager();
    await m.launch("youtube");
    await m.launch("launcher");
    expect(m.isRunning("youtube")).toBe(false);
    expect(state.getState().active_app).toBe("launcher");
  });

  it("a definition without executable is rejected as unsupported", async () => {
    const m = manager({ apps: { emulationstation: { type: "exe" } } });
    await expect(m.launch("emulationstation")).rejects.toMatchObject({ code: "unsupported" });
    expect(m.isRunning("emulationstation")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Launch parameter validation
// ---------------------------------------------------------------------------

describe("AppManager v2: launch(id, params) validation", () => {
  const invalid: [string, Parameters<AppManager["launch"]>[0], Record<string, unknown>][] = [
    ["javascript: URL", "youtube", { url: "javascript:alert(1)" }],
    ["file: URL", "jellyfin", { url: "file:///C:/Windows/win.ini" }],
    ["credentials in URL", "youtube", { url: "https://user:pw@www.youtube.com/tv" }],
    ["foreign host for a kiosk", "youtube", { url: "https://evil.example/tv" }],
    ["whitespace in URL", "youtube", { url: "https://www.youtube.com/tv --remote-debugging-port=9222" }],
    ["launcher URL", "launcher", { url: "http://127.0.0.1:8080/" }],
    ["URL for an exe app", "steam", { url: "https://store.steampowered.com/" }],
    ["deep link for a non-uri app", "youtube", { deep_link: "steam://rungameid/1" }],
    ["shell metacharacters in extra_args", "jellyfin", { extra_args: ["--fs & calc.exe"] }],
    ["quotes in extra_args", "steam", { extra_args: ['"-applaunch"'] }],
    ["remote debugging flag", "jellyfin", { extra_args: ["--remote-debugging-port=9222"] }],
    ["user-data-dir override", "steam", { extra_args: ["--user-data-dir=/tmp/x"] }],
    ["extra_args for a kiosk", "youtube", { extra_args: ["--incognito"] }],
    ["too many extra_args", "steam", { extra_args: Array.from({ length: 17 }, (_, i) => `-a${i}`) }],
    ["unknown parameter", "steam", { shell: "cmd.exe /c calc" }],
    ["invalid return_to", "steam", { return_to: "explorer" }],
  ];

  it.each(invalid)("rejects %s before anything is spawned", async (_label, app, params) => {
    const m = manager();
    const err = await m.launch(app, params as never).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppLaunchError);
    expect((err as AppLaunchError).code).toBe("invalid_params");
    expect(runner.spawned).toHaveLength(0);
    expect(state.getState().active_app).toBe("launcher");
  });

  it("rejects deep links with a foreign scheme for uri apps", async () => {
    const m = manager({ apps: { steam: { type: "uri", url: "steam://open/bigpicture" } } });
    await expect(m.launch("steam", { deep_link: "ms-settings:privacy" })).rejects.toMatchObject({
      code: "invalid_params",
    });
    await expect(m.launch("steam", { deep_link: 'steam://run/1" & calc' })).rejects.toMatchObject({
      code: "invalid_params",
    });
  });

  it("accepts a same-host YouTube deep URL and passes it as --app (no positional copy, own profile)", async () => {
    const m = manager();
    await m.launch("youtube", { url: "https://www.youtube.com/tv#/watch?v=dQw4w9WgXcQ" });
    const { args } = runner.last();
    expect(args.filter((a) => a.startsWith("--app="))).toEqual([
      "--app=https://www.youtube.com/tv#/watch?v=dQw4w9WgXcQ",
    ]);
    expect(args).not.toContain(config.apps.youtube.url);
    expect(userDataDir(args)).toBe(path.join(profilesRoot, "youtube"));
  });

  it("passes safe extra_args to exe apps as separate argv entries (never through a shell)", async () => {
    const m = manager();
    await m.launch("steam", { extra_args: ["-applaunch", "570"] });
    expect(runner.last().args).toEqual([...buildSteamCommand(config).args, "-applaunch", "570"]);
  });

  it("an app definition can forbid extra_args", async () => {
    const m = manager({ apps: { steam: { type: "exe", command: "steam.exe", allowExtraArgs: false } } });
    await expect(m.launch("steam", { extra_args: ["-x"] })).rejects.toMatchObject({ code: "invalid_params" });
  });

  it("the API maps AppLaunchError invalid_params to HTTP 400", async () => {
    const { mapError } = await import("../src/index.js");
    expect(mapError(new AppLaunchError("invalid_params", "bad"))).toMatchObject({
      status: 400,
      code: "invalid_params",
    });
    expect(mapError(new AppLaunchError("unsupported", "nope"))).toMatchObject({ status: 501, code: "unsupported" });
  });
});

// ---------------------------------------------------------------------------
// beforeLaunch: PREVIEW_RELEASE + audio arbiter
// ---------------------------------------------------------------------------

describe("AppManager v2: beforeLaunch", () => {
  it("sends PREVIEW_RELEASE and launches right after a fast UI_ACK", async () => {
    const order: string[] = [];
    const onPreviewRelease = vi.fn(async (req: { requestId: string; timeoutMs: number }) => {
      order.push(`preview:${req.timeoutMs}`);
      await new Promise((r) => setTimeout(r, 20));
      order.push("ack");
      return true;
    });
    const m = manager({}, { onPreviewRelease });
    const results: unknown[] = [];
    m.on("preview-release", (r) => results.push(r));
    m.on("started", ({ app }) => order.push(`started:${app}`));
    const t0 = Date.now();
    await m.launch("youtube");
    expect(Date.now() - t0).toBeLessThan(250);
    expect(onPreviewRelease).toHaveBeenCalledWith(
      expect.objectContaining({ app: "youtube", appType: "kiosk", timeoutMs: 300, requestId: expect.any(String) }),
    );
    expect(order).toEqual(["preview:300", "ack", "started:youtube"]);
    expect(results).toEqual([
      expect.objectContaining({ app: "youtube", acked: true, requestId: onPreviewRelease.mock.calls[0]![0].requestId }),
    ]);
  });

  it("proceeds after 300 ms when the launcher never acknowledges (never hangs the launch)", async () => {
    const m = manager({}, { onPreviewRelease: () => new Promise(() => {}) });
    const results: { acked: boolean; elapsedMs: number }[] = [];
    m.on("preview-release", (r) => results.push(r));
    const t0 = Date.now();
    const res = await m.launch("jellyfin");
    const elapsed = Date.now() - t0;
    expect(res.started).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(280);
    expect(elapsed).toBeLessThan(2000);
    expect(results[0]).toMatchObject({ acked: false });
  });

  it("no launcher connected (hook resolves false) / failing hook → launch proceeds immediately", async () => {
    const errors: unknown[] = [];
    const notConnected = manager({}, { onPreviewRelease: async () => false });
    const r1: { acked: boolean }[] = [];
    notConnected.on("preview-release", (r) => r1.push(r));
    const t0 = Date.now();
    await notConnected.launch("steam");
    expect(Date.now() - t0).toBeLessThan(200);
    expect(r1[0]?.acked).toBe(false);

    const failing = manager(
      {},
      {
        onPreviewRelease: () => {
          throw new Error("ws down");
        },
      },
    );
    failing.on("hook-error", (e) => errors.push(e));
    await expect(failing.launch("youtube")).resolves.toMatchObject({ started: true });
    expect(errors).toEqual([expect.objectContaining({ app: "youtube", hook: "preview_release" })]);
  });

  it("does not ask for PREVIEW_RELEASE when launching the launcher itself or a background app", async () => {
    const onPreviewRelease = vi.fn(async () => true);
    const m = manager({ apps: { emulationstation: { type: "background", command: "/opt/h" } } }, { onPreviewRelease });
    await m.launch("launcher");
    await m.launch("emulationstation");
    expect(onPreviewRelease).not.toHaveBeenCalled();
    await m.launch("youtube");
    expect(onPreviewRelease).toHaveBeenCalledTimes(1);
  });

  it("calls the audio arbiter before every launch; failures and slow arbiters never block", async () => {
    const calls: string[] = [];
    const m = manager(
      { hookTimeoutMs: 50 },
      {
        audioArbiter: {
          beforeLaunch: async (app, type) => {
            calls.push(`${app}:${type}`);
            if (app === "jellyfin") throw new Error("device busy");
            if (app === "steam") await new Promise(() => {});
          },
        },
      },
    );
    const errors: { hook: string }[] = [];
    m.on("hook-error", (e) => errors.push(e));
    await m.launch("youtube");
    await m.launch("jellyfin");
    await m.launch("steam");
    expect(calls).toEqual(["youtube:kiosk", "jellyfin:mpv", "steam:exe"]);
    expect(errors.map((e) => e.hook)).toEqual(["audio_arbiter", "audio_arbiter"]);
    expect(state.getState().active_app).toBe("steam");
  });
});

// ---------------------------------------------------------------------------
// afterExit + return_to
// ---------------------------------------------------------------------------

describe("AppManager v2: afterExit and return_to", () => {
  it("calls afterExit on an unexpected exit and returns to the launcher by default", async () => {
    const afterExit = vi.fn<(info: AppAfterExitInfo) => void>();
    const audioAfter = vi.fn();
    const m = manager({}, { afterExit, audioArbiter: { beforeLaunch: () => {}, afterExit: audioAfter } });
    await m.launch("launcher");
    await m.launch("youtube");
    runner.last().proc.exit({ code: 3, signal: null });
    await flush();
    expect(afterExit).toHaveBeenCalledWith({
      app: "youtube",
      type: "kiosk",
      code: 3,
      signal: null,
      unexpected: true,
      clean: false,
      returnTo: "launcher",
    });
    expect(audioAfter).toHaveBeenCalledWith("youtube", "kiosk");
    expect(state.getState().active_app).toBe("launcher");
  });

  it("returns to the return_to app after a clean exit (code 0)", async () => {
    const afterExit = vi.fn<(info: AppAfterExitInfo) => void>();
    const recovered = vi.fn();
    const m = manager({}, { afterExit });
    m.on("recovered", recovered);
    await m.launch("jellyfin");
    await m.launch("youtube", { return_to: "jellyfin" });
    const yt = runner.of(config.apps.youtube.executable).at(-1)!.proc;
    windows.removeWindowsOfPid(yt.pid);
    yt.exit({ code: 0, signal: null });
    await flush();
    expect(afterExit).toHaveBeenCalledWith(
      expect.objectContaining({ app: "youtube", clean: true, returnTo: "jellyfin" }),
    );
    expect(recovered).toHaveBeenCalledWith({ crashed: "youtube", fallback: "jellyfin" });
    expect(state.getState().active_app).toBe("jellyfin");
    expect(windows.getForegroundWindow()).toBe(windows.findWindowByPid(m.getPid("jellyfin")!));
  });

  it("stop() honours return_to and reports a requested (non-crash) exit", async () => {
    const afterExit = vi.fn<(info: AppAfterExitInfo) => void>();
    const m = manager({}, { afterExit });
    await m.launch("steam", { return_to: "youtube" });
    await m.stop("steam");
    expect(afterExit).toHaveBeenCalledWith(
      expect.objectContaining({ app: "steam", unexpected: false, returnTo: "youtube" }),
    );
    expect(state.getState().active_app).toBe("youtube");
    expect(m.isRunning("youtube")).toBe(true);
  });

  it("a later launch updates return_to; return_to = the app itself falls back to the launcher", async () => {
    const m = manager();
    await m.launch("steam", { return_to: "youtube" });
    await m.launch("steam", { return_to: "steam" });
    runner.last().proc.exit({ code: 1, signal: null });
    await flush();
    expect(state.getState().active_app).toBe("launcher");
  });

  it("falls back to the launcher if the return_to app cannot be started", async () => {
    const m = manager();
    const launchErrors: { app: string }[] = [];
    m.on("launch-error", (e) => launchErrors.push(e));
    await m.launch("steam", { return_to: "emulationstation" });
    runner.failCommands.add(config.apps.emulationstation.executable);
    runner.last().proc.exit({ code: 1, signal: null });
    await flush();
    expect(launchErrors.map((e) => e.app)).toContain("emulationstation");
    expect(state.getState().active_app).toBe("launcher");
    expect(m.isRunning("launcher")).toBe(true);
  });

  it("an afterExit hook that throws is reported, never thrown", async () => {
    const m = manager(
      {},
      {
        afterExit: () => {
          throw new Error("hook bug");
        },
      },
    );
    const errors: { hook: string }[] = [];
    m.on("hook-error", (e) => errors.push(e));
    await m.launch("youtube");
    runner.last().proc.exit({ code: 1, signal: null });
    await flush();
    expect(errors).toEqual([expect.objectContaining({ hook: "after_exit" })]);
    expect(state.getState().active_app).toBe("launcher");
  });
});

// ---------------------------------------------------------------------------
// Persistent browser profiles + media keys
// ---------------------------------------------------------------------------

describe("AppManager v2: persistent browser profiles", () => {
  it("uses <profilesRoot>/launcher and <profilesRoot>/youtube and creates them", async () => {
    const m = manager();
    await m.launch("launcher");
    const launcherDir = userDataDir(runner.last().args);
    await m.launch("youtube");
    const youtubeDir = userDataDir(runner.last().args);
    expect(launcherDir).toBe(path.join(profilesRoot, "launcher"));
    expect(youtubeDir).toBe(path.join(profilesRoot, "youtube"));
    expect(existsSync(launcherDir!)).toBe(true);
    expect(existsSync(youtubeDir!)).toBe(true);
    expect(m.profileDir("twitch")).toBe(path.join(profilesRoot, "twitch"));
  });

  it("defaults to %LOCALAPPDATA%\\QouchPotato\\browser-profiles – never the old temp profile", async () => {
    const m = new AppManager({ config, state, windows, runner, options: { ...FAST } });
    managers.push(m);
    await m.launch("launcher");
    const dir = userDataDir(runner.last().args)!;
    expect(dir).toBe(browserProfileDir(defaultBrowserProfilesRoot(), "launcher"));
    expect(dir).not.toBe(path.join(tmpdir(), "qouchpotato-launcher-profile"));
    expect(dir).toMatch(/[\\/]browser-profiles[\\/]launcher$/);
    expect(
      defaultBrowserProfilesRoot({ platform: "win32", env: { LOCALAPPDATA: "C:\\Users\\tv\\AppData\\Local" } }),
    ).toBe("C:\\Users\\tv\\AppData\\Local\\QouchPotato\\browser-profiles");
  });

  it("derives the root from the install context (system installs stay per user)", () => {
    expect(browserProfilesRootFor({ mode: "user", dataDir: "/data/qp", platform: "linux" })).toBe(
      "/data/qp/browser-profiles",
    );
    expect(
      browserProfilesRootFor(
        { mode: "system", dataDir: "C:\\ProgramData\\QouchPotato", platform: "win32" },
        { LOCALAPPDATA: "C:\\Users\\tv\\AppData\\Local" },
      ),
    ).toBe("C:\\Users\\tv\\AppData\\Local\\QouchPotato\\browser-profiles");
  });

  it("an explicit launcherProfileDir still wins for the launcher", async () => {
    const custom = path.join(profilesRoot, "custom-launcher");
    const m = manager({ launcherProfileDir: custom });
    await m.launch("launcher");
    expect(userDataDir(runner.last().args)).toBe(custom);
  });

  it("disables HardwareMediaKeyHandling ONLY for the launcher kiosk", async () => {
    const m = manager({
      apps: { emulationstation: { type: "kiosk", url: "https://www.twitch.tv/", profile: "twitch" } },
    });
    await m.launch("launcher");
    const launcherArgs = runner.last().args;
    await m.launch("youtube");
    const youtubeArgs = runner.last().args;
    await m.launch("emulationstation");
    const twitchArgs = runner.last().args;
    expect(launcherArgs).toContain(LAUNCHER_MEDIA_KEY_FLAG);
    expect(LAUNCHER_MEDIA_KEY_FLAG).toBe("--disable-features=HardwareMediaKeyHandling");
    const disablesMediaKeys = (args: readonly string[]) =>
      args.some((a) => a.startsWith("--disable-features=") && a.includes("HardwareMediaKeyHandling"));
    expect(disablesMediaKeys(youtubeArgs)).toBe(false);
    expect(disablesMediaKeys(twitchArgs)).toBe(false);
    // YouTube keeps the configured --enable-features=…HardwareMediaKeyHandling… from default.yaml.
    expect(youtubeArgs.some((a) => a.startsWith("--enable-features=") && a.includes("HardwareMediaKeyHandling"))).toBe(
      true,
    );
  });

  it("a kiosk definition with the launcher profile also gets the media key flag", async () => {
    const m = manager({ apps: { launcher: { type: "kiosk", url: "http://127.0.0.1:8080/", profile: "launcher" } } });
    await m.launch("launcher");
    expect(runner.last().args).toContain(LAUNCHER_MEDIA_KEY_FLAG);
  });
});
