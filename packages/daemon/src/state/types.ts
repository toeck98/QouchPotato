/** Schema of GET /api/v1/state (see AGENT_PLAN.yaml → api_contracts). */
export type AppId = "launcher" | "youtube" | "jellyfin" | "steam" | "emulationstation";
export type MediaPlaybackState = "idle" | "playing" | "paused";
export type VpnMode = "wireguard_service" | "nordvpn_cli";
export type AmbilightMode = "ambilight" | "bias_light" | "effect" | "off";
export type RgbColor = readonly [number, number, number];
export type BluetoothDeviceCategory = "gamepad" | "audio" | "remote" | "keyboard" | "mouse" | "other";

export interface BluetoothDevice {
  id: string;
  name: string;
  category: BluetoothDeviceCategory;
  paired: boolean;
  connected: boolean;
  battery_percent: number | null;
  rssi: number | null;
}

export interface BluetoothState {
  available: boolean;
  powered: boolean;
  scanning: boolean;
  devices: readonly BluetoothDevice[];
}

export interface MediaState {
  state: MediaPlaybackState;
  title: string | null;
  artist_or_series: string | null;
  position_sec: number;
  duration_sec: number;
  /** ISO timestamp of the last position update (`null` while idle); basis for client-side interpolation. */
  position_at: string | null;
  /** Playback speed (1.0 normal, 0 while paused/idle): `position_sec + (now - position_at) * playback_rate`. */
  playback_rate: number;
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
  /** Effect names reported by Hyperion/HyperHDR `serverinfo.effects` (empty until known). */
  effects: string[];
  color_rgb: RgbColor | null;
}

export interface SystemState {
  active_app: AppId;
  tv_cec_connected: boolean;
  media: MediaState;
  vpn: VpnState;
  ambilight: AmbilightState;
  bluetooth: BluetoothState;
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
