import os from "node:os";
import type { NetworkInterfacesFn } from "../security/host-allowlist.js";

/**
 * MAC address clients need to wake the appliance (Wake-on-LAN). They have to learn it while the appliance is
 * running, so it is part of `GET /api/v1/capabilities` / `HELLO_ACK` (`network.wol_mac`).
 */

export interface WolMacOptions {
  /** `network.wol_mac` from the config (any common notation); empty = detect. */
  configured?: string;
  /** Address of the interface the client is connected to (`socket.localAddress`). */
  localAddress?: string | undefined;
  /** Default: `os.networkInterfaces`. */
  networkInterfaces?: NetworkInterfacesFn;
}

const ZERO_MAC = "00:00:00:00:00:00";

/** `AA-BB-CC-DD-EE-FF`, `aabb.ccdd.eeff`, `aabbccddeeff`, … → `aa:bb:cc:dd:ee:ff`; `null` if not a usable MAC. */
export function normalizeMac(value: string | undefined | null): string | null {
  if (typeof value !== "string" || !/^[0-9a-f:.\-\s]+$/i.test(value)) return null;
  const hex = value.replace(/[:.\-\s]/g, "").toLowerCase();
  if (hex.length !== 12) return null;
  const mac = (hex.match(/../g) as string[]).join(":");
  return mac === ZERO_MAC ? null : mac;
}

const isPrivateIpv4 = (address: string): boolean =>
  /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address) && address.split(".").length === 4;

/**
 * Configured MAC, else the MAC of the interface the client reached us through, else the first interface with a
 * private IPv4 address. `null` if nothing suitable exists. Never throws.
 */
export function resolveWolMac(options: WolMacOptions = {}): string | null {
  const configured = normalizeMac(options.configured);
  if (configured !== null) return configured;
  let infos: os.NetworkInterfaceInfo[];
  try {
    infos = Object.values((options.networkInterfaces ?? os.networkInterfaces)())
      .flatMap((list) => list ?? [])
      .filter((info) => !info.internal && normalizeMac(info.mac) !== null);
  } catch {
    return null; // no interface information (sandbox)
  }
  // Dual-stack sockets report IPv4 peers as `::ffff:192.168.1.20`; IPv6 addresses may carry a zone id.
  const local = options.localAddress
    ?.toLowerCase()
    .replace(/^::ffff:(?=\d+\.)/, "")
    .replace(/%.*$/, "");
  const match =
    infos.find((info) => local !== undefined && info.address.toLowerCase() === local) ??
    infos.find((info) => info.family === "IPv4" && isPrivateIpv4(info.address));
  return normalizeMac(match?.mac);
}
