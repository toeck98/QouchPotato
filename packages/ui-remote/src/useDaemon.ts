import { type DaemonApi, useDaemon as useSharedDaemon } from "@qouchpotato/ui-core";

/**
 * Mobile-remote binding of the shared daemon hook (`@qouchpotato/ui-core`): daemon URL, client identity, the
 * pairing hint for a rejected token and the foreground reconnect of the PWA. Connection, protocol v2, token
 * handling (`?token=` from the launcher's QR code → localStorage) and error feedback live in ui-core.
 */
export {
  DAEMON_UNREACHABLE,
  type DaemonApi,
  ERROR_CLEAR_MS,
  resolveApiToken,
  TOKEN_STORAGE_KEY,
} from "@qouchpotato/ui-core";

export const DAEMON_URL: string =
  (import.meta.env.VITE_DAEMON_URL as string | undefined)?.replace(/\/+$/, "") || window.location.origin;

/** Shown when the daemon rejects the (missing or wrong) API token – authentication is always on. */
export const DAEMON_UNAUTHORIZED =
  "Nicht gekoppelt – am TV „Handy koppeln“ wählen und den QR-Code scannen oder den Code eingeben";

/** Subtle haptic feedback on supported devices. */
export function haptic(ms = 10): void {
  navigator.vibrate?.(ms);
}

/** Live daemon connection: WebSocket (/ws, protocol v2 with v1 fallback) with auto-reconnect + REST fallback. */
export function useDaemon(): DaemonApi {
  return useSharedDaemon({
    baseUrl: DAEMON_URL,
    clientName: "ui-remote",
    clientKind: "remote",
    unauthorizedMessage: DAEMON_UNAUTHORIZED,
    // Phones suspend sockets in the background: reconnect right away when the PWA comes back.
    reconnectOnVisible: true,
  });
}
