import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CliArgs } from "./cli.js";
import { loadConfig } from "./config/loader.js";
import { type InstallContext, resolveConfigPath, resolveInstallContext } from "./core/install-context.js";
import { createDefaultSecretStore, type SecretStore } from "./core/secret-store.js";
import { type LauncherScreen, launcherReadiness, signalSplash, type WindowPresence } from "./core/splash-signal.js";
import { API_TOKEN_ENV, API_TOKEN_FILE_NAME, loadOrCreateApiToken } from "./security/api-token.js";

/**
 * `qouchpotato-daemon open`: what the start menu / desktop shortcut runs. Starting the scheduled task alone does
 * nothing visible while the daemon already runs, so this starts it only if needed and then asks it (over its own
 * API) to launch the launcher, which also brings an open one to the front.
 */

const TASK_NAME = "\\QouchPotato\\Daemon";
/** A cold start right after logon can take a while (virus scanner, slow disk). */
const START_TIMEOUT_MS = 60_000;
const POLL_MS = 500;
/** Launching waits for the kiosk window. */
const LAUNCH_TIMEOUT_MS = 60_000;

export interface OpenDeps {
  /** `http://127.0.0.1:<port>` of the daemon. */
  baseUrl: string;
  /** Master API token; "" if authentication is disabled. Only read once the daemon runs (it creates the token). */
  token(): Promise<string>;
  startDaemon(): Promise<void>;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** Throws with a readable message if the launcher could not be shown. */
export async function openLauncher(deps: OpenDeps): Promise<void> {
  const request = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  const running = async (): Promise<boolean> => {
    try {
      const res = await request(`${deps.baseUrl}/health`, { signal: AbortSignal.timeout(2_000) });
      return res.ok;
    } catch {
      return false;
    }
  };

  if (!(await running())) {
    await deps.startDaemon();
    const deadline = now() + START_TIMEOUT_MS;
    while (!(await running())) {
      if (now() >= deadline) throw new Error(`The daemon did not answer at ${deps.baseUrl}`);
      await sleep(POLL_MS);
    }
  }

  const token = await deps.token();
  const res = await request(`${deps.baseUrl}/api/v1/apps/launch`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ app: "launcher" }),
    signal: AbortSignal.timeout(LAUNCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`The daemon refused to open the launcher (HTTP ${res.status})`);
}

/**
 * Polls the daemon about the launcher: page rendered, and where its window is. What the daemon cannot tell counts as
 * ready, so nothing waits for nothing.
 */
export function remoteLauncherReadiness(
  baseUrl: string,
  token: string,
  request: typeof fetch = fetch,
  now: () => number = Date.now,
): () => Promise<boolean> {
  let latest: { ui_ready?: unknown; window?: unknown } = {};
  const screen: LauncherScreen = {
    uiReady: () => latest.ui_ready !== false,
    window: () => (latest.window === undefined ? "front" : (latest.window as WindowPresence)),
  };
  const ready = launcherReadiness(screen, now);
  return async () => {
    const res = await request(`${baseUrl}/api/v1/apps/launcher`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(2_000),
    });
    if (!res.ok) return true;
    latest = (await res.json()) as typeof latest;
    return ready();
  };
}

/** Address the shortcut reaches the daemon at: a wildcard bind is reached through loopback. */
export function localBaseUrl(host: string, port: number): string {
  if (host === "0.0.0.0" || host === "::" || host === "") return `http://127.0.0.1:${port}`;
  return `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
}

/** Same precedence as the daemon: env > secret store > YAML > token file. */
export async function readMasterToken(options: {
  env: NodeJS.ProcessEnv;
  secrets: Pick<SecretStore, "get">;
  configToken: string;
  allowInsecure: boolean;
  tokenFile: string;
}): Promise<string> {
  const fromEnv = options.env[API_TOKEN_ENV]?.trim();
  if (fromEnv) return fromEnv;
  const stored = (await options.secrets.get("api.master_token").catch(() => null))?.trim();
  if (stored) return stored;
  if (options.configToken.trim()) return options.configToken.trim();
  return options.allowInsecure ? "" : loadOrCreateApiToken(options.tokenFile).token;
}

/** Through the scheduled task (not elevated, restarts on failure); without one, as a detached process. */
function startDaemon(args: CliArgs): Promise<void> {
  const direct = () => {
    const main = fileURLToPath(new URL("./main.js", import.meta.url));
    const flags = [
      ...(args.configPath ? ["--config", args.configPath] : []),
      ...(args.dataDir ? ["--data-dir", args.dataDir] : []),
      ...(args.installMode ? ["--install-mode", args.installMode] : []),
    ];
    spawn(process.execPath, [main, ...flags], { detached: true, stdio: "ignore", windowsHide: true }).unref();
  };
  // The task knows nothing about command line options of this call.
  if (process.platform !== "win32" || args.configPath || args.dataDir || args.installMode) {
    direct();
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const task = spawn("schtasks.exe", ["/Run", "/TN", TASK_NAME], { stdio: "ignore", windowsHide: true });
    const done = (ok: boolean) => {
      if (!ok) direct();
      resolve();
    };
    task.once("error", () => done(false));
    task.once("exit", (code) => done(code === 0));
  });
}

/** A failed click must leave a trace: the shortcut runs this without a visible console. */
function logFailure(context: InstallContext, message: string): void {
  try {
    appendFileSync(path.join(context.dirs.logs, "open.log"), `${new Date().toISOString()} ${message}\n`);
  } catch {
    // No log directory yet: the message on the console is all there is.
  }
}

export async function openFromShortcut(args: CliArgs, splashSignal?: string): Promise<number> {
  const env = process.env;
  const context = resolveInstallContext({
    env,
    ...(args.dataDir ? { dataDir: args.dataDir } : {}),
    ...(args.installMode ? { mode: args.installMode } : {}),
  });
  try {
    const override = resolveConfigPath({ cliPath: args.configPath, env, dataDir: context.dirs }).override;
    const config = loadConfig({ ...(override ? { path: override } : {}), warn: () => undefined });
    const baseUrl = localBaseUrl(config.server.host, config.server.port);
    const token = () =>
      readMasterToken({
        env,
        secrets: createDefaultSecretStore({
          secretsDir: context.dirs.secrets,
          mode: context.mode,
          platform: context.platform,
        }),
        configToken: config.server.auth_token,
        allowInsecure: config.server.allow_insecure_no_auth,
        tokenFile: path.join(context.dirs.secrets, API_TOKEN_FILE_NAME),
      });
    await openLauncher({ baseUrl, startDaemon: () => startDaemon(args), token });
    // The window is there; its page may still be loading behind the splash.
    if (splashSignal) {
      await signalSplash(splashSignal, {
        ready: remoteLauncherReadiness(baseUrl, await token()),
        timeoutMs: 30_000,
      });
    }
    return 0;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error(`[open] ${message}`);
    logFailure(context, message);
    return 1;
  }
}
