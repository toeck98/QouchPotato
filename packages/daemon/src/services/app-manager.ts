import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { QouchPotatoConfig } from "../config/index.js";
import { FocusGuard, type WindowController, type WindowHandle } from "../platform/win32-window.js";
import type { AppId } from "../state/types.js";
import type { StateStore } from "../state/state-store.js";

// ---------------------------------------------------------------------------
// Process runner abstraction
// ---------------------------------------------------------------------------

export interface ProcessExit {
  code: number | null;
  signal: string | null;
  /** Set when the process could not be spawned / errored. */
  error?: Error;
}

export interface ManagedProcess {
  readonly pid: number | undefined;
  kill(): void;
  /** Registers an exit listener (also called for spawn errors). Returns unsubscribe. */
  onExit(listener: (exit: ProcessExit) => void): () => void;
}

export interface ProcessRunner {
  spawn(command: string, args: readonly string[]): ManagedProcess;
}

/** Default runner based on `child_process.spawn` (detached stdio, no shell). */
export class ChildProcessRunner implements ProcessRunner {
  spawn(command: string, args: readonly string[]): ManagedProcess {
    const child = spawn(command, [...args], { stdio: "ignore", windowsHide: false, shell: false });
    const listeners = new Set<(exit: ProcessExit) => void>();
    let exited: ProcessExit | null = null;
    const finish = (exit: ProcessExit): void => {
      if (exited) return;
      exited = exit;
      for (const l of [...listeners]) l(exit);
    };
    child.once("error", (error) => finish({ code: null, signal: null, error }));
    child.once("exit", (code, signal) => finish({ code, signal }));
    return {
      pid: child.pid,
      kill: () => {
        child.kill();
      },
      onExit(listener) {
        if (exited) {
          queueMicrotask(() => listener(exited!));
          return () => {};
        }
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
  }
}

/** Window registry the simulated runner can open fake app windows in (e.g. `SimulatedWindowController`). */
export interface SimulatedWindowHost {
  addWindow(init: { pid: number; title?: string; className?: string }): unknown;
  removeWindowsOfPid(pid: number): void;
}

/**
 * Runner for simulate mode / CI: never spawns a real process. Each "process" gets a fake PID and – if a
 * window host is given – a simulated top-level window, so AppManager's focus handling completes instantly.
 */
export class SimulatedProcessRunner implements ProcessRunner {
  readonly spawned: { command: string; args: readonly string[]; pid: number }[] = [];
  private nextPid = 40_000;

  constructor(private readonly windows?: SimulatedWindowHost) {}

  spawn(command: string, args: readonly string[]): ManagedProcess {
    const pid = this.nextPid++;
    this.spawned.push({ command, args, pid });
    this.windows?.addWindow({
      pid,
      title: `QouchPotato (simulated) – ${command}`,
      className: "Chrome_WidgetWin_1",
    });
    const listeners = new Set<(exit: ProcessExit) => void>();
    let exited = false;
    return {
      pid,
      kill: () => {
        if (exited) return;
        exited = true;
        this.windows?.removeWindowsOfPid(pid);
        for (const l of [...listeners]) l({ code: null, signal: "SIGTERM" });
      },
      onExit(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
  }
}

// ---------------------------------------------------------------------------
// Launch command construction
// ---------------------------------------------------------------------------

export interface LaunchCommand {
  command: string;
  args: string[];
}

export interface WindowMatcher {
  className?: string;
  /** Case-insensitive substring (or list of substrings, any match) of the window title. */
  titleIncludes?: string | readonly string[];
}

export interface AppManagerOptions {
  /** Custom launcher command instead of Edge/Chromium kiosk (e.g. a native 10-foot UI). */
  launcherCommand?: LaunchCommand;
  /** URL opened by the launcher kiosk. Default: `config.apps.launcher.url` (e.g. with `?token=` when auth is on). */
  launcherUrl?: string;
  /** Browser used for launcher & YouTube. Default: `config.apps.youtube.executable`. */
  browserExecutable?: string;
  /** Separate Chromium profile for the launcher so it never hands off to the YouTube instance. */
  launcherProfileDir?: string;
  /** Fallback window lookup if the PID has no window (e.g. Chromium process hand-off). */
  windowMatchers?: Partial<Record<AppId, WindowMatcher>>;
  /** Max time to wait for an app window to appear. Default 15000 ms. */
  windowTimeoutMs?: number;
  windowPollMs?: number;
  /** Stop other non-launcher apps when switching. Default false (keep them running). */
  closeOthersOnSwitch?: boolean;
  /** Restart the launcher if it crashes. Default true. */
  restartLauncherOnCrash?: boolean;
  /** Launcher restarts allowed within `launcherRestartWindowMs`. Default 3. */
  maxLauncherRestarts?: number;
  launcherRestartWindowMs?: number;
  /** Start the FocusGuard automatically after the first launch. Default true. */
  autoStartFocusGuard?: boolean;
}

const DEFAULT_MATCHERS: Record<AppId, WindowMatcher> = {
  launcher: { className: "Chrome_WidgetWin_1", titleIncludes: "QouchPotato" },
  youtube: { className: "Chrome_WidgetWin_1", titleIncludes: "YouTube" },
  jellyfin: { titleIncludes: "Jellyfin" },
  steam: { titleIncludes: ["Steam Big Picture", "Steam"] },
  emulationstation: { titleIncludes: ["ES-DE", "EmulationStation"] },
};

function hasFlag(args: readonly string[], name: string): boolean {
  return args.some((a) => a === name || a.startsWith(`${name}=`));
}

/**
 * Replaces every `name=value` / `name value` occurrence in `args` by a single `name=<value>`: the first
 * occurrence keeps its position, later duplicates (and the detached value of the two-argument form) are
 * dropped. Appends the flag when there was none.
 */
function setFlag(args: readonly string[], name: string, value: string): string[] {
  const out: string[] = [];
  let placed = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const bare = arg === name;
    if (!bare && !arg.startsWith(`${name}=`)) {
      out.push(arg);
      continue;
    }
    // `--user-agent <value>`: the value is a separate argument (anything that is not itself a flag).
    if (bare && i + 1 < args.length && !args[i + 1]!.startsWith("--")) i++;
    if (!placed) {
      out.push(`${name}=${value}`);
      placed = true;
    }
  }
  if (!placed) out.push(`${name}=${value}`);
  return out;
}

/**
 * YouTube TV: Edge/Chromium kiosk with Smart-TV user agent and all configured flags. `apps.youtube.user_agent`
 * and `apps.youtube.url` always win over `--user-agent` / `--app` entries already present in `flags`.
 */
export function buildYoutubeCommand(config: QouchPotatoConfig, browser?: string): LaunchCommand {
  const yt = config.apps.youtube;
  let args = [...yt.flags];
  if (!hasFlag(args, "--kiosk")) args.unshift("--kiosk");
  args = setFlag(args, "--user-agent", yt.user_agent);
  // A bare positional copy of the URL is redundant once `--app=<url>` is set (it would open a second tab).
  args = setFlag(args, "--app", yt.url).filter((a) => a !== yt.url);
  return { command: browser ?? yt.executable, args };
}

/** Jellyfin Media Player in TV mode, fullscreen. */
export function buildJellyfinCommand(config: QouchPotatoConfig): LaunchCommand {
  const jf = config.apps.jellyfin;
  const args = [...jf.args];
  for (const required of ["--tv", "--fullscreen"]) if (!args.includes(required)) args.push(required);
  return { command: jf.executable, args };
}

/** Steam in Big Picture / Gamepad UI mode. */
export function buildSteamCommand(config: QouchPotatoConfig): LaunchCommand {
  const st = config.apps.steam;
  const args = [...st.args];
  const hasBigPictureFlag =
    args.includes("-gamepadui") || args.includes("-bigpicture") || args.includes(st.bigpicture_uri);
  if (!hasBigPictureFlag) args.push("-gamepadui");
  return { command: st.executable, args };
}

/** EmulationStation Desktop Edition (ES-DE) or compatible frontend. */
export function buildEmulationStationCommand(config: QouchPotatoConfig): LaunchCommand {
  const es = config.apps.emulationstation;
  return { command: es.executable, args: [...es.args] };
}

/** 10-foot launcher: Chromium kiosk pointed at the daemon-served UI (own profile). */
export function buildLauncherCommand(
  config: QouchPotatoConfig,
  browser?: string,
  profileDir: string = join(tmpdir(), "qouchpotato-launcher-profile"),
  url: string = config.apps.launcher.url,
): LaunchCommand {
  return {
    command: browser ?? config.apps.youtube.executable,
    args: [
      "--kiosk",
      `--app=${url}`,
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--disable-infobars",
      "--disable-session-crashed-bubble",
      "--autoplay-policy=no-user-gesture-required",
    ],
  };
}

// ---------------------------------------------------------------------------
// AppManager
// ---------------------------------------------------------------------------

export interface AppLaunchResult {
  app: AppId;
  /** True if a new process was spawned; false if the running instance was reused. */
  started: boolean;
  /** True if the app window is in the foreground now. */
  focused: boolean;
  pid: number | undefined;
}

export interface AppExitInfo {
  app: AppId;
  code: number | null;
  signal: string | null;
  /** True if the exit was not requested via stop()/dispose(). */
  unexpected: boolean;
  error?: Error;
}

export interface AppManagerEvents {
  started: [info: { app: AppId; pid: number | undefined }];
  focused: [info: { app: AppId; handle: WindowHandle }];
  exited: [info: AppExitInfo];
  /** An app exited unexpectedly. */
  crashed: [info: AppExitInfo];
  /** Active app was reset after a crash. */
  recovered: [info: { crashed: AppId; fallback: AppId }];
  "focus-restored": [info: { from: WindowHandle | null; to: WindowHandle }];
  "launch-error": [info: { app: AppId; error: Error }];
}

export interface AppManagerDeps {
  config: QouchPotatoConfig;
  state: StateStore;
  windows: WindowController;
  runner?: ProcessRunner;
  focusGuard?: FocusGuard;
  options?: AppManagerOptions;
}

interface RunningApp {
  proc: ManagedProcess;
  handle: WindowHandle | null;
  stopping: boolean;
  launching: boolean;
  unsubscribe: () => void;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class AppManager extends EventEmitter<AppManagerEvents> {
  readonly focusGuard: FocusGuard;
  private readonly config: QouchPotatoConfig;
  private readonly state: StateStore;
  private readonly windows: WindowController;
  private readonly runner: ProcessRunner;
  private readonly opts: AppManagerOptions;
  private readonly running = new Map<AppId, RunningApp>();
  private readonly launcherRestarts: number[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  private disposed = false;

  constructor(deps: AppManagerDeps) {
    super();
    this.config = deps.config;
    this.state = deps.state;
    this.windows = deps.windows;
    this.runner = deps.runner ?? new ChildProcessRunner();
    this.opts = deps.options ?? {};
    this.focusGuard =
      deps.focusGuard ?? new FocusGuard(this.windows, {}, { onRestored: (info) => this.emit("focus-restored", info) });
  }

  /** Launches the app, or brings the already running instance to the foreground. */
  launch(app: AppId): Promise<AppLaunchResult> {
    return this.enqueue(() => this.doLaunch(app));
  }

  /** Alias for {@link launch}: switches the TV to the given app. */
  switchTo(app: AppId): Promise<AppLaunchResult> {
    return this.launch(app);
  }

  isRunning(app: AppId): boolean {
    return this.running.has(app);
  }

  getPid(app: AppId): number | undefined {
    return this.running.get(app)?.proc.pid;
  }

  getActiveApp(): AppId {
    return this.state.getState().active_app;
  }

  /**
   * Brings the active app back to the foreground (e.g. after the NordVPN CLI
   * stole focus). Launches the active app (or the launcher) if it is gone.
   */
  restoreFocus(): Promise<boolean> {
    return this.enqueue(async () => {
      const active = this.getActiveApp();
      if (!this.running.has(active)) {
        return (await this.doLaunch(active === "launcher" || this.running.has("launcher") ? active : "launcher"))
          .focused;
      }
      return this.focusApp(active);
    });
  }

  /** Stops an app. The state falls back to the launcher if it was active. */
  stop(app: AppId): Promise<void> {
    return this.enqueue(() => this.doStop(app));
  }

  /** Stops all apps and the focus guard; the manager is unusable afterwards. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.focusGuard.stop();
    this.focusGuard.setTarget(null);
    await this.queue.catch(() => undefined);
    for (const entry of this.running.values()) {
      entry.stopping = true;
      entry.unsubscribe();
      entry.proc.kill();
    }
    this.running.clear();
    this.removeAllListeners();
  }

  /** Alias for {@link dispose}. */
  shutdown(): Promise<void> {
    return this.dispose();
  }

  // ---- internals ----------------------------------------------------------

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    if (this.disposed) return Promise.reject(new Error("AppManager is disposed"));
    const result = this.queue.then(task, task);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private buildCommand(app: AppId): LaunchCommand {
    switch (app) {
      case "youtube":
        return buildYoutubeCommand(this.config, this.opts.browserExecutable);
      case "jellyfin":
        return buildJellyfinCommand(this.config);
      case "steam":
        return buildSteamCommand(this.config);
      case "emulationstation":
        return buildEmulationStationCommand(this.config);
      case "launcher":
        return (
          this.opts.launcherCommand ??
          buildLauncherCommand(
            this.config,
            this.opts.browserExecutable,
            this.opts.launcherProfileDir,
            this.opts.launcherUrl,
          )
        );
    }
  }

  private allowChildFocus(app: AppId): boolean {
    if (app === "steam") return this.config.apps.steam.allow_child_focus;
    if (app === "emulationstation") return this.config.apps.emulationstation.allow_child_focus;
    return false;
  }

  private async doLaunch(app: AppId): Promise<AppLaunchResult> {
    let started = false;
    if (!this.running.has(app)) {
      this.spawnApp(app);
      started = true;
    }
    const entry = this.running.get(app)!;
    entry.launching = true;
    this.state.setActiveApp(app);
    if (this.allowChildFocus(app)) {
      // Gaming frontends spawn games/emulators in separate windows; do not steal focus back from them.
      this.focusGuard.setTarget(null);
    } else {
      this.focusGuard.setTarget(() => this.resolveWindow(app));
      if (this.opts.autoStartFocusGuard !== false) this.focusGuard.start();
    }

    const focused = await this.focusApp(app, entry);
    entry.launching = false;
    if (this.opts.closeOthersOnSwitch) {
      for (const other of [...this.running.keys()]) {
        if (other !== app && other !== "launcher") await this.doStop(other);
      }
    }
    return { app, started, focused, pid: entry.proc.pid };
  }

  private spawnApp(app: AppId): void {
    const { command, args } = this.buildCommand(app);
    let proc: ManagedProcess;
    try {
      proc = this.runner.spawn(command, args);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.emit("launch-error", { app, error });
      throw error;
    }
    const entry: RunningApp = {
      proc,
      handle: null,
      stopping: false,
      launching: true,
      unsubscribe: () => {},
    };
    entry.unsubscribe = proc.onExit((exit) => this.handleExit(app, entry, exit));
    this.running.set(app, entry);
    this.emit("started", { app, pid: proc.pid });
  }

  /** Waits for the app window and brings it to the foreground. */
  private async focusApp(app: AppId, launchingEntry?: RunningApp): Promise<boolean> {
    const timeout = this.opts.windowTimeoutMs ?? 15_000;
    const poll = this.opts.windowPollMs ?? 250;
    const deadline = Date.now() + timeout;
    for (;;) {
      const stillTracked = this.running.has(app);
      // Steam tray hand-off: the spawned stub can exit cleanly (code 0) while Big Picture opens in the existing instance.
      const allowHandOffLookup = app === "steam" && launchingEntry !== undefined && this.getActiveApp() === "steam";
      if (!stillTracked && !allowHandOffLookup) return false;
      const handle = stillTracked ? this.resolveWindow(app) : this.findWindowByMatcher(app);
      if (handle !== null) {
        const ok = this.windows.setForegroundWindow(handle);
        if (ok) this.emit("focused", { app, handle });
        return ok;
      }
      if (Date.now() >= deadline) return false;
      await sleep(poll);
    }
  }

  private findWindowByMatcher(app: AppId): WindowHandle | null {
    const m = { ...DEFAULT_MATCHERS[app], ...this.opts.windowMatchers?.[app] };
    const needles =
      m.titleIncludes === undefined
        ? undefined
        : (Array.isArray(m.titleIncludes) ? m.titleIncludes : [m.titleIncludes]).map((s) => s.toLowerCase());
    return (
      this.windows
        .listWindows()
        .find(
          (w) =>
            (m.className === undefined || w.className === m.className) &&
            (needles === undefined || needles.some((needle) => w.title.toLowerCase().includes(needle))),
        )?.handle ?? null
    );
  }

  /** Finds (and caches) the window of a running app: by PID first, then by matcher. */
  private resolveWindow(app: AppId): WindowHandle | null {
    const entry = this.running.get(app);
    if (!entry) return null;
    if (entry.handle !== null && this.windows.isWindowValid(entry.handle)) return entry.handle;
    entry.handle = null;
    let handle: WindowHandle | null = null;
    const pid = entry.proc.pid;
    if (pid !== undefined) handle = this.windows.findWindowByPid(pid);
    if (handle === null) handle = this.findWindowByMatcher(app);
    entry.handle = handle;
    return handle;
  }

  private async doStop(app: AppId): Promise<void> {
    const entry = this.running.get(app);
    if (!entry) return;
    entry.stopping = true;
    entry.unsubscribe();
    this.running.delete(app);
    entry.proc.kill();
    this.emit("exited", { app, code: null, signal: "SIGTERM", unexpected: false });
    if (this.getActiveApp() === app && app !== "launcher" && !this.disposed) {
      await this.doLaunch("launcher");
    }
  }

  private handleExit(app: AppId, entry: RunningApp, exit: ProcessExit): void {
    if (this.running.get(app) !== entry) return; // already replaced / stopped
    this.running.delete(app);
    entry.unsubscribe();
    // Steam often hands off `-gamepadui` to an already-running tray instance and exits with code 0.
    const isSteamHandOff =
      app === "steam" &&
      !entry.stopping &&
      exit.code === 0 &&
      !exit.error &&
      (entry.launching || this.findWindowByMatcher("steam") !== null);
    const unexpected = !entry.stopping && !isSteamHandOff;
    const info: AppExitInfo = {
      app,
      code: exit.code,
      signal: exit.signal,
      unexpected,
      ...(exit.error ? { error: exit.error } : {}),
    };
    this.emit("exited", info);
    if (!unexpected || this.disposed) return;
    this.emit("crashed", info);
    if (this.getActiveApp() !== app) return;
    void this.enqueue(() => this.recover(app)).catch((err) => {
      this.emit("launch-error", {
        app: "launcher",
        error: err instanceof Error ? err : new Error(String(err)),
      });
    });
  }

  /** The active app died: fall back to the launcher and fix state/focus. */
  private async recover(crashed: AppId): Promise<void> {
    if (this.getActiveApp() !== crashed || this.running.has(crashed)) return;
    if (crashed === "launcher") {
      if (this.opts.restartLauncherOnCrash === false) return;
      const now = Date.now();
      const windowMs = this.opts.launcherRestartWindowMs ?? 60_000;
      while (this.launcherRestarts.length > 0 && now - this.launcherRestarts[0]! > windowMs) {
        this.launcherRestarts.shift();
      }
      if (this.launcherRestarts.length >= (this.opts.maxLauncherRestarts ?? 3)) {
        this.focusGuard.setTarget(null);
        return;
      }
      this.launcherRestarts.push(now);
    }
    await this.doLaunch("launcher");
    this.emit("recovered", { crashed, fallback: "launcher" });
  }
}
