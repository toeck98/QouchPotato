import os from "node:os";
import type { NetworkInterfacesFn } from "../security/host-allowlist.js";
import { isLoopbackBind } from "../services/mdns-advertiser.js";

/**
 * Addresses of the mobile remote as a phone on the LAN has to open them. The launcher itself runs on
 * `http://127.0.0.1:8080/`, which means nothing to a phone, so `POST /api/v1/pairing/start` hands these out.
 */

/** Path of the mobile remote (see `REMOTE_UI_PATH` of the API). */
const REMOTE_PATH = "/remote";

export interface LanUrlOptions {
  /** Address the HTTP server is bound to (`server.host`). */
  host: string;
  /** Port the HTTP server listens on. */
  port: number;
  /** HTTPS listener, only while it is actually listening; `hostnames` are the names of its certificate. */
  tls?: { port: number; hostnames: readonly string[] } | null;
  /** Default: `os.networkInterfaces`. */
  networkInterfaces?: NetworkInterfacesFn;
  /** Default: `os.hostname`. */
  hostname?: () => string;
}

/** Adapters of VPNs, virtual machines and containers: a phone cannot get there. */
const VIRTUAL_NAME =
  /\b(wsl|default switch|virtualbox|vmware|vmnet\d*|hyper-v|docker\d*|tailscale\d*|zerotier|wireguard|wg\d+|nordlynx|nordvpn|openvpn|protonvpn|mullvad|hamachi|vpn|tap|tun|tap\d+|tun\d+|utun\d+|virbr\d+)\b|^(veth|br-|zt)/i;
/** MAC prefixes of Hyper-V, VirtualBox, VMware and Docker. */
const VIRTUAL_MAC = /^(00:15:5d|0a:00:27|08:00:27|00:50:56|00:0c:29|00:05:69|00:1c:14|02:42):/i;
const WIFI_NAME = /wi-?fi|wlan|wireless|drahtlos|^wl/i;
const PRIVATE_IPV4 = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;
/** 100.64.0.0/10: carrier-grade NAT, in practice Tailscale. */
const SHARED_IPV4 = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./;
const HOSTNAME = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i;

function isVirtual(name: string, info: os.NetworkInterfaceInfo): boolean {
  return (
    VIRTUAL_NAME.test(name) ||
    VIRTUAL_MAC.test(info.mac) ||
    // Tunnels have neither a MAC address nor neighbours.
    info.mac === "00:00:00:00:00:00" ||
    info.netmask === "255.255.255.255" ||
    SHARED_IPV4.test(info.address)
  );
}

/**
 * IPv4 addresses of this PC in the LAN, best one first: private before public, cable before Wi-Fi. Virtual and VPN
 * adapters only count if there is nothing else (the appliance may itself be a virtual machine). Never throws.
 */
export function lanAddresses(networkInterfaces: NetworkInterfacesFn = os.networkInterfaces): string[] {
  let interfaces: ReturnType<NetworkInterfacesFn>;
  try {
    interfaces = networkInterfaces();
  } catch {
    return []; // no interface information (sandbox)
  }
  const found = Object.entries(interfaces).flatMap(([name, infos]) =>
    (infos ?? [])
      .filter((i) => i.family === "IPv4" && !i.internal && !/^(127|169\.254|0)\./.test(i.address))
      .map((i) => ({
        address: i.address,
        virtual: isVirtual(name, i),
        rank: (PRIVATE_IPV4.test(i.address) ? 0 : 2) + (WIFI_NAME.test(name) ? 1 : 0),
      })),
  );
  const real = found.filter((f) => !f.virtual);
  // The sort is stable: equal adapters stay in the order of the system.
  const sorted = (real.length > 0 ? real : found).sort((a, b) => a.rank - b.rank);
  return [...new Set(sorted.map((f) => f.address))];
}

/** `HTPC` → `HTPC.local`, `HTPC`; a name that already has a domain is used as it is. */
function hostNames(hostname: () => string): string[] {
  let name: string;
  try {
    name = hostname().trim().replace(/\.$/, "");
  } catch {
    return [];
  }
  if (!HOSTNAME.test(name) || isLoopbackBind(name)) return [];
  return name.includes(".") ? [name] : [`${name}.local`, name];
}

function remoteUrl(scheme: "http" | "https", host: string, port: number): string | null {
  try {
    const url = new URL(`${scheme}://${host.includes(":") ? `[${host}]` : host}:${port}${REMOTE_PATH}`);
    return url.toString(); // drops the default port of the scheme
  } catch {
    return null;
  }
}

/**
 * URLs of the mobile remote for other devices, best one first; empty if the daemon only listens on loopback. HTTPS
 * comes first when it runs and the names of its certificate are configured (an IP address would fail the check).
 */
export function lanRemoteUrls(options: LanUrlOptions): string[] {
  const host = options.host.trim().replace(/^\[|\]$/g, "");
  if (isLoopbackBind(host)) return [];
  const tlsPort = options.tls?.port ?? 0;
  const tlsNames = (options.tls?.hostnames ?? []).filter((n) => !n.includes("*") && !isLoopbackBind(n));
  const wildcard = host === "" || host === "0.0.0.0" || host === "::";
  const hosts = wildcard
    ? [...lanAddresses(options.networkInterfaces), ...hostNames(options.hostname ?? os.hostname)]
    : [host];
  const urls = [
    ...tlsNames.map((name) => remoteUrl("https", name, tlsPort)),
    ...hosts.map((name) => remoteUrl("http", name, options.port)),
  ];
  return [...new Set(urls.filter((u): u is string => u !== null))];
}
