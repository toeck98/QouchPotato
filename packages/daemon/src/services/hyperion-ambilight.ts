import { EventEmitter } from "node:events";
import type { QouchPotatoConfig } from "../config/index.js";
import type { StateStore } from "../state/state-store.js";
import type { AmbilightMode, AmbilightState, AppId, MediaPlaybackState, RgbColor } from "../state/types.js";
import type { FetchLike } from "./vpn-nordvpn.js";

/**
 * Hyperion.NG / HyperHDR JSON-RPC client (`POST <json_rpc_url>`).
 *
 * Keeps `StateStore.ambilight` in sync (serverinfo polling), offers the control commands behind
 * `POST /api/v1/ambilight/state` and the CEC / playback auto-sync hooks.
 */

export type AmbilightComponent = "ALL" | "LEDDEVICE" | "GRABBER";

/** Default warm white used for the bias light. */
export const DEFAULT_BIAS_LIGHT_COLOR: RgbColor = [255, 214, 170];
/** Priority used for colours/effects set by QouchPotato (screen grabbers use 240+, lower wins). */
export const HYPERION_PRIORITY = 50;
const ORIGIN = "QouchPotato";

/** Component names of Hyperion.NG / HyperHDR that represent a screen grabber. */
const GRABBER_COMPONENTS = new Set(["GRABBER", "VIDEOGRABBER", "SYSTEMGRABBER"]);

export interface AmbilightPatch {
  enabled?: boolean;
  brightness?: number;
  mode?: AmbilightMode;
  effect?: string;
  color_rgb?: RgbColor | number[];
}

export interface ModeOptions {
  effect?: string;
  color_rgb?: RgbColor | number[];
}

export type HyperionErrorCode = "disabled" | "unreachable" | "rpc_error" | "invalid_argument" | "disposed";

export class HyperionError extends Error {
  constructor(
    readonly code: HyperionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "HyperionError";
  }
}

export interface HyperionEvents {
  status: [state: AmbilightState];
  hyperion_error: [error: Error];
}

export interface HyperionDeps {
  state: StateStore;
  fetch?: FetchLike;
  /** `token` (Hyperion default: `Authorization: token <t>`) or `bearer`. */
  authScheme?: "token" | "bearer";
  requestTimeoutMs?: number;
}

/** Minimal interface of the CEC service needed for auto-sync (see `CecSimplinkService`). */
export interface TvPowerEmitter {
  on(event: "tv_standby" | "tv_wake", listener: () => void): unknown;
  off(event: "tv_standby" | "tv_wake", listener: () => void): unknown;
}

// ---------------------------------------------------------------------------
// serverinfo parsing (pure)
// ---------------------------------------------------------------------------

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function toRgb(v: unknown): RgbColor | null {
  if (Array.isArray(v) && v.length >= 3 && v.slice(0, 3).every((n) => typeof n === "number" && Number.isFinite(n))) {
    return [v[0], v[1], v[2]].map((n) => Math.max(0, Math.min(255, Math.round(n as number)))) as unknown as RgbColor;
  }
  return null;
}

/** Converts a Hyperion `serverinfo` response `info` object into the ambilight state fields. */
export function parseServerInfo(info: unknown): Omit<AmbilightState, "reachable"> {
  if (!isObj(info)) throw new Error("serverinfo: missing info object");
  const components = new Map<string, boolean>();
  if (Array.isArray(info.components)) {
    for (const c of info.components) {
      if (isObj(c) && typeof c.name === "string" && typeof c.enabled === "boolean") components.set(c.name, c.enabled);
    }
  }
  const all = components.get("ALL") ?? true;
  const led = components.get("LEDDEVICE") ?? true;
  const grabber = [...components].some(([name, on]) => GRABBER_COMPONENTS.has(name) && on);
  const enabled = all && led;

  let brightness = 100;
  if (
    Array.isArray(info.adjustment) &&
    isObj(info.adjustment[0]) &&
    typeof info.adjustment[0].brightness === "number"
  ) {
    brightness = Math.max(0, Math.min(100, info.adjustment[0].brightness));
  }

  // Visible priority with the lowest number wins in Hyperion.
  let active: Record<string, unknown> | null = null;
  if (Array.isArray(info.priorities)) {
    for (const p of info.priorities) {
      if (!isObj(p) || p.visible !== true || typeof p.priority !== "number") continue;
      if (active === null || p.priority < (active.priority as number)) active = p;
    }
  }

  let mode: AmbilightMode = "ambilight";
  let activeEffect: string | null = null;
  let color: RgbColor | null = null;
  if (!enabled) {
    mode = "off";
  } else if (active) {
    const component = typeof active.componentId === "string" ? active.componentId : "";
    if (component === "COLOR") {
      mode = "bias_light";
      color = toRgb(isObj(active.value) ? active.value.RGB : null);
    } else if (component === "EFFECT") {
      mode = "effect";
      activeEffect = typeof active.owner === "string" ? active.owner : null;
    }
  }
  return {
    enabled,
    grabber_active: grabber,
    brightness,
    mode,
    active_effect: activeEffect,
    color_rgb: color,
  };
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

interface SavedLighting {
  mode: AmbilightMode;
  effect: string | null;
  color: RgbColor | null;
}

export class HyperionAmbilightService extends EventEmitter<HyperionEvents> {
  private readonly cfg: QouchPotatoConfig["hyperion"];
  private readonly state: StateStore;
  private readonly fetchFn: FetchLike;
  private readonly authScheme: "token" | "bearer";
  private readonly requestTimeoutMs: number;

  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private polling = false;
  private disposed = false;
  private instanceSelected = false;
  private saved: SavedLighting | null = null;
  private lastMedia: MediaPlaybackState;
  private lastApp: AppId;
  private cleanups: (() => void)[] = [];

  constructor(config: Pick<QouchPotatoConfig, "hyperion">, deps: HyperionDeps) {
    super();
    this.cfg = config.hyperion;
    this.state = deps.state;
    this.fetchFn = deps.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.authScheme = deps.authScheme ?? "token";
    this.requestTimeoutMs = deps.requestTimeoutMs ?? 3000;
    this.lastMedia = this.state.getState().media.state;
    this.lastApp = this.state.getState().active_app;
  }

  get enabled(): boolean {
    return this.cfg.enabled;
  }

  // ---- lifecycle ----------------------------------------------------------

  /** Starts serverinfo polling (immediate first poll). No-op when disabled. */
  async start(): Promise<void> {
    if (!this.cfg.enabled) {
      this.state.updateAmbilight({ reachable: false });
      return;
    }
    if (this.disposed || this.polling) return;
    this.polling = true;
    await this.pollOnce();
  }

  /** Stops polling and detaches all `attach*` bindings. */
  stop(): void {
    this.polling = false;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    for (const c of this.cleanups.splice(0)) c();
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    this.removeAllListeners();
  }

  private async pollOnce(): Promise<void> {
    await this.refreshStatus();
    if (!this.polling || this.disposed) return;
    this.pollTimer = setTimeout(() => void this.pollOnce(), this.cfg.poll_interval_ms);
    this.pollTimer.unref?.();
  }

  /** Reads `serverinfo` and updates the state. Returns `null` if disabled/unreachable (never throws). */
  async refreshStatus(): Promise<AmbilightState | null> {
    if (!this.cfg.enabled) {
      this.state.updateAmbilight({ reachable: false });
      return null;
    }
    try {
      const res = await this.rpc({ command: "serverinfo" });
      const parsed = parseServerInfo(res.info);
      this.state.updateAmbilight({ ...parsed, reachable: true });
      const snapshot = { ...this.state.getState().ambilight };
      this.emit("status", snapshot);
      return snapshot;
    } catch (err) {
      this.state.updateAmbilight({ reachable: false });
      this.emit("hyperion_error", err as Error);
      return null;
    }
  }

  // ---- JSON-RPC -----------------------------------------------------------

  private headers(): Record<string, string> {
    const h: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
    };
    if (this.cfg.token !== "") {
      h.Authorization = this.authScheme === "bearer" ? `Bearer ${this.cfg.token}` : `token ${this.cfg.token}`;
    }
    return h;
  }

  private async post(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await this.fetchFn(this.cfg.json_rpc_url, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
    } catch (err) {
      this.instanceSelected = false;
      throw new HyperionError("unreachable", `Hyperion not reachable: ${(err as Error).message}`);
    }
    if (!res.ok) throw new HyperionError("unreachable", `Hyperion HTTP ${res.status}`);
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      throw new HyperionError("rpc_error", "Hyperion returned invalid JSON");
    }
    if (!isObj(json)) throw new HyperionError("rpc_error", "Hyperion returned an unexpected response");
    if (json.success === false) {
      throw new HyperionError(
        "rpc_error",
        `Hyperion ${String(body.command)} failed: ${String(json.error ?? "unknown error")}`,
      );
    }
    return json;
  }

  /**
   * Sends one JSON-RPC command. If a non-default instance is configured, `instance/switchTo` is sent first
   * (once per connection phase). Note: Hyperion's plain HTTP endpoint may treat every request as a new session.
   */
  async rpc(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.cfg.enabled) throw new HyperionError("disabled", "Hyperion integration is disabled");
    if (this.disposed) throw new HyperionError("disposed", "HyperionAmbilightService is disposed");
    if (!this.instanceSelected && this.cfg.instance !== 0 && body.command !== "instance") {
      await this.switchInstance(this.cfg.instance);
    }
    return this.post(body);
  }

  async switchInstance(instance: number): Promise<void> {
    if (!Number.isInteger(instance) || instance < 0)
      throw new HyperionError("invalid_argument", "instance must be an integer >= 0");
    await this.rpc({ command: "instance", subcommand: "switchTo", instance });
    this.instanceSelected = true;
  }

  // ---- commands -----------------------------------------------------------

  async setComponentState(component: AmbilightComponent, state: boolean): Promise<void> {
    await this.rpc({ command: "componentstate", componentstate: { component, state } });
    await this.refreshStatus();
  }

  private async sendComponent(component: AmbilightComponent, state: boolean): Promise<void> {
    await this.rpc({ command: "componentstate", componentstate: { component, state } });
  }

  /** `true`: ALL + LEDDEVICE on; `false`: LEDDEVICE off (API/grabber stay reachable). */
  async setEnabled(enabled: boolean): Promise<AmbilightState | null> {
    if (enabled) {
      await this.sendComponent("ALL", true);
      await this.sendComponent("LEDDEVICE", true);
    } else {
      await this.sendComponent("LEDDEVICE", false);
    }
    return this.refreshStatus();
  }

  async toggle(): Promise<AmbilightState | null> {
    const current = this.state.getState().ambilight;
    return this.setEnabled(!current.enabled);
  }

  async setBrightness(brightness: number): Promise<AmbilightState | null> {
    validateBrightness(brightness);
    await this.rpc({ command: "adjustment", adjustment: { brightness: Math.round(brightness) } });
    return this.refreshStatus();
  }

  /** Clears a priority (default: QouchPotato's own); `-1` clears everything. */
  async clear(priority: number = HYPERION_PRIORITY): Promise<void> {
    if (!Number.isInteger(priority)) throw new HyperionError("invalid_argument", "priority must be an integer");
    await this.rpc({ command: "clear", priority });
  }

  async setMode(mode: AmbilightMode, options: ModeOptions = {}): Promise<AmbilightState | null> {
    switch (mode) {
      case "ambilight":
        await this.sendComponent("ALL", true);
        await this.sendComponent("LEDDEVICE", true);
        await this.sendComponent("GRABBER", true);
        await this.clear(HYPERION_PRIORITY); // let the screen grabber win again
        break;
      case "bias_light": {
        const color = options.color_rgb === undefined ? DEFAULT_BIAS_LIGHT_COLOR : validateRgb(options.color_rgb);
        await this.sendComponent("ALL", true);
        await this.sendComponent("LEDDEVICE", true);
        await this.rpc({ command: "color", color, priority: HYPERION_PRIORITY, origin: ORIGIN });
        break;
      }
      case "effect": {
        const name = options.effect?.trim();
        if (!name) throw new HyperionError("invalid_argument", "mode 'effect' requires an effect name");
        await this.sendComponent("ALL", true);
        await this.sendComponent("LEDDEVICE", true);
        await this.rpc({
          command: "effect",
          effect: { name },
          priority: HYPERION_PRIORITY,
          origin: ORIGIN,
        });
        break;
      }
      case "off":
        await this.sendComponent("LEDDEVICE", false);
        break;
      default:
        throw new HyperionError("invalid_argument", `Unknown ambilight mode "${String(mode)}"`);
    }
    return this.refreshStatus();
  }

  /** Central entry for REST / WebSocket / MQTT (`POST /api/v1/ambilight/state`). */
  async applyState(patch: AmbilightPatch): Promise<AmbilightState | null> {
    if (patch.brightness !== undefined) validateBrightness(patch.brightness);
    if (patch.color_rgb !== undefined) validateRgb(patch.color_rgb);
    if (patch.mode === "effect" && !(patch.effect ?? "").trim()) {
      throw new HyperionError("invalid_argument", "mode 'effect' requires an effect name");
    }

    if (patch.enabled === false) {
      await this.setEnabled(false);
    } else if (patch.mode !== undefined) {
      await this.setMode(patch.mode, { effect: patch.effect, color_rgb: patch.color_rgb });
    } else if (patch.effect !== undefined) {
      await this.setMode("effect", { effect: patch.effect });
    } else if (patch.color_rgb !== undefined) {
      await this.setMode("bias_light", { color_rgb: patch.color_rgb });
    } else if (patch.enabled === true) {
      await this.setEnabled(true);
    }
    if (patch.brightness !== undefined) await this.setBrightness(patch.brightness);
    return this.refreshStatus();
  }

  // ---- auto-sync ----------------------------------------------------------

  private autoSync(flag: "off_on_tv_standby" | "on_on_tv_wake" | "on_on_playback"): boolean {
    return this.cfg.enabled && !this.disposed && this.cfg.auto_sync.enabled && this.cfg.auto_sync[flag];
  }

  /** TV went to standby: remembers the current lighting and turns the LEDs off. Returns whether it acted. */
  async handleTvStandby(): Promise<boolean> {
    if (!this.autoSync("off_on_tv_standby")) return false;
    const a = this.state.getState().ambilight;
    if (a.enabled) {
      this.saved = {
        mode: a.mode,
        effect: a.active_effect,
        color: a.color_rgb ? ([...a.color_rgb] as unknown as RgbColor) : null,
      };
    }
    await this.setEnabled(false);
    return true;
  }

  /** TV woke up: restores the lighting from before standby (default: ambilight). */
  async handleTvWake(): Promise<boolean> {
    if (!this.autoSync("on_on_tv_wake")) return false;
    const saved = this.saved;
    this.saved = null;
    // An effect whose name Hyperion did not report cannot be restarted: fall back to plain "LEDs on".
    if (saved && saved.mode !== "off" && (saved.mode !== "effect" || saved.effect)) {
      await this.setMode(saved.mode, {
        effect: saved.effect ?? undefined,
        color_rgb: saved.color ?? undefined,
      });
    } else {
      await this.setEnabled(true);
    }
    return true;
  }

  /** Turns the LEDs on when playback starts (transition into `playing`). Returns whether it acted. */
  async handleMediaStateChange(mediaState: MediaPlaybackState): Promise<boolean> {
    const previous = this.lastMedia;
    this.lastMedia = mediaState;
    if (mediaState !== "playing" || previous === "playing") return false;
    if (!this.autoSync("on_on_playback")) return false;
    if (this.state.getState().ambilight.enabled) return false;
    await this.setEnabled(true);
    return true;
  }

  /**
   * Applies the configured `gaming_mode` default when entering a gaming app (`steam` or `emulationstation`).
   * Only acts on the transition into the gaming app so manual user overrides during gaming are never overwritten.
   */
  async handleActiveAppChange(app: AppId): Promise<boolean> {
    const previous = this.lastApp;
    this.lastApp = app;
    const isGaming = app === "steam" || app === "emulationstation";
    if (!isGaming || previous === app) return false;
    if (!this.cfg.enabled || this.disposed || !this.cfg.auto_sync.enabled) return false;
    const mode = this.cfg.auto_sync.gaming_mode;
    if (mode === "keep") return false;
    if (mode === "ambilight") {
      await this.setMode("ambilight");
      return true;
    }
    await this.setEnabled(false);
    return true;
  }

  /** Binds `tv_standby` / `tv_wake` of the CEC service. Returns the unsubscribe (also run by stop()). */
  attachCec(cec: TvPowerEmitter): () => void {
    const onStandby = (): void => void this.handleTvStandby().catch((e) => this.emit("hyperion_error", e as Error));
    const onWake = (): void => void this.handleTvWake().catch((e) => this.emit("hyperion_error", e as Error));
    cec.on("tv_standby", onStandby);
    cec.on("tv_wake", onWake);
    return this.track(() => {
      cec.off("tv_standby", onStandby);
      cec.off("tv_wake", onWake);
    });
  }

  /** Reacts to `media.state` and `active_app` changes of the StateStore. Returns the unsubscribe (also run by stop()). */
  attachStateStore(): () => void {
    this.lastMedia = this.state.getState().media.state;
    this.lastApp = this.state.getState().active_app;
    const unsubscribe = this.state.subscribe((event) => {
      const nextMedia = event.diff.media?.state;
      if (nextMedia !== undefined) {
        void this.handleMediaStateChange(nextMedia).catch((e) => this.emit("hyperion_error", e as Error));
      }
      const nextApp = event.diff.active_app;
      if (nextApp !== undefined) {
        void this.handleActiveAppChange(nextApp).catch((e) => this.emit("hyperion_error", e as Error));
      }
    });
    return this.track(unsubscribe);
  }

  private track(cleanup: () => void): () => void {
    let done = false;
    const wrapped = (): void => {
      if (done) return;
      done = true;
      cleanup();
      this.cleanups = this.cleanups.filter((c) => c !== wrapped);
    };
    this.cleanups.push(wrapped);
    return wrapped;
  }
}

function validateBrightness(b: unknown): number {
  if (typeof b !== "number" || !Number.isFinite(b) || b < 0 || b > 100) {
    throw new HyperionError("invalid_argument", `brightness must be a number between 0 and 100 (got ${String(b)})`);
  }
  return b;
}

function validateRgb(c: unknown): number[] {
  if (
    !Array.isArray(c) ||
    c.length !== 3 ||
    !c.every((n) => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 255)
  ) {
    throw new HyperionError("invalid_argument", "color_rgb must be [r, g, b] with integers 0..255");
  }
  return [...c];
}
