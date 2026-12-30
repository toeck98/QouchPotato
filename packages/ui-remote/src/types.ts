/**
 * Daemon API types (GET /api/v1/state, WebSocket messages, command payloads). Single source of truth:
 * `@qouchpotato/protocol`, re-exported through `@qouchpotato/ui-core` – this file only keeps the local import path.
 */
export type {
  AmbilightMode,
  AmbilightPatch,
  AmbilightState,
  AppId,
  BluetoothDevice,
  BluetoothDeviceCategory,
  BluetoothState,
  ClientMessage,
  MediaPlaybackState,
  MediaState,
  PowerAction,
  RemoteKey,
  RgbColor,
  ServerMessage,
  SystemAppAction,
  SystemState,
  UiCommand,
  VpnMode,
  VpnState,
} from "@qouchpotato/ui-core";
