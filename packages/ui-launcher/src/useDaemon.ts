import { type DaemonApi, type UiCommand, useDaemon as useSharedDaemon } from "@qouchpotato/ui-core";

/**
 * Launcher binding of the shared daemon hook (`@qouchpotato/ui-core`): daemon URL, client identity and the
 * launcher-only UI commands. Connection, protocol v2, auth token and error handling live in ui-core.
 */
export {
  DAEMON_UNAUTHORIZED,
  DAEMON_UNREACHABLE,
  type DaemonApi,
  ERROR_CLEAR_MS,
  resolveApiToken,
  TOKEN_STORAGE_KEY,
} from "@qouchpotato/ui-core";

export const DAEMON_URL: string =
  (import.meta.env.VITE_DAEMON_URL as string | undefined)?.replace(/\/+$/, "") || window.location.origin;

export interface UseDaemonOptions {
  /**
   * Called for daemon → UI commands (e.g. the blue remote key toggles the VPN overlay). `PREVIEW_RELEASE` is
   * acknowledged (`UI_ACK`) automatically once the handler returned / its promise settled.
   */
  onUiCommand?: (command: UiCommand, options: { fadeMs?: number }) => void | Promise<void>;
}

/** Live daemon connection: WebSocket (/ws, protocol v2 with v1 fallback) + initial REST state. */
export function useDaemon(options: UseDaemonOptions = {}): DaemonApi {
  return useSharedDaemon({
    baseUrl: DAEMON_URL,
    clientName: "ui-launcher",
    clientKind: "launcher",
    ...(options.onUiCommand ? { onUiCommand: options.onUiCommand } : {}),
  });
}
