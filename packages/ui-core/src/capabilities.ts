import {
  CAPABILITY_KEYS,
  type CapabilitiesResponse,
  type CapabilityEntry,
  type CapabilityStatus,
  capabilityStatus,
  type InstallMode,
} from "@qouchpotato/protocol";

/**
 * View helpers for the „System → Funktionen“ panels: German labels and one sorted row per probed capability
 * (`CapabilitiesResponse.capabilities`, PR 12 `CapabilityProbe`).
 */

export { capabilityStatus, type CapabilityStatus };

export const CAPABILITY_LABELS: Readonly<Record<string, string>> = Object.freeze({
  pairing: "Handy-Kopplung",
  vpn: "VPN-Steuerung",
  vpn_elevated: "VPN als WireGuard-Dienst",
  firewall_status: "Firewall-Status",
  self_update: "Automatische Updates",
  idle_detection: "Leerlauferkennung",
  execution_state: "Standby verhindern",
  audio_endpoints: "Audiogeräte",
  smtc: "Medien-Erkennung (Windows)",
  steam: "Steam-Erkennung",
  display_topology: "Bildschirme & GPU",
  job_objects: "Prozessüberwachung",
});

export const CAPABILITY_STATUS_LABELS: Readonly<Record<CapabilityStatus, string>> = Object.freeze({
  available: "Verfügbar",
  limited: "Eingeschränkt",
  unavailable: "Nicht verfügbar",
});

export const INSTALL_MODE_LABELS: Readonly<Record<InstallMode, string>> = Object.freeze({
  system: "System-Modus",
  user: "Benutzer-Modus",
  dev: "Entwicklung",
});

export interface CapabilityRow {
  key: string;
  label: string;
  status: CapabilityStatus;
  statusLabel: string;
  /** Explanation from the daemon (German), if any. */
  reason: string | null;
}

/**
 * Rows for every capability the daemon reported: well-known keys in their canonical order first, unknown (newer)
 * keys alphabetically after them. Empty for daemons without a capability probe.
 */
export function capabilityRows(caps: CapabilitiesResponse | null | undefined): CapabilityRow[] {
  const entries = caps?.capabilities;
  if (!entries || typeof entries !== "object") return [];
  const known = CAPABILITY_KEYS as readonly string[];
  const keys = Object.keys(entries).sort((a, b) => {
    const ia = known.indexOf(a);
    const ib = known.indexOf(b);
    if (ia !== -1 || ib !== -1) return (ia === -1 ? Infinity : ia) - (ib === -1 ? Infinity : ib);
    return a.localeCompare(b);
  });
  return keys.flatMap((key) => {
    const entry = entries[key] as CapabilityEntry | undefined;
    if (!entry || typeof entry !== "object") return [];
    const status = capabilityStatus(entry);
    const reason = typeof entry.reason === "string" && entry.reason.trim() !== "" ? entry.reason : null;
    return [
      { key, label: CAPABILITY_LABELS[key] ?? key, status, statusLabel: CAPABILITY_STATUS_LABELS[status], reason },
    ];
  });
}

/** Human-readable install mode (`System-Modus`, …); unknown values are shown as-is. */
export function installModeLabel(mode: string | null | undefined): string {
  if (!mode) return "–";
  return (INSTALL_MODE_LABELS as Record<string, string>)[mode] ?? mode;
}
