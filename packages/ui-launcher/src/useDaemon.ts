import { useCallback, useEffect, useRef, useState } from "react";
import type { AmbilightPatch, AppId, ClientMessage, PowerAction, RemoteKey, SystemState, UiCommand } from "./types";

export const DAEMON_URL: string = (import.meta.env.VITE_DAEMON_URL as string | undefined)?.replace(/\/+$/, "") || window.location.origin;

/** localStorage key of the optional daemon API token (shared by launcher and remote: same origin). */
export const TOKEN_STORAGE_KEY = "qouchpotato.apiToken";

/**
 * Optional API token: `?token=…` in the page URL wins and is persisted (then removed from the address bar),
 * otherwise the stored token is used. An empty `?token=` clears the stored token.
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
    /* daemon unreachable – UI reflects it through the connection indicator */
  }
}

const UI_COMMANDS: Record<UiCommand, true> = { toggle_vpn_overlay: true };
const isUiCommand = (v: unknown): v is UiCommand => typeof v === "string" && Object.hasOwn(UI_COMMANDS, v);

export interface UseDaemonOptions {
  /** Called for daemon → UI commands (e.g. the blue remote key toggles the VPN overlay). */
  onUiCommand?: (command: UiCommand) => void;
}

export interface DaemonApi {
  state: SystemState | null;
  connected: boolean;
  /** Active API token (`null` = none), e.g. for the remote's QR code. */
  token: string | null;
  launchApp(app: AppId): void;
  sendKey(key: RemoteKey): void;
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

/** Live daemon connection: WebSocket (/ws) with auto-reconnect + initial REST state fallback. */
export function useDaemon(options: UseDaemonOptions = {}): DaemonApi {
  const [state, setState] = useState<SystemState | null>(null);
  const [connected, setConnected] = useState(false);
  const [token] = useState(resolveApiToken);
  const wsRef = useRef<WebSocket | null>(null);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  useEffect(() => {
    let disposed = false;
    let retry = 0;
    let timer: number | undefined;

    const fetchState = async (): Promise<void> => {
      try {
        const res = await fetch(`${DAEMON_URL}/api/v1/state`, token ? { headers: authHeaders(token) } : undefined);
        if (res.ok && !disposed) setState((await res.json()) as SystemState);
      } catch {
        /* retried via reconnect loop */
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
        let msg: { type?: string; payload?: unknown };
        try {
          msg = JSON.parse(String(ev.data)) as typeof msg;
        } catch {
          return; /* ignore malformed */
        }
        if (msg.type === "STATE_UPDATED") setState(msg.payload as SystemState);
        else if (msg.type === "UI_COMMAND") {
          const command = (msg.payload as { command?: unknown } | null | undefined)?.command;
          if (isUiCommand(command)) optionsRef.current.onUiCommand?.(command);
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

    connect();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      wsRef.current?.close();
    };
  }, [token]);

  /** Sends via WebSocket if open, otherwise falls back to REST. */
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
