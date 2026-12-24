import type { IncomingMessage } from "node:http";
import net from "node:net";

/** An IP address or CIDR range (`server.trusted_proxies`). */
export function isProxyRange(value: string): boolean {
  const [address = "", prefix, ...rest] = value.split("/");
  const family = net.isIP(address);
  if (family === 0 || rest.length > 0) return false;
  return prefix === undefined || (/^\d{1,3}$/.test(prefix) && Number(prefix) <= (family === 4 ? 32 : 128));
}

/** `::ffff:192.0.2.1` (IPv4 client of a dual-stack socket) → `192.0.2.1`. */
const normalize = (address: string): string => {
  const [bare = ""] = address.trim().split("%", 1);
  return /^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(bare) ? bare.slice(7) : bare;
};

/**
 * Reverse proxies whose `X-Forwarded-For` is believed. Without an entry the header is ignored: otherwise any client
 * could pick the address that rate and connection limits count.
 */
export class TrustedProxies {
  private readonly ranges = new net.BlockList();
  readonly isEmpty: boolean;

  constructor(entries: readonly string[] = []) {
    this.isEmpty = entries.length === 0;
    for (const entry of entries) {
      if (!isProxyRange(entry)) throw new TypeError(`invalid trusted proxy "${entry}"`);
      const [address = "", prefix] = entry.split("/");
      const type = net.isIPv4(address) ? "ipv4" : "ipv6";
      if (prefix === undefined) this.ranges.addAddress(address, type);
      else this.ranges.addSubnet(address, Number(prefix), type);
    }
  }

  isTrusted(address: string | undefined): boolean {
    if (this.isEmpty || !address) return false;
    const ip = normalize(address);
    const family = net.isIP(ip);
    return family !== 0 && this.ranges.check(ip, family === 4 ? "ipv4" : "ipv6");
  }

  /** Address of the client: the last hop in `X-Forwarded-For` that is not one of the trusted proxies. */
  clientIp(req: Pick<IncomingMessage, "headers" | "socket">): string {
    let ip = req.socket.remoteAddress ?? "unknown";
    if (!this.isTrusted(ip)) return ip;
    const header = req.headers["x-forwarded-for"];
    const hops = (Array.isArray(header) ? header.join(",") : (header ?? "")).split(",");
    for (const hop of hops.reverse()) {
      const address = normalize(hop);
      if (net.isIP(address) === 0) break;
      ip = address;
      if (!this.isTrusted(address)) break;
    }
    return ip;
  }
}
