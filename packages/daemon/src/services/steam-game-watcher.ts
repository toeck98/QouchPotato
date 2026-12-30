import type { WinHelperClient } from "../platform/win-helper-client.js";
import type { FocusGuard } from "../platform/win32-window.js";
import type { StateStore } from "../state/state-store.js";
import type { ActivityTracker } from "./activity-tracker.js";

/**
 * Watches Steam's `RunningAppID` (through the native helper). While a game runs: `state.gaming` is set, the active
 * app is `steam_game` (which switches the Ambilight to its gaming mode), the FocusGuard is paused and the `gaming`
 * inhibitor is active. When it ends everything is undone and the screen returns to `return_to`.
 */

export const STEAM_POLL_ACTIVE_MS = 2_000;
export const STEAM_POLL_IDLE_MS = 10_000;

export type SteamReturnTarget = "launcher" | "bigpicture";

export interface SteamWatcherTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface SteamGameWatcherOptions {
  helper: Pick<WinHelperClient, "getSteamRunningAppId">;
  state: Pick<StateStore, "getState" | "setGaming" | "setActiveApp" | "subscribe">;
  focusGuard: Pick<FocusGuard, "suspend" | "resume">;
  activity: Pick<ActivityTracker, "setInhibitor">;
  describeGame: (appid: number) => Promise<{ title: string | null; accountId: string | null }>;
  returnTo: SteamReturnTarget;
  /** Brings the launcher or Big Picture back after a game. */
  returnToApp: (target: SteamReturnTarget) => Promise<unknown>;
  /** The play history changed. */
  onGameExit?: () => void;
  timers?: SteamWatcherTimers;
  now?: () => number;
  log?: { warn(message: string): void };
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const defaultTimers: SteamWatcherTimers = {
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms);
    handle.unref?.();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export class SteamGameWatcher {
  private readonly timers: SteamWatcherTimers;
  private readonly now: () => number;
  private appid = 0;
  private timer: unknown = null;
  private delay = 0;
  private running = false;
  private stopped = false;
  private polling: Promise<void> | null = null;
  private unsubscribe: (() => void) | null = null;
  private lastError = "";

  constructor(private readonly options: SteamGameWatcherOptions) {
    this.timers = options.timers ?? defaultTimers;
    this.now = options.now ?? Date.now;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.stopped = false;
    // Opening Steam must not wait for the slow idle poll.
    this.unsubscribe = this.options.state.subscribe((event) => {
      if (event.diff.active_app !== undefined && this.timer !== null && this.nextDelay() < this.delay) {
        this.schedule(this.nextDelay());
      }
    });
    this.tick();
  }

  stop(): void {
    this.stopped = true;
    this.running = false;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.clearTimer();
    if (this.appid !== 0) this.release();
  }

  /** One check of the running game; concurrent calls share it. Never rejects. */
  poll(): Promise<void> {
    this.polling ??= this.check()
      .catch((e: unknown) => this.warn(errMsg(e)))
      .finally(() => {
        this.polling = null;
      });
    return this.polling;
  }

  private tick(): void {
    this.clearTimer();
    void this.poll().then(() => {
      if (this.running) this.schedule(this.nextDelay());
    });
  }

  private schedule(ms: number): void {
    this.clearTimer();
    this.delay = ms;
    this.timer = this.timers.setTimeout(() => {
      this.timer = null;
      this.tick();
    }, ms);
  }

  private clearTimer(): void {
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = null;
  }

  private nextDelay(): number {
    return this.appid !== 0 || this.steamOnScreen() ? STEAM_POLL_ACTIVE_MS : STEAM_POLL_IDLE_MS;
  }

  private steamOnScreen(): boolean {
    const app = this.options.state.getState().active_app;
    return app === "steam" || app === "steam_game";
  }

  private warn(message: string): void {
    // A broken helper fails every poll: say it once.
    if (message === this.lastError) return;
    this.lastError = message;
    this.options.log?.warn(`[steam] game detection failed: ${message}`);
  }

  private async check(): Promise<void> {
    const result = await this.options.helper.getSteamRunningAppId();
    if (!result.supported) return;
    // Ids of non-Steam games have the high bit set and may arrive signed.
    const appid = result.runningAppId >>> 0;
    if (appid === 0) {
      if (this.appid !== 0) await this.exit();
      // Tells clients that games are detected on this appliance.
      else if (result.steamInstalled && this.options.state.getState().gaming === undefined) {
        this.options.state.setGaming(null);
      }
    } else if (appid !== this.appid) {
      await this.enter(appid);
    }
  }

  private async enter(appid: number): Promise<void> {
    const startedAt = new Date(this.now()).toISOString();
    let game: { title: string | null; accountId: string | null } = { title: null, accountId: null };
    try {
      game = await this.options.describeGame(appid);
    } catch (e) {
      this.warn(errMsg(e));
    }
    // Stopped while looking the game up: nothing would release it again.
    if (this.stopped) return;
    this.appid = appid;
    this.options.focusGuard.suspend();
    this.options.activity.setInhibitor("gaming", true, "Steam game running");
    this.options.state.setGaming({
      running_appid: appid,
      title: game.title,
      started_at: startedAt,
      source: "steam",
      account_id: game.accountId,
    });
    // On the Windows desktop the game is the viewer's own business: afterwards the desktop stays, not the launcher.
    if (this.options.state.getState().active_app !== "desktop") this.options.state.setActiveApp("steam_game");
  }

  private release(): void {
    this.appid = 0;
    this.options.state.setGaming(null);
    this.options.activity.setInhibitor("gaming", false);
    this.options.focusGuard.resume();
  }

  private async exit(): Promise<void> {
    this.release();
    // Somebody who switched to another app during the game stays there.
    if (this.steamOnScreen()) {
      try {
        await this.options.returnToApp(this.options.returnTo);
      } catch (e) {
        this.options.log?.warn(`[steam] returning after the game failed: ${errMsg(e)}`);
        if (this.options.state.getState().active_app === "steam_game") this.options.state.setActiveApp("launcher");
      }
    }
    this.options.onGameExit?.();
  }
}
