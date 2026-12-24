import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import type { CatalogPlayResult } from "@qouchpotato/protocol";
import type { JellyfinConfig } from "../../config/schema.js";
import type { AppLaunchResult, AppManager } from "../app-manager.js";
import type { JellyfinAccountManager } from "./jellyfin-account-manager.js";
import type { JellyfinClient } from "./jellyfin-client.js";
import type { JellyfinPlayRequest } from "./jellyfin-provider.js";
import { type JmpFailureReason, JmpRemotePlayer, type JmpSessionMatch } from "./jmp-remote-player.js";
import type { QpJellyfinPlayer } from "./qp-jellyfin-player.js";

/**
 * E7: who plays a Jellyfin item (built-in mpv player or Jellyfin Media Player), and how JMP is started for an
 * account.
 */

export type PlayerPreference = JellyfinConfig["player"];
/** `dashboard`: a catalog item was picked in QouchPotato; `app_start`: the Jellyfin app itself is opened. */
export type PlayerEntry = "dashboard" | "app_start";
export type PlayerRoute = "qp_mpv" | "jmp_remote" | "jmp_app";

export interface PlayerRouteInput {
  entry: PlayerEntry;
  player: PlayerPreference;
  preferJmpUi: boolean;
  /** Who the running JMP is signed in as, compared with the account that plays. */
  jmpSession: JmpSessionMatch;
}

export function decidePlayerRoute({ entry, player, preferJmpUi, jmpSession }: PlayerRouteInput): PlayerRoute {
  if (entry === "app_start") return "jmp_app";
  if (player !== "auto") return player;
  // Only an already matching JMP may be preferred: the watch state has to land on the right account.
  return preferJmpUi && jmpSession === "match" ? "jmp_remote" : "qp_mpv";
}

/**
 * The command line flag that selects JMP's profile directory. NOT VERIFIED against JMP on Windows 11 (Spike 07):
 * JMP refuses to start on unknown options, so no argument is passed until a flag is confirmed. Set it here.
 */
export const JMP_PROFILE_FLAG: string | null = null;

export function buildJmpProfileArgs(profileDir: string, flag: string | null = JMP_PROFILE_FLAG): string[] {
  return flag ? [flag, profileDir] : [];
}

/** Names Windows reserves for devices. */
const RESERVED_NAME = /^(con|prn|aux|nul|com\d|lpt\d)$/;

/** `<dataDir>/jmp-profiles/<account>`; ids that are no safe directory name are replaced and made unique. */
export function jmpProfileDir(dataDir: string, accountId: string): string {
  let name = accountId;
  if (!/^[a-z0-9_-]{1,64}$/.test(name) || RESERVED_NAME.test(name)) {
    const hash = createHash("sha256").update(accountId).digest("hex").slice(0, 12);
    name = `${accountId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 40)}-${hash}`;
  }
  const root = path.resolve(dataDir, "jmp-profiles");
  const dir = path.resolve(root, name);
  if (path.dirname(dir) !== root) throw new Error("Invalid JMP profile directory");
  return dir;
}

const FAILURE_MESSAGES: Readonly<Record<"de" | "en", Record<Exclude<JmpFailureReason, "superseded">, string>>> = {
  de: {
    session_not_found:
      "Jellyfin Media Player wurde nicht gefunden. Ist er angemeldet und stimmt der Gerätename (jmp_device_name)?",
    user_mismatch: "Jellyfin Media Player ist mit einem anderen Konto angemeldet. Nichts wurde abgespielt.",
  },
  en: {
    session_not_found:
      "Jellyfin Media Player was not found. Is it signed in and does the device name (jmp_device_name) match?",
    user_mismatch: "Jellyfin Media Player is signed in with another account. Nothing was played.",
  },
};

export type JmpApps = Pick<
  AppManager,
  "launch" | "stop" | "isRunning" | "getPid" | "getActiveApp" | "onLeaveApp" | "claimForeground"
>;

export interface JellyfinPlayerRouterOptions {
  accounts: Pick<JellyfinAccountManager, "accounts" | "credentials" | "accountOrigin" | "setActiveProfile">;
  client: JellyfinClient;
  qp: Pick<QpJellyfinPlayer, "play">;
  apps: JmpApps;
  dataDir: string;
  config: Pick<JellyfinConfig, "jmp_device_name" | "prefer_jmp_ui" | "on_leave" | "app_start">;
  /** The effective `player` setting (the launcher's choice wins over the YAML one). */
  preference: () => PlayerPreference;
  language?: () => "de" | "en";
  profileArgs?: (profileDir: string) => string[];
  setTimeout?: (callback: () => void, ms: number) => unknown;
  now?: () => number;
  log?: { warn(message: string): void };
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class JellyfinPlayerRouter {
  readonly remote: JmpRemotePlayer;
  /** The JMP process that was started with an account's profile. */
  private profiled: { accountId: string; pid: number | undefined } | null = null;
  private readonly unsubscribe: () => void;

  constructor(private readonly options: JellyfinPlayerRouterOptions) {
    const { accounts, client, apps, config, log } = options;
    this.remote = new JmpRemotePlayer({
      accounts,
      client,
      deviceName: config.jmp_device_name,
      onLeave: config.on_leave,
      launch: (accountId) => this.startJmp(accountId),
      onScreen: () => apps.getActiveApp() === "jellyfin",
      ...(options.setTimeout ? { setTimeout: options.setTimeout } : {}),
      ...(options.now ? { now: options.now } : {}),
      ...(log ? { log } : {}),
    });
    this.unsubscribe = apps.onLeaveApp("jellyfin", async () => {
      if (apps.isRunning("jellyfin")) await this.remote.onLeave();
    });
  }

  dispose(): void {
    this.unsubscribe();
  }

  /** True if opening Jellyfin should ask „Wer schaut?“ first. */
  shouldPickProfile(): boolean {
    return this.options.config.app_start.profile_picker && this.options.accounts.accounts().length > 1;
  }

  /** A catalog item was picked in QouchPotato. */
  async play(request: JellyfinPlayRequest): Promise<CatalogPlayResult> {
    const { qp, apps, config, preference, language } = this.options;
    const player = preference();
    const preferJmpUi = config.prefer_jmp_ui;
    const jmpSession =
      player === "auto" && preferJmpUi ? await this.remote.probe(request.accountId) : ("absent" as const);
    if (decidePlayerRoute({ entry: "dashboard", player, preferJmpUi, jmpSession }) === "qp_mpv") {
      return qp.play(request);
    }

    const result = await this.remote.play(request);
    if (result.ok) return { ok: true, started: true, app_id: "jellyfin", player: "jmp_remote" };
    // The user moved on: neither a fallback nor a message.
    if (result.reason === "superseded") return { ok: true, started: false };
    if (player === "auto") return qp.play(request);
    // The message is shown by the launcher, which JMP covers.
    await apps.launch("launcher").catch((e) => this.options.log?.warn(`[jmp] launcher: ${errMsg(e)}`));
    return { ok: true, started: false, message: FAILURE_MESSAGES[language?.() ?? "de"][result.reason] };
  }

  /**
   * App start as this account: checks the PIN, makes it the active profile and opens JMP with the account's
   * profile. Never asks for a profile again.
   */
  async launchApp(accountId: string, pin?: string): Promise<AppLaunchResult> {
    await this.options.accounts.setActiveProfile(accountId, pin);
    const result = await this.startJmp(accountId);
    this.remote.track(accountId);
    return result;
  }

  private async startJmp(accountId: string): Promise<AppLaunchResult> {
    const { apps } = this.options;
    const args = this.profileArgs(accountId);
    if (args.length === 0) return apps.launch("jellyfin");
    // A running JMP keeps the profile it was started with.
    const same = this.profiled?.accountId === accountId && this.profiled.pid === apps.getPid("jellyfin");
    if (!same && apps.isRunning("jellyfin")) await apps.stop("jellyfin");
    const result = await apps.launch("jellyfin", undefined, { trustedArgs: args });
    if (result.started) this.profiled = { accountId, pid: result.pid };
    return result;
  }

  /** Creates the account's profile directory; without one JMP starts with its default profile. */
  private profileArgs(accountId: string): string[] {
    try {
      const dir = jmpProfileDir(this.options.dataDir, accountId);
      mkdirSync(dir, { recursive: true });
      return (this.options.profileArgs ?? buildJmpProfileArgs)(dir);
    } catch (e) {
      this.options.log?.warn(`[jmp] no profile directory: ${errMsg(e)}`);
      return [];
    }
  }
}
