import os from "node:os";

/**
 * `Host` header allow-list against DNS rebinding: a malicious page on `evil.example` that re-resolves its own
 * name to the appliance's LAN IP still sends `Host: evil.example`, which is rejected here.
 *
 * Allowed by default: `localhost`, the loopback addresses, every non-internal address of the network interfaces,
 * `os.hostname()` and `<hostname>.local`, plus the entries of `server.allowed_hosts` (`"*"` = any host).
 */

export type NetworkInterfacesFn = () => NodeJS.Dict<os.NetworkInterfaceInfo[]>;

export interface HostAllowlistOptions {
  /** `server.allowed_hosts` (host names or IPs, an optional `:port` and IPv6 brackets are ignored). */
  allowedHosts?: readonly string[];
  /** Default: `os.networkInterfaces`. */
  networkInterfaces?: NetworkInterfacesFn;
  /** Default: `os.hostname()`. */
  hostname?: string;
  /** Re-read the interface addresses at most this often on a miss (DHCP changes at runtime). Default 5 s. */
  refreshIntervalMs?: number;
  now?: () => number;
}

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "::1"] as const;

/**
 * Normalises a `Host` header value or an allow-list entry to a bare, lower-case host: strips the port, IPv6
 * brackets, an IPv6 zone id and a trailing dot. Returns `undefined` for empty or malformed values.
 */
export function normalizeHost(value: string | undefined | null): string | undefined {
  if (typeof value !== "string") return undefined;
  let host = value.trim().toLowerCase();
  if (host === "") return undefined;
  if (host.startsWith("[")) {
    // [v6] or [v6]:port
    const end = host.indexOf("]");
    if (end < 0) return undefined;
    const rest = host.slice(end + 1);
    if (rest !== "" && !/^:\d{1,5}$/.test(rest)) return undefined;
    host = host.slice(1, end);
  } else if ((host.match(/:/g) ?? []).length === 1) {
    // name:port or v4:port
    const [name, port] = host.split(":") as [string, string];
    if (!/^\d{1,5}$/.test(port)) return undefined;
    host = name;
  }
  // (two or more colons without brackets: a bare IPv6 address such as "::1")
  host = host.replace(/%.*$/, "").replace(/\.$/, "");
  if (host === "" || /[\s/\\?#@]/.test(host)) return undefined;
  return host;
}

export class HostAllowlist {
  private readonly staticHosts: ReadonlySet<string>;
  private readonly anyHost: boolean;
  private readonly networkInterfaces: NetworkInterfacesFn;
  private readonly refreshIntervalMs: number;
  private readonly now: () => number;
  private interfaceHosts: ReadonlySet<string> = new Set();
  private lastRefresh = Number.NEGATIVE_INFINITY;

  constructor(options: HostAllowlistOptions = {}) {
    this.networkInterfaces = options.networkInterfaces ?? os.networkInterfaces;
    this.refreshIntervalMs = options.refreshIntervalMs ?? 5000;
    this.now = options.now ?? Date.now;
    const configured = options.allowedHosts ?? [];
    this.anyHost = configured.some((h) => h.trim() === "*");
    const hostname = normalizeHost(options.hostname ?? os.hostname());
    const hosts = new Set<string>(LOOPBACK_HOSTS);
    if (hostname) {
      hosts.add(hostname);
      if (!hostname.endsWith(".local")) hosts.add(`${hostname}.local`);
    }
    for (const entry of configured) {
      const h = normalizeHost(entry);
      if (h && h !== "*") hosts.add(h);
    }
    this.staticHosts = hosts;
    this.refreshInterfaces();
  }

  /** True if every `Host` is accepted (`"*"` in `server.allowed_hosts`). */
  get allowsAnyHost(): boolean {
    return this.anyHost;
  }

  /** Currently allowed hosts (normalised), mainly for diagnostics and tests. */
  get hosts(): string[] {
    return [...new Set([...this.staticHosts, ...this.interfaceHosts])];
  }

  /** True if a raw `Host` header value is allowed. A missing/malformed header is never allowed. */
  isAllowed(hostHeader: string | undefined | null): boolean {
    if (this.anyHost) return true;
    const host = normalizeHost(hostHeader);
    if (host === undefined) return false;
    if (this.staticHosts.has(host) || this.interfaceHosts.has(host)) return true;
    // Addresses can change at runtime (DHCP, VPN adapters): re-read them on a miss, rate limited.
    if (this.now() - this.lastRefresh >= this.refreshIntervalMs) {
      this.refreshInterfaces();
      return this.interfaceHosts.has(host);
    }
    return false;
  }

  private refreshInterfaces(): void {
    this.lastRefresh = this.now();
    const hosts = new Set<string>();
    try {
      for (const infos of Object.values(this.networkInterfaces())) {
        for (const info of infos ?? []) {
          if (info.internal) continue; // loopback is always allowed via LOOPBACK_HOSTS
          const h = normalizeHost(info.family === "IPv6" ? `[${info.address}]` : info.address);
          if (h) hosts.add(h);
        }
      }
    } catch {
      /* no interface information (sandbox): loopback + configured hosts still work */
    }
    this.interfaceHosts = hosts;
  }
}
