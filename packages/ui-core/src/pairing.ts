import {
  type LanFirewallStatus,
  PAIRING_CODE_PATTERN,
  type PairableRole,
  type PairedDevice,
  type PairingCompleteResponse,
  type PairingStartResponse,
  type RevokeDeviceResponse,
} from "@qouchpotato/protocol";
import type { DaemonHttp } from "./http.js";
import { TOKEN_STORAGE_KEY } from "./token.js";

/**
 * Device pairing helpers (PR 10). The TV launcher (master token) starts a pairing session and shows a 6-digit code
 * plus a QR code with `<remote>?pair=<code>`; the phone exchanges the code once for its own device token. The
 * master token itself never leaves the TV.
 */

/** Query parameter of the pairing QR code. */
export const PAIR_QUERY_PARAM = "pair";

/** True for exactly six digits. */
export function isPairingCode(value: unknown): value is string {
  return typeof value === "string" && PAIRING_CODE_PATTERN.test(value);
}

/** `POST /api/v1/pairing/start` (master token): a new 6-digit code; any previous code becomes invalid. */
export function startPairing(http: DaemonHttp, options: { signal?: AbortSignal } = {}): Promise<PairingStartResponse> {
  return http.post<PairingStartResponse>("/api/v1/pairing/start", {}, options);
}

/**
 * `POST /api/v1/pairing/complete` (no token needed): exchanges the code for a device token. Throws
 * `DaemonHttpError` (`invalid_code` 401 with `details.remaining_attempts`, `pairing_locked` 429, `rate_limited`).
 */
export function completePairing(
  http: DaemonHttp,
  code: string,
  deviceName: string,
  role: PairableRole = "device",
  options: { signal?: AbortSignal } = {},
): Promise<PairingCompleteResponse> {
  return http.post<PairingCompleteResponse>(
    "/api/v1/pairing/complete",
    { code: code.trim(), device_name: deviceName.trim(), role },
    options,
  );
}

/** `GET /api/v1/pairing/devices` (master token). */
export async function listPairedDevices(
  http: DaemonHttp,
  options: { signal?: AbortSignal } = {},
): Promise<PairedDevice[]> {
  const res = await http.get<{ devices?: PairedDevice[] }>("/api/v1/pairing/devices", options);
  return Array.isArray(res?.devices) ? res.devices : [];
}

/** `DELETE /api/v1/pairing/devices/:id` (master token): revokes the token and disconnects the device. */
export function revokeDevice(http: DaemonHttp, id: string): Promise<RevokeDeviceResponse> {
  return http.delete<RevokeDeviceResponse>(`/api/v1/pairing/devices/${encodeURIComponent(id)}`);
}

/** True for URLs that only work on the same computer (`127.0.0.1`, `localhost`, `[::1]`). */
export function isLoopbackUrl(url: string): boolean {
  try {
    return /^(localhost|.+\.localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0)$/.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

function stripTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") end -= 1;
  return url.slice(0, end);
}

/**
 * Address of the mobile remote to show on the TV. The launcher usually runs on `http://127.0.0.1:8080/`, where only
 * the daemon knows how a phone gets here. Opened through any other host (LAN address, reverse proxy) that one works,
 * so it is kept. `null`: the daemon only listens on this PC.
 */
export function remoteUrlFor(
  daemonUrl: string,
  session?: Pick<PairingStartResponse, "remote_url"> | null,
): string | null {
  if (session?.remote_url !== undefined && isLoopbackUrl(daemonUrl)) return session.remote_url;
  return `${stripTrailingSlashes(daemonUrl)}/remote`;
}

/** `GET /api/v1/pairing/firewall` (master token); `null` from daemons that do not know it. */
export async function fetchLanFirewall(
  http: DaemonHttp,
  options: { signal?: AbortSignal } = {},
): Promise<LanFirewallStatus | null> {
  // Reading the rules takes Windows a few seconds on a slow PC.
  const res = await http.get<Partial<LanFirewallStatus>>("/api/v1/pairing/firewall", { timeoutMs: 20_000, ...options });
  return res?.status ? { status: res.status, method: res.method ?? null } : null;
}

/** `POST /api/v1/pairing/firewall` (launcher on the TV only). Waits for the answer to the Windows prompt (UAC). */
export function allowLanFirewall(http: DaemonHttp): Promise<LanFirewallStatus> {
  return http.post<LanFirewallStatus>("/api/v1/pairing/firewall", {}, { timeoutMs: 200_000 });
}

/** URL of the pairing QR code: `base` with `?pair=<code>` (any `token` parameter is removed). */
export function pairingUrl(base: string, code: string): string {
  try {
    const u = new URL(base);
    u.searchParams.delete("token");
    u.searchParams.set(PAIR_QUERY_PARAM, code);
    return u.toString();
  } catch {
    return `${base}${base.includes("?") ? "&" : "?"}${PAIR_QUERY_PARAM}=${encodeURIComponent(code)}`;
  }
}

/** `?pair=` of the current page if it is a valid 6-digit code (pure: does not touch the URL). */
export function readPairCodeFromUrl(): string | null {
  try {
    const code = new URL(window.location.href).searchParams.get(PAIR_QUERY_PARAM)?.trim() ?? "";
    return isPairingCode(code) ? code : null;
  } catch {
    return null;
  }
}

/** Removes `?pair=` from the address bar (it must not end up in bookmarks, history or the PWA start URL). */
export function scrubPairCodeFromUrl(): void {
  try {
    const url = new URL(window.location.href);
    if (!url.searchParams.has(PAIR_QUERY_PARAM)) return;
    url.searchParams.delete(PAIR_QUERY_PARAM);
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  } catch {
    /* unusable location */
  }
}

/** Persists a device token for later page loads (same key as {@link resolveApiToken}). */
export function storeApiToken(token: string, storageKey: string = TOKEN_STORAGE_KEY): void {
  try {
    localStorage.setItem(storageKey, token);
  } catch {
    /* storage unavailable (private mode): the token only lives for this page view */
  }
}

/** Forgets the stored token (e.g. after it was revoked). */
export function clearApiToken(storageKey: string = TOKEN_STORAGE_KEY): void {
  try {
    localStorage.removeItem(storageKey);
  } catch {
    /* ignore */
  }
}

/** Reasonable default device name from the user agent ("iPhone", "Android", …). */
export function defaultDeviceName(userAgent: string = globalThis.navigator?.userAgent ?? ""): string {
  if (/iPhone/i.test(userAgent)) return "iPhone";
  if (/iPad/i.test(userAgent)) return "iPad";
  if (/Android/i.test(userAgent)) return /Mobile/i.test(userAgent) ? "Android-Handy" : "Android-Tablet";
  if (/Macintosh/i.test(userAgent)) return "Mac";
  if (/Windows/i.test(userAgent)) return "Windows-PC";
  return "Smartphone";
}
