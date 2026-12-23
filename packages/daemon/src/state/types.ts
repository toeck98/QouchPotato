/**
 * Schema of GET /api/v1/state (see AGENT_PLAN.yaml → api_contracts). The wire types live in
 * `@qouchpotato/protocol` (shared with the UIs and the JSON Schema export); the daemon emits the exact
 * {@link DaemonState} document, which it calls `SystemState` internally.
 */
import type { DaemonState, DaemonVpnState, DeepPartial, DeepReadonly } from "@qouchpotato/protocol";

export type {
  AmbilightMode,
  AmbilightState,
  AppId,
  BluetoothDevice,
  BluetoothDeviceCategory,
  BluetoothState,
  DeepPartial,
  DeepReadonly,
  MediaPlaybackState,
  MediaState,
  RgbColor,
  VpnMode,
} from "@qouchpotato/protocol";

export type VpnState = DaemonVpnState;
export type SystemState = DaemonState;

export type StateSnapshot = DeepReadonly<SystemState>;
/** Only the leaves that effectively changed, in the shape of the state. */
export type StateDiff = DeepPartial<SystemState>;

export interface StateChangeEvent {
  previous: StateSnapshot;
  state: StateSnapshot;
  diff: StateDiff;
}

export type StateListener = (event: StateChangeEvent) => void;
