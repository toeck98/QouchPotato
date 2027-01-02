import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { launchParamsSchema } from "@qouchpotato/protocol";
import type { QouchPotatoConfig } from "../config/index.js";
import { defaultDataDir } from "../core/install-context.js";
import { FocusGuard, SW, type WindowController, type WindowHandle } from "../platform/win32-window.js";
import type { AppId } from "../state/types.js";
import type { StateStore } from "../state/state-store.js";
import type { YoutubeBridge, YoutubeBridgeFeatures } from "./youtube-bridge.js";

// ---------------------------------------------------------------------------
// App types, launch parameters, browser profiles
// ---------------------------------------------------------------------------

/**
 * How an app is started and tracked:
 * - `exe`: native executable (Steam, ES-DE), focused via PID / window matcher
 * - `uri`: deep link handed to the OS URI handler (e.g. `steam://…`); the opener exits right away, the app
 *   window is found via the window matcher
 * - `kiosk`: Edge/Chromium kiosk with a persistent per-app profile (launcher, YouTube, Twitch)
 * - `mpv`: mpv-based media player (Jellyfin Media Player, mpv) in fullscreen; accepts a media URL
 * - `background`: helper process without a window; never becomes the active app and is never focused
 */
export const APP_TYPES = ["exe", "uri", "kiosk", "mpv", "background"] as const;
export type AppType = (typeof APP_TYPES)[number];

/** Persistent Chromium profiles (`<profilesRoot>/<name>`), one per kiosk app so they never hand off to each other. */
export const BROWSER_PROFILES = ["launcher", "youtube", "twitch"] as const;
export type BrowserProfile = (typeof BROWSER_PROFILES)[number];

/** Media keys go to the OS (SMTC / the daemon) instead of being swallowed by the launcher's kiosk Chromium. */
export const LAUNCHER_MEDIA_KEY_FLAG = "--disable-features=HardwareMediaKeyHandling";

/**
 * Default root of the persistent browser profiles: `%LOCALAPPDATA%\QouchPotato\browser-profiles` on Windows
 * (`$XDG_CONFIG_HOME/qouchpotato/browser-profiles` elsewhere). Per-user on purpose, also for system installs:
 * the kiosk browser runs in the interactive user's session.
 */
export function defaultBrowserProfilesRoot(
  options: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; homedir?: string } = {},
): string {
  const platform = options.platform ?? process.platform;
  const p = platform === "win32" ? path.win32 : path.posix;
  return p.join(defaultDataDir("user", { ...options, platform }), "browser-profiles");
}

/**
 * Profile root for an install: `<dataDir>/browser-profiles` for `user` / `dev` installs (so `--data-dir` and test
 * data dirs keep everything together), the per-user default for `system` installs (whose data dir is the shared
 * `%ProgramData%\QouchPotato`).
 */
export function browserProfilesRootFor(
  ctx: { mode: "system" | "user" | "dev"; dataDir: string; platform: NodeJS.Platform },
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (ctx.mode === "system") return defaultBrowserProfilesRoot({ platform: ctx.platform, env });
  return (ctx.platform === "win32" ? path.win32 : path.posix).join(ctx.dataDir, "browser-profiles");
}

/** Directory of one persistent browser profile. */
export function browserProfileDir(root: string, profile: BrowserProfile): string {
  const p = root.includes("\\") || /^[A-Za-z]:/.test(root) ? path.win32 : path.posix;
  return p.join(root, profile);
}

/** Optional per-launch parameters (validated strictly; never passed through a shell). */
export interface AppLaunchParams {
  /** `kiosk` (not the launcher) / `mpv`: http(s) URL to open instead of the default one. */
  url?: string;
  /** `uri`: deep link with one of the app's allowed schemes (e.g. `steam://rungameid/570`). */
  deep_link?: string;
  /** `exe` / `mpv` / `background`: extra command-line arguments (charset-restricted, dangerous flags rejected). */
  extra_args?: string[];
  /** App to return to when this app exits (default: `launcher`). */
  return_to?: AppId;
}

/** Plain argv tokens only: no whitespace, quotes or shell metacharacters (defence in depth – there is no shell). */
const SAFE_ARG = /^[A-Za-z0-9_\-+.,:=/@]+$/;
/** Flags that could take over the browser/player (remote debugging, extensions, sandbox, profile, launcher URL). */
const FORBIDDEN_ARG_PREFIXES = [
  "--user-data-dir",
  "--profile-directory",
  "--remote-debugging",
  "--remote-allow-origins",
  "--load-extension",
  "--disable-extensions-except",
  "--disable-web-security",
  "--no-sandbox",
  "--disable-features",
  "--enable-features",
  "--app",
  "--kiosk",
  "--user-agent",
  "--gpu-launcher",
  "--renderer-cmd-prefix",
  "--utility-cmd-prefix",
  "--browser-subprocess-path",
  "--js-flags",
  "--script",
  "--scripts",
  "--input-ipc-server",
  "--include",
  "--config-dir",
  "--log-file",
  "--dump-stats",
];
/** Whitespace, control characters (`\p{Cc}`), quotes and characters that never belong into a launch URL. */
const UNSAFE_URL_CHARS = /[\s\p{Cc}"'`<>\\^{|}]/u;

export const appLaunchParamsSchema = launchParamsSchema;

export type AppLaunchErrorCode = "invalid_params" | "unsupported";

/** Rejected launch request (bad parameters); nothing was spawned. */
export class AppLaunchError extends Error {
  constructor(
    readonly code: AppLaunchErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "AppLaunchError";
  }
}

/**
 * Overrides the built-in definition of an app (e.g. Steam via `steam://open/bigpicture` as a `uri` app, or an
 * `mpv` player instead of Jellyfin Media Player). Built-in apps without an override keep their PR 05 commands.
 */
export interface AppDefinition {
  type: AppType;
  /** `exe` / `mpv` / `background`: executable. `kiosk`: browser (default: the configured Edge/Chromium). */
  command?: string;
  args?: readonly string[];
  /** `kiosk`: start URL. `uri`: default deep link. */
  url?: string;
  /** `kiosk`: persistent profile (default `launcher` for the launcher, else `youtube`). */
  profile?: BrowserProfile;
  /** `kiosk`: hosts `params.url` may point to (default: the host of `url`). */
  allowedUrlHosts?: readonly string[];
  /** `uri`: schemes `params.deep_link` may use (default: the scheme of `url`). */
  allowedSchemes?: readonly string[];
  /** `exe` / `mpv` / `background`: accept `params.extra_args` (default true). */
  allowExtraArgs?: boolean;
  /** Default return target when the app exits (default `launcher`). */
  returnTo?: AppId;
}

const BUILTIN_TYPES: Readonly<Record<AppId, AppType>> = Object.freeze({
  launcher: "kiosk",
  youtube: "kiosk",
  jellyfin: "mpv",
  twitch: "kiosk",
  steam: "exe",
  emulationstation: "exe",
  moonlight: "exe",
  // A state set by the Steam game watcher, never a process of its own.
  steam_game: "exe",
  // Windows itself: "launching" it closes the launcher.
  desktop: "exe",
});

/**
 * Closed as soon as something else is on the screen: a live stream has nothing to come back to, and YouTube would
 * keep playing behind it. Their browser profiles (sign-in) stay on disk. The one exception: going to the launcher
 * keeps YouTube open and paused, if its extension is there to pause it (see `backgroundYoutube`).
 */
const CLOSED_ON_LEAVE: ReadonlySet<AppId> = new Set(["twitch", "youtube", "moonlight"]);

/** Opens a URI with the OS handler, without a shell (`explorer.exe <uri>` / `open` / `xdg-open`). */
export function defaultUriCommand(uri: string, platform: NodeJS.Platform = process.platform): LaunchCommand {
  if (platform === "win32") return { command: "explorer.exe", args: [uri] };
  if (platform === "darwin") return { command: "open", args: [uri] };
  return { command: "xdg-open", args: [uri] };
}

// ---------------------------------------------------------------------------
// Lifecycle hooks
// ---------------------------------------------------------------------------

export interface PreviewReleaseRequest {
  app: AppId;
  appType: AppType;
  /** Correlation id for the launcher's `UI_ACK`. */
  requestId: string;
  /** How long the AppManager waits at most (default 300 ms). */
  timeoutMs: number;
}

/**
 * Asks the launcher to release its previews (`PREVIEW_RELEASE`) and resolves once it acknowledged. Resolving
 * `false` means "not acknowledged" (no launcher connected, timeout); anything else counts as acknowledged.
 */
export type PreviewReleaseHook = (request: PreviewReleaseRequest) => Promise<boolean | unknown> | boolean | unknown;

/** Integration point for the M4 `AudioArbiter` (default audio endpoint / exclusive mode per app). */
export interface AudioArbiterHook {
  beforeLaunch(appId: AppId, appType: AppType): Promise<void> | void;
  afterExit?(appId: AppId, appType: AppType): Promise<void> | void;
}

export interface AppAfterExitInfo {
  app: AppId;
  type: AppType;
  code: number | null;
  signal: string | null;
  /** True if the exit was not requested via stop()/dispose(). */
  unexpected: boolean;
  /** Exit code 0 without signal/error. */
  clean: boolean;
  /** Where the AppManager returns to if this was the active app. */
  returnTo: AppId;
}

export interface AppLifecycleHooks {
  onPreviewRelease?: PreviewReleaseHook;
  audioArbiter?: AudioArbiterHook;
  /** Called after a tracked process exited (cleanly, crashed, or stopped). Errors are reported, never thrown. */
  afterExit?: (info: AppAfterExitInfo) => Promise<void> | void;
}

/** A player process the daemon runs itself (built-in mpv) that takes the screen as `app`. */
export interface ForegroundClaim {
  /** `false` once it was released or something else took the screen. */
  readonly active: boolean;
  /** Keeps the window of `pid` in front (FocusGuard). */
  focus(pid: number | undefined): void;
  /** Returns to the launcher – unless something else took the screen meanwhile. */
  release(): Promise<void>;
}

/** Arguments the daemon itself builds (never taken from a request): paths may contain spaces and backslashes. */
export interface TrustedLaunchOptions {
  trustedArgs?: readonly string[];
  /** Start URL of a kiosk app. */
  url?: string;
}

export interface ForegroundClaimOptions {
  /** The user switched to another app (or relaunched `app`): the owner stops or pauses. */
  onLeave: () => Promise<void> | void;
}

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
  /** User-Agent of YouTube TV, asked at every start. Default: `config.apps.youtube.user_agent`. */
  youtubeUserAgent?: () => string;
  /** Whether the YouTube kiosk Edge extension is loaded, asked at every start. Default: `true` when a bridge is given. */
  youtubeExtensionEnabled?: () => boolean;
  /** Individual features of the YouTube kiosk Edge extension, asked at every start. Default: all enabled. */
  youtubeExtensionFeatures?: () => Partial<YoutubeBridgeFeatures>;
  /** Extension of the YouTube kiosk. Without it YouTube is closed when it leaves the screen. */
  youtubeBridge?: Pick<YoutubeBridge, "prepare" | "revoke" | "connected" | "background" | "bringToForeground">;
  /** Separate Chromium profile for the launcher so it never hands off to the YouTube instance. */
  launcherProfileDir?: string;
  /**
   * Root of the persistent browser profiles (`<root>/{launcher,youtube,twitch}`). Default:
   * {@link defaultBrowserProfilesRoot} (`%LOCALAPPDATA%\QouchPotato\browser-profiles`).
   */
  profilesRoot?: string;
  /** Overrides of the built-in app definitions (type, command, URL, profile, launch parameter policy). */
  apps?: Partial<Record<AppId, AppDefinition>>;
  /** Command used for `uri` apps. Default: {@link defaultUriCommand}. */
  uriCommand?: (uri: string) => LaunchCommand;
  /** Max wait for the launcher's `UI_ACK` to `PREVIEW_RELEASE`. Default 300 ms. */
  previewReleaseTimeoutMs?: number;
  /** Max wait for other lifecycle hooks (audio arbiter). Default 1000 ms. */
  hookTimeoutMs?: number;
  /** Max wait for a claimed player to stop when another app takes the screen. Default 5000 ms. */
  claimLeaveTimeoutMs?: number;
  /** Creates profile directories before a kiosk app starts (default: `mkdir -p`; errors are ignored). */
  ensureDir?: (dir: string) => void;
  /** Fallback window lookup if the PID has no window (e.g. Chromium process hand-off). */
  windowMatchers?: Partial<Record<AppId, WindowMatcher>>;
  /** Max time to wait for an app window to appear. Default 15000 ms. */
  windowTimeoutMs?: number;
  windowPollMs?: number;
  /** How long a kiosk may be without its window before its process is ended. Default 1000 ms. */
  windowGoneGraceMs?: number;
  /** How long to insist on the foreground once the window is there. Default 3000 ms (then the FocusGuard goes on). */
  focusRetryMs?: number;
  /** Ends a leftover browser that still holds an app's profile. Default `process.kill`. */
  killProcess?: (pid: number) => void;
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
  twitch: { className: "Chrome_WidgetWin_1", titleIncludes: "Twitch" },
  steam: { titleIncludes: ["Steam Big Picture", "Steam"] },
  emulationstation: { titleIncludes: ["ES-DE", "EmulationStation"] },
  moonlight: { titleIncludes: ["Moonlight"] },
  steam_game: { titleIncludes: [] }, // matches no window
  desktop: { titleIncludes: [] },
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
 * and `apps.youtube.url` always win over `--user-agent` / `--app` entries already present in `flags`. With
 * `profileDir` the instance runs in its own persistent profile (normal media key handling, unlike the launcher);
 * `url` replaces the start URL for this launch, `userAgent` the configured one.
 */
export function buildYoutubeCommand(
  config: QouchPotatoConfig,
  browser?: string,
  profileDir?: string,
  url: string = config.apps.youtube.url,
  userAgent: string = config.apps.youtube.user_agent,
): LaunchCommand {
  const yt = config.apps.youtube;
  let args = [...yt.flags];
  if (!hasFlag(args, "--kiosk")) args.unshift("--kiosk");
  args = setFlag(args, "--user-agent", userAgent);
  // A bare positional copy of the URL is redundant once `--app=<url>` is set (it would open a second tab).
  args = setFlag(args, "--app", url).filter((a) => a !== yt.url && a !== url);
  if (profileDir !== undefined) args = setFlag(args, "--user-data-dir", profileDir);
  return { command: browser ?? yt.executable, args };
}

/**
 * Loads an unpacked extension. Chromium builds that dropped `--load-extension` bring it back with the disabled
 * feature; others ignore the name.
 */
function withExtension({ command, args }: LaunchCommand, dir: string): LaunchCommand {
  const flag = "--disable-features";
  const feature = "DisableLoadExtensionCommandLineSwitch";
  const disabled = args.find((a) => a.startsWith(`${flag}=`))?.slice(flag.length + 1);
  const out = setFlag(args, flag, disabled ? `${disabled},${feature}` : feature);
  return { command, args: setFlag(out, "--load-extension", dir) };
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

/** Moonlight Game Streaming client (launches the configured host/app directly when both are set). */
export function buildMoonlightCommand(config: QouchPotatoConfig): LaunchCommand {
  const ml = config.apps.moonlight;
  const host = ml.host.trim();
  const app = ml.app.trim();
  const args = host && app ? ["stream", host, app, ...ml.args] : [...ml.args];
  return { command: ml.executable, args };
}

/**
 * 10-foot launcher: Chromium kiosk pointed at the daemon-served UI, in its own persistent profile
 * (`<profilesRoot>/launcher`). Only this kiosk disables Chromium's media key handling, so the remote's media keys
 * reach the daemon while the launcher is in front; YouTube/Twitch keep the normal behaviour.
 */
export function buildLauncherCommand(
  config: QouchPotatoConfig,
  browser?: string,
  profileDir: string = browserProfileDir(defaultBrowserProfilesRoot(), "launcher"),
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
      LAUNCHER_MEDIA_KEY_FLAG,
    ],
  };
}

/** Generic kiosk (e.g. Twitch): own persistent profile, normal media keys. */
export function buildKioskCommand(browser: string, url: string, profileDir: string, extra: readonly string[] = []) {
  let args = [...extra];
  if (!hasFlag(args, "--kiosk")) args.unshift("--kiosk");
  args = setFlag(args, "--app", url);
  args = setFlag(args, "--user-data-dir", profileDir);
  for (const flag of ["--no-first-run", "--disable-infobars", "--disable-session-crashed-bubble"]) {
    if (!args.includes(flag)) args.push(flag);
  }
  return { command: browser, args } satisfies LaunchCommand;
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

export interface PreviewReleaseResult {
  app: AppId;
  requestId: string;
  /** The launcher acknowledged in time. */
  acked: boolean;
  elapsedMs: number;
}

export interface AppManagerEvents {
  started: [info: { app: AppId; pid: number | undefined }];
  focused: [info: { app: AppId; handle: WindowHandle }];
  exited: [info: AppExitInfo];
  /** An app exited unexpectedly. */
  crashed: [info: AppExitInfo];
  /** Active app was reset after a crash (`fallback`: the `return_to` target, default the launcher). */
  recovered: [info: { crashed: AppId; fallback: AppId }];
  "focus-restored": [info: { from: WindowHandle | null; to: WindowHandle }];
  "launch-error": [info: { app: AppId; error: Error }];
  /** `beforeLaunch`: the PREVIEW_RELEASE round trip finished (acked or timed out). */
  "preview-release": [info: PreviewReleaseResult];
  /** A lifecycle hook threw or timed out (the launch / exit handling continued). */
  "hook-error": [info: { app: AppId; hook: "preview_release" | "audio_arbiter" | "after_exit"; error: Error }];
}

export interface AppManagerDeps {
  config: QouchPotatoConfig;
  state: StateStore;
  windows: WindowController;
  runner?: ProcessRunner;
  focusGuard?: FocusGuard;
  options?: AppManagerOptions;
  /** Lifecycle hooks (PREVIEW_RELEASE, audio arbiter, after-exit). */
  hooks?: AppLifecycleHooks;
}

interface RunningApp {
  proc: ManagedProcess;
  type: AppType;
  handle: WindowHandle | null;
  stopping: boolean;
  launching: boolean;
  /** The process has had a window of its own. */
  shown: boolean;
  /** Since when that window is missing (`null`: it is there). */
  goneSince: number | null;
  /** `return_to` of the latest launch request (default: the definition's / `launcher`). */
  returnTo: AppId;
  /** YouTube only: paused behind the launcher. */
  backgrounded: boolean;
  /** YouTube only: the User-Agent it was started with. */
  userAgent: string | undefined;
  /** YouTube only: whether the Edge extension was enabled when it was started. */
  extensionEnabled: boolean | undefined;
  /** YouTube only: serialized feature flags the extension was started with. */
  extensionFeaturesKey: string | undefined;
  /** YouTube only: whether Home-pause was enabled when it was started. */
  pauseOnHome: boolean | undefined;
  unsubscribe: () => void;
}

/** A fully resolved app: its type, policy and how to build the command for given parameters. */
interface ResolvedApp {
  type: AppType;
  definition: AppDefinition | undefined;
  returnTo: AppId;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const toError = (e: unknown): Error => (e instanceof Error ? e : new Error(String(e)));

/** Resolves with `onTimeout` after `ms` unless `promise` settles first (the timer never keeps the process alive). */
function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(onTimeout()), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function hostOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).hostname.toLowerCase() || undefined;
  } catch {
    return undefined;
  }
}

function schemeOf(uri: string | undefined): string | undefined {
  if (!uri) return undefined;
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(uri);
  return m ? m[1]!.toLowerCase() : undefined;
}

export class AppManager extends EventEmitter<AppManagerEvents> {
  readonly focusGuard: FocusGuard;
  private readonly config: QouchPotatoConfig;
  private readonly state: StateStore;
  private readonly windows: WindowController;
  private readonly runner: ProcessRunner;
  private readonly opts: AppManagerOptions;
  private readonly hooks: AppLifecycleHooks;
  private readonly running = new Map<AppId, RunningApp>();
  private readonly launcherRestarts: number[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  private disposed = false;
  private claim: { app: AppId; type: AppType; pid: number | undefined; onLeave: () => Promise<void> | void } | null =
    null;
  private readonly leaveListeners = new Map<AppId, Set<() => Promise<void> | void>>();

  constructor(deps: AppManagerDeps) {
    super();
    this.config = deps.config;
    this.state = deps.state;
    this.windows = deps.windows;
    this.runner = deps.runner ?? new ChildProcessRunner();
    this.opts = deps.options ?? {};
    this.hooks = deps.hooks ?? {};
    this.focusGuard =
      deps.focusGuard ?? new FocusGuard(this.windows, {}, { onRestored: (info) => this.emit("focus-restored", info) });
  }

  /**
   * Launches the app, or brings the already running instance to the foreground. `params` are validated before
   * anything happens (invalid → {@link AppLaunchError} `invalid_params`); `url` / `deep_link` / `extra_args` only
   * affect a newly spawned process (a `uri` app re-opens its deep link), `return_to` is always taken over.
   */
  launch(app: AppId, params?: AppLaunchParams, trusted?: TrustedLaunchOptions): Promise<AppLaunchResult> {
    if (app === "desktop") return this.enqueue(() => this.doLaunch(app));
    if (app === "steam_game") {
      // The running game is already on screen; there is nothing that could be started under this id.
      return this.getActiveApp() === app
        ? Promise.resolve({ app, started: false, focused: false, pid: undefined })
        : Promise.reject(new AppLaunchError("unsupported", "steam_game cannot be launched; start a game instead"));
    }
    let validated: AppLaunchParams;
    try {
      validated = this.validateParams(app, params);
    } catch (err) {
      return Promise.reject(err);
    }
    return this.enqueue(() => this.doLaunch(app, validated, trusted));
  }

  /**
   * Hands `uri` (e.g. `steam://rungameid/…`) to the OS and makes `app` the active app. Unlike {@link launch} it does
   * so even if the app is already running, and it does not wait for a window. The URI must come from the daemon.
   */
  launchUri(app: AppId, uri: string): Promise<AppLaunchResult> {
    return this.enqueue(async () => {
      await this.takeScreen(app, "uri");
      let proc: ManagedProcess;
      try {
        const { command, args } = (this.opts.uriCommand ?? defaultUriCommand)(uri);
        proc = this.runner.spawn(command, args);
      } catch (err) {
        const error = toError(err);
        this.emit("launch-error", { app, error });
        throw error;
      }
      // The opener exits right away; its exit code says nothing about the app.
      proc.onExit((exit) => {
        if (exit.error) this.emit("launch-error", { app, error: exit.error });
      });
      this.state.setActiveApp(app);
      // Games open their own windows.
      this.focusGuard.setTarget(null);
      const handle = this.findWindowByMatcher(app);
      const focused = handle !== null && this.windows.setForegroundWindow(handle);
      await this.closeOthers(app);
      return { app, started: true, focused, pid: proc.pid };
    });
  }

  /**
   * `listener` runs (and is awaited, bounded by `claimLeaveTimeoutMs`) before the screen is taken away from `app`:
   * another app is launched or claims the screen, or `app` is stopped. It must not wait for the AppManager's own
   * queue. Returns the unsubscribe function.
   */
  onLeaveApp(app: AppId, listener: () => Promise<void> | void): () => void {
    const listeners = this.leaveListeners.get(app) ?? new Set();
    this.leaveListeners.set(app, listeners.add(listener));
    return () => void listeners.delete(listener);
  }

  private async leaveApp(app: AppId): Promise<void> {
    const listeners = [...(this.leaveListeners.get(app) ?? [])];
    if (listeners.length === 0) return;
    await withTimeout(
      Promise.all(
        listeners.map((listener) =>
          Promise.resolve()
            .then(listener)
            .catch((err: unknown) => {
              this.emit("launch-error", { app, error: toError(err) });
            }),
        ),
      ),
      this.opts.claimLeaveTimeoutMs ?? 5000,
      () => [],
    );
  }

  /**
   * Hands the screen to an externally managed player: same preparation as a launch (PREVIEW_RELEASE, audio
   * arbiter), `app` becomes the active app. A previous claim is replaced without calling its `onLeave`.
   */
  claimForeground(app: AppId, options: ForegroundClaimOptions): Promise<ForegroundClaim> {
    return this.enqueue(async () => {
      const type: AppType = "mpv";
      // The daemon's own player replaces whatever is on screen, even under the same app id.
      await this.leaveApp(this.getActiveApp());
      await this.beforeLaunch(app, type);
      if (this.disposed) throw new Error("AppManager is disposed");
      const claim = { app, type, pid: undefined as number | undefined, onLeave: options.onLeave };
      this.claim = claim;
      this.focusGuard.setTarget(null);
      this.state.setActiveApp(app);
      await this.closeOthers(app);
      const isCurrent = (): boolean => this.claim === claim;
      return {
        get active() {
          return isCurrent();
        },
        focus: (pid) => {
          if (!isCurrent()) return;
          claim.pid = pid;
          this.focusGuard.setTarget(() => this.claimWindow());
          if (this.opts.autoStartFocusGuard !== false) this.focusGuard.start();
        },
        release: () => (this.disposed ? Promise.resolve() : this.enqueue(() => this.releaseClaim(claim))),
      };
    });
  }

  private claimWindow(): WindowHandle | null {
    return this.claim?.pid === undefined ? null : this.windows.findWindowByPid(this.claim.pid);
  }

  private async releaseClaim(claim: NonNullable<AppManager["claim"]>): Promise<void> {
    if (this.claim !== claim) return;
    this.claim = null;
    this.focusGuard.setTarget(null);
    this.claimEnded(claim);
    if (this.getActiveApp() !== claim.app) return;
    try {
      await this.doLaunch("launcher");
    } catch (err) {
      this.state.setActiveApp("launcher");
      this.emit("launch-error", { app: "launcher", error: toError(err) });
    }
  }

  private claimEnded(claim: NonNullable<AppManager["claim"]>): void {
    const arbiter = this.hooks.audioArbiter;
    if (arbiter?.afterExit) {
      void this.runHook(claim.app, "audio_arbiter", () => arbiter.afterExit?.(claim.app, claim.type));
    }
  }

  /** Type of an app (built-in default or the configured override). */
  getAppType(app: AppId): AppType {
    return this.resolveApp(app).type;
  }

  /** Persistent profile directory of a browser profile (`<profilesRoot>/<profile>`). */
  profileDir(profile: BrowserProfile): string {
    if (profile === "launcher" && this.opts.launcherProfileDir) return this.opts.launcherProfileDir;
    return browserProfileDir(this.opts.profilesRoot ?? defaultBrowserProfilesRoot(), profile);
  }

  /** Alias for {@link launch}: switches the TV to the given app. */
  switchTo(app: AppId, params?: AppLaunchParams): Promise<AppLaunchResult> {
    return this.launch(app, params);
  }

  isRunning(app: AppId): boolean {
    return this.running.has(app);
  }

  /**
   * Whether the app's window is in front, merely on the screen, or not there. Also finds a browser window that
   * belongs to another process than the one that was started.
   */
  windowPresence(app: AppId): "front" | "visible" | "missing" {
    const handle = this.resolveWindow(app) ?? this.findWindowByMatcher(app);
    if (handle === null) return "missing";
    const info = this.windows.getWindowInfo(handle);
    if (!info?.visible) return "missing";
    const front = this.windows.getForegroundWindow();
    if (front === null) return "visible";
    return front === handle || this.windows.getWindowInfo(front)?.pid === info.pid ? "front" : "visible";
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
      // The game's window is not ours to choose, and the launcher must not cover it. The desktop was asked for.
      if (active === "steam_game" || active === "desktop") return false;
      if (this.claim?.app === active) {
        const handle = this.claimWindow();
        return handle !== null && this.windows.setForegroundWindow(handle);
      }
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

  /** The viewer leaves `app` for good (Back on YouTube's start page): stops it, but only if it is on the screen. */
  exit(app: AppId): Promise<void> {
    return this.enqueue(async () => {
      if (this.getActiveApp() === app) await this.doStop(app);
    });
  }

  /** Stops all apps and the focus guard; the manager is unusable afterwards. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.claim = null;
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

  private resolveApp(app: AppId): ResolvedApp {
    const definition = this.opts.apps?.[app];
    const returnTo = definition?.returnTo ?? "launcher";
    return { type: definition?.type ?? BUILTIN_TYPES[app], definition, returnTo };
  }

  private browser(definition?: AppDefinition): string {
    return definition?.command ?? this.opts.browserExecutable ?? this.config.apps.youtube.executable;
  }

  /** Default URL of a kiosk / uri app (for host / scheme allow-lists). */
  private defaultUrlOf(app: AppId, definition: AppDefinition | undefined): string | undefined {
    if (definition?.url) return definition.url;
    if (app === "youtube") return this.config.apps.youtube.url;
    if (app === "launcher") return this.opts.launcherUrl ?? this.config.apps.launcher.url;
    if (app === "steam") return this.config.apps.steam.bigpicture_uri;
    return undefined;
  }

  /** Strict validation of launch parameters against the app's type and policy. */
  private validateParams(app: AppId, params: AppLaunchParams | undefined): AppLaunchParams {
    if (params === undefined) return {};
    const parsed = appLaunchParamsSchema.safeParse(params);
    if (!parsed.success) {
      const detail = parsed.error.issues.map((i) => `${i.path.join(".") || "params"}: ${i.message}`).join("; ");
      throw new AppLaunchError("invalid_params", `Invalid launch parameters: ${detail}`);
    }
    const p = parsed.data;
    const { type, definition } = this.resolveApp(app);
    const reject = (message: string): never => {
      throw new AppLaunchError("invalid_params", message);
    };
    const out: AppLaunchParams = {};

    if (p.url !== undefined) {
      if (app === "launcher") reject("The launcher URL is managed by the daemon");
      if (type !== "kiosk" && type !== "mpv") reject(`'url' is not supported for ${type} apps`);
      if (UNSAFE_URL_CHARS.test(p.url)) reject("'url' contains forbidden characters");
      let u: URL;
      try {
        u = new URL(p.url);
      } catch {
        return reject("'url' is not a valid URL");
      }
      if (u.protocol !== "http:" && u.protocol !== "https:") reject("'url' must be an http(s) URL");
      if (u.username || u.password) reject("'url' must not contain credentials");
      if (type === "kiosk") {
        const allowed = (definition?.allowedUrlHosts ?? [hostOf(this.defaultUrlOf(app, definition))])
          .filter((h): h is string => typeof h === "string")
          .map((h) => h.toLowerCase());
        if (!allowed.includes(u.hostname.toLowerCase())) reject(`'url' host ${u.hostname} is not allowed for ${app}`);
      }
      out.url = u.href;
    }

    if (p.deep_link !== undefined) {
      if (type !== "uri") reject(`'deep_link' is only supported for uri apps`);
      if (UNSAFE_URL_CHARS.test(p.deep_link)) reject("'deep_link' contains forbidden characters");
      const scheme = schemeOf(p.deep_link);
      const allowed = (definition?.allowedSchemes ?? [schemeOf(this.defaultUrlOf(app, definition))])
        .filter((s): s is string => typeof s === "string")
        .map((s) => s.toLowerCase());
      if (scheme === undefined || !allowed.includes(scheme)) reject(`'deep_link' scheme is not allowed for ${app}`);
      out.deep_link = p.deep_link;
    }

    if (p.extra_args !== undefined) {
      const extraAllowed =
        app !== "moonlight" &&
        (type === "exe" || type === "mpv" || type === "background") &&
        definition?.allowExtraArgs !== false;
      if (!extraAllowed) reject(`'extra_args' are not supported for ${app}`);
      for (const arg of p.extra_args) {
        if (!SAFE_ARG.test(arg)) reject(`'extra_args' entry "${arg.slice(0, 40)}" contains forbidden characters`);
        const lower = arg.toLowerCase();
        if (FORBIDDEN_ARG_PREFIXES.some((f) => lower === f || lower.startsWith(`${f}=`) || lower.startsWith(`${f}-`))) {
          reject(`'extra_args' entry "${arg.slice(0, 40)}" is not allowed`);
        }
      }
      out.extra_args = [...p.extra_args];
    }

    if (p.return_to !== undefined) out.return_to = p.return_to;
    return out;
  }

  /** Command line for a (new) process of `app` with validated `params`. */
  private buildCommand(app: AppId, params: AppLaunchParams = {}, trusted?: TrustedLaunchOptions): LaunchCommand {
    const { definition } = this.resolveApp(app);
    const extra = [...(params.extra_args ?? []), ...(trusted?.trustedArgs ?? [])];
    if (definition) {
      switch (definition.type) {
        case "kiosk": {
          const profile = this.profileOf(app);
          const url = trusted?.url ?? params.url ?? this.defaultUrlOf(app, definition);
          if (!url) throw new AppLaunchError("unsupported", `No URL configured for kiosk app ${app}`);
          const dir = this.prepareProfile(profile);
          const cmd = buildKioskCommand(this.browser(definition), url, dir, definition.args ?? []);
          // Media keys: only the launcher kiosk hands them to the OS/daemon.
          if (profile === "launcher" && !cmd.args.includes(LAUNCHER_MEDIA_KEY_FLAG))
            cmd.args.push(LAUNCHER_MEDIA_KEY_FLAG);
          return cmd;
        }
        case "uri": {
          const uri = params.deep_link ?? definition.url;
          if (!uri) throw new AppLaunchError("unsupported", `No URI configured for ${app}`);
          return (this.opts.uriCommand ?? defaultUriCommand)(uri);
        }
        case "mpv": {
          if (!definition.command) throw new AppLaunchError("unsupported", `No executable configured for ${app}`);
          const args = [...(definition.args ?? [])];
          if (!args.includes("--fullscreen") && !args.includes("--fs")) args.push("--fullscreen");
          return { command: definition.command, args: [...args, ...extra, ...(params.url ? [params.url] : [])] };
        }
        case "exe":
        case "background": {
          if (!definition.command) throw new AppLaunchError("unsupported", `No executable configured for ${app}`);
          return { command: definition.command, args: [...(definition.args ?? []), ...extra] };
        }
      }
    }
    switch (app) {
      case "youtube": {
        const profile = this.prepareProfile("youtube");
        const cmd = buildYoutubeCommand(
          this.config,
          this.opts.browserExecutable,
          profile,
          params.url ?? this.config.apps.youtube.url,
          this.opts.youtubeUserAgent?.(),
        );
        // Next to the profile, not inside it: the browser owns that directory.
        const features = this.resolveYoutubeExtensionFeatures();
        const extension = this.isYoutubeExtensionEnabled()
          ? this.opts.youtubeBridge?.prepare(`${profile}-bridge`, features)
          : undefined;
        return extension ? withExtension(cmd, extension) : cmd;
      }
      case "jellyfin": {
        const cmd = buildJellyfinCommand(this.config);
        return { command: cmd.command, args: [...cmd.args, ...extra, ...(params.url ? [params.url] : [])] };
      }
      case "twitch":
        if (!trusted?.url) throw new AppLaunchError("unsupported", "Twitch needs a channel");
        return buildKioskCommand(this.browser(), trusted.url, this.prepareProfile("twitch"), [
          "--autoplay-policy=no-user-gesture-required",
        ]);
      case "steam": {
        const cmd = buildSteamCommand(this.config);
        return { command: cmd.command, args: [...cmd.args, ...extra] };
      }
      case "steam_game":
      case "desktop":
        throw new AppLaunchError("unsupported", `${app} has no process of its own`);
      case "emulationstation": {
        const cmd = buildEmulationStationCommand(this.config);
        return { command: cmd.command, args: [...cmd.args, ...extra] };
      }
      case "moonlight": {
        const cmd = buildMoonlightCommand(this.config);
        return { command: cmd.command, args: [...cmd.args, ...extra] };
      }
      case "launcher":
        return (
          this.opts.launcherCommand ??
          buildLauncherCommand(
            this.config,
            this.opts.browserExecutable,
            this.prepareProfile("launcher"),
            this.opts.launcherUrl,
          )
        );
    }
  }

  /** Which of the persistent browser profiles a kiosk app uses. */
  private profileOf(app: AppId): BrowserProfile {
    const profile = this.resolveApp(app).definition?.profile;
    return profile ?? (app === "launcher" || app === "twitch" ? app : "youtube");
  }

  /**
   * A browser that still holds the profile, left over from an earlier run of the daemon, would take over: it opens
   * the window behind whatever is on screen and the process started here exits at once. So it goes first. Only the
   * appliance's own profiles are looked at, never the user's browser.
   */
  private async endLeftoverBrowser(app: AppId): Promise<void> {
    if (app === "launcher" && this.opts.launcherCommand) return;
    const profile = this.profileOf(app);
    for (const [other, entry] of this.running) {
      if (entry.type === "kiosk" && this.profileOf(other) === profile) return;
    }
    const dir = this.profileDir(profile);
    const pid = this.windows.findProfileInstance(dir);
    if (pid === null || pid === process.pid) return;
    try {
      (this.opts.killProcess ?? ((p: number) => void process.kill(p)))(pid);
    } catch (err) {
      // Gone already, or not ours to end: the launch goes on either way.
      this.emit("launch-error", { app, error: toError(err) });
      return;
    }
    const deadline = Date.now() + 3000;
    while (this.windows.findProfileInstance(dir) !== null && Date.now() < deadline) await sleep(50);
  }

  /** Profile directory, created on demand (best effort: Chromium creates it itself as well). */
  private prepareProfile(profile: BrowserProfile): string {
    const dir = this.profileDir(profile);
    try {
      (this.opts.ensureDir ?? ((d: string) => mkdirSync(d, { recursive: true })))(dir);
    } catch {
      /* Chromium creates the directory itself; a failing mkdir must not block the launch */
    }
    return dir;
  }

  /**
   * `beforeLaunch`: asks the launcher to release its previews (≤ `previewReleaseTimeoutMs`, never blocks longer)
   * and gives the audio arbiter a chance to prepare. Hook failures are reported via `hook-error`, never thrown.
   */
  private async beforeLaunch(app: AppId, type: AppType): Promise<void> {
    const preview = this.hooks.onPreviewRelease;
    if (preview && app !== "launcher" && type !== "background") {
      const requestId = randomUUID();
      const timeoutMs = this.opts.previewReleaseTimeoutMs ?? 300;
      const startedAt = Date.now();
      const acked = await withTimeout(
        Promise.resolve()
          .then(() => preview({ app, appType: type, requestId, timeoutMs }))
          .then(
            (r) => r !== false,
            (err: unknown) => {
              this.emit("hook-error", { app, hook: "preview_release", error: toError(err) });
              return false;
            },
          ),
        timeoutMs,
        () => false,
      );
      this.emit("preview-release", { app, requestId, acked, elapsedMs: Date.now() - startedAt });
    }
    const arbiter = this.hooks.audioArbiter;
    if (arbiter) {
      await this.runHook(app, "audio_arbiter", () => arbiter.beforeLaunch(app, type));
    }
  }

  /** Runs a hook with the hook timeout; errors / timeouts become `hook-error` events. */
  private async runHook(
    app: AppId,
    hook: "audio_arbiter" | "after_exit",
    fn: () => Promise<void> | void,
  ): Promise<void> {
    const timeoutMs = this.opts.hookTimeoutMs ?? 1000;
    const ok = await withTimeout(
      Promise.resolve()
        .then(fn)
        .then(
          () => true,
          (err: unknown) => {
            this.emit("hook-error", { app, hook, error: toError(err) });
            return true;
          },
        ),
      timeoutMs,
      () => false,
    );
    if (!ok) this.emit("hook-error", { app, hook, error: new Error(`${hook} hook timed out after ${timeoutMs} ms`) });
  }

  /** `afterExit`: notifies the hook and the audio arbiter (fire and forget, never throws). */
  private afterExit(info: AppAfterExitInfo): void {
    if (this.disposed) return;
    const { afterExit } = this.hooks;
    const arbiter = this.hooks.audioArbiter;
    if (afterExit) void this.runHook(info.app, "after_exit", () => afterExit(info));
    if (arbiter?.afterExit)
      void this.runHook(info.app, "audio_arbiter", () => arbiter.afterExit?.(info.app, info.type));
  }

  private allowChildFocus(app: AppId): boolean {
    if (app === "steam") return this.config.apps.steam.allow_child_focus;
    if (app === "emulationstation") return this.config.apps.emulationstation.allow_child_focus;
    if (app === "moonlight") return this.config.apps.moonlight.allow_child_focus;
    return false;
  }

  private async doLaunch(
    app: AppId,
    params: AppLaunchParams = {},
    trusted?: TrustedLaunchOptions,
  ): Promise<AppLaunchResult> {
    if (app === "desktop") return this.showDesktop();
    const resolved = this.resolveApp(app);
    const returnTo = params.return_to !== undefined && params.return_to !== app ? params.return_to : resolved.returnTo;
    await this.takeScreen(app, resolved.type);

    let started = false;
    this.dropClosedKiosk(app);
    if (app === "youtube") this.dropOutdatedYoutube(params);
    const existing = this.running.get(app);
    if (!existing) {
      if (resolved.type === "kiosk") await this.endLeftoverBrowser(app);
      this.spawnApp(app, params, resolved.type, returnTo, trusted);
      started = true;
    } else {
      existing.returnTo = returnTo;
    }
    const entry = this.running.get(app)!;

    if (resolved.type === "background") {
      // Background helpers never take the screen: no active-app change, no focus handling.
      entry.launching = false;
      return { app, started, focused: false, pid: entry.proc.pid };
    }

    entry.launching = true;
    this.state.setActiveApp(app);
    // Before the focus: the video stops the moment the viewer leaves.
    if (app === "launcher") this.backgroundYoutube();
    if (app === "youtube" && entry.backgrounded) {
      entry.backgrounded = false;
      this.opts.youtubeBridge?.bringToForeground();
    }
    if (this.allowChildFocus(app)) {
      // Gaming frontends spawn games/emulators in separate windows; do not steal focus back from them.
      this.focusGuard.setTarget(null);
    } else {
      this.focusGuard.setTarget(() => this.guardedWindow(app));
      if (this.opts.autoStartFocusGuard !== false) this.focusGuard.start();
    }

    const focused = await this.focusApp(app, entry);
    entry.launching = false;
    if (entry.type === "kiosk") entry.shown ||= this.hasOwnWindow(entry);
    await this.closeOthers(app, this.opts.closeOthersOnSwitch === true);
    return { app, started, focused, pid: entry.proc.pid };
  }

  /**
   * Leaves the appliance for the Windows desktop: the launcher is closed on purpose (nothing restarts it and the
   * FocusGuard has no target) until something is launched again. Other apps keep running, minimized.
   */
  private async showDesktop(): Promise<AppLaunchResult> {
    const previous = this.getActiveApp();
    await this.takeScreen("desktop", this.resolveApp("desktop").type);
    this.focusGuard.setTarget(null);
    // Before anything is stopped: an app that is no longer active does not return to the launcher.
    this.state.setActiveApp("desktop");
    await this.closeOthers("desktop");
    // A launcher this manager lost track of (restart limit, earlier run) would stay on top.
    if (this.running.has("launcher")) await this.doStop("launcher");
    else await this.endLeftoverBrowser("launcher");
    this.minimizeApps(previous);
    return { app: "desktop", started: false, focused: false, pid: undefined };
  }

  /** Gets fullscreen apps out of the way; `previous` may live on in a process that is not tracked (Steam). */
  private minimizeApps(previous: AppId): void {
    for (const app of new Set([...this.running.keys(), previous])) {
      const entry = this.running.get(app);
      if (app === "launcher" || entry?.type === "background") continue;
      // By title only for what hands its window to another process: a title can also be somebody else's window.
      const handedOff = app === previous && (app === "steam" || this.resolveApp(app).type === "uri");
      const handle = entry ? this.resolveWindow(app) : handedOff ? this.findWindowByMatcher(app) : null;
      if (handle !== null) this.windows.showWindow(handle, SW.MINIMIZE);
    }
  }

  private async closeOthers(app: AppId, all = false): Promise<void> {
    for (const other of [...this.running.keys()]) {
      if (other === app || other === "launcher") continue;
      const kept = app === "launcher" && this.running.get(other)?.backgrounded === true;
      if (all || (CLOSED_ON_LEAVE.has(other) && !kept)) await this.doStop(other);
    }
  }

  private isYoutubeExtensionEnabled(): boolean {
    return this.opts.youtubeBridge !== undefined && (this.opts.youtubeExtensionEnabled?.() ?? true);
  }

  private resolveYoutubeExtensionFeatures(): YoutubeBridgeFeatures {
    const custom = this.opts.youtubeExtensionFeatures?.();
    return {
      backExit: custom?.backExit ?? true,
      pauseOnHome: custom?.pauseOnHome ?? true,
      kioskCss: custom?.kioskCss ?? true,
    };
  }

  private youtubeExtensionFeaturesKey(features: YoutubeBridgeFeatures): string {
    return `${features.backExit}:${features.pauseOnHome}:${features.kioskCss}`;
  }

  /**
   * Home while YouTube is open: it stays behind the launcher, paused, and comes back as it was. If the extension
   * is not there or does not confirm the pause, YouTube is closed as before, so nothing keeps playing unseen.
   */
  private backgroundYoutube(): void {
    const bridge = this.opts.youtubeBridge;
    const entry = this.running.get("youtube");
    if (
      !bridge ||
      !entry ||
      !entry.extensionEnabled ||
      !entry.pauseOnHome ||
      entry.backgrounded ||
      this.opts.closeOthersOnSwitch ||
      !bridge.connected
    )
      return;
    entry.backgrounded = true;
    void bridge
      .background()
      .then(async (paused) => {
        if (paused || this.disposed) return;
        await this.enqueue(async () => {
          // Unless the viewer is back on YouTube by now.
          if (this.running.get("youtube") === entry && entry.backgrounded) await this.doStop("youtube");
        });
      })
      .catch((err: unknown) => this.emit("launch-error", { app: "youtube", error: toError(err) }));
  }

  /** Stops a claimed player, tells the previous app it is being left and prepares the launch of `app`. */
  private async takeScreen(app: AppId, type: AppType): Promise<void> {
    const claim = this.claim;
    if (claim && type !== "background") {
      this.claim = null;
      this.focusGuard.setTarget(null);
      // Never lets a hanging player block the queue.
      await withTimeout(
        Promise.resolve()
          .then(claim.onLeave)
          .catch((err: unknown) => this.emit("launch-error", { app: claim.app, error: toError(err) })),
        this.opts.claimLeaveTimeoutMs ?? 5000,
        () => undefined,
      );
      this.claimEnded(claim);
    }
    const active = this.getActiveApp();
    if (active !== app && type !== "background") await this.leaveApp(active);
    await this.beforeLaunch(app, type);
    if (this.disposed) throw new Error("AppManager is disposed");
  }

  private spawnApp(
    app: AppId,
    params: AppLaunchParams,
    type: AppType,
    returnTo: AppId,
    trusted?: TrustedLaunchOptions,
  ): void {
    let proc: ManagedProcess;
    try {
      const { command, args } = this.buildCommand(app, params, trusted);
      proc = this.runner.spawn(command, args);
    } catch (err) {
      const error = toError(err);
      this.emit("launch-error", { app, error });
      throw error;
    }
    const entry: RunningApp = {
      proc,
      type,
      handle: null,
      stopping: false,
      launching: true,
      shown: false,
      goneSince: null,
      returnTo,
      backgrounded: false,
      userAgent: app === "youtube" ? this.opts.youtubeUserAgent?.() : undefined,
      extensionEnabled: app === "youtube" ? this.isYoutubeExtensionEnabled() : undefined,
      extensionFeaturesKey:
        app === "youtube" ? this.youtubeExtensionFeaturesKey(this.resolveYoutubeExtensionFeatures()) : undefined,
      pauseOnHome: app === "youtube" ? this.resolveYoutubeExtensionFeatures().pauseOnHome : undefined,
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
    let giveUp = deadline;
    let seen = false;
    for (;;) {
      const stillTracked = this.running.has(app);
      // Steam tray hand-off: the spawned stub can exit cleanly (code 0) while Big Picture opens in the existing instance.
      // `uri` apps: the OS opener exits right away; the app window shows up on its own.
      const allowHandOffLookup =
        (app === "steam" || launchingEntry?.type === "uri") &&
        launchingEntry !== undefined &&
        this.getActiveApp() === app;
      if (!stillTracked && !allowHandOffLookup) return false;
      const handle = stillTracked ? this.resolveWindow(app) : this.findWindowByMatcher(app);
      if (handle !== null) {
        if (this.windows.setForegroundWindow(handle)) {
          this.emit("focused", { app, handle });
          return true;
        }
        // The window is there but Windows still refuses: insist for a moment.
        if (!seen) giveUp = Math.min(deadline, Date.now() + (this.opts.focusRetryMs ?? 3000));
        seen = true;
      }
      if (Date.now() >= (handle === null ? deadline : giveUp)) return false;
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
    if (entry.handle !== null && this.windows.isWindowValid(entry.handle)) {
      // A browser may only hide the window it closes.
      if (entry.type !== "kiosk" || this.windows.getWindowInfo(entry.handle)?.visible) return entry.handle;
    }
    entry.handle = null;
    let handle: WindowHandle | null = null;
    const pid = entry.proc.pid;
    if (pid !== undefined) handle = this.windows.findWindowByPid(pid);
    if (handle === null) handle = this.findWindowByMatcher(app);
    // A window without a title may be a helper that shows up before the real one: look again next time.
    if (handle !== null && this.windows.getWindowInfo(handle)?.title) entry.handle = handle;
    return handle;
  }

  /** The window the FocusGuard keeps in front; on the way it notices a kiosk whose window was closed. */
  private guardedWindow(app: AppId): WindowHandle | null {
    const entry = this.running.get(app);
    if (entry?.type === "kiosk" && !entry.launching) this.watchWindow(entry);
    return this.resolveWindow(app);
  }

  /**
   * Alt+F4 closes the window of a browser, not necessarily its process: Edge can stay in the background, and nothing
   * would notice that the desktop is on screen. Such a process is ended; its exit leads back to the launcher.
   */
  private watchWindow(entry: RunningApp): void {
    if (this.hasOwnWindow(entry)) {
      entry.shown = true;
      entry.goneSince = null;
      return;
    }
    if (!entry.shown) return;
    entry.goneSince ??= Date.now();
    if (Date.now() - entry.goneSince < (this.opts.windowGoneGraceMs ?? 1000)) return;
    entry.shown = false;
    entry.proc.kill();
  }

  /** By PID only: a title can also belong to somebody else's window (e.g. the music app's "YouTube Music"). */
  private hasOwnWindow(entry: RunningApp): boolean {
    const { pid } = entry.proc;
    return pid !== undefined && this.windows.findWindowByPid(pid) !== null;
  }

  /** A kiosk that lost its window while it was not on screen is started anew instead of waited for. */
  private dropClosedKiosk(app: AppId): void {
    const entry = this.running.get(app);
    if (entry?.type !== "kiosk" || !entry.shown || this.hasOwnWindow(entry)) return;
    this.drop(app, entry);
  }

  /** A paused YouTube in the background is started anew for another URL, User-Agent or extension setting. */
  private dropOutdatedYoutube(params: AppLaunchParams): void {
    const entry = this.running.get("youtube");
    if (!entry?.backgrounded) return;
    const featuresKey = this.youtubeExtensionFeaturesKey(this.resolveYoutubeExtensionFeatures());
    if (
      params.url === undefined &&
      entry.userAgent === this.opts.youtubeUserAgent?.() &&
      entry.extensionEnabled === this.isYoutubeExtensionEnabled() &&
      entry.extensionFeaturesKey === featuresKey
    )
      return;
    this.drop("youtube", entry);
  }

  /** Ends a process that is about to be replaced: no exit events, no return to another app. */
  private drop(app: AppId, entry: RunningApp): void {
    entry.unsubscribe();
    this.running.delete(app);
    entry.proc.kill();
    if (app === "youtube") this.opts.youtubeBridge?.revoke();
  }

  private async doStop(app: AppId): Promise<void> {
    if (!this.running.has(app)) return;
    if (!this.disposed) await this.leaveApp(app);
    const entry = this.running.get(app);
    if (!entry) return;
    entry.stopping = true;
    entry.unsubscribe();
    this.running.delete(app);
    entry.proc.kill();
    if (app === "youtube") this.opts.youtubeBridge?.revoke();
    this.emit("exited", { app, code: null, signal: "SIGTERM", unexpected: false });
    this.afterExit({
      app,
      type: entry.type,
      code: null,
      signal: "SIGTERM",
      unexpected: false,
      clean: false,
      returnTo: entry.returnTo,
    });
    if (this.getActiveApp() === app && this.claim?.app !== app && app !== "launcher" && !this.disposed) {
      await this.returnAfterExit(entry.returnTo);
    }
  }

  /** Switches to the `return_to` target of an exited app; falls back to the launcher if that fails. */
  private async returnAfterExit(target: AppId): Promise<AppId> {
    if (target !== "launcher") {
      try {
        await this.doLaunch(target);
        return target;
      } catch (err) {
        this.emit("launch-error", { app: target, error: toError(err) });
      }
    }
    await this.doLaunch("launcher");
    return "launcher";
  }

  private handleExit(app: AppId, entry: RunningApp, exit: ProcessExit): void {
    if (this.running.get(app) !== entry) return; // already replaced / stopped
    this.running.delete(app);
    entry.unsubscribe();
    if (app === "youtube") this.opts.youtubeBridge?.revoke();
    // Steam often hands off `-gamepadui` to an already-running tray instance and exits with code 0. The OS opener
    // of a `uri` app always exits right away (explorer.exe even with code 1 on success).
    const steamHandOff =
      app === "steam" && exit.code === 0 && (entry.launching || this.findWindowByMatcher("steam") !== null);
    const isHandOff = !entry.stopping && !exit.error && (entry.type === "uri" || steamHandOff);
    const unexpected = !entry.stopping && !isHandOff;
    const info: AppExitInfo = {
      app,
      code: exit.code,
      signal: exit.signal,
      unexpected,
      ...(exit.error ? { error: exit.error } : {}),
    };
    this.emit("exited", info);
    // A hand-off is not the end of the app (its window lives on in another process).
    if (!isHandOff) {
      this.afterExit({
        app,
        type: entry.type,
        code: exit.code,
        signal: exit.signal,
        unexpected,
        clean: exit.code === 0 && exit.signal === null && !exit.error,
        returnTo: entry.returnTo,
      });
    }
    if (!unexpected || this.disposed) return;
    this.emit("crashed", info);
    // The screen belongs to a claimed player, not to the process that just died.
    if (this.getActiveApp() !== app || this.claim?.app === app) return;
    void this.enqueue(() => this.recover(app, entry.returnTo)).catch((err) => {
      this.emit("launch-error", { app: "launcher", error: toError(err) });
    });
  }

  /** The active app exited: return to its `return_to` target (default the launcher) and fix state/focus. */
  private async recover(crashed: AppId, returnTo: AppId = "launcher"): Promise<void> {
    if (this.getActiveApp() !== crashed || this.running.has(crashed)) return;
    if (crashed !== "launcher") {
      const fallback = await this.returnAfterExit(returnTo);
      this.emit("recovered", { crashed, fallback });
      return;
    }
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
    await this.doLaunch("launcher");
    this.emit("recovered", { crashed, fallback: "launcher" });
  }
}
