import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import type { QouchPotatoConfig } from "../config/index.js";
import type { InstallMode } from "../core/install-context.js";
import { type BrokerClient, BrokerError, isBrokerUnreachable } from "../platform/broker-client.js";
import type { StateStore } from "../state/state-store.js";
import type { VpnMode, VpnState } from "../state/types.js";

/**
 * NordVPN controller for Windows 11.
 *
 * - `wireguard_service`: silent NordLynx tunnel via `wireguard.exe /installtunnelservice`
 * - `nordvpn_cli`      : fallback via `NordVPN.exe -c -g <Country>` (+ focus restore)
 *
 * Install-mode aware execution (PR 12, only when `installMode` is passed and `vpn.mode` is `wireguard_service`):
 * - `system` + `BrokerClient`: the elevated tunnel service is driven by the QouchPotatoBroker
 *   (`vpn_connect` / `vpn_disconnect` / `vpn_status`); an unreachable broker (or a broker build without VPN
 *   support) falls back to the NordVPN CLI.
 * - `user` (or `system` without broker): installing a tunnel service needs elevation, so the non-elevated NordVPN
 *   CLI is used. Without the CLI the service reports `unavailable` with a reason – it never asks for elevation.
 * - `dev` / no install mode: exactly the configured `vpn.mode` (PR 05 behaviour).
 *
 * Everything with side effects (subprocesses, HTTP, file access, sleeping, the broker) is injectable.
 */

/** How VPN commands are executed right now. */
export type VpnBackend = "broker" | "wireguard_service" | "nordvpn_cli" | "none";

export interface VpnBackendInfo {
  backend: VpnBackend;
  available: boolean;
  /** Works, but not the preferred way (CLI instead of the WireGuard service). */
  degraded: boolean;
  /** Human-readable explanation (German, shown in the UIs) for degraded / unavailable backends. */
  reason?: string;
}

/** Execution plan derived from install mode, config and broker presence. */
type VpnPlan = "legacy" | "broker" | "cli";

export const VPN_REASON_USER_MODE =
  "Benutzer-Modus: VPN über die NordVPN-App; WireGuard-Dienst nur im System-Modus mit QouchPotatoBroker";
export const VPN_REASON_BROKER_DOWN = "QouchPotatoBroker nicht erreichbar – VPN über die NordVPN-App";
export const VPN_REASON_NO_BACKEND =
  "Weder QouchPotatoBroker noch die NordVPN-App verfügbar – VPN-Steuerung nicht möglich";

// ---------------------------------------------------------------------------
// Injectable abstractions
// ---------------------------------------------------------------------------

export interface CommandResult {
  /** Exit code; `null` if the process was terminated by a signal/timeout. */
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export interface CommandRunner {
  /** Runs `command` without a shell. Resolves for non-zero exit codes, rejects if it cannot be spawned. */
  run(command: string, args: readonly string[], options?: { timeoutMs?: number }): Promise<CommandResult>;
}

/** Default runner based on `child_process.execFile`. */
export class ExecFileCommandRunner implements CommandRunner {
  run(command: string, args: readonly string[], options: { timeoutMs?: number } = {}): Promise<CommandResult> {
    return new Promise((resolve, reject) => {
      execFile(
        command,
        [...args],
        {
          windowsHide: true,
          timeout: options.timeoutMs ?? 60_000,
          encoding: "utf8",
          maxBuffer: 4 * 1024 * 1024,
        },
        (error, stdout, stderr) => {
          if (!error) return resolve({ exitCode: 0, stdout, stderr });
          const e = error as NodeJS.ErrnoException & {
            code?: number | string | null;
            killed?: boolean;
          };
          if (typeof e.code === "number") return resolve({ exitCode: e.code, stdout, stderr });
          if (e.killed) return resolve({ exitCode: null, stdout, stderr: stderr || "command timed out" });
          reject(error);
        },
      );
    });
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface VpnFileSystem {
  readFile(path: string): Promise<string>;
  writeFile(path: string, data: string): Promise<void>;
}

const defaultFs: VpnFileSystem = {
  readFile: (p) => readFile(p, "utf8"),
  writeFile: (p, d) => writeFile(p, d, "utf8"),
};

// ---------------------------------------------------------------------------
// Pure helpers: profile naming
// ---------------------------------------------------------------------------

/** "United States" -> "united-states" */
export function countrySlug(country: string): string {
  return country
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** "nordlynx-<country>.conf" + "United States" -> "nordlynx-united-states.conf" */
export function wireguardConfigFileName(pattern: string, country: string): string {
  return pattern.replace(/<country>/g, countrySlug(country));
}

function joinPath(dir: string, file: string): string {
  const sep = dir.includes("\\") || /^[A-Za-z]:/.test(dir) ? "\\" : "/";
  return dir.endsWith("\\") || dir.endsWith("/") ? `${dir}${file}` : `${dir}${sep}${file}`;
}

/** Tunnel (= Windows service) name of a config path: file name without `.conf`. */
export function tunnelNameFromConfigPath(confPath: string): string {
  const base = confPath.split(/[\\/]/).pop() ?? confPath;
  return base.replace(/\.conf$/i, "");
}

export function buildWireguardConfigPath(wg: QouchPotatoConfig["vpn"]["wireguard"], country: string): string {
  return joinPath(wg.config_dir, wireguardConfigFileName(wg.config_pattern, country));
}

// ---------------------------------------------------------------------------
// Pure helpers: AllowedIPs without LAN subnets
// ---------------------------------------------------------------------------

type Interval = readonly [start: number, end: number];

function parseIpv4(ip: string): number {
  const parts = ip.split(".");
  if (parts.length !== 4) throw new Error(`Invalid IPv4 address "${ip}"`);
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || Number(p) > 255) throw new Error(`Invalid IPv4 address "${ip}"`);
    n = n * 256 + Number(p);
  }
  return n;
}

function formatIpv4(n: number): string {
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
}

/** Address range covered by an IPv4 CIDR (host bits are ignored). */
export function cidrToRange(cidr: string): Interval {
  const [ip, bitsStr, extra] = cidr.trim().split("/");
  if (ip === undefined || bitsStr === undefined || extra !== undefined || !/^\d{1,2}$/.test(bitsStr)) {
    throw new Error(`Invalid IPv4 CIDR "${cidr}"`);
  }
  const bits = Number(bitsStr);
  if (bits > 32) throw new Error(`Invalid IPv4 CIDR "${cidr}"`);
  const size = 2 ** (32 - bits);
  const start = Math.floor(parseIpv4(ip) / size) * size;
  return [start, start + size - 1];
}

function rangeToCidrs(start: number, end: number): string[] {
  const out: string[] = [];
  let cur = start;
  while (cur <= end) {
    // largest block aligned at `cur` that still fits into [cur, end]
    let size = cur === 0 ? 2 ** 32 : cur & -cur;
    if (size < 0) size = 2 ** 31;
    while (cur + size - 1 > end) size /= 2;
    out.push(`${formatIpv4(cur)}/${32 - Math.log2(size)}`);
    cur += size;
  }
  return out;
}

/**
 * Minimal IPv4 CIDR list covering 0.0.0.0/0 *except* `excluded`.
 * With the RFC1918 subnets this yields the well-known "WireGuard allowed IPs calculator" result.
 */
export function computeAllowedIps(excluded: readonly string[]): string[] {
  const ranges = excluded.map(cidrToRange).sort((a, b) => a[0] - b[0]);
  const out: string[] = [];
  let next = 0;
  for (const [s, e] of ranges) {
    if (s > next) out.push(...rangeToCidrs(next, s - 1));
    next = Math.max(next, e + 1);
  }
  if (next <= 2 ** 32 - 1) out.push(...rangeToCidrs(next, 2 ** 32 - 1));
  return out;
}

/** Entries of every `AllowedIPs = …` line in a WireGuard config. */
export function parseAllowedIps(conf: string): string[] {
  const out: string[] = [];
  for (const m of conf.matchAll(/^[ \t]*AllowedIPs[ \t]*=[ \t]*(.*)$/gim)) {
    for (const part of (m[1] ?? "").split(",")) {
      const v = part.trim();
      if (v) out.push(v);
    }
  }
  return out;
}

export interface AllowedIpsCheck {
  /** `true` if no AllowedIPs entry overlaps a bypass subnet (and at least one entry exists). */
  ok: boolean;
  allowedIps: string[];
  /** `AllowedIPs` entries (IPv4) overlapping a bypass subnet. */
  overlapping: string[];
}

/** Checks that no IPv4 `AllowedIPs` entry routes (part of) the LAN subnets into the tunnel. */
export function checkAllowedIps(conf: string, lanBypassSubnets: readonly string[]): AllowedIpsCheck {
  const allowedIps = parseAllowedIps(conf);
  const bypass = lanBypassSubnets.map(cidrToRange);
  const overlapping = allowedIps.filter((entry) => {
    if (entry.includes(":")) return false; // IPv6 does not touch RFC1918
    const [s, e] = cidrToRange(entry.includes("/") ? entry : `${entry}/32`);
    return bypass.some(([bs, be]) => s <= be && bs <= e);
  });
  return { ok: allowedIps.length > 0 && overlapping.length === 0, allowedIps, overlapping };
}

/**
 * Rewrites all `AllowedIPs` lines of a WireGuard config: IPv4 `0.0.0.0/0` (or any entry overlapping the
 * bypass subnets) is replaced by the LAN-free equivalent, IPv6 entries are kept.
 */
export function applyLanBypassToConfig(conf: string, lanBypassSubnets: readonly string[]): string {
  const v4 = computeAllowedIps(lanBypassSubnets);
  const check = checkAllowedIps(conf, lanBypassSubnets);
  const keepV6 = check.allowedIps.filter((e) => e.includes(":"));
  const keepV4 = check.allowedIps.filter((e) => !e.includes(":") && !check.overlapping.includes(e));
  const merged = [...new Set([...v4, ...keepV4, ...keepV6])].join(", ");
  let replaced = false;
  const lines = conf.split(/(\r?\n)/).map((line) => {
    if (!/^[ \t]*AllowedIPs[ \t]*=/i.test(line)) return line;
    if (replaced) return null; // collapse multiple AllowedIPs lines
    replaced = true;
    return `AllowedIPs = ${merged}`;
  });
  if (!replaced) throw new Error("WireGuard config has no AllowedIPs line");
  // drop removed lines together with their preceding line break
  const result: string[] = [];
  for (const l of lines) {
    if (l === null) {
      if (result.length > 0 && /^\r?\n$/.test(result[result.length - 1]!)) result.pop();
      continue;
    }
    result.push(l);
  }
  return result.join("");
}

// ---------------------------------------------------------------------------
// IP insights
// ---------------------------------------------------------------------------

export interface IpInsights {
  /** NordVPN "protected" flag (`status` in the API). */
  protected: boolean;
  ip: string | null;
  country: string | null;
  city: string | null;
  isp: string | null;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v : null);

/** Parses the NordVPN `get_user_info_data` response. Throws on unusable payloads. */
export function parseIpInsights(data: unknown): IpInsights {
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new Error("IP insights response is not an object");
  }
  const d = data as Record<string, unknown>;
  const ip = str(d.ip);
  if (ip === null && typeof d.status !== "boolean") {
    throw new Error("IP insights response contains neither ip nor status");
  }
  return {
    protected: d.status === true || d.protected === true,
    ip,
    country: str(d.country),
    city: str(d.city),
    isp: str(d.isp),
  };
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export type NordVpnErrorCode = "unknown_country" | "command_failed" | "disposed" | "unavailable";

export class NordVpnError extends Error {
  constructor(
    readonly code: NordVpnErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "NordVpnError";
  }
}

export interface NordVpnEvents {
  connected: [country: string];
  disconnected: [];
  /** Every effective VPN state update. */
  status: [state: VpnState];
  vpn_error: [error: Error];
}

export interface NordVpnDeps {
  state: StateStore;
  runner?: CommandRunner;
  fetch?: FetchLike;
  fs?: VpnFileSystem;
  /** Called right after a CLI connect/disconnect, typically `() => appManager.restoreFocus()`. */
  onRestoreFocus?: () => unknown;
  /** Rewrite the WireGuard profile's AllowedIPs (LAN bypass) before connecting. Default false. */
  ensureLanBypass?: boolean;
  /** Pause for the tunnel/NordVPN to come up before querying the IP. Default 2000 ms. */
  settleDelayMs?: number;
  /** Max IP-insights attempts after connect/disconnect until the result matches. Default 3. */
  statusAttempts?: number;
  statusRetryDelayMs?: number;
  /** Timeout for install/uninstall/connect commands. Default 60 s. */
  commandTimeoutMs?: number;
  requestTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /**
   * Install mode (`InstallContext.mode`). Absent: the configured `vpn.mode` is executed as is (PR 05 behaviour).
   */
  installMode?: InstallMode;
  /** Privileged broker for `system` installs (`NamedPipeBrokerClient` / `SimulatedBrokerClient`). */
  broker?: BrokerClient | null;
  /** Is the NordVPN CLI installed? Default: `vpn.cli.executable` exists. */
  cliAvailable?: () => boolean;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class NordVpnService extends EventEmitter<NordVpnEvents> {
  private readonly vpn: QouchPotatoConfig["vpn"];
  private readonly state: StateStore;
  private readonly runner: CommandRunner;
  private readonly fetchFn: FetchLike;
  private readonly fs: VpnFileSystem;
  private readonly onRestoreFocus: (() => unknown) | undefined;
  private readonly ensureLan: boolean;
  private readonly settleDelayMs: number;
  private readonly statusAttempts: number;
  private readonly statusRetryDelayMs: number;
  private readonly commandTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly installMode: InstallMode | undefined;
  private readonly broker: BrokerClient | null;
  private readonly cliAvailable: () => boolean;

  private queue: Promise<unknown> = Promise.resolve();
  private activeTunnel: string | null = null;
  /** Backend that executed the last successful connect/disconnect/reconcile (`null`: none yet). */
  private lastBackend: VpnBackend | null = null;
  private disposed = false;

  constructor(config: Pick<QouchPotatoConfig, "vpn">, deps: NordVpnDeps) {
    super();
    this.vpn = config.vpn;
    this.state = deps.state;
    this.runner = deps.runner ?? new ExecFileCommandRunner();
    this.fetchFn = deps.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.fs = deps.fs ?? defaultFs;
    this.onRestoreFocus = deps.onRestoreFocus;
    this.ensureLan = deps.ensureLanBypass ?? false;
    this.settleDelayMs = deps.settleDelayMs ?? 2000;
    this.statusAttempts = Math.max(1, deps.statusAttempts ?? 3);
    this.statusRetryDelayMs = deps.statusRetryDelayMs ?? 1500;
    this.commandTimeoutMs = deps.commandTimeoutMs ?? 60_000;
    this.requestTimeoutMs = deps.requestTimeoutMs ?? 8000;
    this.sleep = deps.sleep ?? defaultSleep;
    this.installMode = deps.installMode;
    this.broker = deps.broker ?? null;
    this.cliAvailable = deps.cliAvailable ?? (() => existsSync(this.vpn.cli.executable));
    this.state.updateVpn({ provider: "nordvpn", mode: this.vpn.mode });
  }

  get mode(): VpnMode {
    return this.vpn.mode;
  }

  /** Backend that executed the last successful VPN command (`null` until the first one). */
  get activeBackend(): VpnBackend | null {
    return this.lastBackend;
  }

  /**
   * Which backend VPN commands would use right now, and why (for capabilities / diagnostics). Asks the broker
   * for its status (short timeout inside the client); never throws.
   */
  async describeBackend(): Promise<VpnBackendInfo> {
    const plan = this.plan();
    if (plan === "legacy") {
      if (this.vpn.mode === "wireguard_service")
        return { backend: "wireguard_service", available: true, degraded: false };
      const cli = this.safeCliAvailable();
      return cli
        ? { backend: "nordvpn_cli", available: true, degraded: false }
        : { backend: "none", available: false, degraded: false, reason: "NordVPN-App (CLI) nicht gefunden" };
    }
    if (plan === "broker" && (await this.brokerReachable())) {
      return { backend: "broker", available: true, degraded: false };
    }
    if (this.safeCliAvailable()) {
      return {
        backend: "nordvpn_cli",
        available: true,
        degraded: true,
        reason: plan === "broker" ? VPN_REASON_BROKER_DOWN : VPN_REASON_USER_MODE,
      };
    }
    return { backend: "none", available: false, degraded: false, reason: VPN_REASON_NO_BACKEND };
  }

  private plan(): VpnPlan {
    if (this.installMode === undefined || this.installMode === "dev" || this.vpn.mode !== "wireguard_service") {
      return "legacy";
    }
    return this.installMode === "system" && this.broker ? "broker" : "cli";
  }

  private safeCliAvailable(): boolean {
    try {
      return this.cliAvailable();
    } catch {
      return false;
    }
  }

  private async brokerReachable(): Promise<boolean> {
    try {
      return (await this.broker?.isAvailable()) ?? false;
    } catch {
      return false;
    }
  }

  /** Broker errors that mean "use the CLI instead" (not installed / not running / no VPN support in this build). */
  private static brokerFallsBack(err: unknown): boolean {
    return isBrokerUnreachable(err) || (err instanceof BrokerError && err.code === "not_supported");
  }

  /** Throws `unavailable` (with the reason) if the CLI fallback is not installed. */
  private requireCli(plan: VpnPlan): void {
    if (this.safeCliAvailable()) return;
    const error = new NordVpnError(
      "unavailable",
      plan === "broker" ? VPN_REASON_NO_BACKEND : `${VPN_REASON_USER_MODE} – die NordVPN-App wurde nicht gefunden`,
    );
    this.emit("vpn_error", error);
    throw error;
  }

  private warnFallback(err: unknown): void {
    const msg = err instanceof Error ? err.message : String(err);
    this.emit("vpn_error", new Error(`QouchPotatoBroker unusable (${msg}); falling back to the NordVPN CLI`));
  }

  get countries(): readonly string[] {
    return this.vpn.countries;
  }

  /** Name of the tunnel this service installed (WireGuard mode), if any. */
  get activeTunnelName(): string | null {
    return this.activeTunnel;
  }

  /** Resolves a (case-insensitive) country to its configured spelling. Throws for unknown countries. */
  resolveCountry(country: string): string {
    const wanted = country.trim().toLowerCase();
    const match = this.vpn.countries.find((c) => c.toLowerCase() === wanted);
    if (!match) {
      throw new NordVpnError(
        "unknown_country",
        `Unknown VPN country "${country}". Allowed: ${this.vpn.countries.join(", ")}`,
      );
    }
    return match;
  }

  wireguardConfigPath(country: string): string {
    return buildWireguardConfigPath(this.vpn.wireguard, this.resolveCountry(country));
  }

  /** Checks (and with `fix` rewrites) the AllowedIPs of the profile for `country`. */
  async inspectLanBypass(country: string, fix = false): Promise<AllowedIpsCheck & { fixed: boolean }> {
    const path = this.wireguardConfigPath(country);
    const conf = await this.fs.readFile(path);
    const check = checkAllowedIps(conf, this.vpn.lan_bypass_subnets);
    if (check.ok || !fix) return { ...check, fixed: false };
    const rewritten = applyLanBypassToConfig(conf, this.vpn.lan_bypass_subnets);
    await this.fs.writeFile(path, rewritten);
    return { ...checkAllowedIps(rewritten, this.vpn.lan_bypass_subnets), fixed: true };
  }

  /** Connects (or switches country). Calls are executed strictly one after another. */
  async connect(country: string): Promise<VpnState> {
    const resolved = this.resolveCountry(country); // fail fast, before queueing
    return this.enqueue(() => this.doConnect(resolved));
  }

  disconnect(): Promise<VpnState> {
    return this.enqueue(() => this.doDisconnect());
  }

  /** Queries IP insights and updates the state. Returns `null` if the API is not reachable. */
  refreshStatus(): Promise<VpnState | null> {
    return this.enqueue(async () => {
      const insights = await this.fetchInsights();
      return insights ? this.applyInsights(insights) : null;
    });
  }

  /**
   * Startup reconciliation: aligns `state.vpn` with the real world after a daemon restart.
   *
   * - `wireguard_service`: asks the service manager (`sc query WireGuardTunnel$<name>`) which configured
   *   country tunnel is RUNNING and adopts it as the active tunnel.
   * - IP insights enrich the state (ip/city/isp). If they are unreachable, the tunnel status is kept and
   *   `ip` stays `null` (unknown) – never a bogus `connected: false`.
   *
   * Never throws.
   */
  reconcile(): Promise<VpnState | null> {
    return this.enqueue(async () => {
      let tunnelCountry: string | null = null;
      const plan = this.plan();
      if (plan === "broker") {
        tunnelCountry = await this.findBrokerTunnelCountry();
      } else if (this.vpn.mode === "wireguard_service" && plan === "legacy") {
        tunnelCountry = await this.findRunningTunnelCountry();
      }
      const insights = await this.fetchInsights();
      if (tunnelCountry !== null) {
        this.state.updateVpn({
          connected: true,
          provider: "nordvpn",
          mode: this.vpn.mode,
          country: tunnelCountry,
          city: insights?.city ?? null,
          ip: insights?.ip ?? null,
          isp: insights?.isp ?? null,
        });
        return this.publish();
      }
      return insights ? this.applyInsights(insights) : null;
    });
  }

  /**
   * Broker `vpn_status`: the configured country whose tunnel is up (adopted as `activeTunnel`). An unreachable
   * broker falls back to the (non-elevated) service manager query.
   */
  private async findBrokerTunnelCountry(): Promise<string | null> {
    try {
      const status = await this.broker!.vpnStatus();
      this.lastBackend = "broker";
      if (!status.connected || typeof status.profile !== "string") return null;
      for (const country of this.vpn.countries) {
        const tunnel = tunnelNameFromConfigPath(buildWireguardConfigPath(this.vpn.wireguard, country));
        if (tunnel === status.profile) {
          this.activeTunnel = tunnel;
          return country;
        }
      }
      return null;
    } catch (err) {
      if (!NordVpnService.brokerFallsBack(err)) {
        this.emit("vpn_error", err instanceof Error ? err : new Error(String(err)));
        return null;
      }
      return this.findRunningTunnelCountry();
    }
  }

  /** Country whose WireGuard tunnel service is currently RUNNING (adopted as `activeTunnel`), if any. */
  private async findRunningTunnelCountry(): Promise<string | null> {
    for (const country of this.vpn.countries) {
      const tunnel = tunnelNameFromConfigPath(buildWireguardConfigPath(this.vpn.wireguard, country));
      try {
        const res = await this.runner.run("sc", ["query", `WireGuardTunnel$${tunnel}`], {
          timeoutMs: this.requestTimeoutMs,
        });
        if (res.exitCode === 0 && /STATE\s*:\s*\d+\s+RUNNING/i.test(res.stdout)) {
          this.activeTunnel = tunnel;
          return country;
        }
      } catch (err) {
        this.emit("vpn_error", err instanceof Error ? err : new Error(String(err)));
        return null; // `sc` is not available (non-Windows) – no point in asking again
      }
    }
    return null;
  }

  /** Rejects new calls and waits for running ones. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.queue.catch(() => undefined);
    this.removeAllListeners();
  }

  // -------------------------------------------------------------------------

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    if (this.disposed) return Promise.reject(new NordVpnError("disposed", "NordVpnService is disposed"));
    const run = this.queue.then(() => {
      if (this.disposed) throw new NordVpnError("disposed", "NordVpnService is disposed");
      return task();
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async exec(command: string, args: string[]): Promise<void> {
    let result: CommandResult;
    try {
      result = await this.runner.run(command, args, { timeoutMs: this.commandTimeoutMs });
    } catch (err) {
      throw this.fail(`Cannot execute ${command}: ${(err as Error).message}`);
    }
    if (result.exitCode !== 0) {
      const detail = (result.stderr || result.stdout).trim();
      throw this.fail(`${command} ${args.join(" ")} failed (exit ${result.exitCode})${detail ? `: ${detail}` : ""}`);
    }
  }

  private fail(message: string): NordVpnError {
    const error = new NordVpnError("command_failed", message);
    this.emit("vpn_error", error);
    return error;
  }

  private async doConnect(country: string): Promise<VpnState> {
    const plan = this.plan();
    if (plan !== "legacy") {
      if (plan === "broker" && (await this.connectViaBroker(country))) {
        const result = await this.settleStatus(true, country);
        this.emit("connected", country);
        return result;
      }
      this.requireCli(plan);
      await this.cliCommand(["-c", "-g", country]);
      this.activeTunnel = null;
      this.lastBackend = "nordvpn_cli";
      const result = await this.settleStatus(true, country);
      this.emit("connected", country);
      return result;
    }
    if (this.vpn.mode === "wireguard_service") {
      const wg = this.vpn.wireguard.executable;
      const confPath = buildWireguardConfigPath(this.vpn.wireguard, country);
      const tunnel = tunnelNameFromConfigPath(confPath);
      if (this.ensureLan) await this.inspectLanBypass(country, true);
      let previousRemoved = false;
      if (this.activeTunnel !== null && this.activeTunnel !== tunnel) {
        await this.exec(wg, ["/uninstalltunnelservice", this.activeTunnel]);
        this.activeTunnel = null;
        previousRemoved = true;
      }
      if (this.activeTunnel !== tunnel) {
        try {
          await this.exec(wg, ["/installtunnelservice", confPath]);
        } catch (err) {
          // The old tunnel is already gone: do not keep reporting it as connected.
          if (previousRemoved) {
            this.state.updateVpn({
              connected: false,
              country: null,
              city: null,
              ip: null,
              isp: null,
            });
            this.publish();
          }
          throw err;
        }
        this.activeTunnel = tunnel;
      }
    } else {
      await this.cliCommand(["-c", "-g", country]);
    }
    this.lastBackend = this.vpn.mode;
    const result = await this.settleStatus(true, country);
    this.emit("connected", country);
    return result;
  }

  /** NordVPN CLI command followed by the focus restore (the app pops up a window). */
  private async cliCommand(args: string[]): Promise<void> {
    try {
      await this.exec(this.vpn.cli.executable, args);
    } finally {
      await this.restoreFocus();
    }
  }

  /** `vpn_connect` through the broker. `false`: the broker is unusable → the caller falls back to the CLI. */
  private async connectViaBroker(country: string): Promise<boolean> {
    const tunnel = tunnelNameFromConfigPath(buildWireguardConfigPath(this.vpn.wireguard, country));
    try {
      await this.broker!.vpnConnect(tunnel);
    } catch (err) {
      if (NordVpnService.brokerFallsBack(err)) {
        this.warnFallback(err);
        return false;
      }
      throw this.fail(`Broker vpn_connect ${tunnel} failed: ${(err as Error).message}`);
    }
    this.activeTunnel = tunnel;
    this.lastBackend = "broker";
    return true;
  }

  /** `vpn_disconnect` through the broker. `false`: the broker is unusable → the caller falls back to the CLI. */
  private async disconnectViaBroker(): Promise<boolean> {
    try {
      await this.broker!.vpnDisconnect();
    } catch (err) {
      if (NordVpnService.brokerFallsBack(err)) {
        this.warnFallback(err);
        return false;
      }
      throw this.fail(`Broker vpn_disconnect failed: ${(err as Error).message}`);
    }
    this.activeTunnel = null;
    this.lastBackend = "broker";
    return true;
  }

  private async doDisconnect(): Promise<VpnState> {
    const plan = this.plan();
    if (plan !== "legacy") {
      // A CLI connection (fallback) is also torn down by the CLI.
      const viaBroker = plan === "broker" && this.lastBackend !== "nordvpn_cli" && (await this.disconnectViaBroker());
      if (!viaBroker) {
        this.requireCli(plan);
        await this.cliCommand(["-d"]);
        this.lastBackend = "nordvpn_cli";
      }
      const result = await this.settleStatus(false, null);
      this.emit("disconnected");
      return result;
    }
    if (this.vpn.mode === "wireguard_service") {
      const known = this.state.getState().vpn.country;
      const tunnel =
        this.activeTunnel ??
        (known !== null && this.vpn.countries.includes(known)
          ? tunnelNameFromConfigPath(buildWireguardConfigPath(this.vpn.wireguard, known))
          : null);
      if (tunnel !== null) await this.exec(this.vpn.wireguard.executable, ["/uninstalltunnelservice", tunnel]);
      this.activeTunnel = null;
    } else {
      await this.cliCommand(["-d"]);
    }
    this.lastBackend = this.vpn.mode;
    const result = await this.settleStatus(false, null);
    this.emit("disconnected");
    return result;
  }

  private async restoreFocus(): Promise<void> {
    if (!this.onRestoreFocus) return;
    try {
      await this.onRestoreFocus();
    } catch (err) {
      this.emit("vpn_error", err as Error);
    }
  }

  /**
   * Polls IP insights until the protection flag equals `expectConnected` (bounded). If the API is not
   * reachable, the state follows the executed command instead.
   */
  private async settleStatus(expectConnected: boolean, country: string | null): Promise<VpnState> {
    if (this.settleDelayMs > 0) await this.sleep(this.settleDelayMs);
    let last: IpInsights | null = null;
    for (let attempt = 1; attempt <= this.statusAttempts; attempt++) {
      last = await this.fetchInsights();
      if (last && last.protected === expectConnected) break;
      if (attempt < this.statusAttempts && this.statusRetryDelayMs > 0) await this.sleep(this.statusRetryDelayMs);
    }
    if (last) {
      const insights: IpInsights = expectConnected ? { ...last, country: last.country ?? country } : last;
      return this.applyInsights(insights);
    }
    this.state.updateVpn({
      connected: expectConnected,
      provider: "nordvpn",
      mode: this.vpn.mode,
      country,
      city: null,
      ip: null,
      isp: null,
    });
    return this.publish();
  }

  private applyInsights(i: IpInsights): VpnState {
    this.state.updateVpn({
      connected: i.protected,
      provider: "nordvpn",
      mode: this.vpn.mode,
      country: i.protected ? i.country : null,
      city: i.protected ? i.city : null,
      ip: i.ip,
      isp: i.isp,
    });
    return this.publish();
  }

  private publish(): VpnState {
    const s = { ...this.state.getState().vpn };
    this.emit("status", s);
    return s;
  }

  private async fetchInsights(): Promise<IpInsights | null> {
    try {
      const res = await this.fetchFn(this.vpn.ip_insights_url, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
      if (!res.ok) throw new Error(`IP insights HTTP ${res.status}`);
      return parseIpInsights(await res.json());
    } catch (err) {
      this.emit("vpn_error", err instanceof Error ? err : new Error(String(err)));
      return null;
    }
  }
}
