import type { CapabilityEntries, CapabilityEntry, CapabilityKey, FeatureFlags } from "@qouchpotato/protocol";
import type { BrokerClient, BrokerServiceStatus } from "../platform/broker-client.js";
import type { WinHelperCapabilities, WinHelperClient } from "../platform/win-helper-client.js";
import type { VpnBackendInfo } from "../services/vpn-nordvpn.js";
import type { InstallMode } from "./install-context.js";

/**
 * Runtime capabilities of this installation (PR 12): which features really work given the install mode, the
 * platform, the reachability of the native Windows helper (`qp-winhelper`, PR 11) and of the privileged
 * `QouchPotatoBroker`, and the VPN backend. The result feeds `GET /api/v1/capabilities`, `HELLO_ACK`,
 * `GET /api/v1/diagnostics` and the „System → Funktionen“ views of both UIs.
 *
 * Every entry is `{ available, reason?, source?, degraded? }`; reasons are German UI texts. Probing never throws:
 * an unreachable / slow / failing source only turns its capabilities off (with the reason).
 */

/** German reasons shown by the UIs (exported for tests and other modules). */
export const CAPABILITY_REASONS = Object.freeze({
  windowsOnly: "Nur unter Windows verfügbar",
  systemModeOnly: "Nur im System-Modus mit QouchPotatoBroker verfügbar",
  brokerNotConfigured: "QouchPotatoBroker ist nicht eingerichtet",
  brokerUnreachable: "QouchPotatoBroker nicht erreichbar",
  brokerAccessDenied: "Kein Zugriff auf QouchPotatoBroker (Berechtigung fehlt)",
  brokerUnsupported: "Von dieser QouchPotatoBroker-Version nicht unterstützt",
  helperNotConfigured: "Windows-Hilfsprogramm (qp-winhelper) ist nicht eingerichtet",
  helperUnreachable: "Windows-Hilfsprogramm (qp-winhelper) nicht erreichbar",
  helperUnsupported: "Auf diesem System vom Windows-Hilfsprogramm nicht unterstützt",
  vpnUnknown: "VPN-Status unbekannt",
  updatesDisabled: "Updates sind deaktiviert (updates.policy: disabled)",
  updatesCheckOnly: "Nur Update-Prüfung erlaubt (updates.policy: check_only)",
  updatesSimulated: "Im Simulationsmodus nicht verfügbar",
  updatesDevMode: "In Entwicklungsinstallationen nicht verfügbar",
});

export type UpdatesPolicy = "enabled" | "check_only" | "disabled";

/** Helper capability flag behind each helper-backed capability. */
const HELPER_CAPABILITIES = {
  idle_detection: "idle",
  execution_state: "executionState",
  audio_endpoints: "audioEndpoints",
  smtc: "smtc",
  steam: "steam",
  display_topology: "displayTopology",
  job_objects: "jobObjects",
} as const satisfies Partial<Record<CapabilityKey, keyof WinHelperCapabilities>>;

/** Broker command behind each broker-backed capability (`self_update` is evaluated separately, see below). */
const BROKER_CAPABILITIES = {
  vpn_elevated: "vpn_connect",
  firewall_status: "firewall_status",
} as const satisfies Partial<Record<CapabilityKey, string>>;

/** Broker command that starts the native updater in system mode. */
const UPDATE_APPLY_COMMAND = "update_apply";

export type HelperProbe =
  { state: "none" } | { state: "unreachable"; error: string } | { state: "ok"; capabilities: WinHelperCapabilities };

export type BrokerProbe =
  | { state: "none" }
  | { state: "unreachable"; error: string; code?: string }
  | { state: "ok"; status: BrokerServiceStatus };

export interface CapabilityEvaluationInput {
  installMode: InstallMode;
  platform: string;
  /** Simulated adapters (CI, `--simulate`): Windows-only checks are skipped. */
  simulate?: boolean;
  helper: HelperProbe;
  broker: BrokerProbe;
  /** VPN backend (absent: no `vpn` entry). */
  vpn?: VpnBackendInfo | null;
  /** Config `updates.policy` (default `enabled`). */
  updatesPolicy?: UpdatesPolicy;
  /** Extra / overriding entries (e.g. features of optional modules). */
  extra?: Record<string, CapabilityEntry>;
}

export interface CapabilityEvaluation {
  capabilities: CapabilityEntries;
  /** `features` flags derived from the probe (`pairing`, `broker`, `self_update`). */
  features: Partial<FeatureFlags>;
}

/** Pure evaluation of the capability matrix (install mode × platform × helper × broker × VPN backend). */
export function evaluateCapabilities(input: CapabilityEvaluationInput): CapabilityEvaluation {
  const caps: Record<string, CapabilityEntry> = {};
  const windowsOk = input.platform === "win32" || input.simulate === true;

  caps["pairing"] = { available: true, source: "daemon" };

  if (input.vpn) {
    caps["vpn"] = {
      available: input.vpn.available,
      source: input.vpn.backend,
      ...(input.vpn.degraded ? { degraded: true } : {}),
      ...(input.vpn.reason ? { reason: input.vpn.reason } : {}),
    };
  }

  // ---- broker-backed (system installs only) ----
  for (const [key, command] of Object.entries(BROKER_CAPABILITIES)) {
    let entry: CapabilityEntry;
    if (!windowsOk) entry = { available: false, reason: CAPABILITY_REASONS.windowsOnly, source: "platform" };
    else if (input.installMode !== "system") {
      entry = { available: false, reason: CAPABILITY_REASONS.systemModeOnly, source: "install_mode" };
    } else if (input.broker.state === "none") {
      entry = { available: false, reason: CAPABILITY_REASONS.brokerNotConfigured, source: "broker" };
    } else if (input.broker.state === "unreachable") {
      const denied = input.broker.code === "permission_denied";
      entry = {
        available: false,
        reason: denied ? CAPABILITY_REASONS.brokerAccessDenied : CAPABILITY_REASONS.brokerUnreachable,
        source: "broker",
      };
    } else if (!input.broker.status.commands.includes(command)) {
      entry = { available: false, reason: CAPABILITY_REASONS.brokerUnsupported, source: "broker" };
    } else {
      entry = { available: true, source: "broker" };
    }
    caps[key] = entry;
  }

  caps["self_update"] = evaluateSelfUpdate(input, windowsOk);

  // ---- native helper ----
  for (const [key, flag] of Object.entries(HELPER_CAPABILITIES)) {
    let entry: CapabilityEntry;
    if (!windowsOk) entry = { available: false, reason: CAPABILITY_REASONS.windowsOnly, source: "platform" };
    else if (input.helper.state === "none") {
      entry = { available: false, reason: CAPABILITY_REASONS.helperNotConfigured, source: "win_helper" };
    } else if (input.helper.state === "unreachable") {
      entry = { available: false, reason: CAPABILITY_REASONS.helperUnreachable, source: "win_helper" };
    } else if (input.helper.capabilities[flag] !== true) {
      entry = { available: false, reason: CAPABILITY_REASONS.helperUnsupported, source: "win_helper" };
    } else {
      entry = { available: true, source: "win_helper" };
    }
    caps[key] = entry;
  }

  Object.assign(caps, input.extra);
  return {
    capabilities: caps,
    features: {
      pairing: caps["pairing"]?.available ?? true,
      broker: input.broker.state === "ok",
      self_update: caps["self_update"]?.available ?? false,
    },
  };
}

/**
 * Self-update (PR 15): installs need a real Windows install (`system` → `update_apply` of the broker, `user` →
 * the helper starts the updater detached via `process.launchBreakaway`), never a `dev` checkout or a simulated run,
 * and `updates.policy: enabled`. `check_only` / `disabled` turn installing off with an explanation.
 */
function evaluateSelfUpdate(input: CapabilityEvaluationInput, windowsOk: boolean): CapabilityEntry {
  const policy = input.updatesPolicy ?? "enabled";
  if (!windowsOk) return { available: false, reason: CAPABILITY_REASONS.windowsOnly, source: "platform" };
  if (policy === "disabled") return { available: false, reason: CAPABILITY_REASONS.updatesDisabled, source: "policy" };
  if (policy === "check_only") {
    return { available: false, reason: CAPABILITY_REASONS.updatesCheckOnly, source: "policy" };
  }
  if (input.simulate === true) {
    return { available: false, reason: CAPABILITY_REASONS.updatesSimulated, source: "platform" };
  }
  if (input.installMode === "dev") {
    return { available: false, reason: CAPABILITY_REASONS.updatesDevMode, source: "install_mode" };
  }
  if (input.installMode === "user") {
    if (input.helper.state === "none") {
      return { available: false, reason: CAPABILITY_REASONS.helperNotConfigured, source: "win_helper" };
    }
    if (input.helper.state === "unreachable") {
      return { available: false, reason: CAPABILITY_REASONS.helperUnreachable, source: "win_helper" };
    }
    return { available: true, source: "win_helper" };
  }
  if (input.broker.state === "none") {
    return { available: false, reason: CAPABILITY_REASONS.brokerNotConfigured, source: "broker" };
  }
  if (input.broker.state === "unreachable") {
    const denied = input.broker.code === "permission_denied";
    return {
      available: false,
      reason: denied ? CAPABILITY_REASONS.brokerAccessDenied : CAPABILITY_REASONS.brokerUnreachable,
      source: "broker",
    };
  }
  if (!input.broker.status.commands.includes(UPDATE_APPLY_COMMAND)) {
    return { available: false, reason: CAPABILITY_REASONS.brokerUnsupported, source: "broker" };
  }
  return { available: true, source: "broker" };
}

// ---------------------------------------------------------------------------
// Probe (I/O, caching)
// ---------------------------------------------------------------------------

export interface CapabilityProbeResult extends CapabilityEvaluation {
  install_mode: InstallMode;
  platform: string;
  /** ISO timestamp of the probe. */
  probed_at: string;
  helper: { reachable: boolean; version?: string; error?: string };
  broker: { reachable: boolean; version?: string; error?: string };
}

export interface CapabilityProbeOptions {
  installMode: InstallMode;
  /** Default `process.platform`. */
  platform?: NodeJS.Platform | string;
  simulate?: boolean;
  /** Native helper (`ProcessWinHelperClient` / `SimulatedWinHelper`); `null` = not configured. */
  helper?: Pick<WinHelperClient, "getCapabilities"> | null;
  /** Privileged broker; `null` = not configured. */
  broker?: Pick<BrokerClient, "ping"> | null;
  /** VPN service (`NordVpnService.describeBackend`). */
  vpn?: { describeBackend(): Promise<VpnBackendInfo> } | null;
  /** Config `updates.policy` (re-read on every probe; default `enabled`). */
  updatesPolicy?: UpdatesPolicy | (() => UpdatesPolicy);
  /** Extra / overriding entries. */
  extra?: () => Record<string, CapabilityEntry>;
  /** Per-source timeout. Default 1500 ms. */
  timeoutMs?: number;
  /** Results younger than this are reused. Default 30 s. */
  cacheTtlMs?: number;
  now?: () => number;
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const errCode = (e: unknown): string | undefined =>
  typeof (e as { code?: unknown } | null)?.code === "string" ? (e as { code: string }).code : undefined;

class ProbeTimeoutError extends Error {
  readonly code = "timeout";
}

function bounded<T>(fn: () => Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    Promise.resolve().then(fn),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ProbeTimeoutError(`timed out after ${ms} ms`)), ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

export class CapabilityProbe {
  private readonly opts: CapabilityProbeOptions;
  private lastResult: CapabilityProbeResult | null = null;
  private lastAt = 0;
  private inflight: Promise<CapabilityProbeResult> | null = null;

  constructor(options: CapabilityProbeOptions) {
    this.opts = options;
  }

  /** Latest result (`null` before the first probe). */
  get last(): CapabilityProbeResult | null {
    return this.lastResult;
  }

  /** Forgets the cached result (e.g. after the broker was (re)installed). */
  invalidate(): void {
    this.lastAt = 0;
  }

  /** Probes all sources (single flight; cached for `cacheTtlMs` unless `force`). Never throws. */
  probe(options: { force?: boolean } = {}): Promise<CapabilityProbeResult> {
    const now = (this.opts.now ?? Date.now)();
    const ttl = this.opts.cacheTtlMs ?? 30_000;
    if (!options.force && this.lastResult && now - this.lastAt < ttl) return Promise.resolve(this.lastResult);
    this.inflight ??= this.run().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async run(): Promise<CapabilityProbeResult> {
    const timeoutMs = this.opts.timeoutMs ?? 1500;
    const [helper, broker, vpn] = await Promise.all([
      this.probeHelper(timeoutMs),
      this.probeBroker(timeoutMs),
      this.probeVpn(timeoutMs),
    ]);
    let extra: Record<string, CapabilityEntry> = {};
    try {
      extra = this.opts.extra?.() ?? {};
    } catch {
      /* optional modules must not break the probe */
    }
    const platform = this.opts.platform ?? process.platform;
    const policy = this.opts.updatesPolicy;
    const evaluation = evaluateCapabilities({
      installMode: this.opts.installMode,
      platform,
      ...(this.opts.simulate !== undefined ? { simulate: this.opts.simulate } : {}),
      ...(policy !== undefined ? { updatesPolicy: typeof policy === "function" ? policy() : policy } : {}),
      helper,
      broker,
      vpn,
      extra,
    });
    const now = (this.opts.now ?? Date.now)();
    const result: CapabilityProbeResult = {
      ...evaluation,
      install_mode: this.opts.installMode,
      platform,
      probed_at: new Date(now).toISOString(),
      helper:
        helper.state === "ok"
          ? { reachable: true, version: helper.capabilities.version }
          : { reachable: false, ...(helper.state === "unreachable" ? { error: helper.error } : {}) },
      broker:
        broker.state === "ok"
          ? { reachable: true, version: broker.status.version }
          : { reachable: false, ...(broker.state === "unreachable" ? { error: broker.error } : {}) },
    };
    this.lastResult = result;
    this.lastAt = now;
    return result;
  }

  private async probeHelper(timeoutMs: number): Promise<HelperProbe> {
    const helper = this.opts.helper;
    if (!helper) return { state: "none" };
    try {
      return { state: "ok", capabilities: await bounded(() => helper.getCapabilities(), timeoutMs) };
    } catch (e) {
      return { state: "unreachable", error: errText(e) };
    }
  }

  private async probeBroker(timeoutMs: number): Promise<BrokerProbe> {
    const broker = this.opts.broker;
    if (!broker) return { state: "none" };
    try {
      return { state: "ok", status: await bounded(() => broker.ping(), timeoutMs) };
    } catch (e) {
      const code = errCode(e);
      return { state: "unreachable", error: errText(e), ...(code ? { code } : {}) };
    }
  }

  private async probeVpn(timeoutMs: number): Promise<VpnBackendInfo | null> {
    const vpn = this.opts.vpn;
    if (!vpn) return null;
    try {
      return await bounded(() => vpn.describeBackend(), timeoutMs);
    } catch {
      return { backend: "none", available: false, degraded: false, reason: CAPABILITY_REASONS.vpnUnknown };
    }
  }
}
