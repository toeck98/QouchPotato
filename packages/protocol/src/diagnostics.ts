import { z } from "zod";
import { type CapabilityEntries, capabilityEntriesSchema } from "./capabilities.js";
import { INSTALL_MODES, type InstallMode, SECRET_BACKENDS, type SecretBackend } from "./constants.js";

/**
 * `GET /api/v1/diagnostics`: operational snapshot for support. Contains only key *names* of configured secrets
 * and already-redacted log entries – never secret values, tokens or request headers.
 */

export interface DiagnosticsLogEntry {
  /** ISO timestamp */
  ts: string;
  level: "warn" | "error" | "fatal";
  msg: string;
  component?: string;
}

/** Flat, non-sensitive status values per service (no IPs, URLs or credentials). */
export type DiagnosticsServiceSummary = Record<string, Record<string, string | number | boolean | null>>;

export interface DiagnosticsReport {
  version: string;
  /** Stable appliance id (same as `CapabilitiesResponse.instance_id`). */
  instance_id: string;
  install_mode: InstallMode;
  data_dir: string;
  config_path: string;
  secret_backend: SecretBackend;
  simulate: boolean;
  uptime_s: number;
  node_version: string;
  platform: string;
  services: DiagnosticsServiceSummary;
  /** Secret key names (e.g. `api.master_token`), never values. */
  configured_secrets: string[];
  recent_errors: DiagnosticsLogEntry[];
  /** Probed runtime capabilities (same as `CapabilitiesResponse.capabilities`; daemons ≥ 0.3). */
  capabilities?: CapabilityEntries;
}

export const diagnosticsLogEntrySchema = z.object({
  ts: z.string(),
  level: z.enum(["warn", "error", "fatal"]),
  msg: z.string(),
  component: z.string().optional(),
});

export const diagnosticsReportSchema = z.object({
  version: z.string(),
  instance_id: z.string().min(1),
  install_mode: z.enum(INSTALL_MODES),
  data_dir: z.string(),
  config_path: z.string(),
  secret_backend: z.enum(SECRET_BACKENDS),
  simulate: z.boolean(),
  uptime_s: z.number().int().min(0),
  node_version: z.string(),
  platform: z.string(),
  services: z.record(z.string(), z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))),
  configured_secrets: z.array(z.string()),
  recent_errors: z.array(diagnosticsLogEntrySchema),
  capabilities: capabilityEntriesSchema.optional(),
});

/** `GET /api/v1/diagnostics` response body. */
export const diagnosticsResponseSchema = z.object({ ok: z.literal(true), diagnostics: diagnosticsReportSchema });

export interface DiagnosticsResponse {
  ok: true;
  diagnostics: DiagnosticsReport;
}
