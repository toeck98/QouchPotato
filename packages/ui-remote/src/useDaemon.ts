import { useCallback, useEffect, useRef, useState } from "react";
import type { AmbilightPatch, AppId, ClientMessage, PowerAction, RemoteKey, SystemState } from "./types";

const DAEMON_URL: string = (import.meta.env.VITE_DAEMON_URL as string | undefined)?.replace(/\/+$/, "") || window.location.origin;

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

async function post(path: string, body: unknown, token: string | null): Promise<void> {
  try {
    await fetch(`${DAEMON_URL}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders(token) },
      body: JSON.stringify(body ?? {}),
    });
  } catch {
    /* offline – connection indicator shows it */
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
}

/** Live daemon connection: WebSocket (/ws) with auto-reconnect + REST fallback. */
export function useDaemon(): DaemonApi {
  const [state, setState] = useState<SystemState | null>(null);
  const [connected, setConnected] = useState(false);
  const [token] = useState(resolveApiToken);
  const wsRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    let disposed = false;
    let retry = 0;
    let timer: number | undefined;

    const fetchState = async (): Promise<void> => {
      try {
        const res = await fetch(`${DAEMON_URL}/api/v1/state`, token ? { headers: authHeaders(token) } : undefined);
        if (res.ok && !disposed) setState((await res.json()) as SystemState);
      } catch {
        /* reconnect loop retries */
      }
    };

    const connect = (): void => {
      if (disposed) return;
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
          if (msg.type === "STATE_UPDATED") setState(msg.payload as SystemState);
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
      document.removeEventListener("visibilitychange", onVisible);
      window.clearTimeout(timer);
      wsRef.current?.close();
    };
  }, [token]);

  const send = useCallback((msg: ClientMessage, rest: () => Promise<void>): void => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
    else void rest();
  }, []);

  return {
    state,
    connected,
    token,
    launchApp: (app) => send({ type: "LAUNCH_APP", payload: { app } }, () => post("/api/v1/apps/launch", { app }, token)),
    sendKey: (key) => send({ type: "INPUT_KEY", payload: { key } }, () => post("/api/v1/input/key", { key }, token)),
    sendText: (text, submit) =>
      send({ type: "INPUT_TEXT", payload: { text, submit } }, () => post("/api/v1/input/text", { text, submit }, token)),
    vpnConnect: (country) =>
      send({ type: "VPN_ACTION", payload: { action: "connect", country } }, () => post("/api/v1/vpn/connect", { country }, token)),
    vpnDisconnect: () =>
      send({ type: "VPN_ACTION", payload: { action: "disconnect" } }, () => post("/api/v1/vpn/disconnect", undefined, token)),
    ambilight: (patch) => send({ type: "AMBILIGHT_ACTION", payload: patch }, () => post("/api/v1/ambilight/state", patch, token)),
    power: (action) => void post("/api/v1/system/power", { action }, token),
    btScan: (action) => post("/api/v1/bluetooth/scan", { action }, token),
    btPair: (id) => post("/api/v1/bluetooth/pair", { id }, token),
    btConnect: (id) => post("/api/v1/bluetooth/connect", { id }, token),
    btDisconnect: (id) => post("/api/v1/bluetooth/disconnect", { id }, token),
    btRemove: (id) => post("/api/v1/bluetooth/remove", { id }, token),
  };
}
