/** Mirrors packages/daemon/src/state/types.ts (GET /api/v1/state & WS STATE_UPDATED). */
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
  bluetooth?: BluetoothState;
}

export type RemoteKey =
  | "UP"
  | "DOWN"
  | "LEFT"
  | "RIGHT"
  | "ENTER"
  | "BACK"
  | "HOME"
  | "PLAY_PAUSE"
  | "STOP"
  | "NEXT"
  | "PREV"
  | "VOL_UP"
  | "VOL_DOWN"
  | "MUTE"
  | "RED"
  | "GREEN"
  | "YELLOW"
  | "BLUE";

export type PowerAction = "suspend" | "reboot" | "poweroff" | "tv_on" | "tv_standby";

export interface AmbilightPatch {
  enabled?: boolean;
  brightness?: number;
  mode?: AmbilightMode;
  effect?: string;
  color_rgb?: [number, number, number];
}

export const VPN_COUNTRIES = [
  "Germany",
  "United States",
  "Switzerland",
  "Netherlands",
  "United Kingdom",
  "Austria",
] as const;

/** Daemon → UI push commands, mirrors UI_COMMANDS in packages/daemon/src/api/server.ts. */
export type UiCommand = "toggle_vpn_overlay";

/** Daemon → UI WebSocket messages. */
export type ServerMessage =
  | { type: "STATE_UPDATED"; payload: SystemState }
  | { type: "UI_COMMAND"; payload: { command: UiCommand } }
  | { type: "ERROR"; payload: { message: string; error?: string } };

export type ClientMessage =
  | { type: "INPUT_KEY"; payload: { key: RemoteKey } }
  | { type: "INPUT_TEXT"; payload: { text: string; submit: boolean } }
  | { type: "LAUNCH_APP"; payload: { app: AppId } }
  | { type: "VPN_ACTION"; payload: { action: "connect" | "disconnect"; country?: string } }
  | { type: "AMBILIGHT_ACTION"; payload: AmbilightPatch };
