import { z } from "zod";
import { type CapabilityKey, FEATURE_FLAGS, type FeatureFlag, INSTALL_MODES, type InstallMode } from "./constants.js";

/**
 * `GET /api/v1/capabilities` (authenticated) and `HELLO_ACK.capabilities`: what this daemon instance is and
 * which optional features it offers. Clients (UIs, the Home Assistant integration) use `instance_id` to recognise
 * the same appliance across IP changes, `features` to show or hide functionality and `capabilities` (PR 12
 * `CapabilityProbe`) to explain *why* something is (not) available on this installation.
 */

export type FeatureFlags = Record<FeatureFlag, boolean> & Record<string, boolean>;

/**
 * One probed runtime capability. `available: false` comes with a human-readable `reason` (German, shown as-is by
 * the UIs); `degraded: true` marks a capability that works, but only in a reduced way (e.g. VPN through the
 * NordVPN app instead of the WireGuard service). `source` names what decided it (`broker`, `win_helper`, …).
 */
export interface CapabilityEntry {
  available: boolean;
  reason?: string;
  source?: string;
  degraded?: boolean;
}

/** Probed capabilities keyed by {@link CapabilityKey} (unknown keys must be ignored by clients). */
export type CapabilityEntries = Partial<Record<CapabilityKey | (string & {}), CapabilityEntry>>;

export interface CapabilitiesResponse {
  protocol_version: number;
  /** Stable UUID of this appliance (persisted in `<dataDir>/state/instance-id`). */
  instance_id: string;
  /** Daemon version (`packages/daemon/package.json`). */
  version: string;
  install_mode: InstallMode;
  /** `process.platform` of the daemon host. */
  platform: string;
  /** `/api/v1/*` and `/ws` require the API token. */
  auth_required: boolean;
  /** Optional features; unknown flags must be ignored by clients. */
  features: FeatureFlags;
  /** Probed runtime capabilities (daemons ≥ 0.3; absent on older daemons). */
  capabilities?: CapabilityEntries;
  /** Other channels this appliance is reachable through (absent on older daemons). */
  integrations?: IntegrationsInfo;
  /** Network facts clients need while the appliance is off (absent on older daemons). */
  network?: NetworkInfo;
}

export interface IntegrationsInfo {
  /** The daemon publishes Home Assistant MQTT discovery (the same entities would exist twice). */
  mqtt_discovery: boolean;
}

export interface NetworkInfo {
  /** MAC address for Wake-on-LAN (`aa:bb:cc:dd:ee:ff`), `null` if unknown. */
  wol_mac: string | null;
}

const featureShape = Object.fromEntries(FEATURE_FLAGS.map((f) => [f, z.boolean()])) as Record<
  FeatureFlag,
  z.ZodBoolean
>;

export const featureFlagsSchema = z.object(featureShape).catchall(z.boolean());

export const capabilityEntrySchema = z.object({
  available: z.boolean(),
  reason: z.string().max(256).optional(),
  source: z.string().max(64).optional(),
  degraded: z.boolean().optional(),
});

export const capabilityEntriesSchema = z.record(z.string().min(1).max(64), capabilityEntrySchema);

export const integrationsInfoSchema = z.object({ mqtt_discovery: z.boolean() });

/** Canonical MAC address: lower-case hex pairs separated by colons. */
export const MAC_ADDRESS_PATTERN = /^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/;
export const networkInfoSchema = z.object({ wol_mac: z.string().regex(MAC_ADDRESS_PATTERN).nullable() });

export const capabilitiesResponseSchema = z.object({
  protocol_version: z.number().int().min(1),
  instance_id: z.string().min(1).max(128),
  version: z.string().min(1).max(64),
  install_mode: z.enum(INSTALL_MODES),
  platform: z.string().min(1).max(64),
  auth_required: z.boolean(),
  features: featureFlagsSchema,
  capabilities: capabilityEntriesSchema.optional(),
  integrations: integrationsInfoSchema.optional(),
  network: networkInfoSchema.optional(),
});

/** Feature flags of a daemon without any optional module (PR 09 baseline). */
export function defaultFeatureFlags(): FeatureFlags {
  return Object.fromEntries(FEATURE_FLAGS.map((f) => [f, false])) as FeatureFlags;
}

/** Badge state of a capability: available, available with limitations, or unavailable. */
export type CapabilityStatus = "available" | "limited" | "unavailable";

export function capabilityStatus(entry: CapabilityEntry | null | undefined): CapabilityStatus {
  if (!entry?.available) return "unavailable";
  return entry.degraded ? "limited" : "available";
}
