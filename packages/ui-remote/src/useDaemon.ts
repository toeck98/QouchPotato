import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AmbilightPatch, AppId, ClientMessage, PowerAction, RemoteKey, SystemState } from "./types";

const DAEMON_URL: string =
  (import.meta.env.VITE_DAEMON_URL as string | undefined)?.replace(/\/+$/, "") || window.location.origin;

/** localStorage key of the optional daemon API token (shared with the launcher: same origin). */
export const TOKEN_STORAGE_KEY = "qouchpotato.apiToken";

/**
 * Optional API token: `?token=…` (e.g. from the launcher's QR code) wins and is persisted, then removed from
 * the address bar so it does not end up in bookmarks; otherwise the stored token is used. `?token=` clears it.
 */
export function resolveApiToken(): string | null {
  try {
    const url = new URL(window.location.href);
    if (url.searchParams.has("token")) {
      const token = url.searchParams.get("token")?.trim() ?? "";
      url.searchParams.delete("token");
      window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
      try {
        if (token) localStorage.setItem(TOKEN_STORAGE_KEY, token);
        else localStorage.removeItem(TOKEN_STORAGE_KEY);
      } catch {
        /* storage unavailable (private mode) – token still works for this page view */
      }
      return token || null;
    }
  } catch {
    /* unusable location – fall through to storage */
  }
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY) || null;
  } catch {
    return null;
  }
}

function authHeaders(token: string | null): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

function wsUrl(token: string | null): string {
  const u = new URL("/ws", DAEMON_URL);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  if (token) u.searchParams.set("token", token); // browsers cannot set headers on WebSocket handshakes
  return u.toString();
}

/** How long a REST/WebSocket error stays visible (`DaemonApi.lastError`). */
export const ERROR_CLEAR_MS = 5000;

/** Shown when the daemon cannot be reached at all. */
export const DAEMON_UNREACHABLE = "Daemon nicht erreichbar";

/** Shown when the daemon rejects the (missing or wrong) API token – authentication is always on. */
export const DAEMON_UNAUTHORIZED = "Nicht gekoppelt – am TV „Handy koppeln“ wählen und den QR-Code scannen";

interface PostFeedback {
  reportError(message: string): void;
  /** A command went through: stale errors are no longer relevant. */
  clearError(): void;
}

/** Daemon error bodies look like `{ ok: false, error: <code>, message }`; falls back to the HTTP status. */
async function errorMessageOf(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { message?: unknown; error?: unknown } | null;
    if (typeof body?.message === "string" && body.message.trim()) return body.message;
    if (typeof body?.error === "string" && body.error.trim()) return body.error;
  } catch {
    /* no JSON body */
  }
  return `HTTP ${res.status}`;
}

async function post(path: string, body: unknown, token: string | null, feedback: PostFeedback): Promise<void> {
  try {
    const res = await fetch(`${DAEMON_URL}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders(token) },
      body: JSON.stringify(body ?? {}),
    });
    if (res.ok) feedback.clearError();
    else feedback.reportError(await errorMessageOf(res));
  } catch {
    feedback.reportError(DAEMON_UNREACHABLE);
  }
}

/** Fire-and-forget heartbeat POST: failures are ignored (no error banner for background signals). */
async function postSilent(path: string, body: unknown, token: string | null): Promise<void> {
  try {
    await fetch(`${DAEMON_URL}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders(token) },
      body: JSON.stringify(body ?? {}),
    });
  } catch {
    /* daemon unreachable: the main connection indicator already reports it */
  }
}

/** Subtle haptic feedback on supported devices. */
export function haptic(ms = 10): void {
  navigator.vibrate?.(ms);
}

export interface DaemonApi {
  state: SystemState | null;
  connected: boolean;
  /** Active API token (`null` = none). */
  token: string | null;
  /** Last REST/WebSocket error for display; cleared after ~5 s, by a successful call or by `clearError()`. */
  lastError: string | null;
  clearError(): void;
  launchApp(app: AppId): void;
  sendKey(key: RemoteKey): void;
  sendText(text: string, submit: boolean): void;
  vpnConnect(country: string): void;
  vpnDisconnect(): void;
  ambilight(patch: AmbilightPatch): void;
  power(action: PowerAction): void;
  btScan(action: "start" | "stop"): Promise<void>;
  btPair(id: string): Promise<void>;
  btConnect(id: string): Promise<void>;
  btDisconnect(id: string): Promise<void>;
  btRemove(id: string): Promise<void>;
  /** Registers/unregisters Bluetooth observation (daemon polls fast while a Bluetooth page is open). Silent. */
  btObserve(active: boolean): Promise<void>;
}

/** Live daemon connection: WebSocket (/ws) with auto-reconnect + REST fallback. */
export function useDaemon(): DaemonApi {
  const [state, setState] = useState<SystemState | null>(null);
  const [connected, setConnected] = useState(false);
  const [token] = useState(resolveApiToken);
  const [lastError, setLastError] = useState<string | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const errorTimerRef = useRef<number | undefined>(undefined);

  const clearError = useCallback((): void => {
    window.clearTimeout(errorTimerRef.current);
    errorTimerRef.current = undefined;
    setLastError(null);
  }, []);
  const reportError = useCallback((message: string): void => {
    window.clearTimeout(errorTimerRef.current);
    setLastError(message);
    errorTimerRef.current = window.setTimeout(() => {
      errorTimerRef.current = undefined;
      setLastError(null);
    }, ERROR_CLEAR_MS);
  }, []);
  // Stable object: `post()` callers never need to re-create their handlers.
  const feedback = useMemo<PostFeedback>(() => ({ reportError, clearError }), [reportError, clearError]);
  useEffect(() => () => window.clearTimeout(errorTimerRef.current), []);

  useEffect(() => {
    let disposed = false;
    let retry = 0;
    let timer: number | undefined;
    // REST/WebSocket race: `stateSeq` counts state generations. A WebSocket push or a new connect() starts a new
    // generation and aborts the in-flight REST fetch, so a slow `GET /state` can never overwrite a newer push.
    let stateSeq = 0;
    let stateAbort: AbortController | null = null;
    const invalidateState = (): void => {
      stateSeq++;
      stateAbort?.abort();
      stateAbort = null;
    };

    const fetchState = async (): Promise<void> => {
      const controller = new AbortController();
      stateAbort = controller;
      const reqSeq = stateSeq;
      try {
        const res = await fetch(`${DAEMON_URL}/api/v1/state`, {
          ...(token ? { headers: authHeaders(token) } : {}),
          signal: controller.signal,
        });
        if (!res.ok) {
          if (res.status === 401 && !disposed) reportError(DAEMON_UNAUTHORIZED);
          return;
        }
        const next = (await res.json()) as SystemState;
        if (!disposed && !controller.signal.aborted && reqSeq === stateSeq) setState(next);
      } catch {
        /* reconnect loop retries */
      } finally {
        if (stateAbort === controller) stateAbort = null;
      }
    };

    const connect = (): void => {
      if (disposed) return;
      invalidateState();
      void fetchState();
      const ws = new WebSocket(wsUrl(token));
      wsRef.current = ws;
      ws.onopen = () => {
        retry = 0;
        setConnected(true);
      };
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as { type?: string; payload?: unknown };
          if (msg.type === "STATE_UPDATED") {
            invalidateState();
            setState(msg.payload as SystemState);
          } else if (msg.type === "ERROR") {
            const p = (msg.payload ?? {}) as { error?: unknown; message?: unknown };
            const text = [p.message, p.error].find((v): v is string => typeof v === "string" && v.trim() !== "");
            reportError(text ?? "Unbekannter Fehler");
          }
        } catch {
          /* ignore */
        }
      };
      ws.onclose = () => {
        setConnected(false);
        if (wsRef.current === ws) wsRef.current = null;
        if (disposed) return;
        timer = window.setTimeout(connect, Math.min(1000 * 2 ** retry++, 10_000));
      };
      ws.onerror = () => ws.close();
    };

    // Phones suspend sockets in the background: reconnect right away when the PWA comes back.
    const onVisible = (): void => {
      if (document.visibilityState !== "visible" || disposed) return;
      const ws = wsRef.current;
      if (!ws || ws.readyState === WebSocket.CLOSED) {
        window.clearTimeout(timer);
        retry = 0;
        connect();
      }
    };
    document.addEventListener("visibilitychange", onVisible);

    connect();
    return () => {
      disposed = true;
      stateAbort?.abort();
      document.removeEventListener("visibilitychange", onVisible);
      window.clearTimeout(timer);
      wsRef.current?.close();
    };
  }, [token, reportError]);

  const send = useCallback((msg: ClientMessage, rest: () => Promise<void>): void => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
    else void rest();
  }, []);

  return {
    state,
    connected,
    token,
    lastError,
    clearError,
    launchApp: (app) =>
      send({ type: "LAUNCH_APP", payload: { app } }, () => post("/api/v1/apps/launch", { app }, token, feedback)),
    sendKey: (key) =>
      send({ type: "INPUT_KEY", payload: { key } }, () => post("/api/v1/input/key", { key }, token, feedback)),
    sendText: (text, submit) =>
      send({ type: "INPUT_TEXT", payload: { text, submit } }, () =>
        post("/api/v1/input/text", { text, submit }, token, feedback),
      ),
    vpnConnect: (country) =>
      send({ type: "VPN_ACTION", payload: { action: "connect", country } }, () =>
        post("/api/v1/vpn/connect", { country }, token, feedback),
      ),
    vpnDisconnect: () =>
      send({ type: "VPN_ACTION", payload: { action: "disconnect" } }, () =>
        post("/api/v1/vpn/disconnect", undefined, token, feedback),
      ),
    ambilight: (patch) =>
      send({ type: "AMBILIGHT_ACTION", payload: patch }, () => post("/api/v1/ambilight/state", patch, token, feedback)),
    power: (action) => void post("/api/v1/system/power", { action }, token, feedback),
    btScan: (action) => post("/api/v1/bluetooth/scan", { action }, token, feedback),
    btPair: (id) => post("/api/v1/bluetooth/pair", { id }, token, feedback),
    btConnect: (id) => post("/api/v1/bluetooth/connect", { id }, token, feedback),
    btDisconnect: (id) => post("/api/v1/bluetooth/disconnect", { id }, token, feedback),
    btRemove: (id) => post("/api/v1/bluetooth/remove", { id }, token, feedback),
    btObserve: (active) => postSilent("/api/v1/bluetooth/observe", { active }, token),
  };
}
