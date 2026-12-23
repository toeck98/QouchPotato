import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import type { QouchPotatoConfig } from "../config/index.js";
import type { StateStore } from "../state/state-store.js";
import type { VpnMode, VpnState } from "../state/types.js";

/**
 * NordVPN controller for Windows 11.
 *
 * - `wireguard_service`: silent NordLynx tunnel via `wireguard.exe /installtunnelservice`
 * - `nordvpn_cli`      : fallback via `NordVPN.exe -c -g <Country>` (+ focus restore)
 *
 * Everything with side effects (subprocesses, HTTP, file access, sleeping) is injectable.
 */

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

export type NordVpnErrorCode = "unknown_country" | "command_failed" | "disposed";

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

  private queue: Promise<unknown> = Promise.resolve();
  private activeTunnel: string | null = null;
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
    this.state.updateVpn({ provider: "nordvpn", mode: this.vpn.mode });
  }

  get mode(): VpnMode {
    return this.vpn.mode;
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
      if (this.vpn.mode === "wireguard_service") {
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
      try {
        await this.exec(this.vpn.cli.executable, ["-c", "-g", country]);
      } finally {
        await this.restoreFocus();
      }
    }
    const result = await this.settleStatus(true, country);
    this.emit("connected", country);
    return result;
  }

  private async doDisconnect(): Promise<VpnState> {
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
      try {
        await this.exec(this.vpn.cli.executable, ["-d"]);
      } finally {
        await this.restoreFocus();
      }
    }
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
