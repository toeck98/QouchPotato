import type {
  AmbilightPatch,
  AppId,
  CapabilitiesResponse,
  ClientKind,
  ClientMessage,
  MediaTransportActionName,
  PowerAction,
  RemoteKey,
  SystemAppAction,
  SystemState,
  UiCommand,
} from "@qouchpotato/protocol";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { DaemonClient, type DaemonSnapshot } from "./client.js";
import { DAEMON_UNAUTHORIZED, DAEMON_UNREACHABLE, DaemonHttpError } from "./http.js";
import { resolveApiToken } from "./token.js";

/** How long a REST/WebSocket error stays visible (`DaemonApi.lastError`). */
export const ERROR_CLEAR_MS = 5000;

/** Shown for an `ERROR` push without a usable message. */
export const UNKNOWN_ERROR = "Unbekannter Fehler";

/**
 * Subscribes a component to a slice of the daemon snapshot. Re-renders only when the selected value changes
 * (`isEqual`, default `Object.is`) – thanks to the structurally shared state, `s => s.state?.media` stays
 * referentially stable while unrelated parts of the state are patched.
 */
export function useDaemonSelector<T>(
  client: DaemonClient,
  selector: (snapshot: DaemonSnapshot) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  const cache = useRef<{ snapshot: DaemonSnapshot; selector: typeof selector; value: T } | null>(null);
  const getSelection = (): T => {
    const snapshot = client.getSnapshot();
    const prev = cache.current;
    if (prev && prev.snapshot === snapshot && prev.selector === selector) return prev.value;
    const value = selector(snapshot);
    if (prev && isEqual(prev.value, value)) {
      cache.current = { snapshot, selector, value: prev.value };
      return prev.value;
    }
    cache.current = { snapshot, selector, value };
    return value;
  };
  return useSyncExternalStore(client.subscribe, getSelection, getSelection);
}

export interface CapabilitiesResult {
  capabilities: CapabilitiesResponse | null;
  error: Error | null;
  loading: boolean;
}

/** Capabilities from `HELLO_ACK`, or fetched once via `GET /api/v1/capabilities`. */
export function useCapabilities(client: DaemonClient): CapabilitiesResult {
  const capabilities = useDaemonSelector(client, (s) => s.capabilities);
  const [error, setError] = useState<Error | null>(null);
  useEffect(() => {
    if (capabilities) return;
    let cancelled = false;
    client.fetchCapabilities().then(
      () => {
        if (!cancelled) setError(null);
      },
      (e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e : new Error(String(e)));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [client, capabilities]);
  return { capabilities, error, loading: capabilities === null && error === null };
}

/** Transport actions of the UIs (seeking needs a position and has no key equivalent). */
export type MediaControl = Exclude<MediaTransportActionName, "seek">;

/** Media keys used when the daemon has no `POST /api/v1/media/transport` yet (older than PR 17). */
const LEGACY_MEDIA_KEYS: Readonly<Record<MediaControl, RemoteKey>> = {
  play: "PLAY_PAUSE",
  pause: "PLAY_PAUSE",
  toggle: "PLAY_PAUSE",
  stop: "STOP",
  next: "NEXT",
  previous: "PREV",
};

export interface UseDaemonOptions {
  /** Daemon origin, e.g. `window.location.origin` or `VITE_DAEMON_URL`. */
  baseUrl: string;
  /** API token; default: {@link resolveApiToken} (URL `?token=` → localStorage), resolved once on mount. */
  token?: string | null;
  /** Text shown when the daemon rejects the token (401 / `BYE token_revoked`). */
  unauthorizedMessage?: string;
  /**
   * Daemon → UI commands (e.g. the blue remote key toggles the launcher's VPN overlay). Commands with a
   * `request_id` (`PREVIEW_RELEASE`) are acknowledged with `UI_ACK` once the handler returned (or its promise
   * settled) – only UIs that register a handler acknowledge.
   */
  onUiCommand?: (command: UiCommand, options: { fadeMs?: number }) => void | Promise<void>;
  /** Reconnect immediately when the page becomes visible again (phones suspend background sockets). */
  reconnectOnVisible?: boolean;
  /** WebSocket protocol to negotiate (default 2). */
  protocolVersion?: 1 | 2;
  clientName?: string;
  clientVersion?: string;
  clientKind?: ClientKind;
}

export interface DaemonApi {
  state: SystemState | null;
  connected: boolean;
  /** Active API token (`null` = none), e.g. for the remote's QR code. */
  token: string | null;
  /**
   * The daemon rejected the token (401 on `GET /api/v1/state`) or revoked it (`BYE token_revoked`): the UI should
   * offer pairing. Cleared once a WebSocket connection is accepted again.
   */
  unauthorized: boolean;
  /** Last REST/WebSocket error for display; cleared after ~5 s, by a successful call or by `clearError()`. */
  lastError: string | null;
  clearError(): void;
  launchApp(app: AppId): void;
  sendKey(key: RemoteKey): void;
  sendText(text: string, submit: boolean): void;
  /** Controls the active player; falls back to the media key on daemons without the transport API (404). */
  mediaTransport(action: MediaControl): Promise<void>;
  vpnConnect(country: string): void;
  vpnDisconnect(): void;
  ambilight(patch: AmbilightPatch): void;
  power(action: PowerAction): void;
  /** Leaves for the Windows desktop, or quits QouchPotato (the daemon only accepts that from the launcher). */
  systemApp(action: SystemAppAction): void;
  btScan(action: "start" | "stop"): Promise<void>;
  btPair(id: string): Promise<void>;
  btConnect(id: string): Promise<void>;
  btDisconnect(id: string): Promise<void>;
  btRemove(id: string): Promise<void>;
  /** Registers/unregisters Bluetooth observation (daemon polls fast while a Bluetooth page is open). Silent. */
  btObserve(active: boolean): Promise<void>;
  /** The underlying client, for {@link useDaemonSelector} / {@link useCapabilities} in child components. */
  client: DaemonClient;
}

const selectState = (s: DaemonSnapshot) => s.state;
const selectConnected = (s: DaemonSnapshot) => s.connected;

/**
 * Live daemon connection for a UI: WebSocket (v2 with v1 fallback) with auto-reconnect, initial REST state,
 * commands over the socket with REST fallback, and a self-clearing `lastError` for REST/WebSocket failures.
 */
export function useDaemon(options: UseDaemonOptions): DaemonApi {
  const [token] = useState<string | null>(() => (options.token !== undefined ? options.token : resolveApiToken()));
  const [client] = useState(
    () =>
      new DaemonClient({
        baseUrl: options.baseUrl,
        token,
        ...(options.protocolVersion ? { protocolVersion: options.protocolVersion } : {}),
        ...(options.clientName ? { clientName: options.clientName } : {}),
        ...(options.clientVersion ? { clientVersion: options.clientVersion } : {}),
        ...(options.clientKind ? { clientKind: options.clientKind } : {}),
      }),
  );
  const state = useDaemonSelector(client, selectState);
  const connected = useDaemonSelector(client, selectConnected);
  const [lastError, setLastError] = useState<string | null>(null);
  const [unauthorized, setUnauthorized] = useState(false);
  useEffect(() => {
    if (connected) setUnauthorized(false);
  }, [connected]);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const errorTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const clearError = useCallback((): void => {
    clearTimeout(errorTimerRef.current);
    errorTimerRef.current = undefined;
    setLastError(null);
  }, []);
  const reportError = useCallback((message: string): void => {
    clearTimeout(errorTimerRef.current);
    setLastError(message);
    errorTimerRef.current = setTimeout(() => {
      errorTimerRef.current = undefined;
      setLastError(null);
    }, ERROR_CLEAR_MS);
  }, []);
  useEffect(() => () => clearTimeout(errorTimerRef.current), []);

  useEffect(() => {
    const unauthorized = () => optionsRef.current.unauthorizedMessage ?? DAEMON_UNAUTHORIZED;
    const off = client.onEvent((event) => {
      switch (event.type) {
        case "ui_command": {
          const handler = optionsRef.current.onUiCommand;
          if (!handler) break;
          // `null` (not `undefined`): the handler may return nothing; Promise.resolve() treats both alike.
          let result: unknown = null;
          try {
            result = handler(event.command, event.fadeMs === undefined ? {} : { fadeMs: event.fadeMs });
          } catch (e) {
            console.error("[useDaemon] onUiCommand threw:", e);
          }
          const { requestId, command } = event;
          if (requestId) {
            const ack = (): void => {
              client.ackUiCommand(requestId, command);
            };
            Promise.resolve(result).then(ack, ack);
          }
          break;
        }
        case "error":
          reportError(event.message ?? event.error ?? UNKNOWN_ERROR);
          break;
        case "unauthorized":
          setUnauthorized(true);
          reportError(unauthorized());
          break;
        case "bye":
          if (event.reason === "token_revoked") {
            setUnauthorized(true);
            reportError(unauthorized());
          }
          break;
        default:
          break;
      }
    });
    client.start();
    return () => {
      off();
      client.stop();
    };
  }, [client, reportError]);

  const reconnectOnVisible = options.reconnectOnVisible === true;
  useEffect(() => {
    if (!reconnectOnVisible) return;
    const onVisible = (): void => {
      if (document.visibilityState === "visible") client.reconnectNow();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [client, reconnectOnVisible]);

  return useMemo<DaemonApi>(() => {
    /** REST command: success clears a stale error, failures are reported. */
    const post = async (path: string, body?: unknown): Promise<void> => {
      try {
        await client.http.post(path, body);
        clearError();
      } catch (e) {
        reportError(e instanceof DaemonHttpError ? e.message : DAEMON_UNREACHABLE);
      }
    };
    /** Fire-and-forget heartbeat POST: failures are ignored (the connection badge already reports them). */
    const postSilent = async (path: string, body: unknown): Promise<void> => {
      try {
        await client.http.post(path, body);
      } catch {
        /* ignored */
      }
    };
    /** Sends via WebSocket if open, otherwise falls back to REST. */
    const send = (msg: ClientMessage, rest: () => Promise<void>): void => {
      if (!client.send(msg)) void rest();
    };
    const sendKey = (key: RemoteKey): void =>
      send({ type: "INPUT_KEY", payload: { key } }, () => post("/api/v1/input/key", { key }));
    const mediaTransport = async (action: MediaControl): Promise<void> => {
      try {
        await client.http.post("/api/v1/media/transport", { action });
        clearError();
      } catch (e) {
        if (e instanceof DaemonHttpError && e.status === 404) sendKey(LEGACY_MEDIA_KEYS[action]);
        else reportError(e instanceof DaemonHttpError ? e.message : DAEMON_UNREACHABLE);
      }
    };
    return {
      state,
      connected,
      token,
      unauthorized,
      lastError,
      clearError,
      client,
      launchApp: (app) => send({ type: "LAUNCH_APP", payload: { app } }, () => post("/api/v1/apps/launch", { app })),
      sendKey,
      mediaTransport,
      sendText: (text, submit) =>
        send({ type: "INPUT_TEXT", payload: { text, submit } }, () => post("/api/v1/input/text", { text, submit })),
      vpnConnect: (country) =>
        send({ type: "VPN_ACTION", payload: { action: "connect", country } }, () =>
          post("/api/v1/vpn/connect", { country }),
        ),
      vpnDisconnect: () =>
        send({ type: "VPN_ACTION", payload: { action: "disconnect" } }, () => post("/api/v1/vpn/disconnect")),
      ambilight: (patch) =>
        send({ type: "AMBILIGHT_ACTION", payload: patch }, () => post("/api/v1/ambilight/state", patch)),
      power: (action) => void post("/api/v1/system/power", { action }),
      systemApp: (action) => void post("/api/v1/system/app", { action }),
      btScan: (action) => post("/api/v1/bluetooth/scan", { action }),
      btPair: (id) => post("/api/v1/bluetooth/pair", { id }),
      btConnect: (id) => post("/api/v1/bluetooth/connect", { id }),
      btDisconnect: (id) => post("/api/v1/bluetooth/disconnect", { id }),
      btRemove: (id) => post("/api/v1/bluetooth/remove", { id }),
      btObserve: (active) => postSilent("/api/v1/bluetooth/observe", { active }),
    };
  }, [client, state, connected, token, unauthorized, lastError, clearError, reportError]);
}
