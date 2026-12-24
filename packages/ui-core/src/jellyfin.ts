import { useCallback, useEffect, useRef, useState } from "react";
import type { DaemonClient } from "./client.js";
import { DaemonHttpError, daemonErrorMessage } from "./http.js";

/** Jellyfin accounts: what launcher and phone share. */

export const JELLYFIN_PROFILES_PATH = "/api/v1/jellyfin/profiles";
export const QUICK_CONNECT_POLL_MS = 2000;
/** What the daemon accepts as a new PIN. */
export const JELLYFIN_PIN_PATTERN = /^\d{4,8}$/;

/** Jellyfin's page where a signed-in user types the Quick Connect code. */
export function quickConnectUrl(serverUrl: string): string {
  let end = serverUrl.length;
  while (serverUrl[end - 1] === "/") end--;
  return `${serverUrl.slice(0, end)}/web/index.html#/quickconnect`;
}

/** Text for a refused account action, with the PIN cases spelled out. */
export function jellyfinErrorText(e: unknown): string {
  if (e instanceof DaemonHttpError) {
    if (e.code === "invalid_pin") return "Falsche PIN";
    if (e.code === "pin_required") return "Bitte PIN eingeben";
    if (e.code === "pin_locked" || e.code === "rate_limited") {
      return "Zu viele Versuche. Bitte in einer Minute erneut versuchen.";
    }
  }
  return daemonErrorMessage(e);
}

export interface QuickConnectSession {
  session_id: string;
  code: string;
}

export interface UseQuickConnect {
  /** The code to show, `null` while no sign-in is running. */
  session: QuickConnectSession | null;
  /** Result or error of the last attempt. */
  message: string | null;
  start: () => void;
  cancel: () => void;
}

/** Runs a Quick Connect sign-in: request a code, then poll until it was approved, has expired or failed. */
export function useQuickConnect(client: DaemonClient, onConnected: () => void): UseQuickConnect {
  const [session, setSession] = useState<QuickConnectSession | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const connected = useRef(onConnected);
  connected.current = onConnected;

  const start = useCallback((): void => {
    setMessage(null);
    client.http
      .post<QuickConnectSession>(`${JELLYFIN_PROFILES_PATH}/quickconnect`, {})
      .then(setSession, (e: unknown) => setMessage(daemonErrorMessage(e)));
  }, [client]);
  const cancel = useCallback((): void => {
    setSession(null);
    setMessage(null);
  }, []);

  useEffect(() => {
    if (!session) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;
    const finish = (text: string): void => {
      setSession(null);
      setMessage(text);
    };
    const poll = async (): Promise<void> => {
      try {
        const { status } = await client.http.get<{ status: string }>(
          `${JELLYFIN_PROFILES_PATH}/quickconnect/${encodeURIComponent(session.session_id)}`,
        );
        if (cancelled) return;
        if (status === "approved") {
          finish("Konto verbunden.");
          connected.current();
          return;
        }
        if (status === "expired") return finish("Der Code ist abgelaufen.");
        if (status === "error") return finish("Das Konto konnte nicht verbunden werden.");
      } catch (e) {
        if (cancelled) return;
        setMessage(daemonErrorMessage(e));
      }
      timer = setTimeout(() => void poll(), QUICK_CONNECT_POLL_MS);
    };
    timer = setTimeout(() => void poll(), QUICK_CONNECT_POLL_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [client, session]);

  return { session, message, start, cancel };
}
