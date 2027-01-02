import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import {
  AppManager,
  SimulatedWindowController,
  StateStore,
  buildYoutubeCommand,
  loadConfig,
  type AppId,
  type ManagedProcess,
  type ProcessExit,
  type ProcessRunner,
  type QouchPotatoConfig,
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
  readonly spawned: { command: string; args: readonly string[]; proc: FakeProcess }[] = [];
  nextPid = 100;
  createWindow = true;
  failSpawn = false;
  constructor(private readonly windows: SimulatedWindowController) {}
  spawn(command: string, args: readonly string[]): ManagedProcess {
    if (this.failSpawn) throw new Error("ENOENT");
    const pid = this.nextPid++;
    const proc = new FakeProcess(pid, (p) => this.windows.removeWindowsOfPid(p.pid));
    if (this.createWindow) this.windows.addWindow({ pid, title: `app-${pid}` });
    this.spawned.push({ command, args, proc });
    return proc;
  }
  last(): { command: string; args: readonly string[]; proc: FakeProcess } {
    return this.spawned[this.spawned.length - 1]!;
  }
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

const FAST = { windowTimeoutMs: 50, windowPollMs: 5, autoStartFocusGuard: false } as const;

describe("AppManager", () => {
  let config: QouchPotatoConfig;
  let state: StateStore;
  let windows: SimulatedWindowController;
  let runner: FakeRunner;
  let mgr: AppManager;

  beforeEach(() => {
    config = loadConfig({ path: CONFIG_PATH });
    state = new StateStore();
    windows = new SimulatedWindowController();
    runner = new FakeRunner(windows);
    mgr = new AppManager({ config, state, windows, runner, options: { ...FAST } });
  });
  afterEach(async () => {
    await mgr.dispose();
  });

  it("tells whether an app's window is in front, merely there, or missing", async () => {
    expect(mgr.windowPresence("launcher")).toBe("missing");
    await mgr.launch("launcher");
    expect(mgr.windowPresence("launcher")).toBe("front");
    const other = windows.addWindow({ pid: 9999, title: "Popup" });
    windows.stealFocus(other);
    expect(mgr.windowPresence("launcher")).toBe("visible");
  });

  it("finds a launcher window that belongs to another process than the one it started", async () => {
    runner.createWindow = false;
    const handle = windows.addWindow({ pid: 4321, title: "QouchPotato Launcher", className: "Chrome_WidgetWin_1" });
    windows.stealFocus(handle);
    expect(mgr.windowPresence("launcher")).toBe("front");
  });

  it("launches YouTube TV in kiosk mode with the Smart-TV user agent and all configured flags", async () => {
    const res = await mgr.launch("youtube");
    expect(res).toMatchObject({ app: "youtube", started: true, focused: true });
    const { command, args } = runner.last();
    expect(command).toBe(config.apps.youtube.executable);
    expect(args).toContain("--kiosk");
    expect(args).toContain(`--user-agent=${config.apps.youtube.user_agent}`);
    expect(args).toContain("--app=https://www.youtube.com/tv");
    for (const f of config.apps.youtube.flags) expect(args).toContain(f);
    expect(state.getState().active_app).toBe("youtube");
  });

  it("asks for the YouTube user agent at every start and replaces the --user-agent argument", async () => {
    let userAgent = "Preset A/1.0 (TV; x)";
    const own = new AppManager({
      config,
      state,
      windows,
      runner,
      options: { ...FAST, youtubeUserAgent: () => userAgent },
    });
    for (const next of ["Preset A/1.0 (TV; x)", "Preset B --remote-debugging-port=9222"]) {
      userAgent = next;
      await own.launch("youtube");
      const { args } = runner.last();
      // One argv element, however it looks: there is no shell and nothing is split.
      expect(args.filter((a) => a.startsWith("--user-agent"))).toEqual([`--user-agent=${next}`]);
      expect(args.some((a) => a.startsWith("--remote-debugging"))).toBe(false);
      await own.stop("youtube");
    }
    await own.dispose();
  });

  it("adds missing kiosk/user-agent/app flags for YouTube", () => {
    const cfg = structuredClone(config);
    cfg.apps.youtube.flags = ["--no-first-run"];
    const { args } = buildYoutubeCommand(cfg);
    expect(args).toEqual([
      "--kiosk",
      "--no-first-run",
      `--user-agent=${cfg.apps.youtube.user_agent}`,
      `--app=${cfg.apps.youtube.url}`,
    ]);
  });

  describe("YouTube user_agent / url overrides win over pre-set flags", () => {
    const withYoutube = (patch: Partial<QouchPotatoConfig["apps"]["youtube"]>): QouchPotatoConfig => {
      const cfg = structuredClone(config);
      Object.assign(cfg.apps.youtube, patch);
      return cfg;
    };
    const countFlag = (args: readonly string[], name: string): number =>
      args.filter((a) => a === name || a.startsWith(`${name}=`)).length;

    it("an overridden apps.youtube.user_agent replaces the --user-agent from the default flags", () => {
      // config comes from default.yaml, whose flags already carry the Tizen --user-agent / --app
      expect(config.apps.youtube.flags.some((f) => f.startsWith("--user-agent="))).toBe(true);
      const cfg = withYoutube({ user_agent: "Custom-UA/1.0" });
      const { args } = buildYoutubeCommand(cfg);
      expect(args).toContain("--user-agent=Custom-UA/1.0");
      expect(args.some((a) => a.includes("Tizen"))).toBe(false);
      expect(countFlag(args, "--user-agent")).toBe(1);
      // everything else of the default flags is untouched
      for (const f of config.apps.youtube.flags.filter((f) => !f.startsWith("--user-agent=")))
        expect(args).toContain(f);
    });

    it("an overridden apps.youtube.url replaces the --app from the default flags", () => {
      const cfg = withYoutube({ url: "https://www.youtube.com/tv?env_forceFullAnimation=1" });
      const { args } = buildYoutubeCommand(cfg);
      expect(args).toContain("--app=https://www.youtube.com/tv?env_forceFullAnimation=1");
      expect(args).not.toContain("--app=https://www.youtube.com/tv");
      expect(countFlag(args, "--app")).toBe(1);
    });

    it("keeps the position of the replaced flag and still launches with the override", async () => {
      const cfg = withYoutube({ user_agent: "Custom-UA/1.0", url: "https://example.com/tv" });
      const idx = cfg.apps.youtube.flags.findIndex((f) => f.startsWith("--user-agent="));
      const { args } = buildYoutubeCommand(cfg);
      expect(args[idx]).toBe("--user-agent=Custom-UA/1.0"); // --kiosk is already part of the default flags
      const custom = new AppManager({ config: cfg, state, windows, runner, options: { ...FAST } });
      await custom.launch("youtube");
      expect(runner.last().args).toContain("--user-agent=Custom-UA/1.0");
      expect(runner.last().args).toContain("--app=https://example.com/tv");
      await custom.dispose();
    });

    it("replaces the two-argument forms `--user-agent <value>` and `--app <value>` including their value", () => {
      const cfg = withYoutube({
        user_agent: "New-UA",
        url: "https://new.example/tv",
        flags: ["--kiosk", "--user-agent", "Old UA/1.0 (X11)", "--no-first-run", "--app", "https://old.example/tv"],
      });
      expect(buildYoutubeCommand(cfg).args).toEqual([
        "--kiosk",
        "--user-agent=New-UA",
        "--no-first-run",
        "--app=https://new.example/tv",
      ]);
    });

    it("collapses duplicates and mixed forms into one flag each", () => {
      const cfg = withYoutube({
        user_agent: "UA",
        url: "https://y.example/tv",
        flags: [
          "--user-agent=one",
          "--app=https://a.example",
          "--user-agent",
          "two",
          "--app",
          "https://b.example",
          "--user-agent=three",
          "--kiosk",
        ],
      });
      const { args } = buildYoutubeCommand(cfg);
      expect(args).toEqual(["--user-agent=UA", "--app=https://y.example/tv", "--kiosk"]);
    });

    it("a bare flag at the end or followed by another flag does not swallow an unrelated argument", () => {
      const cfg = withYoutube({
        user_agent: "UA",
        url: "https://y.example/tv",
        flags: ["--kiosk", "--user-agent", "--no-first-run", "--app"],
      });
      expect(buildYoutubeCommand(cfg).args).toEqual([
        "--kiosk",
        "--user-agent=UA",
        "--no-first-run",
        "--app=https://y.example/tv",
      ]);
    });

    it("does not touch similarly named flags and drops a redundant positional copy of the URL", () => {
      const cfg = withYoutube({
        user_agent: "UA",
        url: "https://y.example/tv",
        flags: ["--kiosk", "--user-agent-client-hints", "--application-name=x", "https://y.example/tv"],
      });
      expect(buildYoutubeCommand(cfg).args).toEqual([
        "--kiosk",
        "--user-agent-client-hints",
        "--application-name=x",
        "--user-agent=UA",
        "--app=https://y.example/tv",
      ]);
    });

    it("uses a custom browser executable and leaves the config untouched", () => {
      const cfg = withYoutube({ user_agent: "UA" });
      const before = structuredClone(cfg.apps.youtube);
      expect(buildYoutubeCommand(cfg, "chromium").command).toBe("chromium");
      expect(cfg.apps.youtube).toEqual(before);
    });
  });

  it("launches Jellyfin Media Player with --tv --fullscreen", async () => {
    await mgr.launch("jellyfin");
    const { command, args } = runner.last();
    expect(command).toBe(config.apps.jellyfin.executable);
    expect(args).toEqual(expect.arrayContaining(["--tv", "--fullscreen"]));
    expect(state.getState().active_app).toBe("jellyfin");
  });

  it("launches the 10-foot launcher in a Chromium kiosk with its own profile", async () => {
    await mgr.launch("launcher");
    const { command, args } = runner.last();
    expect(command).toBe(config.apps.youtube.executable);
    expect(args).toContain("--kiosk");
    expect(args).toContain(`--app=${config.apps.launcher.url}`);
    expect(args.some((a) => a.startsWith("--user-data-dir="))).toBe(true);
  });

  it("supports a custom launcher command", async () => {
    const custom = new AppManager({
      config,
      state,
      windows,
      runner,
      options: { ...FAST, launcherCommand: { command: "launcher.exe", args: ["--tv"] } },
    });
    await custom.launch("launcher");
    expect(runner.last()).toMatchObject({ command: "launcher.exe", args: ["--tv"] });
    await custom.dispose();
  });

  it("prevents duplicate spawns and re-focuses the existing window instead", async () => {
    await mgr.launch("youtube");
    const win = windows.findWindowByPid(runner.last().proc.pid)!;
    windows.stealFocus(null);
    const res = await mgr.launch("youtube");
    expect(res).toMatchObject({ started: false, focused: true });
    expect(runner.spawned).toHaveLength(1);
    expect(windows.getForegroundWindow()).toBe(win);
  });

  it("serializes concurrent launches of the same app", async () => {
    const [a, b] = await Promise.all([mgr.launch("jellyfin"), mgr.launch("jellyfin")]);
    expect(runner.spawned).toHaveLength(1);
    expect([a.started, b.started]).toEqual([true, false]);
  });

  it("switches between apps and keeps them running by default, except YouTube", async () => {
    await mgr.launch("launcher");
    await mgr.switchTo("youtube");
    await mgr.switchTo("jellyfin");
    expect(state.getState().active_app).toBe("jellyfin");
    expect(runner.spawned).toHaveLength(3);
    expect((["launcher", "jellyfin"] as AppId[]).every((a) => mgr.isRunning(a))).toBe(true);
    expect(mgr.isRunning("youtube")).toBe(false); // closed on leave, so no video keeps playing behind
    expect(windows.getForegroundWindow()).toBe(windows.findWindowByPid(mgr.getPid("jellyfin")!));
    await mgr.switchTo("launcher");
    expect(windows.getForegroundWindow()).toBe(windows.findWindowByPid(mgr.getPid("launcher")!));
    expect(runner.spawned).toHaveLength(3);
  });

  it("can close other apps on switch", async () => {
    const closing = new AppManager({
      config,
      state,
      windows,
      runner,
      options: { ...FAST, closeOthersOnSwitch: true },
    });
    await closing.launch("launcher");
    await closing.launch("youtube");
    await closing.launch("jellyfin");
    expect(closing.isRunning("youtube")).toBe(false);
    expect(closing.isRunning("launcher")).toBe(true);
    expect(closing.isRunning("jellyfin")).toBe(true);
    await closing.dispose();
  });

  it("closes YouTube when it is left and reuses its profile the next time", async () => {
    await mgr.launch("youtube");
    await mgr.launch("launcher");
    expect(mgr.isRunning("youtube")).toBe(false);
    await mgr.launch("youtube");
    const profiles = runner.spawned
      .flatMap((s) => s.args)
      .filter((arg) => arg.startsWith("--user-data-dir=") && arg.endsWith("youtube"));
    expect(profiles).toHaveLength(2);
    expect(profiles[1]).toBe(profiles[0]);
  });

  it("reports focused=false if no window appears in time, but still tracks the app", async () => {
    runner.createWindow = false;
    const res = await mgr.launch("youtube");
    expect(res).toMatchObject({ started: true, focused: false });
    expect(state.getState().active_app).toBe("youtube");
    expect(mgr.isRunning("youtube")).toBe(true);
  });

  it("falls back to the window matcher when the PID has no window (Chromium hand-off)", async () => {
    runner.createWindow = false;
    const w = windows.addWindow({
      pid: 9999,
      title: "YouTube TV",
      className: "Chrome_WidgetWin_1",
    });
    const res = await mgr.launch("youtube");
    expect(res.focused).toBe(true);
    expect(windows.getForegroundWindow()).toBe(w);
  });

  it("throws and leaves state untouched when spawning fails", async () => {
    runner.failSpawn = true;
    const onErr = vi.fn();
    mgr.on("launch-error", onErr);
    await expect(mgr.launch("youtube")).rejects.toThrow("ENOENT");
    expect(onErr).toHaveBeenCalledTimes(1);
    expect(state.getState().active_app).toBe("launcher");
    expect(mgr.isRunning("youtube")).toBe(false);
  });

  it("recovers from a crash of the active app: cleans up and falls back to the launcher", async () => {
    await mgr.launch("launcher");
    await mgr.launch("youtube");
    const crashed = vi.fn();
    const recovered = vi.fn();
    mgr.on("crashed", crashed);
    mgr.on("recovered", recovered);
    const yt = runner.last().proc;
    windows.removeWindowsOfPid(yt.pid);
    yt.exit({ code: 1, signal: null });
    await flush();
    expect(mgr.isRunning("youtube")).toBe(false);
    expect(crashed).toHaveBeenCalledWith(expect.objectContaining({ app: "youtube", code: 1, unexpected: true }));
    expect(recovered).toHaveBeenCalledWith({ crashed: "youtube", fallback: "launcher" });
    expect(state.getState().active_app).toBe("launcher");
    expect(windows.getForegroundWindow()).toBe(windows.findWindowByPid(mgr.getPid("launcher")!));
    expect(runner.spawned).toHaveLength(2); // launcher kept running → no respawn
  });

  describe("leaving a kiosk with Alt+F4", () => {
    const front = (): number | undefined => windows.getWindowInfo(windows.getForegroundWindow() ?? 0)?.pid;
    const open = async (graceMs = 0) => {
      await mgr.dispose();
      mgr = new AppManager({
        config,
        state,
        windows,
        runner,
        options: { ...FAST, windowGoneGraceMs: graceMs },
      });
      await mgr.launch("launcher");
      const launcher = runner.last().proc;
      await mgr.launch("youtube");
      return { launcher, youtube: runner.last().proc };
    };

    it("brings the launcher to the front as soon as the YouTube process is gone", async () => {
      const { launcher, youtube } = await open();
      windows.removeWindowsOfPid(youtube.pid);
      youtube.exit({ code: 0, signal: null });
      await flush();
      expect(state.getState().active_app).toBe("launcher");
      expect(front()).toBe(launcher.pid);
      expect(runner.spawned).toHaveLength(2);
    });

    it("ends an Edge that stays in the background without its window", async () => {
      const { launcher, youtube } = await open();
      windows.removeWindowsOfPid(youtube.pid);
      mgr.focusGuard.enforceOnce();
      await flush();
      expect(youtube.killed).toBe(true);
      expect(mgr.isRunning("youtube")).toBe(false);
      expect(state.getState().active_app).toBe("launcher");
      expect(front()).toBe(launcher.pid);
    });

    it("is not fooled by another window with YouTube in its title", async () => {
      const { youtube } = await open();
      windows.addWindow({ pid: 999, title: "YouTube Music", className: "Chrome_WidgetWin_1" });
      windows.removeWindowsOfPid(youtube.pid);
      mgr.focusGuard.enforceOnce();
      expect(youtube.killed).toBe(true);
    });

    it("waits a moment: a window that is only being replaced does not end the app", async () => {
      const { youtube } = await open(60_000);
      windows.removeWindowsOfPid(youtube.pid);
      mgr.focusGuard.enforceOnce();
      windows.addWindow({ pid: youtube.pid, title: "YouTube on TV" });
      mgr.focusGuard.enforceOnce();
      expect(youtube.killed).toBe(false);
      expect(state.getState().active_app).toBe("youtube");
    });

    it("never ends a kiosk that has not shown a window yet", async () => {
      runner.createWindow = false;
      await mgr.launch("youtube");
      mgr.focusGuard.enforceOnce();
      expect(runner.last().proc.killed).toBe(false);
    });

    it("starts a launcher anew whose window was closed, too", async () => {
      const { launcher } = await open();
      windows.removeWindowsOfPid(launcher.pid);
      await mgr.launch("launcher");
      expect(launcher.killed).toBe(true);
      expect(mgr.getPid("launcher")).not.toBe(launcher.pid);
      expect(front()).toBe(mgr.getPid("launcher"));
    });
  });

  it("relaunches the launcher if it was not running when the active app crashed", async () => {
    await mgr.launch("jellyfin");
    runner.last().proc.exit({ code: 139, signal: null });
    await flush();
    expect(state.getState().active_app).toBe("launcher");
    expect(mgr.isRunning("launcher")).toBe(true);
    expect(runner.last().args).toContain(`--app=${config.apps.launcher.url}`);
  });

  it("does not touch the active app when a background app crashes", async () => {
    await mgr.launch("youtube");
    await mgr.launch("jellyfin");
    const spawnedBefore = runner.spawned.length;
    runner.spawned[0]!.proc.exit({ code: 1, signal: null });
    await flush();
    expect(state.getState().active_app).toBe("jellyfin");
    expect(mgr.isRunning("youtube")).toBe(false);
    expect(runner.spawned).toHaveLength(spawnedBefore);
  });

  it("restarts a crashed launcher but gives up after too many restarts", async () => {
    const limited = new AppManager({
      config,
      state,
      windows,
      runner,
      options: { ...FAST, maxLauncherRestarts: 2 },
    });
    await limited.launch("launcher");
    for (let i = 0; i < 4; i++) {
      runner.last().proc.exit({ code: 1, signal: null });
      await flush();
    }
    expect(runner.spawned).toHaveLength(3); // initial + 2 restarts
    expect(limited.isRunning("launcher")).toBe(false);
    await limited.dispose();
  });

  it("treats a spawn error as an unexpected exit", async () => {
    await mgr.launch("youtube");
    const crashed = vi.fn();
    mgr.on("crashed", crashed);
    runner.last().proc.exit({ code: null, signal: null, error: new Error("boom") });
    await flush();
    expect(crashed).toHaveBeenCalledWith(expect.objectContaining({ error: expect.any(Error) }));
    expect(state.getState().active_app).toBe("launcher");
  });

  it("stop() is not a crash; stopping the active app falls back to the launcher", async () => {
    await mgr.launch("youtube");
    const crashed = vi.fn();
    mgr.on("crashed", crashed);
    const yt = runner.last().proc;
    await mgr.stop("youtube");
    expect(yt.killed).toBe(true);
    expect(crashed).not.toHaveBeenCalled();
    expect(mgr.isRunning("youtube")).toBe(false);
    expect(state.getState().active_app).toBe("launcher");
    expect(mgr.isRunning("launcher")).toBe(true);
  });

  it("restoreFocus() brings the active app back after another window stole focus", async () => {
    await mgr.launch("jellyfin");
    const win = windows.findWindowByPid(mgr.getPid("jellyfin")!)!;
    windows.stealFocus(windows.addWindow({ pid: 5000, title: "NordVPN" }));
    await expect(mgr.restoreFocus()).resolves.toBe(true);
    expect(windows.getForegroundWindow()).toBe(win);
    expect(runner.spawned).toHaveLength(1);
  });

  it("restoreFocus() launches the active app if it is gone, and reports denied focus", async () => {
    await expect(mgr.restoreFocus()).resolves.toBe(true);
    expect(runner.spawned).toHaveLength(1);
    windows.denyForeground = true;
    await expect(mgr.restoreFocus()).resolves.toBe(false);
  });

  it("insists while Windows refuses the foreground for a newly started app", async () => {
    let refusals = 3;
    const original = windows.setForegroundWindow.bind(windows);
    vi.spyOn(windows, "setForegroundWindow").mockImplementation((h) => (refusals-- > 0 ? false : original(h)));
    await expect(mgr.launch("youtube")).resolves.toMatchObject({ started: true, focused: true });
    expect(windows.getForegroundWindow()).toBe(windows.findWindowByPid(mgr.getPid("youtube")!));
  });

  it("ends a leftover browser of the app's own profile before starting it, so it cannot take over", async () => {
    const killed: number[] = [];
    const own = new AppManager({
      config,
      state,
      windows,
      runner,
      options: {
        ...FAST,
        killProcess: (pid) => {
          killed.push(pid);
          windows.removeWindowsOfPid(pid);
        },
      },
    });
    try {
      windows.addProfileInstance(own.profileDir("youtube"), 4711);
      windows.addProfileInstance("the-users-own-edge-profile", 815);
      await own.launch("youtube");
      expect(killed).toEqual([4711]);
      // A running app is only brought to the front.
      windows.addProfileInstance(own.profileDir("youtube"), own.getPid("youtube")!);
      await own.launch("youtube");
      expect(killed).toEqual([4711]);
    } finally {
      await own.dispose();
    }
  });

  it("FocusGuard integration: pulls focus back to the active app when a popup steals it", async () => {
    const guarded = new AppManager({
      config,
      state,
      windows,
      runner,
      options: { windowTimeoutMs: 50, windowPollMs: 5 },
    });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await guarded.launch("youtube");
      const win = windows.findWindowByPid(guarded.getPid("youtube")!)!;
      expect(guarded.focusGuard.running).toBe(true);
      windows.stealFocus(windows.addWindow({ pid: 7, title: "Windows Update" }));
      vi.advanceTimersByTime(600);
      expect(windows.getForegroundWindow()).toBe(win);
    } finally {
      await guarded.dispose();
      vi.useRealTimers();
    }
    expect(guarded.focusGuard.running).toBe(false);
  });

  it("launches Steam Big Picture (-gamepadui) and pauses FocusGuard so games keep focus", async () => {
    const guarded = new AppManager({
      config,
      state,
      windows,
      runner,
      options: { windowTimeoutMs: 50, windowPollMs: 5 },
    });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await guarded.launch("youtube");
      expect(guarded.focusGuard.running).toBe(true);

      const res = await guarded.launch("steam");
      expect(res.app).toBe("steam");
      expect(res.focused).toBe(true);
      expect(runner.last().command).toBe(config.apps.steam.executable);
      expect(runner.last().args).toContain("-gamepadui");
      expect(state.getState().active_app).toBe("steam");

      // A game window opens and takes focus -> FocusGuard must NOT steal focus back to Steam.
      const gameWin = windows.addWindow({ pid: 9001, title: "Elden Ring" });
      windows.stealFocus(gameWin);
      vi.advanceTimersByTime(600);
      expect(windows.getForegroundWindow()).toBe(gameWin);

      // Switching back to launcher restores FocusGuard protection.
      await guarded.launch("launcher");
      const launcherWin = windows.findWindowByPid(guarded.getPid("launcher")!)!;
      windows.stealFocus(windows.addWindow({ pid: 9002, title: "Popup" }));
      vi.advanceTimersByTime(600);
      expect(windows.getForegroundWindow()).toBe(launcherWin);
    } finally {
      await guarded.dispose();
      vi.useRealTimers();
    }
  });

  it("handles Steam tray hand-off (clean exit code 0 while Big Picture window stays open)", async () => {
    const crashed = vi.fn();
    mgr.on("crashed", crashed);
    windows.addWindow({ pid: 7777, title: "Steam Big Picture Mode" });
    await mgr.launch("steam");
    runner.last().proc.exit({ code: 0, signal: null });
    await flush();
    expect(crashed).not.toHaveBeenCalled();
    expect(state.getState().active_app).toBe("steam");
  });

  it("launches EmulationStation (ES-DE) and allows spawned emulators to keep focus", async () => {
    const guarded = new AppManager({
      config,
      state,
      windows,
      runner,
      options: { windowTimeoutMs: 50, windowPollMs: 5 },
    });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const res = await guarded.launch("emulationstation");
      expect(res.app).toBe("emulationstation");
      expect(res.focused).toBe(true);
      expect(runner.last().command).toBe(config.apps.emulationstation.executable);
      expect(state.getState().active_app).toBe("emulationstation");

      const emuWin = windows.addWindow({ pid: 9100, title: "RetroArch" });
      windows.stealFocus(emuWin);
      vi.advanceTimersByTime(600);
      expect(windows.getForegroundWindow()).toBe(emuWin);
    } finally {
      await guarded.dispose();
      vi.useRealTimers();
    }
  });

  it("launches Moonlight, closes it when leaving, and rejects external extra_args", async () => {
    const mlConfig = structuredClone(config);
    mlConfig.apps.moonlight.host = "gaming-pc";
    mlConfig.apps.moonlight.app = "Playnite";
    mlConfig.apps.moonlight.args = ["--codec", "hevc"];
    const mlMgr = new AppManager({
      config: mlConfig,
      state,
      windows,
      runner,
      options: { windowTimeoutMs: 50, windowPollMs: 5, autoStartFocusGuard: false },
    });
    try {
      await expect(mlMgr.launch("moonlight", { extra_args: ["--host", "evil"] })).rejects.toThrow(/not supported/);

      const res = await mlMgr.launch("moonlight");
      expect(res.app).toBe("moonlight");
      expect(res.focused).toBe(true);
      expect(runner.last().command).toBe(mlConfig.apps.moonlight.executable);
      expect(runner.last().args).toEqual(["stream", "gaming-pc", "Playnite", "--codec", "hevc"]);
      expect(state.getState().active_app).toBe("moonlight");
      expect(mlMgr.isRunning("moonlight")).toBe(true);

      await mlMgr.launch("launcher");
      expect(mlMgr.isRunning("moonlight")).toBe(false);
    } finally {
      await mlMgr.dispose();
    }
  });

  it("dispose() kills all apps, stops the guard and rejects further launches", async () => {
    await mgr.launch("launcher");
    await mgr.launch("youtube");
    const procs = runner.spawned.map((s) => s.proc);
    const crashed = vi.fn();
    mgr.on("crashed", crashed);
    await mgr.dispose();
    expect(procs.every((p) => p.killed)).toBe(true);
    expect(mgr.isRunning("youtube")).toBe(false);
    expect(crashed).not.toHaveBeenCalled();
    await expect(mgr.launch("youtube")).rejects.toThrow(/disposed/);
    await mgr.dispose(); // idempotent
  });

  describe("YouTube behind the launcher (extension present)", () => {
    class FakeBridge {
      connected = true;
      readonly prepared: string[] = [];
      readonly calls: string[] = [];
      /** Answer of the next pause; a promise keeps it open. */
      paused: boolean | Promise<boolean> = true;
      prepare(dir: string): string {
        this.prepared.push(dir);
        return dir;
      }
      revoke(): void {
        this.calls.push("revoke");
      }
      background(): Promise<boolean> {
        this.calls.push("background");
        return Promise.resolve(this.paused);
      }
      bringToForeground(): void {
        this.calls.push("foreground");
      }
    }

    let bridge: FakeBridge;
    let userAgent: string;
    let extensionEnabled: boolean;
    let own: AppManager;
    beforeEach(() => {
      bridge = new FakeBridge();
      userAgent = "TV/1";
      extensionEnabled = true;
      own = new AppManager({
        config,
        state,
        windows,
        runner,
        options: {
          ...FAST,
          youtubeBridge: bridge,
          youtubeUserAgent: () => userAgent,
          youtubeExtensionEnabled: () => extensionEnabled,
          ensureDir: () => {},
        },
      });
    });
    afterEach(async () => {
      await own.dispose();
    });

    const procOf = (app: AppId) => runner.spawned.find((s) => s.proc.pid === own.getPid(app))!.proc;
    const openYoutube = async () => {
      await own.launch("launcher");
      await own.launch("youtube");
      return procOf("youtube");
    };

    it("loads the extension into the YouTube kiosk only", async () => {
      await openYoutube();
      const [launcher, youtube] = runner.spawned;
      const dir = bridge.prepared[0]!;
      expect(dir).toBe(`${own.profileDir("youtube")}-bridge`);
      expect(youtube!.args).toContain(`--load-extension=${dir}`);
      expect(youtube!.args).toContain("--disable-features=DisableLoadExtensionCommandLineSwitch");
      expect(launcher!.args.some((a) => a.startsWith("--load-extension"))).toBe(false);
    });

    it("HOME pauses YouTube and keeps its process; opening it again brings the same one back", async () => {
      const youtube = await openYoutube();
      await own.launch("launcher");
      await flush();
      expect(state.getState().active_app).toBe("launcher");
      expect(youtube.killed).toBe(false);
      expect(own.isRunning("youtube")).toBe(true);
      expect(bridge.calls).toEqual(["background"]);

      const res = await own.launch("youtube");
      expect(res).toMatchObject({ started: false, focused: true, pid: youtube.pid });
      expect(bridge.calls).toEqual(["background", "foreground"]);
      expect(runner.spawned).toHaveLength(2);
    });

    it("closes YouTube if the pause is not confirmed", async () => {
      const youtube = await openYoutube();
      bridge.paused = false;
      await own.launch("launcher");
      await vi.waitFor(() => expect(youtube.killed).toBe(true));
      expect(own.isRunning("youtube")).toBe(false);
      expect(state.getState().active_app).toBe("launcher");
    });

    it("does not close a YouTube the viewer is back on when a late pause fails", async () => {
      const youtube = await openYoutube();
      let fail!: (paused: boolean) => void;
      bridge.paused = new Promise((resolve) => {
        fail = resolve;
      });
      await own.launch("launcher");
      await own.launch("youtube");
      fail(false);
      await flush();
      expect(youtube.killed).toBe(false);
      expect(state.getState().active_app).toBe("youtube");
    });

    it("closes YouTube as before when the extension is not there", async () => {
      const youtube = await openYoutube();
      bridge.connected = false;
      await own.launch("launcher");
      expect(youtube.killed).toBe(true);
      expect(bridge.calls).toEqual(["revoke"]);
    });

    it("another app ends a YouTube that waits in the background", async () => {
      const youtube = await openYoutube();
      await own.launch("launcher");
      await own.launch("jellyfin");
      expect(youtube.killed).toBe(true);
      expect(own.isRunning("youtube")).toBe(false);
      expect(state.getState().active_app).toBe("jellyfin");
    });

    it("switching straight to another app ends it without pausing", async () => {
      const youtube = await openYoutube();
      await own.launch("steam");
      expect(youtube.killed).toBe(true);
      expect(bridge.calls).not.toContain("background");
    });

    it("a claimed player ends it, too", async () => {
      const youtube = await openYoutube();
      await own.launch("launcher");
      await own.claimForeground("jellyfin", { onLeave: () => {} });
      expect(youtube.killed).toBe(true);
    });

    it("exit() stops YouTube only while it is on the screen", async () => {
      const youtube = await openYoutube();
      await own.launch("launcher");
      await own.exit("youtube");
      expect(youtube.killed).toBe(false);

      await own.launch("youtube");
      await own.exit("youtube");
      expect(youtube.killed).toBe(true);
      expect(state.getState().active_app).toBe("launcher");
      expect(bridge.calls.at(-1)).toBe("revoke");
    });

    it("does not load the extension or pause on HOME when disabled", async () => {
      extensionEnabled = false;
      const youtube = await openYoutube();
      expect(bridge.prepared).toHaveLength(0);
      expect(runner.last().args.some((a) => a.startsWith("--load-extension"))).toBe(false);
      await own.launch("launcher");
      expect(youtube.killed).toBe(true);
      expect(bridge.calls).not.toContain("background");
    });

    it("starts anew for another URL, a changed User-Agent, or a changed extension setting", async () => {
      const first = await openYoutube();
      await own.launch("launcher");
      userAgent = "TV/2";
      expect((await own.launch("youtube")).started).toBe(true);
      expect(first.killed).toBe(true);
      expect(runner.last().args).toContain("--user-agent=TV/2");

      const second = runner.last().proc;
      await own.launch("launcher");
      extensionEnabled = false;
      expect((await own.launch("youtube")).started).toBe(true);
      expect(second.killed).toBe(true);
      expect(runner.last().args.some((a) => a.startsWith("--load-extension"))).toBe(false);

      const third = runner.last().proc;
      await own.launch("launcher");
      const res = await own.launch("youtube", { url: "https://www.youtube.com/tv#/watch?v=abc" });
      expect(res.started).toBe(true);
      expect(third.killed).toBe(true);
    });

    it("Twitch is still closed when it leaves the screen", async () => {
      await own.launch("launcher");
      await own.launch("twitch", undefined, { url: "http://localhost:8080/twitch" });
      const twitch = runner.last().proc;
      expect(runner.last().args.some((a) => a.startsWith("--load-extension"))).toBe(false);
      await own.launch("launcher");
      expect(twitch.killed).toBe(true);
    });

    it("a crash of the waiting YouTube leaves the launcher alone", async () => {
      const youtube = await openYoutube();
      await own.launch("launcher");
      windows.removeWindowsOfPid(youtube.pid);
      youtube.exit({ code: 1, signal: null });
      await flush();
      expect(state.getState().active_app).toBe("launcher");
      expect(runner.spawned).toHaveLength(2);
      expect(bridge.calls.at(-1)).toBe("revoke");
    });
  });
});
