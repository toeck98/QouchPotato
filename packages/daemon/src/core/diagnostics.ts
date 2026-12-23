import { readFileSync } from "node:fs";
import type { CapabilityEntries } from "@qouchpotato/protocol";
import type { InstallMode } from "./install-context.js";
import type { LogEntry } from "./logger.js";
import type { SecretBackend, SecretKey, SecretStore } from "./secret-store.js";

/**
 * `GET /api/v1/diagnostics`: an operational snapshot for support. It only ever contains key *names* of
 * configured secrets and already-redacted log entries – never secret values, tokens or request headers.
 */

function readDaemonVersion(): string {
  try {
    // packages/daemon/{src,dist}/core → packages/daemon/package.json
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
      version?: unknown;
    };
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export const DAEMON_VERSION: string = readDaemonVersion();

/** Flat, non-sensitive status values per service (no IPs, URLs or credentials). */
export type ServiceSummary = Record<string, Record<string, string | number | boolean | null>>;

export interface DiagnosticsReport {
  version: string;
  /** Stable appliance id (`<dataDir>/state/instance-id`, same as `GET /api/v1/capabilities`). */
  instance_id: string;
  install_mode: InstallMode;
  data_dir: string;
  config_path: string;
  secret_backend: SecretBackend;
  simulate: boolean;
  uptime_s: number;
  node_version: string;
  platform: NodeJS.Platform;
  services: ServiceSummary;
  configured_secrets: SecretKey[];
  recent_errors: LogEntry[];
  /** Probed runtime capabilities (`CapabilityProbe`), when the daemon has a probe. */
  capabilities?: CapabilityEntries;
}

export interface DiagnosticsSources {
  instanceId: string;
  installMode: InstallMode;
  dataDir: string;
  configPath: string;
  simulate: boolean;
  secrets: Pick<SecretStore, "backend" | "listConfigured">;
  /** `Date.now()` at daemon creation. */
  startedAt: number;
  services: () => ServiceSummary;
  recentErrors?: () => LogEntry[];
  /** Probed capabilities (`CapabilityProbe.probe()`); failures leave the field out. */
  capabilities?: () => Promise<CapabilityEntries>;
  now?: () => number;
}

export async function collectDiagnostics(src: DiagnosticsSources): Promise<DiagnosticsReport> {
  let configured: SecretKey[] = [];
  try {
    configured = await src.secrets.listConfigured();
  } catch {
    /* an unreadable secrets dir must not break diagnostics */
  }
  let capabilities: CapabilityEntries | undefined;
  try {
    capabilities = await src.capabilities?.();
  } catch {
    /* a failing probe must not break diagnostics */
  }
  return {
    version: DAEMON_VERSION,
    instance_id: src.instanceId,
    install_mode: src.installMode,
    data_dir: src.dataDir,
    config_path: src.configPath,
    secret_backend: src.secrets.backend,
    simulate: src.simulate,
    uptime_s: Math.max(0, Math.floor(((src.now ?? Date.now)() - src.startedAt) / 1000)),
    node_version: process.version,
    platform: process.platform,
    services: src.services(),
    configured_secrets: configured,
    recent_errors: src.recentErrors?.() ?? [],
    ...(capabilities ? { capabilities } : {}),
  };
}
