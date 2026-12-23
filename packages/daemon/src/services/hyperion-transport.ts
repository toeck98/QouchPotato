import { WebSocket, type RawData } from "ws";
import type { FetchLike } from "./vpn-nordvpn.js";

/**
 * Transports for the Hyperion.NG / HyperHDR JSON-RPC API.
 *
 * - `WebSocketHyperionTransport` (default): one persistent, session-bound connection. `instance/switchTo` is only
 *   valid for the session it was sent on, so it is re-sent after every (re)connect. Reconnects automatically with
 *   exponential backoff after an established connection dropped.
 * - `HttpHyperionTransport`: stateless `POST <json_rpc_url>` (kept for tests / explicit configuration).
 */

export type HyperionErrorCode = "disabled" | "unreachable" | "rpc_error" | "invalid_argument" | "disposed";

export class HyperionError extends Error {
  constructor(
    readonly code: HyperionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "HyperionError";
  }
}

export type HyperionRequest = Record<string, unknown>;
export type HyperionResponse = Record<string, unknown>;

export type HyperionAuthScheme = "token" | "bearer";

export interface HyperionTransport {
  readonly kind: "websocket" | "http";
  /** Sends one JSON-RPC command and resolves with the (successful) response. Rejects with `HyperionError`. */
  request(body: HyperionRequest): Promise<HyperionResponse>;
  /** Releases sockets/timers. The transport may be used again afterwards (lazy reconnect). */
  close(): void;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function checkSuccess(body: HyperionRequest, json: Record<string, unknown>): HyperionResponse {
  if (json.success === false) {
    throw new HyperionError(
      "rpc_error",
      `Hyperion ${String(body.command)} failed: ${String(json.error ?? "unknown error")}`,
    );
  }
  return json;
}

function authHeader(token: string, scheme: HyperionAuthScheme): string {
  return scheme === "bearer" ? `Bearer ${token}` : `token ${token}`;
}

/** `http://host:8090/json-rpc` → `ws://host:8090/` (Hyperion serves the WebSocket JSON API on the root path). */
export function toWebSocketUrl(jsonRpcUrl: string): string {
  const u = new URL(jsonRpcUrl);
  u.protocol = u.protocol === "https:" ? "wss:" : u.protocol === "http:" ? "ws:" : u.protocol;
  if (/^\/json-rpc\/?$/i.test(u.pathname)) u.pathname = "/";
  return u.toString();
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

export interface HttpHyperionTransportOptions {
  url: string;
  token: string;
  authScheme?: HyperionAuthScheme;
  fetch?: FetchLike;
  timeoutMs?: number;
  /** Instance to select with `instance/switchTo` before the first command. 0 = default (no switch). */
  instance?: number;
}

export class HttpHyperionTransport implements HyperionTransport {
  readonly kind = "http" as const;
  private readonly url: string;
  private readonly token: string;
  private readonly scheme: HyperionAuthScheme;
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;
  private readonly instance: number;
  private instanceSelected = false;

  constructor(opts: HttpHyperionTransportOptions) {
    this.url = opts.url;
    this.token = opts.token;
    this.scheme = opts.authScheme ?? "token";
    this.fetchFn = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.timeoutMs = opts.timeoutMs ?? 3000;
    this.instance = opts.instance ?? 0;
  }

  async request(body: HyperionRequest): Promise<HyperionResponse> {
    if (!this.instanceSelected && this.instance !== 0 && body.command !== "instance") {
      await this.request({ command: "instance", subcommand: "switchTo", instance: this.instance });
    }
    const res = await this.post(body);
    if (body.command === "instance" && body.subcommand === "switchTo") this.instanceSelected = true;
    return res;
  }

  close(): void {
    this.instanceSelected = false;
  }

  private async post(body: HyperionRequest): Promise<HyperionResponse> {
    const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json" };
    if (this.token !== "") headers.Authorization = authHeader(this.token, this.scheme);
    let res: Response;
    try {
      res = await this.fetchFn(this.url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      this.instanceSelected = false;
      throw new HyperionError("unreachable", `Hyperion not reachable: ${(err as Error).message}`);
    }
    if (!res.ok) throw new HyperionError("unreachable", `Hyperion HTTP ${res.status}`);
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      throw new HyperionError("rpc_error", "Hyperion returned invalid JSON");
    }
    if (!isObj(json)) throw new HyperionError("rpc_error", "Hyperion returned an unexpected response");
    return checkSuccess(body, json);
  }
}

// ---------------------------------------------------------------------------
// WebSocket
// ---------------------------------------------------------------------------

export interface WebSocketHyperionTransportOptions {
  /** WebSocket URL (see `toWebSocketUrl`). */
  url: string;
  token: string;
  authScheme?: HyperionAuthScheme;
  /** Timeout for connect + session setup and for every request. Default 3000 ms. */
  timeoutMs?: number;
  /** Instance selected per session right after connecting. 0 = default (no switch). */
  instance?: number;
  /** First reconnect delay after a dropped connection (doubles up to `maxReconnectDelayMs`). Default 1000 ms. */
  reconnectDelayMs?: number;
  /** Default 30 000 ms. */
  maxReconnectDelayMs?: number;
  /** Called when a background reconnect attempt fails. */
  onError?: (error: Error) => void;
  /** Called after every successful (re)connect + session setup. */
  onConnected?: () => void;
}

interface Pending {
  ws: WebSocket;
  body: HyperionRequest;
  resolve: (r: HyperionResponse) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class WebSocketHyperionTransport implements HyperionTransport {
  readonly kind = "websocket" as const;
  private readonly opts: WebSocketHyperionTransportOptions;
  private readonly timeoutMs: number;
  private readonly instance: number;
  private ws: WebSocket | null = null;
  private ready: Promise<WebSocket> | null = null;
  private readonly pending = new Map<number, Pending>();
  private tan = 0;
  /** Bumped by `close()`: sockets of an older generation never trigger a reconnect. */
  private generation = 0;
  private reconnecting = false;
  private attempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: WebSocketHyperionTransportOptions) {
    this.opts = opts;
    this.timeoutMs = opts.timeoutMs ?? 3000;
    this.instance = opts.instance ?? 0;
  }

  async request(body: HyperionRequest): Promise<HyperionResponse> {
    const ws = await this.connect();
    return this.send(ws, body);
  }

  close(): void {
    this.generation++;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.reconnecting = false;
    this.attempt = 0;
    const ws = this.ws;
    this.ws = null;
    this.ready = null;
    this.failPending(null, new HyperionError("unreachable", "Hyperion connection closed"));
    if (ws) {
      ws.on("error", () => {});
      if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
      else ws.close();
    }
  }

  // -- internals ------------------------------------------------------------

  private connect(): Promise<WebSocket> {
    if (this.ready) return this.ready;
    const generation = this.generation;
    const headers: Record<string, string> = {};
    if (this.opts.token !== "") headers.Authorization = authHeader(this.opts.token, this.opts.authScheme ?? "token");
    const ready: Promise<WebSocket> = new Promise<WebSocket>((resolve, reject) => {
      let ws: WebSocket;
      try {
        ws = new WebSocket(this.opts.url, { headers, handshakeTimeout: this.timeoutMs });
      } catch (err) {
        reject(new HyperionError("unreachable", `Hyperion not reachable: ${(err as Error).message}`));
        return;
      }
      let established = false;
      ws.on("message", (data) => this.onMessage(ws, data));
      ws.on("error", (err) => {
        // After `established` the close handler takes over; reject() is then a no-op.
        reject(new HyperionError("unreachable", `Hyperion not reachable: ${err.message}`));
      });
      ws.on("close", () => {
        reject(new HyperionError("unreachable", "Hyperion connection closed"));
        if (this.ws === ws) this.ws = null;
        if (this.ready === ready) this.ready = null;
        this.failPending(ws, new HyperionError("unreachable", "Hyperion connection lost"));
        if (established && generation === this.generation) {
          this.reconnecting = true;
          this.scheduleReconnect();
        }
      });
      ws.once("open", () => {
        this.ws = ws;
        this.setupSession(ws).then(
          () => {
            established = true;
            this.reconnecting = false;
            this.attempt = 0;
            resolve(ws);
            this.opts.onConnected?.();
          },
          (err: unknown) => {
            reject(err);
            ws.terminate();
          },
        );
      });
    });
    this.ready = ready;
    ready.catch(() => {
      if (this.ready === ready) this.ready = null;
    });
    return ready;
  }

  /** Session-bound setup: authorisation and instance selection are re-done for every new connection. */
  private async setupSession(ws: WebSocket): Promise<void> {
    if (this.opts.token !== "") {
      await this.send(ws, { command: "authorize", subcommand: "login", token: this.opts.token });
    }
    if (this.instance !== 0) {
      await this.send(ws, { command: "instance", subcommand: "switchTo", instance: this.instance });
    }
  }

  private send(ws: WebSocket, body: HyperionRequest): Promise<HyperionResponse> {
    return new Promise<HyperionResponse>((resolve, reject) => {
      if (ws.readyState !== WebSocket.OPEN) {
        reject(new HyperionError("unreachable", "Hyperion connection is not open"));
        return;
      }
      const tan = ++this.tan;
      const timer = setTimeout(() => {
        this.pending.delete(tan);
        reject(new HyperionError("unreachable", `Hyperion ${String(body.command)} timed out`));
      }, this.timeoutMs);
      timer.unref?.();
      this.pending.set(tan, { ws, body, resolve, reject, timer });
      ws.send(JSON.stringify({ ...body, tan }), (err) => {
        if (!err) return;
        clearTimeout(timer);
        this.pending.delete(tan);
        reject(new HyperionError("unreachable", `Hyperion send failed: ${err.message}`));
      });
    });
  }

  private onMessage(ws: WebSocket, data: RawData): void {
    let json: unknown;
    try {
      json = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (!isObj(json) || typeof json.tan !== "number") return; // broadcasts (components-update, …)
    const p = this.pending.get(json.tan);
    if (!p || p.ws !== ws) return;
    this.pending.delete(json.tan);
    clearTimeout(p.timer);
    try {
      p.resolve(checkSuccess(p.body, json));
    } catch (err) {
      p.reject(err as Error);
    }
  }

  private failPending(ws: WebSocket | null, error: Error): void {
    for (const [tan, p] of [...this.pending]) {
      if (ws !== null && p.ws !== ws) continue;
      this.pending.delete(tan);
      clearTimeout(p.timer);
      p.reject(error);
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    const base = this.opts.reconnectDelayMs ?? 1000;
    const delay = Math.min(base * 2 ** this.attempt, this.opts.maxReconnectDelayMs ?? 30_000);
    this.attempt++;
    const generation = this.generation;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (generation !== this.generation || !this.reconnecting) return;
      this.connect().catch((err: unknown) => {
        this.opts.onError?.(err as Error);
        if (generation === this.generation && this.reconnecting) this.scheduleReconnect();
      });
    }, delay);
    this.reconnectTimer.unref?.();
  }
}
