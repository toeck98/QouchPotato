import type { TwitchPlayerMode, TwitchStatus, TwitchStatusResponse } from "@qouchpotato/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import type { DaemonClient } from "./client.js";
import { daemonErrorMessage } from "./http.js";

/** The Twitch account of the TV: what launcher and phone share. */

export const TWITCH_AUTH_PATH = "/api/v1/twitch/auth";
export const TWITCH_LOGIN_POLL_MS = 2000;
/** Where a Twitch application is registered. */
export const TWITCH_CONSOLE_URL = "https://dev.twitch.tv/console/apps";

export interface UseTwitch {
  /** `null`: not known yet, or a daemon without Twitch. */
  status: TwitchStatus | null;
  busy: boolean;
  /** Last refused action, otherwise what is wrong with the account. */
  error: string | null;
  /** Asks for a code; without `clientId` with the application known so far. */
  login: (clientId?: string) => void;
  cancel: () => void;
  disconnect: () => void;
  /** Shows or hides the chat beside the stream. */
  setChat: (enabled: boolean) => void;
  /** Who plays: the official embed or the built-in mpv player. */
  setPlayer: (mode: TwitchPlayerMode) => void;
}

export function useTwitch(client: DaemonClient): UseTwitch {
  const [status, setStatus] = useState<TwitchStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const read = useCallback(
    () =>
      client.http.get<TwitchStatusResponse>(TWITCH_AUTH_PATH).then(
        ({ twitch }) => mounted.current && setStatus(twitch ?? null),
        () => {},
      ),
    [client],
  );
  useEffect(() => void read(), [read]);

  const pending = status?.state === "pending";
  useEffect(() => {
    if (!pending) return;
    const timer = window.setInterval(() => void read(), TWITCH_LOGIN_POLL_MS);
    return () => window.clearInterval(timer);
  }, [pending, read]);

  const run = useCallback((request: Promise<TwitchStatusResponse>): void => {
    setBusy(true);
    setRefused(null);
    request
      .then(
        ({ twitch }) => mounted.current && setStatus(twitch),
        (e: unknown) => mounted.current && setRefused(daemonErrorMessage(e)),
      )
      .finally(() => mounted.current && setBusy(false));
  }, []);
  const login = useCallback(
    (clientId?: string) =>
      run(client.http.post(`${TWITCH_AUTH_PATH}/device`, clientId ? { client_id: clientId.trim().toLowerCase() } : {})),
    [client, run],
  );
  const cancel = useCallback(() => run(client.http.delete(`${TWITCH_AUTH_PATH}/device`)), [client, run]);
  const disconnect = useCallback(() => run(client.http.delete(TWITCH_AUTH_PATH)), [client, run]);
  const setChat = useCallback(
    (enabled: boolean) => run(client.http.post("/api/v1/twitch/chat", { enabled })),
    [client, run],
  );

  const setPlayer = useCallback(
    (mode: TwitchPlayerMode) => run(client.http.post("/api/v1/twitch/player", { mode })),
    [client, run],
  );

  const error = refused ?? status?.error?.message ?? null;
  return { status, busy, error, login, cancel, disconnect, setChat, setPlayer };
}
