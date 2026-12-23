import { z } from "zod";
import { FEATURE_FLAGS, type FeatureFlag, INSTALL_MODES, type InstallMode } from "./constants.js";

/**
 * `GET /api/v1/capabilities` (authenticated) and `HELLO_ACK.capabilities`: what this daemon instance is and
 * which optional features it offers. Clients (UIs, the Home Assistant integration, PR 12 `CapabilityProbe`) use
 * `instance_id` to recognise the same appliance across IP changes and `features` to show or hide functionality.
 */

export type FeatureFlags = Record<FeatureFlag, boolean> & Record<string, boolean>;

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
}

const featureShape = Object.fromEntries(FEATURE_FLAGS.map((f) => [f, z.boolean()])) as Record<
  FeatureFlag,
  z.ZodBoolean
>;

export const featureFlagsSchema = z.object(featureShape).catchall(z.boolean());

export const capabilitiesResponseSchema = z.object({
  protocol_version: z.number().int().min(1),
  instance_id: z.string().min(1).max(128),
  version: z.string().min(1).max(64),
  install_mode: z.enum(INSTALL_MODES),
  platform: z.string().min(1).max(64),
  auth_required: z.boolean(),
  features: featureFlagsSchema,
});

/** Feature flags of a daemon without any optional module (PR 09 baseline). */
export function defaultFeatureFlags(): FeatureFlags {
  return Object.fromEntries(FEATURE_FLAGS.map((f) => [f, false])) as FeatureFlags;
}
