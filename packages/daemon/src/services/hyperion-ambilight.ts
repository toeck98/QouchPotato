import { EventEmitter } from "node:events";
import { isGamingApp } from "@qouchpotato/protocol";
import type { QouchPotatoConfig } from "../config/index.js";
import type { StateStore } from "../state/state-store.js";
import type { AmbilightMode, AmbilightState, AppId, MediaPlaybackState, RgbColor } from "../state/types.js";
import {
  HttpHyperionTransport,
  HyperionError,
  WebSocketHyperionTransport,
  toWebSocketUrl,
  type HyperionAuthScheme,
  type HyperionTransport,
} from "./hyperion-transport.js";
import type { FetchLike } from "./vpn-nordvpn.js";

export * from "./hyperion-transport.js";

/**
 * Hyperion.NG / HyperHDR JSON-RPC client (`POST <json_rpc_url>`).
 *
 * Keeps `StateStore.ambilight` in sync (serverinfo polling), offers the control commands behind
 * `POST /api/v1/ambilight/state` and the CEC / playback auto-sync hooks.
 */

/** `GRABBER` is the Hyperion.NG name; HyperHDR / newer builds use e.g. `SYSTEMGRABBER`, `VIDEOGRABBER`, `V4L`. */
export type AmbilightComponent = "ALL" | "LEDDEVICE" | "GRABBER" | (string & {});

/** Default warm white used for the bias light. */
export const DEFAULT_BIAS_LIGHT_COLOR: RgbColor = [255, 214, 170];
/** Priority used for colours/effects set by QouchPotato (screen grabbers use 240+, lower wins). */
export const HYPERION_PRIORITY = 50;
const ORIGIN = "QouchPotato";

/** Component names of Hyperion.NG / HyperHDR that represent a screen/video grabber (detected dynamically). */
const GRABBER_COMPONENT_RE = /GRABBER|CAPTURE|^V4L$/i;
/** Used for "ambilight" mode when `serverinfo` did not list any grabber component. */
const DEFAULT_GRABBER_COMPONENT = "GRABBER";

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

export interface HyperionEvents {
  status: [state: AmbilightState];
  hyperion_error: [error: Error];
}

export interface HyperionDeps {
  state: StateStore;
  /** Custom transport (tests). Takes precedence over `transport` / `fetch`. */
  hyperionTransport?: HyperionTransport;
  /**
   * `websocket` (default): persistent session-bound connection with auto-reconnect.
   * `http`: stateless POST per command. Default is `http` when a custom `fetch` is injected.
   */
  transport?: "websocket" | "http";
  /** WebSocket URL override. Default: derived from `hyperion.json_rpc_url`. */
  webSocketUrl?: string;
  /** First WebSocket reconnect delay (doubles up to 30 s). Default 1000 ms. */
  reconnectDelayMs?: number;
  fetch?: FetchLike;
  /** `token` (Hyperion default: `Authorization: token <t>`) or `bearer`. */
  authScheme?: HyperionAuthScheme;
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
  const grabber = [...components].some(([name, on]) => GRABBER_COMPONENT_RE.test(name) && on);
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
    effects: parseEffects(info.effects),
  };
}

/** Names of all grabber components `serverinfo.components` lists (Hyperion.NG: GRABBER/V4L, HyperHDR: SYSTEMGRABBER…). */
export function grabberComponentNames(info: unknown): string[] {
  if (!isObj(info) || !Array.isArray(info.components)) return [];
  const names: string[] = [];
  for (const c of info.components) {
    if (isObj(c) && typeof c.name === "string" && GRABBER_COMPONENT_RE.test(c.name)) names.push(c.name);
  }
  return [...new Set(names)];
}

/** Effect names of `serverinfo.effects` (`[{ name, … }]`, plain strings tolerated), de-duplicated, order kept. */
export function parseEffects(effects: unknown): string[] {
  if (!Array.isArray(effects)) return [];
  const names: string[] = [];
  for (const e of effects) {
    const name = typeof e === "string" ? e : isObj(e) && typeof e.name === "string" ? e.name : "";
    if (name.trim() !== "") names.push(name);
  }
  return [...new Set(names)];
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
  private readonly transport: HyperionTransport;
  /** Grabber component names reported by the last `serverinfo` (empty = unknown). */
  private grabberComponents: string[] = [];

  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private polling = false;
  private disposed = false;
  private saved: SavedLighting | null = null;
  /** Lighting to go back to after {@link borrow}. */
  private borrowed: SavedLighting | null = null;
  private givingBack: Promise<unknown> = Promise.resolve();
  private lastMedia: MediaPlaybackState;
  private lastApp: AppId;
  private cleanups: (() => void)[] = [];

  constructor(config: Pick<QouchPotatoConfig, "hyperion">, deps: HyperionDeps) {
    super();
    this.cfg = config.hyperion;
    this.state = deps.state;
    const timeoutMs = deps.requestTimeoutMs ?? 3000;
    const authScheme = deps.authScheme ?? "token";
    const kind = deps.transport ?? (deps.fetch ? "http" : "websocket");
    this.transport =
      deps.hyperionTransport ??
      (kind === "http"
        ? new HttpHyperionTransport({
            url: this.cfg.json_rpc_url,
            token: this.cfg.token,
            authScheme,
            timeoutMs,
            instance: this.cfg.instance,
            ...(deps.fetch ? { fetch: deps.fetch } : {}),
          })
        : new WebSocketHyperionTransport({
            url: deps.webSocketUrl ?? toWebSocketUrl(this.cfg.json_rpc_url),
            token: this.cfg.token,
            authScheme,
            timeoutMs,
            instance: this.cfg.instance,
            ...(deps.reconnectDelayMs !== undefined ? { reconnectDelayMs: deps.reconnectDelayMs } : {}),
            onError: (e) => this.emit("hyperion_error", e),
          }));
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
    this.transport.close();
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
      this.grabberComponents = grabberComponentNames(res.info);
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

  /** Transport in use (`websocket` or `http`). */
  get transportKind(): HyperionTransport["kind"] {
    return this.transport.kind;
  }

  /**
   * Sends one JSON-RPC command through the transport. The configured instance is selected per session
   * (WebSocket: after every (re)connect; HTTP: before the first command).
   */
  async rpc(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.cfg.enabled) throw new HyperionError("disabled", "Hyperion integration is disabled");
    if (this.disposed) throw new HyperionError("disposed", "HyperionAmbilightService is disposed");
    return this.transport.request(body);
  }

  async switchInstance(instance: number): Promise<void> {
    if (!Number.isInteger(instance) || instance < 0)
      throw new HyperionError("invalid_argument", "instance must be an integer >= 0");
    await this.rpc({ command: "instance", subcommand: "switchTo", instance });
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
        // Grabber component names differ (Hyperion.NG: GRABBER/V4L, HyperHDR: SYSTEMGRABBER/VIDEOGRABBER).
        for (const grabber of this.grabberComponents.length > 0
          ? this.grabberComponents
          : [DEFAULT_GRABBER_COMPONENT]) {
          await this.sendComponent(grabber, true);
        }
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

  /**
   * Changes the light for a while. Light that is off stays off: somebody wanted it that way. {@link giveBack}
   * restores what was there before the first call.
   */
  async borrow(mode: AmbilightMode, options: ModeOptions = {}): Promise<void> {
    const current = this.state.getState().ambilight;
    if (!this.cfg.enabled || this.disposed || !current.reachable) return;
    if (!this.borrowed && !current.enabled) return;
    this.borrowed ??= this.currentLighting();
    await this.setMode(mode, options);
  }

  async giveBack(): Promise<void> {
    const { borrowed } = this;
    this.borrowed = null;
    if (!borrowed) return;
    const done = this.restore(borrowed);
    this.givingBack = done.catch(() => {});
    await done;
  }

  private currentLighting(): SavedLighting {
    const { mode, active_effect, color_rgb } = this.state.getState().ambilight;
    return { mode, effect: active_effect, color: color_rgb ? ([...color_rgb] as unknown as RgbColor) : null };
  }

  private async restore(saved: SavedLighting | null): Promise<void> {
    // An effect whose name Hyperion did not report cannot be restarted: fall back to plain "LEDs on".
    if (saved && saved.mode !== "off" && (saved.mode !== "effect" || saved.effect)) {
      await this.setMode(saved.mode, {
        effect: saved.effect ?? undefined,
        color_rgb: saved.color ?? undefined,
      });
    } else {
      await this.setEnabled(true);
    }
  }

  /** Central entry for REST / WebSocket / MQTT (`POST /api/v1/ambilight/state`). */
  async applyState(patch: AmbilightPatch): Promise<AmbilightState | null> {
    // The command that ended the screensaver wins over the light it brings back.
    await this.givingBack;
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
    if (this.borrowed) this.saved = this.borrowed;
    else if (a.enabled) this.saved = this.currentLighting();
    this.borrowed = null;
    await this.setEnabled(false);
    return true;
  }

  /** TV woke up: restores the lighting from before standby (default: ambilight). */
  async handleTvWake(): Promise<boolean> {
    if (!this.autoSync("on_on_tv_wake")) return false;
    const saved = this.saved;
    this.saved = null;
    await this.restore(saved);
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
   * Applies the configured `gaming_mode` default when entering a gaming app (`steam`, `steam_game`,
   * `emulationstation` or `moonlight`). Big Picture and a game started from it are one gaming session.
   * Only acts on the transition into the gaming app so manual user overrides during gaming are never overwritten.
   */
  async handleActiveAppChange(app: AppId): Promise<boolean> {
    const previous = this.lastApp;
    this.lastApp = app;
    const isSteam = (id: AppId): boolean => id === "steam" || id === "steam_game";
    const isGaming = isGamingApp(app);
    if (!isGaming || previous === app || (isSteam(app) && isSteam(previous))) return false;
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
