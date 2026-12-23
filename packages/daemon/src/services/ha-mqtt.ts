import { EventEmitter } from "node:events";
import mqtt from "mqtt";
import { APP_IDS, type QouchPotatoConfig } from "../config/index.js";
import { isRemoteKey, type RemoteKey } from "../platform/win32-input.js";
import type { StateStore } from "../state/state-store.js";
import type { AmbilightMode, AppId, StateSnapshot } from "../state/types.js";
import type { AmbilightPatch } from "./hyperion-ambilight.js";
import type { MediaTransportCommand } from "./media-bridge.js";

/**
 * Home Assistant MQTT Auto-Discovery publisher and command subscriber.
 *
 * Note: Home Assistant core currently has no MQTT `media_player` platform; the discovery message is published
 * as specified in AGENT_PLAN.yaml (consumable by custom integrations / future HA versions).
 */

// ---------------------------------------------------------------------------
// Topics & constants
// ---------------------------------------------------------------------------

export const MQTT_TOPICS = {
  appState: "qouchpotato/app/state",
  appSet: "qouchpotato/app/set",
  vpnConnected: "qouchpotato/vpn/connected",
  vpnSet: "qouchpotato/vpn/set",
  vpnCountry: "qouchpotato/vpn/country",
  vpnCountrySet: "qouchpotato/vpn/country/set",
  vpnIp: "qouchpotato/vpn/ip",
  ambilightState: "qouchpotato/ambilight/state",
  ambilightSet: "qouchpotato/ambilight/set",
  inputKey: "qouchpotato/input/key",
  mediaState: "qouchpotato/media/state",
  mediaSet: "qouchpotato/media/set",
  mediaVolumeSet: "qouchpotato/media/volume/set",
  mediaMuteSet: "qouchpotato/media/mute/set",
  mediaSourceSet: "qouchpotato/media/source/set",
} as const;

export const SOURCE_LIST = ["Launcher", "YouTube", "Jellyfin", "Steam", "EmulationStation"] as const;
export const EFFECT_AMBILIGHT = "Ambilight (Screen Grabber)";
export const EFFECT_BIAS_LIGHT = "Cinema Bias Light";
export const AMBILIGHT_EFFECT_LIST = [EFFECT_AMBILIGHT, EFFECT_BIAS_LIGHT, "Knight Rider", "Rainbow Swirl"] as const;
const PAYLOAD_ONLINE = "online";
const PAYLOAD_OFFLINE = "offline";

// ---------------------------------------------------------------------------
// Injectable MQTT client
// ---------------------------------------------------------------------------

export interface MqttPublishOptions {
  retain?: boolean;
  qos?: 0 | 1 | 2;
}

/** The subset of `mqtt.MqttClient` that is used. Events: connect | message | error | close | offline. */
export interface MqttClientLike {
  publish(
    topic: string,
    payload: string,
    options: MqttPublishOptions,
    callback?: (err?: Error | null) => void,
  ): unknown;
  subscribe(topic: string | string[], callback?: (err: Error | null) => void): unknown;
  on(event: string, listener: (...args: any[]) => void): unknown;
  end(force?: boolean, opts?: object, callback?: () => void): unknown;
}

export interface MqttConnectOptions {
  clientId: string;
  username?: string;
  password?: string;
  will: { topic: string; payload: string; retain: boolean; qos: 0 | 1 | 2 };
  reconnectPeriod: number;
}

export type MqttClientFactory = (brokerUrl: string, options: MqttConnectOptions) => MqttClientLike;

export const defaultMqttClientFactory: MqttClientFactory = (url, options) =>
  mqtt.connect(url, options) as unknown as MqttClientLike;

// ---------------------------------------------------------------------------
// Handlers (commands from Home Assistant)
// ---------------------------------------------------------------------------

export interface MqttCommandHandlers {
  launchApp(app: AppId): unknown;
  connectVpn(country: string): unknown;
  disconnectVpn(): unknown;
  applyAmbilight(patch: AmbilightPatch): unknown;
  sendKey(key: RemoteKey): unknown;
  /** `turn_off` of the media player (e.g. `cec.standbyTv()`). */
  tvStandby?(): unknown;
  /**
   * Preferred path for play/pause/stop/next/prev (e.g. `media.sendTransport`): talks to the active player
   * directly. `false` or a failure falls back to the key injection via `sendKey`.
   */
  mediaTransport?: (command: MediaTransportCommand) => Promise<boolean> | boolean;
}

/** Alias: the handler set of the Home Assistant MQTT service. */
export type HomeAssistantMqttHandlers = MqttCommandHandlers;

export interface HomeAssistantMqttEvents {
  connected: [];
  disconnected: [];
  mqtt_error: [error: Error];
}

export interface HomeAssistantMqttDeps {
  state: StateStore;
  handlers: MqttCommandHandlers;
  clientFactory?: MqttClientFactory;
}

export type HomeAssistantMqttStatus = "disabled" | "stopped" | "connecting" | "connected";

// ---------------------------------------------------------------------------
// Ambilight <-> HA JSON light schema (pure)
// ---------------------------------------------------------------------------

export interface HaLightState {
  state: "ON" | "OFF";
  brightness: number;
  color_mode: "rgb";
  color?: { r: number; g: number; b: number };
  effect?: string;
}

export interface HaLightCommand {
  state?: string;
  brightness?: number;
  effect?: string;
  color?: { r?: number; g?: number; b?: number };
  transition?: number;
}

export function ambilightToHaLight(a: StateSnapshot["ambilight"]): HaLightState {
  const on = a.enabled && a.mode !== "off";
  const out: HaLightState = {
    state: on ? "ON" : "OFF",
    brightness: Math.round(a.brightness),
    color_mode: "rgb",
  };
  if (a.color_rgb) out.color = { r: a.color_rgb[0], g: a.color_rgb[1], b: a.color_rgb[2] };
  if (on) {
    if (a.mode === "ambilight") out.effect = EFFECT_AMBILIGHT;
    else if (a.mode === "bias_light") out.effect = EFFECT_BIAS_LIGHT;
    else if (a.mode === "effect" && a.active_effect) out.effect = a.active_effect;
  }
  return out;
}

const clamp255 = (n: number): number => Math.max(0, Math.min(255, Math.round(n)));

/** Translates an HA JSON-light command into an `AmbilightPatch`; throws `Error` for invalid input. */
export function haLightCommandToPatch(cmd: HaLightCommand): AmbilightPatch {
  if (typeof cmd !== "object" || cmd === null || Array.isArray(cmd))
    throw new Error("light command must be a JSON object");
  const state = typeof cmd.state === "string" ? cmd.state.toUpperCase() : undefined;
  if (cmd.state !== undefined && state !== "ON" && state !== "OFF")
    throw new Error(`invalid light state "${String(cmd.state)}"`);
  if (state === "OFF") return { enabled: false };

  const patch: AmbilightPatch = {};
  if (cmd.brightness !== undefined) {
    if (typeof cmd.brightness !== "number" || !Number.isFinite(cmd.brightness)) throw new Error("invalid brightness");
    patch.brightness = Math.max(0, Math.min(100, Math.round(cmd.brightness)));
  }
  let color: [number, number, number] | undefined;
  if (cmd.color !== undefined) {
    const { r, g, b } = cmd.color ?? {};
    if (typeof r !== "number" || typeof g !== "number" || typeof b !== "number") throw new Error("invalid color");
    color = [clamp255(r), clamp255(g), clamp255(b)];
  }
  if (cmd.effect !== undefined) {
    if (typeof cmd.effect !== "string" || cmd.effect.trim() === "") throw new Error("invalid effect");
    if (cmd.effect === EFFECT_AMBILIGHT) patch.mode = "ambilight" satisfies AmbilightMode;
    else if (cmd.effect === EFFECT_BIAS_LIGHT) {
      patch.mode = "bias_light";
      if (color) patch.color_rgb = color;
    } else {
      patch.mode = "effect";
      patch.effect = cmd.effect;
    }
  } else if (color) {
    patch.color_rgb = color; // static colour => bias light
  }
  if (state === "ON" && patch.mode === undefined && patch.color_rgb === undefined) patch.enabled = true;
  return patch;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

type Config = Pick<QouchPotatoConfig, "mqtt" | "vpn">;

export class HomeAssistantMqttService extends EventEmitter<HomeAssistantMqttEvents> {
  private readonly cfg: Config;
  private readonly state: StateStore;
  private readonly handlers: MqttCommandHandlers;
  private readonly factory: MqttClientFactory;

  private client: MqttClientLike | null = null;
  private unsubscribe: (() => void) | null = null;
  private _status: HomeAssistantMqttStatus;
  private selectedCountry: string | null = null;
  private lastVolume = 50;

  constructor(config: Config, deps: HomeAssistantMqttDeps) {
    super();
    this.cfg = config;
    this.state = deps.state;
    this.handlers = deps.handlers;
    this.factory = deps.clientFactory ?? defaultMqttClientFactory;
    this._status = config.mqtt.enabled ? "stopped" : "disabled";
  }

  get status(): HomeAssistantMqttStatus {
    return this._status;
  }

  get enabled(): boolean {
    return this.cfg.mqtt.enabled;
  }

  /** `<prefix>/<component>/<node_id>/<object_id>/config` */
  discoveryTopic(component: string, objectId: string): string {
    const ha = this.cfg.mqtt.home_assistant;
    return `${ha.discovery_prefix}/${component}/${ha.node_id}/${objectId}/config`;
  }

  get birthTopic(): string {
    return `${this.cfg.mqtt.home_assistant.discovery_prefix}/status`;
  }

  /** All entity discovery messages (topic + payload object). */
  buildDiscovery(): { topic: string; payload: Record<string, unknown> }[] {
    const { mqtt: m, vpn } = this.cfg;
    const nodeId = m.home_assistant.node_id;
    const base = (objectId: string, name: string): Record<string, unknown> => ({
      name,
      unique_id: `${nodeId}_${objectId}`,
      availability_topic: m.availability_topic,
      payload_available: PAYLOAD_ONLINE,
      payload_not_available: PAYLOAD_OFFLINE,
      device: {
        identifiers: [nodeId],
        name: "QouchPotato",
        manufacturer: "QouchPotato",
        model: "Windows 11 HomeTheater Appliance",
      },
    });
    const entry = (component: string, objectId: string, payload: Record<string, unknown>) => ({
      topic: this.discoveryTopic(component, objectId),
      payload,
    });

    return [
      entry("media_player", "player", {
        ...base("player", "QouchPotato"),
        state_topic: MQTT_TOPICS.mediaState,
        command_topic: MQTT_TOPICS.mediaSet,
        volume_set_topic: MQTT_TOPICS.mediaVolumeSet,
        volume_mute_topic: MQTT_TOPICS.mediaMuteSet,
        select_source_topic: MQTT_TOPICS.mediaSourceSet,
        source_list: [...SOURCE_LIST],
        supported_features: [
          "play",
          "pause",
          "stop",
          "next_track",
          "previous_track",
          "volume_set",
          "volume_mute",
          "select_source",
          "turn_off",
        ],
      }),
      entry("select", "active_app", {
        ...base("active_app", "QouchPotato Active App"),
        options: [...APP_IDS],
        state_topic: MQTT_TOPICS.appState,
        command_topic: MQTT_TOPICS.appSet,
      }),
      entry("switch", "nordvpn", {
        ...base("nordvpn", "QouchPotato NordVPN"),
        state_topic: MQTT_TOPICS.vpnConnected,
        command_topic: MQTT_TOPICS.vpnSet,
        payload_on: "ON",
        payload_off: "OFF",
      }),
      entry("select", "nordvpn_country", {
        ...base("nordvpn_country", "QouchPotato NordVPN Country"),
        options: [...vpn.countries],
        state_topic: MQTT_TOPICS.vpnCountry,
        command_topic: MQTT_TOPICS.vpnCountrySet,
      }),
      entry("sensor", "nordvpn_ip", {
        ...base("nordvpn_ip", "QouchPotato Public IP"),
        state_topic: MQTT_TOPICS.vpnIp,
      }),
      entry("light", "ambilight", {
        ...base("ambilight", "QouchPotato Ambilight (Hyperion)"),
        schema: "json",
        brightness: true,
        brightness_scale: 100,
        supported_color_modes: ["rgb"],
        effect: true,
        effect_list: [...AMBILIGHT_EFFECT_LIST],
        state_topic: MQTT_TOPICS.ambilightState,
        command_topic: MQTT_TOPICS.ambilightSet,
      }),
      entry("button", "key_home", {
        ...base("key_home", "QouchPotato Home Button"),
        command_topic: MQTT_TOPICS.inputKey,
        payload_press: "HOME",
      }),
    ];
  }

  // ---- lifecycle -------------------------------------------------------------

  /** Connects to the broker. No-op when disabled. Connection errors are reported via `mqtt_error`. */
  start(): void {
    if (!this.cfg.mqtt.enabled || this.client) return;
    const m = this.cfg.mqtt;
    const options: MqttConnectOptions = {
      clientId: m.client_id,
      will: { topic: m.availability_topic, payload: PAYLOAD_OFFLINE, retain: true, qos: 1 },
      reconnectPeriod: 5000,
    };
    if (m.username !== "") options.username = m.username;
    if (m.password !== "") options.password = m.password;

    this._status = "connecting";
    let client: MqttClientLike;
    try {
      client = this.factory(m.broker_url, options);
    } catch (err) {
      this._status = "stopped";
      this.fail(err);
      return;
    }
    this.client = client;
    client.on("connect", () => this.onConnect());
    client.on("message", (topic: string, payload: Buffer | string) => this.handleMessage(topic, payload));
    client.on("error", (err: Error) => this.fail(err));
    client.on("close", () => {
      if (this._status === "connected") {
        this._status = "connecting";
        this.emit("disconnected");
      }
    });
    this.unsubscribe = this.state.subscribe((event) => this.publishChanges(event.state, event.previous));
  }

  /** Publishes `offline` and disconnects. Safe to call repeatedly. */
  async stop(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = null;
    const client = this.client;
    this.client = null;
    if (!client) return;
    if (this._status === "connected") {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2000);
        timer.unref?.();
        try {
          client.publish(this.cfg.mqtt.availability_topic, PAYLOAD_OFFLINE, { retain: true, qos: 1 }, () => {
            clearTimeout(timer);
            resolve();
          });
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2000);
      timer.unref?.();
      try {
        client.end(false, {}, () => {
          clearTimeout(timer);
          resolve();
        });
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
    this._status = this.cfg.mqtt.enabled ? "stopped" : "disabled";
  }

  async dispose(): Promise<void> {
    await this.stop();
    this.removeAllListeners();
  }

  // ---- publishing -----------------------------------------------------------

  private fail(err: unknown): void {
    const error = err instanceof Error ? err : new Error(String(err));
    // Plain emit: listeners optional, never throws because 'mqtt_error' is not the special 'error' event.
    this.emit("mqtt_error", error);
  }

  private publish(topic: string, payload: string, retain = true): void {
    const client = this.client;
    if (!client) return;
    try {
      client.publish(topic, payload, { retain, qos: 0 }, (err) => {
        if (err) this.fail(err);
      });
    } catch (err) {
      this.fail(err);
    }
  }

  private onConnect(): void {
    this._status = "connected";
    this.publish(this.cfg.mqtt.availability_topic, PAYLOAD_ONLINE);
    const topics = [
      MQTT_TOPICS.mediaSet,
      MQTT_TOPICS.mediaVolumeSet,
      MQTT_TOPICS.mediaMuteSet,
      MQTT_TOPICS.mediaSourceSet,
      MQTT_TOPICS.appSet,
      MQTT_TOPICS.vpnSet,
      MQTT_TOPICS.vpnCountrySet,
      MQTT_TOPICS.ambilightSet,
      MQTT_TOPICS.inputKey,
      this.birthTopic,
    ];
    try {
      this.client?.subscribe(topics, (err) => {
        if (err) this.fail(err);
      });
    } catch (err) {
      this.fail(err);
    }
    this.publishDiscovery();
    this.publishAllStates();
    this.emit("connected");
  }

  publishDiscovery(): void {
    for (const { topic, payload } of this.buildDiscovery()) this.publish(topic, JSON.stringify(payload));
  }

  publishAllStates(): void {
    const s = this.state.getState();
    this.publishApp(s);
    this.publishVpn(s);
    this.publishAmbilight(s);
    this.publishMedia(s);
  }

  private publishChanges(s: StateSnapshot, prev: StateSnapshot): void {
    if (this._status !== "connected") return;
    if (s.active_app !== prev.active_app) this.publishApp(s);
    if (s.vpn !== prev.vpn) this.publishVpn(s);
    if (s.ambilight !== prev.ambilight) this.publishAmbilight(s);
    if (s.media !== prev.media || s.active_app !== prev.active_app) this.publishMedia(s);
  }

  private publishApp(s: StateSnapshot): void {
    this.publish(MQTT_TOPICS.appState, s.active_app);
  }

  private publishVpn(s: StateSnapshot): void {
    this.publish(MQTT_TOPICS.vpnConnected, s.vpn.connected ? "ON" : "OFF");
    const country = s.vpn.country ?? this.selectedCountry;
    if (country) this.publish(MQTT_TOPICS.vpnCountry, country);
    this.publish(MQTT_TOPICS.vpnIp, s.vpn.ip ?? "unknown");
  }

  private publishAmbilight(s: StateSnapshot): void {
    this.publish(MQTT_TOPICS.ambilightState, JSON.stringify(ambilightToHaLight(s.ambilight)));
  }

  private publishMedia(s: StateSnapshot): void {
    const sourceMap: Record<AppId, string> = {
      launcher: "Launcher",
      youtube: "YouTube",
      jellyfin: "Jellyfin",
      steam: "Steam",
      emulationstation: "EmulationStation",
    };
    const source = sourceMap[s.active_app];
    this.publish(
      MQTT_TOPICS.mediaState,
      JSON.stringify({
        state: s.media.state,
        title: s.media.title,
        artist: s.media.artist_or_series,
        position: s.media.position_sec,
        duration: s.media.duration_sec,
        source,
      }),
    );
  }

  // ---- commands ---------------------------------------------------------------

  /** Handles an incoming message (public for tests). Never throws. */
  handleMessage(topic: string, rawPayload: Buffer | string): void {
    const payload = (typeof rawPayload === "string" ? rawPayload : rawPayload.toString("utf8")).trim();
    try {
      const result = this.dispatch(topic, payload);
      if (result instanceof Promise) result.catch((e) => this.fail(e));
    } catch (err) {
      this.fail(err);
    }
  }

  private dispatch(topic: string, payload: string): unknown {
    const h = this.handlers;
    switch (topic) {
      case this.birthTopic:
        if (payload === PAYLOAD_ONLINE) {
          this.publish(this.cfg.mqtt.availability_topic, PAYLOAD_ONLINE);
          this.publishDiscovery();
          this.publishAllStates();
        }
        return;
      case MQTT_TOPICS.appSet: {
        const app = payload.toLowerCase();
        if (!(APP_IDS as readonly string[]).includes(app)) throw new Error(`Unknown app "${payload}"`);
        return h.launchApp(app as AppId);
      }
      case MQTT_TOPICS.vpnSet: {
        const p = payload.toUpperCase();
        if (p === "ON") {
          return h.connectVpn(
            this.selectedCountry ?? this.state.getState().vpn.country ?? this.cfg.vpn.default_country,
          );
        }
        if (p === "OFF") return h.disconnectVpn();
        throw new Error(`Invalid VPN switch payload "${payload}"`);
      }
      case MQTT_TOPICS.vpnCountrySet: {
        const country = this.cfg.vpn.countries.find((c) => c.toLowerCase() === payload.toLowerCase());
        if (!country) throw new Error(`Unknown VPN country "${payload}"`);
        this.selectedCountry = country;
        // Connected: switch country right away; otherwise remember it for the next "ON".
        if (this.state.getState().vpn.connected) return h.connectVpn(country);
        this.publish(MQTT_TOPICS.vpnCountry, country);
        return;
      }
      case MQTT_TOPICS.ambilightSet: {
        let json: unknown;
        try {
          json = JSON.parse(payload);
        } catch {
          throw new Error("Invalid ambilight command JSON");
        }
        return h.applyAmbilight(haLightCommandToPatch(json as HaLightCommand));
      }
      case MQTT_TOPICS.inputKey: {
        const key = payload.toUpperCase();
        if (!isRemoteKey(key)) throw new Error(`Unknown remote key "${payload}"`);
        return h.sendKey(key);
      }
      case MQTT_TOPICS.mediaSet:
        return this.mediaCommand(payload);
      case MQTT_TOPICS.mediaMuteSet:
        return h.sendKey("MUTE");
      case MQTT_TOPICS.mediaVolumeSet: {
        const v = Number(payload);
        if (!Number.isFinite(v)) throw new Error(`Invalid volume "${payload}"`);
        const volume = Math.max(0, Math.min(100, v));
        // Absolute volume is not known: relative step in the requested direction.
        const key: RemoteKey | null =
          volume > this.lastVolume ? "VOL_UP" : volume < this.lastVolume ? "VOL_DOWN" : null;
        this.lastVolume = volume;
        return key ? h.sendKey(key) : undefined;
      }
      case MQTT_TOPICS.mediaSourceSet: {
        const app = payload.toLowerCase();
        if (!(APP_IDS as readonly string[]).includes(app)) throw new Error(`Unknown source "${payload}"`);
        return h.launchApp(app as AppId);
      }
      default:
        return undefined; // not ours
    }
  }

  /**
   * Tries the direct player transport first; falls back to the keyboard key when the transport is not
   * configured, declines (`false`) or fails. Without a transport handler the key is sent synchronously.
   */
  private transportOrKey(command: MediaTransportCommand, key: RemoteKey): unknown {
    const h = this.handlers;
    if (!h.mediaTransport) return h.sendKey(key);
    return (async () => {
      let handled = false;
      try {
        handled = (await h.mediaTransport?.(command)) === true;
      } catch {
        handled = false; // fall back to the key below
      }
      if (!handled) await h.sendKey(key);
    })();
  }

  private mediaCommand(payload: string): unknown {
    const h = this.handlers;
    switch (payload.toUpperCase()) {
      case "PLAY":
        return this.transportOrKey("play", "PLAY_PAUSE");
      case "PAUSE":
        return this.transportOrKey("pause", "PLAY_PAUSE");
      case "PLAY_PAUSE":
        return this.transportOrKey("play_pause", "PLAY_PAUSE");
      case "STOP":
        return this.transportOrKey("stop", "STOP");
      case "NEXT":
      case "NEXT_TRACK":
        return this.transportOrKey("next", "NEXT");
      case "PREVIOUS":
      case "PREVIOUS_TRACK":
      case "PREV":
        return this.transportOrKey("prev", "PREV");
      case "MUTE":
        return h.sendKey("MUTE");
      case "TURN_OFF":
        return h.tvStandby?.();
      default:
        throw new Error(`Unknown media command "${payload}"`);
    }
  }
}
