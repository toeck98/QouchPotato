import type { AmbientState, RgbColor } from "@qouchpotato/protocol";
import type { SettingsStore } from "../core/settings-store.js";
import type { WinHelperClient } from "../platform/win-helper-client.js";
import type { StateStore } from "../state/state-store.js";
import type { ActivityTracker, HardInhibitor } from "./activity-tracker.js";
import type { HyperionAmbilightService } from "./hyperion-ambilight.js";

/**
 * The screensaver: starts once nobody used the appliance for a while and nothing speaks against it, ends with the
 * next input. The launcher draws it (`state.ambient`); this service decides, switches the light behind the TV,
 * keeps Windows from turning the display off, and puts the TV into standby after a long time.
 */

const TICK_MS = 1_000;
/** Releasing the key that started the screensaver is no reason to end it. */
const START_GRACE_MS = 1_500;
/** A trailer that has to make room fades out … */
export const AMBIENT_FADE_MS = 800;
/** … and after every trailer the menu rests for a moment before the screensaver starts. */
export const AMBIENT_REST_MS = 3_000;
/** Not even a start by hand goes over these. */
const BLOCKING: readonly HardInhibitor[] = ["gaming", "foreground_media", "tv_standby", "steam_switch", "pairing"];

export class AmbientBlockedError extends Error {
  readonly status = 409;
  readonly code = "ambient_blocked";
}

const BLOCKED_BY: Partial<Record<HardInhibitor, string>> = {
  gaming: "Gerade läuft ein Spiel.",
  foreground_media: "Gerade läuft eine Wiedergabe.",
  tv_standby: "Der Fernseher ist aus.",
  steam_switch: "Gerade wird das Steam-Konto gewechselt.",
  pairing: "Gerade wird ein Gerät gekoppelt.",
};

export interface AmbientServiceOptions {
  settings: SettingsStore;
  state: StateStore;
  activity: ActivityTracker;
  hyperion: Pick<HyperionAmbilightService, "borrow" | "giveBack">;
  helper: Partial<Pick<WinHelperClient, "setExecutionState">> | null;
  /** Brings the launcher to the front. */
  showLauncher: () => Promise<unknown>;
  tvStandby: () => Promise<unknown>;
  /** Asks the launcher to fade out its trailer; resolves once that is done or takes too long. */
  releasePreviews: (fadeMs: number) => Promise<unknown>;
  now?: () => number;
  setInterval?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval?: (handle: ReturnType<typeof setInterval>) => void;
  log?: { info(message: string): void; warn(message: string): void };
}

export class AmbientService {
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private active: { reason: "idle" | "manual"; since: number } | null = null;
  private starting = false;
  /** After a failed start. */
  private retryAt = 0;
  private standbyAsked = false;
  /** When a trailer that played for too long was asked to end. */
  private releasedAt: number | null = null;

  constructor(private readonly options: AmbientServiceOptions) {
    this.now = options.now ?? Date.now;
  }

  start(): void {
    if (this.timer) return;
    this.timer = (this.options.setInterval ?? setInterval)(() => this.check(), TICK_MS);
    (this.timer as { unref?: () => void }).unref?.();
    this.publish();
  }

  /** Ends the screensaver and gives the light back. */
  async dispose(): Promise<void> {
    if (this.timer) (this.options.clearInterval ?? clearInterval)(this.timer);
    this.timer = null;
    await this.end();
  }

  /** Started by a person. Rejects with {@link AmbientBlockedError}. */
  async begin(): Promise<void> {
    if (this.active) return;
    // Starting it would bring the launcher back over the desktop.
    if (this.onDesktop()) throw new AmbientBlockedError("Der Windows-Desktop ist geöffnet.");
    const blocked = this.inhibitors().find((kind) => (BLOCKING as string[]).includes(kind)) as
      | HardInhibitor
      | undefined;
    if (blocked) throw new AmbientBlockedError(BLOCKED_BY[blocked]);
    await this.enter("manual");
  }

  /** Ended by a person. */
  async finish(): Promise<void> {
    this.options.activity.recordActivity("ui");
    await this.end();
  }

  /** Somebody uses the appliance from elsewhere (TV remote, phone, Home Assistant). */
  onActivity(): void {
    if (this.active && this.touched()) void this.end();
  }

  /** Average colour of the current photo. */
  async setColor(color: RgbColor): Promise<void> {
    if (this.active && this.lighting() === "palette") await this.light("palette", color);
  }

  /** Compares idle time and inhibitors with the settings. */
  check(): void {
    const { ambient } = this.options.settings.get();
    if (this.active) {
      if (this.touched() || this.mustEnd()) void this.end();
      else if (
        ambient.tv_standby_after_min > 0 &&
        !this.standbyAsked &&
        this.now() - this.active.since >= ambient.tv_standby_after_min * 60_000
      ) {
        this.standbyAsked = true;
        this.options.log?.info("[ambient] nobody is here, TV standby");
        this.options.tvStandby().catch((e) => this.warn("TV standby", e));
      }
    } else if (
      !ambient.enabled ||
      this.now() < this.retryAt ||
      this.inhibitors().length > 0 ||
      !this.options.activity.isIdleFor(ambient.idle_start_minutes * 60_000)
    ) {
      this.releasedAt = null;
    } else if (this.trailerIsOver()) {
      this.enter("idle").catch((e) => {
        this.retryAt = this.now() + 60_000;
        this.warn("start", e);
      });
    }
    this.publish();
  }

  // ---- internals ---------------------------------------------------------------

  /**
   * No trailer, or it ended a moment ago. One that played for longer than the activity tracker lets it defer the
   * screensaver is asked to end; if the launcher does not react, the screensaver starts nevertheless.
   */
  private trailerIsOver(): boolean {
    const { preview } = this.options.state.getState();
    const pause = AMBIENT_FADE_MS + AMBIENT_REST_MS;
    if (preview?.phase === "playing" || preview?.phase === "cinema") {
      if (this.releasedAt === null) {
        this.releasedAt = this.now();
        this.options.log?.info("[ambient] the trailer makes room");
        this.release().catch(() => {});
      }
      return this.now() - this.releasedAt >= pause;
    }
    return !preview || this.now() - Date.parse(preview.since) >= pause;
  }

  private async release(): Promise<void> {
    await this.options.releasePreviews(AMBIENT_FADE_MS).catch((e) => this.warn("trailer", e));
  }

  private async enter(reason: "idle" | "manual"): Promise<void> {
    if (this.active || this.starting) return;
    this.starting = true;
    try {
      const { active_app, preview } = this.options.state.getState();
      if (active_app !== "launcher") await this.options.showLauncher();
      else if (reason === "manual" && preview && preview.phase !== "idle") await this.release();
    } finally {
      this.starting = false;
    }
    // Waiting for the launcher takes a moment; somebody may have come back.
    if (this.onDesktop() || (reason === "idle" && this.inhibitors().length > 0)) return;
    this.active = { reason, since: this.now() };
    this.releasedAt = null;
    this.standbyAsked = false;
    this.options.log?.info(`[ambient] started (${reason})`);
    this.publish();
    this.keepDisplayOn(true);
    // The palette needs the first photo.
    if (this.lighting() !== "palette") await this.light(this.lighting());
  }

  private async end(): Promise<void> {
    if (!this.active) return;
    this.active = null;
    this.options.log?.info("[ambient] ended");
    this.publish();
    this.keepDisplayOn(false);
    await this.options.hyperion.giveBack().catch((e) => this.warn("light", e));
  }

  private lighting(): ReturnType<SettingsStore["get"]>["ambient"]["ambilight"] {
    return this.options.settings.get().ambient.ambilight;
  }

  private async light(mode: ReturnType<AmbientService["lighting"]>, color?: RgbColor): Promise<void> {
    const { hyperion } = this.options;
    try {
      if (mode === "grabber") await hyperion.borrow("ambilight");
      else if (mode === "bias_light" || mode === "off") await hyperion.borrow(mode);
      else if (mode === "palette" && color) await hyperion.borrow("bias_light", { color_rgb: color });
    } catch (e) {
      this.warn("light", e);
    }
  }

  private keepDisplayOn(on: boolean): void {
    this.options.helper
      ?.setExecutionState?.({ keepAwake: on, keepDisplayOn: on })
      .catch((e) => this.warn("display power", e));
  }

  /** What speaks against starting now. */
  private inhibitors(): string[] {
    const { hard_inhibitors, effective_soft_inhibitors } = this.options.activity.getSnapshot();
    const anywhere = !this.options.settings.get().ambient.only_in_launcher;
    return [
      ...hard_inhibitors.map((h) => h.kind).filter((kind) => !(anywhere && kind === "active_app_not_launcher")),
      ...effective_soft_inhibitors,
      // Regardless of `only_in_launcher`.
      ...(this.onDesktop() ? ["desktop"] : []),
    ];
  }

  private onDesktop(): boolean {
    return this.options.state.getState().active_app === "desktop";
  }

  /** The block by hand only concerns the automatic start. */
  private mustEnd(): boolean {
    if (this.onDesktop()) return true;
    const { hard_inhibitors } = this.options.activity.getSnapshot();
    return hard_inhibitors.some(({ kind }) => kind !== "manual" || this.active?.reason === "idle");
  }

  private touched(): boolean {
    const last = this.options.activity.getSnapshot().last_activity_at;
    return this.active !== null && last - this.active.since > START_GRACE_MS;
  }

  private publish(): void {
    const { active } = this;
    const value: AmbientState = {
      active: active !== null,
      reason: active?.reason ?? null,
      since: active ? new Date(active.since).toISOString() : null,
      inhibited_by: active ? [] : this.inhibitors(),
    };
    this.options.state.setAmbient(value);
  }

  private warn(what: string, e: unknown): void {
    this.options.log?.warn(`[ambient] ${what} failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}
