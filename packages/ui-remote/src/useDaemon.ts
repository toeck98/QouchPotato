import { useCallback, useEffect, useRef, useState } from "react";
import type { AmbilightPatch, AppId, ClientMessage, PowerAction, RemoteKey, SystemState } from "./types";

const DAEMON_URL: string = (import.meta.env.VITE_DAEMON_URL as string | undefined)?.replace(/\/+$/, "") || window.location.origin;

function wsUrl(): string {
  const u = new URL("/ws", DAEMON_URL);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  return u.toString();
}

async function post(path: string, body?: unknown): Promise<void> {
  try {
    await fetch(`${DAEMON_URL}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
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
  launchApp(app: AppId): void;
  sendKey(key: RemoteKey): void;
  sendText(text: string, submit: boolean): void;
  vpnConnect(country: string): void;
  vpnDisconnect(): void;
  ambilight(patch: AmbilightPatch): void;
  power(action: PowerAction): void;
}

/** Live daemon connection: WebSocket (/ws) with auto-reconnect + REST fallback. */
export function useDaemon(): DaemonApi {
  const [state, setState] = useState<SystemState | null>(null);
  const [connected, setConnected] = useState(false);
  const wsRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    let disposed = false;
    let retry = 0;
    let timer: number | undefined;

    const fetchState = async (): Promise<void> => {
      try {
        const res = await fetch(`${DAEMON_URL}/api/v1/state`);
        if (res.ok && !disposed) setState((await res.json()) as SystemState);
      } catch {
        /* reconnect loop retries */
      }
    };

    const connect = (): void => {
      if (disposed) return;
      void fetchState();
      const ws = new WebSocket(wsUrl());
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
  }, []);

  const send = useCallback((msg: ClientMessage, rest: () => Promise<void>): void => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
    else void rest();
  }, []);

  return {
    state,
    connected,
    launchApp: (app) => send({ type: "LAUNCH_APP", payload: { app } }, () => post("/api/v1/apps/launch", { app })),
    sendKey: (key) => send({ type: "INPUT_KEY", payload: { key } }, () => post("/api/v1/input/key", { key })),
    sendText: (text, submit) => send({ type: "INPUT_TEXT", payload: { text, submit } }, () => post("/api/v1/input/text", { text, submit })),
    vpnConnect: (country) =>
      send({ type: "VPN_ACTION", payload: { action: "connect", country } }, () => post("/api/v1/vpn/connect", { country })),
    vpnDisconnect: () => send({ type: "VPN_ACTION", payload: { action: "disconnect" } }, () => post("/api/v1/vpn/disconnect")),
    ambilight: (patch) => send({ type: "AMBILIGHT_ACTION", payload: patch }, () => post("/api/v1/ambilight/state", patch)),
    power: (action) => void post("/api/v1/system/power", { action }),
  };
}
