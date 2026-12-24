import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import path from "node:path";
import type { SteamSwitchState } from "@qouchpotato/protocol";
import { CatalogError } from "./catalog-service.js";
import type { SteamRegistry, SteamSnapshot, SteamUser } from "./steam-local.js";
import { writeMostRecentUser } from "./vdf.js";

/**
 * Signs Steam in with another account of this PC: quit Steam, select the account, start Steam, wait for the sign-in.
 *
 * - No passwords: Steam itself keeps the sign-in of accounts used with "remember me". Otherwise (expired token, Steam
 *   Guard) Steam's own window asks, and the switch waits for it.
 * - Steam is never killed: it may still be uploading saved games. If it does not quit, nothing is changed.
 * - Never while a game runs.
 * - Unofficial (registry value and `loginusers.vdf`), so it can break with a Steam update.
 *
 * The login name goes to the registry only, never into the state, a log line or an error.
 */

export const STEAM_SHUTDOWN_TIMEOUT_MS = 30_000;
export const STEAM_LOGIN_TIMEOUT_MS = 60_000;
/** Time for a sign-in by hand. */
export const STEAM_MANUAL_LOGIN_TIMEOUT_MS = 5 * 60_000;
/** How long a failure stays in the state. */
export const STEAM_SWITCH_FAILURE_MS = 20_000;
/** Usual duration, shown before the user confirms. */
export const STEAM_SWITCH_ETA_S = 40;
const POLL_MS = 1_000;

/** Access to the Steam client. Errors must not contain the login name. */
export interface SteamControl {
  isRunning(): Promise<boolean>;
  /** App id of the running game, 0 = none. */
  runningAppId(): Promise<number>;
  /** Asks Steam to quit; returns before it has. */
  requestShutdown(root: string): Promise<void>;
  setAutoLoginUser(accountName: string): Promise<void>;
  /** Starts the client in the background. */
  start(root: string): Promise<void>;
}

/** Runs a program without a shell; rejects if it fails. */
export type RunProgram = (file: string, args: readonly string[]) => Promise<string>;

const runProgram: RunProgram = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, [...args], { timeout: 10_000, windowsHide: true }, (error, stdout) => {
      // The message of `error` contains the command line.
      if (error) reject(new Error(`${path.win32.basename(file)} failed`));
      else resolve(stdout);
    });
  });

const startProgram = (file: string, args: readonly string[]): Promise<void> =>
  new Promise((resolve, reject) => {
    const child = spawn(file, [...args], { detached: true, stdio: "ignore" });
    child.once("error", () => reject(new Error(`${path.win32.basename(file)} could not be started`)));
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });

export function createWindowsSteamControl(
  run: RunProgram = runProgram,
  start: (file: string, args: readonly string[]) => Promise<void> = startProgram,
): SteamControl {
  const system32 = path.win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32");
  const reg = path.win32.join(system32, "reg.exe");
  const key = "HKCU\\Software\\Valve\\Steam";
  return {
    isRunning: async () => {
      const args = ["/FI", "IMAGENAME eq steam.exe", "/FO", "CSV", "/NH"];
      return /^"steam\.exe"/im.test(await run(path.win32.join(system32, "tasklist.exe"), args));
    },
    runningAppId: async () => {
      // The value is missing until the first game was started.
      const output = await run(reg, ["query", key, "/v", "RunningAppID"]).catch(() => "");
      return Number(/RunningAppID\s+REG_DWORD\s+(0x[0-9a-f]+)/i.exec(output)?.[1] ?? 0);
    },
    requestShutdown: (root) => start(path.win32.join(root, "steam.exe"), ["-shutdown"]),
    setAutoLoginUser: async (accountName) => {
      if (!/^[A-Za-z0-9_][\w.@+-]{0,63}$/.test(accountName)) throw new Error("unexpected characters in the login name");
      await run(reg, ["add", key, "/v", "AutoLoginUser", "/t", "REG_SZ", "/d", accountName, "/f"]);
      await run(reg, ["add", key, "/v", "RememberPassword", "/t", "REG_DWORD", "/d", "1", "/f"]);
    },
    start: (root) => start(path.win32.join(root, "steam.exe"), ["-silent"]),
  };
}

const TEXT = {
  de: {
    off: "Der Steam-Kontowechsel ist ausgeschaltet",
    unknown: "Dieses Steam-Konto ist auf diesem PC nicht angemeldet",
    busy: "Ein Steam-Kontowechsel läuft bereits",
    game: "Bitte zuerst das laufende Spiel beenden",
    shutdown: "Steam ließ sich nicht beenden. Es wurde nichts geändert.",
    login: "Die Steam-Anmeldung wurde nicht abgeschlossen",
    failed: "Der Steam-Kontowechsel ist fehlgeschlagen",
  },
  en: {
    off: "Switching the Steam account is turned off",
    unknown: "This Steam account is not signed in on this PC",
    busy: "The Steam account is already being switched",
    game: "Please quit the running game first",
    shutdown: "Steam did not quit. Nothing was changed.",
    login: "The Steam sign-in was not completed",
    failed: "Switching the Steam account failed",
  },
};
type FailureKey = "game" | "shutdown" | "login" | "failed";

/** Ends a switch with a message for the user. */
class SwitchFailure extends Error {
  constructor(readonly key: FailureKey) {
    super(key);
  }
}
class SwitchCancelled extends Error {}

export interface SteamAccountSwitcherOptions {
  mode: "guided" | "auto" | "off";
  library: { snapshot(): Promise<SteamSnapshot>; invalidate(): void };
  registry: Pick<SteamRegistry, "activeUser">;
  /** `null`: accounts cannot be switched on this platform. */
  control: SteamControl | null;
  language: () => "de" | "en";
  publish: (state: SteamSwitchState | null) => void;
  /** Steam was on screen: show the launcher (with the progress) instead. */
  showProgress: () => Promise<unknown>;
  /** Brings Steam's sign-in window to the front. */
  showSteam: () => Promise<unknown>;
  /** The sign-in window is not needed anymore. */
  hideSteam: () => Promise<unknown>;
  /** The signed-in account changed. */
  onSwitched: () => Promise<unknown>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: { warn(message: string): void };
}

export class SteamAccountSwitcher {
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private state: SteamSwitchState | null = null;
  private active = false;
  private cancelled = false;
  private stopped = false;
  private job: Promise<void> = Promise.resolve();

  constructor(private readonly options: SteamAccountSwitcherOptions) {
    this.now = options.now ?? Date.now;
    this.sleep =
      options.sleep ??
      ((ms) =>
        new Promise((resolve) => {
          setTimeout(resolve, ms).unref?.();
        }));
  }

  /** What happens before another account's game: ask first, switch right away, or nothing (`off`). */
  get mode(): "guided" | "auto" | "off" {
    return this.options.control ? this.options.mode : "off";
  }

  /**
   * Starts the switch and returns once it is under way; the progress is in `state.steam_switch`. `then` runs after
   * the sign-in. Throws {@link CatalogError} if it cannot start.
   */
  async switchTo(steamId: string, then?: () => Promise<unknown>): Promise<void> {
    const text = TEXT[this.options.language()];
    const { control } = this.options;
    if (!control || this.mode === "off") throw new CatalogError("conflict", text.off);
    if (this.active || this.stopped) throw new CatalogError("conflict", text.busy);
    this.active = true;
    try {
      const { root, users } = await this.options.library.snapshot();
      const user = users.find((u) => u.steamId === steamId);
      if (!root || !user?.accountName) throw new CatalogError("not_found", text.unknown);
      const running = await control.isRunning();
      if (running && (await control.runningAppId()) !== 0) throw new CatalogError("conflict", text.game);
      this.cancelled = false;
      this.state = {
        phase: "shutting_down",
        steam_id: user.steamId,
        persona: user.personaName,
        started_at: new Date(this.now()).toISOString(),
      };
      this.options.publish(this.state);
      this.job = this.run(control, root, user, then);
    } catch (e) {
      this.active = false;
      if (e instanceof CatalogError) throw e;
      this.options.log?.warn(`[steam] account switch: ${e instanceof Error ? e.message : String(e)}`);
      throw new CatalogError("provider_unavailable", text.failed);
    }
  }

  /** Stops waiting for a sign-in by hand; `false` if there is nothing to cancel (the other steps are short). */
  cancel(): boolean {
    if (this.state?.phase !== "waiting_for_login") return false;
    this.cancelled = true;
    return true;
  }

  /** The end of the current switch (tests). */
  idle(): Promise<void> {
    return this.job;
  }

  stop(): void {
    this.stopped = true;
  }

  // ---- steps -----------------------------------------------------------------

  private async run(
    control: SteamControl,
    root: string,
    user: SteamUser,
    then: (() => Promise<unknown>) | undefined,
  ): Promise<void> {
    let failure: FailureKey | null = null;
    try {
      await this.options.showProgress();
      await this.quitSteam(control, root);
      this.phase("starting");
      await this.selectAccount(control, root, user);
      await control.start(root);
      await this.awaitSignIn(user);
      await this.options.onSwitched();
      await then?.();
    } catch (e) {
      if (this.stopped) return;
      if (!(e instanceof SwitchCancelled)) {
        failure = e instanceof SwitchFailure ? e.key : "failed";
        this.options.log?.warn(`[steam] account switch: ${e instanceof Error ? e.message : String(e)}`);
      }
      // Steam may be signed in with either account now.
      await this.options.onSwitched().catch(() => {});
    } finally {
      this.active = false;
    }
    const failed = failure && this.state;
    this.state = failed ? { ...failed, phase: "failed", message: TEXT[this.options.language()][failure!] } : null;
    this.options.publish(this.state);
    if (failed) void this.clearLater(this.state);
  }

  private async quitSteam(control: SteamControl, root: string): Promise<void> {
    if (!(await control.isRunning())) return;
    // A game may have been started since the first check.
    if ((await control.runningAppId()) !== 0) throw new SwitchFailure("game");
    await control.requestShutdown(root);
    if (!(await this.until(async () => !(await control.isRunning()), STEAM_SHUTDOWN_TIMEOUT_MS))) {
      throw new SwitchFailure("shutdown");
    }
  }

  private async selectAccount(control: SteamControl, root: string, user: SteamUser): Promise<void> {
    await control.setAutoLoginUser(user.accountName);
    const file = path.join(root, "config", "loginusers.vdf");
    try {
      await fs.copyFile(file, `${file}.qp-backup`);
      await writeMostRecentUser(file, user.steamId, (name) => fs.readFile(name, "utf8"));
    } catch (e) {
      // The registry value alone may be enough; otherwise Steam shows its account selection.
      const code = (e as { code?: unknown } | null)?.code;
      this.options.log?.warn(`[steam] loginusers.vdf was not changed (${typeof code === "string" ? code : "invalid"})`);
    }
  }

  private async awaitSignIn(user: SteamUser): Promise<void> {
    const signedIn = async (): Promise<boolean> =>
      String(await this.options.registry.activeUser()) === user.accountId32;
    if (await this.until(signedIn, STEAM_LOGIN_TIMEOUT_MS)) return;
    this.phase("waiting_for_login");
    await this.options.showSteam();
    try {
      if (!(await this.until(signedIn, STEAM_MANUAL_LOGIN_TIMEOUT_MS))) throw new SwitchFailure("login");
    } finally {
      if (!this.stopped) await this.options.hideSteam();
    }
  }

  /** Polls `check`; `false` after `timeoutMs`. */
  private async until(check: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
    const end = this.now() + timeoutMs;
    for (;;) {
      if (this.stopped || this.cancelled) throw new SwitchCancelled("cancelled");
      if (await check()) return true;
      if (this.now() >= end) return false;
      await this.sleep(POLL_MS);
    }
  }

  private phase(phase: SteamSwitchState["phase"]): void {
    if (!this.state) return;
    this.state = { ...this.state, phase };
    this.options.publish(this.state);
  }

  private async clearLater(failed: SteamSwitchState | null): Promise<void> {
    await this.sleep(STEAM_SWITCH_FAILURE_MS);
    if (this.state !== failed || this.stopped) return;
    this.state = null;
    this.options.publish(null);
  }
}
