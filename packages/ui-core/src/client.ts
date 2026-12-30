import {
  applyJsonPatch,
  BYE_REASONS,
  type ByeReason,
  type CapabilitiesResponse,
  type ClientKind,
  type ClientMessage,
  DEFAULT_WS_TOPICS,
  diffState,
  type JsonPatchOp,
  PROTOCOL_VERSION,
  type SystemState,
  UI_COMMAND_EVENT,
  UI_COMMANDS,
  type UiCommand,
  type WsTopic,
} from "@qouchpotato/protocol";
import { DaemonHttp, DaemonTimeoutError, DaemonUnreachableError } from "./http.js";
import { daemonWsUrl } from "./token.js";

/**
 * Framework-agnostic daemon connection: REST state bootstrap + WebSocket with automatic reconnect, protocol v2
 * negotiation and a v1 fallback, plus a normalised, immutable state store usable with React's
 * `useSyncExternalStore` (`subscribe` / `getSnapshot`).
 *
 * WebSocket flow: every connection starts as v1 (the daemon greets with `STATE_UPDATED`). With
 * `protocolVersion: 2` (default) the client sends `HELLO`; a v2 daemon answers `HELLO_ACK`, the client
 * `SUBSCRIBE`s and receives `SNAPSHOT` + RFC 6902 `PATCH`es. A `PATCH` whose `base_seq` does not match the local
 * `seq` (lost message) or that cannot be applied triggers a resync (`SUBSCRIBE` → fresh `SNAPSHOT`); repeated
 * failures force a reconnect. An older daemon answers `HELLO` with `ERROR unknown_type` → the connection simply
 * stays on v1. `BYE` is surfaced as an event (`protocol_mismatch` disables v2 for later connections).
 */

const WS_OPEN = 1;
const WS_CLOSED = 3;

/** The subset of the browser `WebSocket` the client uses (lets tests inject fakes). */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export interface DaemonSnapshot {
  /** Latest daemon state (`null` until the first REST response / push). Unchanged sub-trees keep identity. */
  readonly state: SystemState | null;
  /** WebSocket open. */
  readonly connected: boolean;
  /** Negotiated WebSocket protocol (`null` while unknown or disconnected). */
  readonly protocol: 1 | 2 | null;
  /** `seq` of the applied v2 SNAPSHOT/PATCH (`null`: v1, not subscribed or resync pending). */
  readonly seq: number | null;
  /** From `HELLO_ACK` or `GET /api/v1/capabilities` (`null` until known). */
  readonly capabilities: CapabilitiesResponse | null;
}

export type DaemonEvent =
  /** `requestId`: the daemon expects a `UI_ACK` (see {@link DaemonClient.ackUiCommand}). */
  | { type: "ui_command"; command: UiCommand; requestId?: string; fadeMs?: number }
  /** Daemon `ERROR` push; `message`/`error` are `null` when missing or blank. */
  | { type: "error"; error: string | null; message: string | null }
  /** `GET /api/v1/state` answered 401: the token is missing or wrong. */
  | { type: "unauthorized" }
  | { type: "bye"; reason: ByeReason; message?: string }
  /** Any other v2 `EVENT`. */
  | { type: "event"; name: string; payload: unknown }
  /** The applied v2 stream had a gap or an invalid patch; a fresh SNAPSHOT was requested. */
  | { type: "resync"; reason: "gap" | "invalid_patch" };

export interface DaemonClientOptions {
  baseUrl: string;
  token?: string | null;
  /** 2 (default): negotiate v2 with HELLO; 1: stay on the legacy protocol. */
  protocolVersion?: 1 | 2;
  clientName?: string;
  clientVersion?: string;
  clientKind?: ClientKind;
  /** v2 topics (default `["state", "events"]`). */
  topics?: readonly WsTopic[];
  /** Reconnect backoff: `min(base * 2^attempt, max)` (defaults 1 s / 10 s). */
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  /** Timeout of REST commands and v2 requests (default 10 s). */
  timeoutMs?: number;
  /** Resync attempts without a successful SNAPSHOT before the socket is reconnected (default 3). */
  maxResyncAttempts?: number;
  webSocket?: WebSocketFactory;
  fetch?: typeof fetch;
}

/** v2 `RESPONSE { ok: false }`. */
export class DaemonRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DaemonRequestError";
  }
}

const INITIAL: DaemonSnapshot = Object.freeze({
  state: null,
  connected: false,
  protocol: null,
  seq: null,
  capabilities: null,
});

type Obj = Record<string, unknown>;
const isObject = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const nonBlank = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v : null);
const isUiCommand = (v: unknown): v is UiCommand =>
  typeof v === "string" && (UI_COMMANDS as readonly string[]).includes(v);

interface PendingRequest {
  resolve(value: unknown): void;
  reject(reason: unknown): void;
  timer: ReturnType<typeof setTimeout>;
}

export class DaemonClient {
  readonly http: DaemonHttp;
  readonly token: string | null;
  private readonly options: DaemonClientOptions;
  private snapshot: DaemonSnapshot = INITIAL;
  private readonly listeners = new Set<() => void>();
  private readonly eventListeners = new Set<(event: DaemonEvent) => void>();
  private ws: WebSocketLike | null = null;
  private running = false;
  private retry = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private wantV2: boolean;
  private awaitingAck = false;
  /** See {@link reportUiReady}. */
  private uiReady = false;
  private resyncPending = false;
  private resyncAttempts = 0;
  // REST/WebSocket race: `stateGen` counts state generations. A push or a new connect() starts a new generation
  // and aborts the in-flight REST fetch, so a slow `GET /state` can never overwrite a newer push.
  private stateGen = 0;
  private stateAbort: AbortController | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private nextRequestId = 1;

  constructor(options: DaemonClientOptions) {
    this.options = options;
    this.token = options.token ?? null;
    this.wantV2 = (options.protocolVersion ?? PROTOCOL_VERSION) >= 2;
    this.http = new DaemonHttp({
      baseUrl: options.baseUrl,
      token: this.token,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  }

  // ---- store (useSyncExternalStore) ------------------------------------------

  /** Registers a change listener; returns the unsubscribe function. Stable identity. */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Immutable snapshot; the same object until something changes. Stable identity. */
  readonly getSnapshot = (): DaemonSnapshot => this.snapshot;

  /** Daemon → client events (UI commands, ERROR pushes, 401, BYE, other EVENTs). */
  onEvent(listener: (event: DaemonEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  // ---- lifecycle ---------------------------------------------------------------

  get isRunning(): boolean {
    return this.running;
  }

  /** Opens the connection (REST state + WebSocket). Idempotent; may be called again after `stop()`. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.retry = 0;
    this.connect();
  }

  /** Closes the socket, aborts every request and stops reconnecting (synchronously: no timers remain). */
  stop(): void {
    this.running = false;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.invalidateState();
    this.http.abortAll();
    this.rejectPending(new DaemonUnreachableError("Daemon connection closed"));
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    this.update({ connected: false, protocol: null, seq: null });
  }

  /** Reconnects right away (resetting the backoff) if the socket is closed, e.g. when a PWA returns. */
  reconnectNow(): void {
    if (!this.running) return;
    const ws = this.ws;
    if (ws && ws.readyState !== WS_CLOSED) return;
    clearTimeout(this.reconnectTimer);
    this.retry = 0;
    this.connect();
  }

  // ---- sending -------------------------------------------------------------------

  /** True if the WebSocket is open. */
  get isOpen(): boolean {
    return this.ws?.readyState === WS_OPEN;
  }

  /** Sends a client message over the open socket; `false` if it is not open (caller falls back to REST). */
  send(message: ClientMessage): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== WS_OPEN) return false;
    try {
      ws.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  /** v2 RPC (`REQUEST` → `RESPONSE`). Rejects when no v2 connection is open or after `timeoutMs`. */
  request<T = unknown>(method: string, params?: unknown, options: { timeoutMs?: number } = {}): Promise<T> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WS_OPEN || this.snapshot.protocol !== 2) {
      return Promise.reject(new DaemonUnreachableError("No protocol v2 connection"));
    }
    const id = `r${this.nextRequestId++}`;
    const timeoutMs = options.timeoutMs ?? this.options.timeoutMs ?? 10_000;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new DaemonTimeoutError(timeoutMs));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      try {
        ws.send(JSON.stringify({ type: "REQUEST", id, method, ...(params !== undefined ? { params } : {}) }));
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new DaemonUnreachableError(undefined, { cause: e }));
      }
    });
  }

  /** Capabilities from `HELLO_ACK`, else `GET /api/v1/capabilities` (cached in the snapshot). */
  async fetchCapabilities(): Promise<CapabilitiesResponse> {
    if (this.snapshot.capabilities) return this.snapshot.capabilities;
    return this.refreshCapabilities();
  }

  /** Always re-reads `GET /api/v1/capabilities` (e.g. when the „Funktionen“ view opens) and updates the snapshot. */
  async refreshCapabilities(): Promise<CapabilitiesResponse> {
    const caps = await this.http.get<CapabilitiesResponse>("/api/v1/capabilities");
    if (isObject(caps)) this.update({ capabilities: caps });
    return caps;
  }

  /** Acknowledges a UI command that carried a `request_id` (e.g. `PREVIEW_RELEASE`). `false` if not sent. */
  ackUiCommand(requestId: string, command?: UiCommand): boolean {
    return this.send({ type: "UI_ACK", request_id: requestId, ...(command ? { command } : {}) });
  }

  /** Somebody uses this UI (resets the idle time of the appliance). `false` if not sent. */
  reportActivity(): boolean {
    return this.snapshot.protocol === 2 && this.send({ type: "UI_ACTIVITY" });
  }

  /**
   * The launcher's first page is rendered: the daemon may take the native launch screen away. Remembered and sent
   * again on every new connection (the daemon may have restarted).
   */
  reportUiReady(): void {
    this.uiReady = true;
    if (this.snapshot.protocol === 2) this.send({ type: "UI_READY" });
  }

  // ---- internals -------------------------------------------------------------------

  private update(patch: Partial<DaemonSnapshot>): void {
    const prev = this.snapshot;
    let changed = false;
    for (const key of Object.keys(patch) as (keyof DaemonSnapshot)[]) {
      if (!Object.is(prev[key], patch[key])) {
        changed = true;
        break;
      }
    }
    if (!changed) return;
    this.snapshot = Object.freeze({ ...prev, ...patch });
    for (const listener of [...this.listeners]) listener();
  }

  private emit(event: DaemonEvent): void {
    for (const listener of [...this.eventListeners]) {
      try {
        listener(event);
      } catch (e) {
        console.error("[DaemonClient] event listener threw:", e);
      }
    }
  }

  /** New state with structural sharing: unchanged sub-trees keep their identity (cheap React selectors). */
  private setState(next: SystemState, seq?: number | null): void {
    const prev = this.snapshot.state;
    let shared = next;
    if (prev) {
      try {
        const ops = diffState(prev, next);
        shared = ops.length === 0 ? prev : applyJsonPatch(prev, ops);
      } catch {
        shared = next;
      }
    }
    this.update({ state: shared, ...(seq !== undefined ? { seq } : {}) });
  }

  private invalidateState(): void {
    this.stateGen++;
    this.stateAbort?.abort();
    this.stateAbort = null;
  }

  private async fetchState(): Promise<void> {
    const controller = new AbortController();
    this.stateAbort = controller;
    const gen = this.stateGen;
    try {
      const res = await this.http.raw("GET", "/api/v1/state", { signal: controller.signal });
      if (!res.ok) {
        if (res.status === 401 && this.running) this.emit({ type: "unauthorized" });
        return;
      }
      const next = (await res.json()) as unknown;
      if (this.running && !controller.signal.aborted && gen === this.stateGen && isObject(next)) {
        this.setState(next as unknown as SystemState);
      }
    } catch {
      /* retried by the reconnect loop */
    } finally {
      if (this.stateAbort === controller) this.stateAbort = null;
    }
  }

  private createWebSocket(url: string): WebSocketLike {
    if (this.options.webSocket) return this.options.webSocket(url);
    const Ctor = (globalThis as { WebSocket?: new (url: string) => WebSocketLike }).WebSocket;
    if (!Ctor) throw new Error("WebSocket is not available in this environment");
    return new Ctor(url);
  }

  private connect(): void {
    if (!this.running) return;
    this.invalidateState();
    void this.fetchState();
    this.awaitingAck = false;
    this.resyncPending = false;
    this.resyncAttempts = 0;
    let ws: WebSocketLike;
    try {
      ws = this.createWebSocket(daemonWsUrl(this.options.baseUrl, this.token));
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.retry = 0;
      this.update({ connected: true });
      if (this.wantV2) {
        this.awaitingAck = true;
        this.sendRaw(ws, {
          type: "HELLO",
          protocol_version: PROTOCOL_VERSION,
          ...(this.options.clientName ? { client_name: this.options.clientName } : {}),
          ...(this.options.clientVersion ? { client_version: this.options.clientVersion } : {}),
          ...(this.options.clientKind ? { client_kind: this.options.clientKind } : {}),
        });
      } else {
        this.update({ protocol: 1 });
      }
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this.onMessage(ws, ev.data);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.awaitingAck = false;
      this.rejectPending(new DaemonUnreachableError("Daemon connection closed"));
      this.update({ connected: false, protocol: null, seq: null });
      this.scheduleReconnect();
    };
    ws.onerror = () => ws.close();
  }

  private scheduleReconnect(): void {
    if (!this.running) return;
    const base = this.options.reconnectBaseMs ?? 1000;
    const max = this.options.reconnectMaxMs ?? 10_000;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), Math.min(base * 2 ** this.retry++, max));
  }

  private sendRaw(ws: WebSocketLike, message: unknown): void {
    if (ws.readyState !== WS_OPEN) return;
    try {
      ws.send(JSON.stringify(message));
    } catch {
      /* closing */
    }
  }

  private subscribeState(ws: WebSocketLike): void {
    this.sendRaw(ws, { type: "SUBSCRIBE", topics: [...(this.options.topics ?? DEFAULT_WS_TOPICS)] });
  }

  private onMessage(ws: WebSocketLike, data: unknown): void {
    let msg: unknown;
    try {
      msg = JSON.parse(String(data));
    } catch {
      return; /* ignore malformed frames */
    }
    if (!isObject(msg)) return;
    switch (msg["type"]) {
      case "STATE_UPDATED":
        if (isObject(msg["payload"])) {
          this.invalidateState();
          this.setState(msg["payload"] as unknown as SystemState);
        }
        return;
      case "ERROR": {
        const p = isObject(msg["payload"]) ? msg["payload"] : {};
        if (this.awaitingAck && p["error"] === "unknown_type") {
          // A daemon ≤ 0.2 does not know HELLO: stay on v1 silently.
          this.awaitingAck = false;
          this.update({ protocol: 1 });
          return;
        }
        this.emit({ type: "error", error: nonBlank(p["error"]), message: nonBlank(p["message"]) });
        return;
      }
      case "UI_COMMAND":
        this.emitUiCommand(msg["payload"]);
        return;
      case "HELLO_ACK": {
        this.awaitingAck = false;
        const version = msg["protocol_version"] === 2 ? 2 : 1;
        const caps = isObject(msg["capabilities"]) ? (msg["capabilities"] as unknown as CapabilitiesResponse) : null;
        this.update({ protocol: version, ...(caps ? { capabilities: caps } : {}) });
        if (version === 2) {
          this.subscribeState(ws);
          if (this.uiReady) this.sendRaw(ws, { type: "UI_READY" });
        }
        return;
      }
      case "SNAPSHOT":
        if (typeof msg["seq"] === "number" && isObject(msg["state"])) {
          this.invalidateState();
          this.resyncPending = false;
          this.setState(msg["state"] as unknown as SystemState, msg["seq"]);
        }
        return;
      case "PATCH":
        this.onPatch(ws, msg);
        return;
      case "RESPONSE":
        this.onResponse(msg);
        return;
      case "EVENT": {
        const name = msg["name"];
        if (typeof name !== "string") return;
        if (name === UI_COMMAND_EVENT) {
          this.emitUiCommand(msg["payload"]);
          return;
        }
        this.emit({ type: "event", name, payload: msg["payload"] });
        return;
      }
      case "BYE": {
        const reason = msg["reason"];
        if (typeof reason !== "string" || !(BYE_REASONS as readonly string[]).includes(reason)) return;
        if (reason === "protocol_mismatch") this.wantV2 = false;
        // This page is about to be replaced: it must not report the updated app as ready.
        if (reason === "update") this.uiReady = false;
        const message = nonBlank(msg["message"]);
        this.emit({ type: "bye", reason: reason as ByeReason, ...(message ? { message } : {}) });
        return;
      }
      default:
        return; /* PONG and unknown future messages */
    }
  }

  /** `UI_COMMAND.payload` (v1) / `EVENT ui_command` payload (v2); unknown commands are ignored. */
  private emitUiCommand(payload: unknown): void {
    if (!isObject(payload) || !isUiCommand(payload["command"])) return;
    const requestId = nonBlank(payload["request_id"]);
    const fadeMs = payload["fade_ms"];
    this.emit({
      type: "ui_command",
      command: payload["command"],
      ...(requestId ? { requestId } : {}),
      ...(typeof fadeMs === "number" ? { fadeMs } : {}),
    });
  }

  private onPatch(ws: WebSocketLike, msg: Obj): void {
    const { seq, base_seq: baseSeq, ops } = msg;
    if (typeof seq !== "number" || typeof baseSeq !== "number" || !Array.isArray(ops)) return;
    const cur = this.snapshot;
    if (cur.seq === null || cur.state === null || baseSeq !== cur.seq) {
      this.resync(ws, "gap");
      return;
    }
    let next: SystemState;
    try {
      next = applyJsonPatch(cur.state, ops as JsonPatchOp[]);
    } catch {
      this.resync(ws, "invalid_patch");
      return;
    }
    this.invalidateState();
    this.resyncAttempts = 0;
    this.update({ state: next, seq });
  }

  /** Lost or broken PATCH stream: drop `seq` (ignore further patches) and ask for a fresh SNAPSHOT. */
  private resync(ws: WebSocketLike, reason: "gap" | "invalid_patch"): void {
    if (this.resyncPending) return;
    this.update({ seq: null });
    if (++this.resyncAttempts > (this.options.maxResyncAttempts ?? 3)) {
      ws.close(); // → reconnect with a clean slate
      return;
    }
    this.resyncPending = true;
    this.emit({ type: "resync", reason });
    this.subscribeState(ws);
  }

  private onResponse(msg: Obj): void {
    const id = msg["id"];
    const entry = typeof id === "string" ? this.pending.get(id) : undefined;
    if (!entry || typeof id !== "string") return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    if (msg["ok"] === true) {
      entry.resolve(msg["result"]);
    } else {
      const err = isObject(msg["error"]) ? msg["error"] : {};
      entry.reject(
        new DaemonRequestError(nonBlank(err["code"]) ?? "request_failed", nonBlank(err["message"]) ?? "Request failed"),
      );
    }
  }

  private rejectPending(reason: unknown): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(reason);
      this.pending.delete(id);
    }
  }
}
