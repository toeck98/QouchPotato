/** Schema of GET /api/v1/state (see AGENT_PLAN.yaml → api_contracts). */
export type AppId = "launcher" | "youtube" | "jellyfin" | "steam" | "emulationstation";
export type MediaPlaybackState = "idle" | "playing" | "paused";
export type VpnMode = "wireguard_service" | "nordvpn_cli";
export type AmbilightMode = "ambilight" | "bias_light" | "effect" | "off";
export type RgbColor = readonly [number, number, number];

export interface MediaState {
  state: MediaPlaybackState;
  title: string | null;
  artist_or_series: string | null;
  position_sec: number;
  duration_sec: number;
}

export interface VpnState {
  connected: boolean;
  provider: "nordvpn";
  mode: VpnMode;
  country: string | null;
  city: string | null;
  ip: string | null;
  isp: string | null;
}

export interface AmbilightState {
  reachable: boolean;
  enabled: boolean;
  grabber_active: boolean;
  /** 0-100 */
  brightness: number;
  mode: AmbilightMode;
  active_effect: string | null;
  color_rgb: RgbColor | null;
}

export interface SystemState {
  active_app: AppId;
  tv_cec_connected: boolean;
  media: MediaState;
  vpn: VpnState;
  ambilight: AmbilightState;
}

export type DeepReadonly<T> = T extends readonly unknown[]
  ? T
  : T extends object
    ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
    : T;

export type DeepPartial<T> = T extends readonly unknown[]
  ? T
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T;

export type StateSnapshot = DeepReadonly<SystemState>;
/** Only the leaves that effectively changed, in the shape of the state. */
export type StateDiff = DeepPartial<SystemState>;

export interface StateChangeEvent {
  previous: StateSnapshot;
  state: StateSnapshot;
  diff: StateDiff;
}

export type StateListener = (event: StateChangeEvent) => void;
