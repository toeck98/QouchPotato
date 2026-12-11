import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import { WebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import type { QouchPotatoConfig } from "../config/index.js";
import { REMOTE_KEYS, type RemoteKey } from "../platform/win32-input.js";
import type { AppLaunchResult } from "../services/app-manager.js";
import { HyperionError, type AmbilightPatch } from "../services/hyperion-ambilight.js";
import { NordVpnError } from "../services/vpn-nordvpn.js";
import type { StateStore } from "../state/state-store.js";
import type { AmbilightState, AppId, VpnState } from "../state/types.js";

/**
 * Fastify REST API (`/api/v1/*`) and WebSocket (`/ws`) for Launcher, Mobile PWA and Home Assistant.
 * All collaborators are injected (`DaemonApiDeps`) so the whole API can be tested without hardware.
 */

// ---------------------------------------------------------------------------
// Injectable service interfaces
// ---------------------------------------------------------------------------

export const SYSTEM_POWER_ACTIONS = ["suspend", "reboot", "poweroff", "tv_on", "tv_standby"] as const;
export type SystemPowerAction = (typeof SYSTEM_POWER_ACTIONS)[number];

export interface ApiAppManager {
  launch(app: AppId): Promise<AppLaunchResult>;
}

/**
 * Key/text sink. `InputRouter` (`routeKey`, so HOME/colour keys become actions) or any `InputInjector`
 * (`sendKey`) can be passed; `routeKey` is preferred if present.
 */
export interface ApiInput {
  routeKey?(key: RemoteKey): unknown;
  sendKey?(key: RemoteKey): unknown;
  sendText(text: string, submit?: boolean): unknown;
}

export interface ApiVpn {
  connect(country: string): Promise<VpnState>;
  disconnect(): Promise<VpnState>;
}

export interface ApiAmbilight {
  /** Hyperion integration switched on in the config? (absent = assume yes) */
  readonly enabled?: boolean;
  applyState(patch: AmbilightPatch): Promise<AmbilightState | null>;
  handleTvStandby(): Promise<boolean>;
  handleTvWake(): Promise<boolean>;
}

export interface ApiCec {
  powerOnTv(): boolean;
  standbyTv(): boolean;
}

export interface SystemPowerController {
  suspend(): Promise<void>;
  reboot(): Promise<void>;
  poweroff(): Promise<void>;
}

export class SystemPowerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SystemPowerError";
  }
}

export type PowerCommandRunner = (command: string, args: readonly string[]) => Promise<void>;

const defaultPowerRunner: PowerCommandRunner = (command, args) =>
  new Promise((resolve, reject) => {
    execFile(command, [...args], { windowsHide: true }, (err) => (err ? reject(err) : resolve()));
  });

/** Default controller: `shutdown.exe` / `rundll32` – Windows only. */
export class WindowsSystemPowerController implements SystemPowerController {
  private readonly platform: NodeJS.Platform;
  private readonly run: PowerCommandRunner;

  constructor(options: { platform?: NodeJS.Platform; run?: PowerCommandRunner } = {}) {
    this.platform = options.platform ?? process.platform;
    this.run = options.run ?? defaultPowerRunner;
  }

  suspend(): Promise<void> {
    return this.exec("rundll32.exe", ["powrprof.dll,SetSuspendState", "0,1,0"]);
  }

  reboot(): Promise<void> {
    return this.exec("shutdown.exe", ["/r", "/t", "0"]);
  }

  poweroff(): Promise<void> {
    return this.exec("shutdown.exe", ["/s", "/t", "0"]);
  }

  private async exec(command: string, args: readonly string[]): Promise<void> {
    if (this.platform !== "win32") throw new SystemPowerError("System power control is only supported on Windows");
    await this.run(command, args);
  }
}

/** Directories with the built UIs. A missing directory (or one without index.html) is skipped silently. */
export interface StaticUiOptions {
  /** `packages/ui-launcher/dist`, served at `/`. */
  launcherDistDir?: string;
  /** `packages/ui-remote/dist`, served at `/remote/`. */
  remoteDistDir?: string;
}

export const REMOTE_UI_PATH = "/remote";

interface ResolvedUi {
  launcher?: string;
  remote?: string;
}

function resolveUiDir(dir: string | undefined): string | undefined {
  if (!dir) return undefined;
  try {
    return statSync(dir).isDirectory() && existsSync(path.join(dir, "index.html")) ? path.resolve(dir) : undefined;
  } catch {
    return undefined;
  }
}

export interface DaemonApiDeps {
  state: StateStore;
  apps: ApiAppManager;
  input: ApiInput;
  vpn: ApiVpn;
  ambilight: ApiAmbilight;
  cec: ApiCec;
  /** Default: `WindowsSystemPowerController`. */
  power?: SystemPowerController;
  /** Fastify logger (default off). */
  logger?: boolean;
  /** Optional static delivery of the built Launcher (`/`) and Mobile Remote (`/remote/`) UIs. */
  staticUi?: StaticUiOptions;
}

export type DaemonApiServerOptions = DaemonApiDeps;

// ---------------------------------------------------------------------------
// Validation schemas
// ---------------------------------------------------------------------------

const appSchema = z.enum(["launcher", "youtube", "jellyfin"]);
const rgbSchema = z.tuple([z.number().int().min(0).max(255), z.number().int().min(0).max(255), z.number().int().min(0).max(255)]);

export const launchBodySchema = z.object({ app: appSchema }).strict();
export const keyBodySchema = z.object({ key: z.enum(REMOTE_KEYS) }).strict();
export const textBodySchema = z.object({ text: z.string().max(4000), submit: z.boolean().optional() }).strict();
export const vpnConnectBodySchema = z.object({ country: z.string().trim().min(1) }).strict();
export const ambilightBodySchema = z
  .object({
    enabled: z.boolean().optional(),
    brightness: z.number().min(0).max(100).optional(),
    mode: z.enum(["ambilight", "bias_light", "effect", "off"]).optional(),
    effect: z.string().trim().min(1).optional(),
    color_rgb: rgbSchema.optional(),
  })
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: "at least one field is required" });
export const powerBodySchema = z.object({ action: z.enum(SYSTEM_POWER_ACTIONS) }).strict();

const vpnActionSchema = z
  .object({ action: z.enum(["connect", "disconnect"]), country: z.string().trim().min(1).optional() })
  .strict()
  .refine((v) => v.action !== "connect" || v.country !== undefined, {
    message: "country is required for action 'connect'",
    path: ["country"],
  });

const WS_TYPES = ["INPUT_KEY", "INPUT_TEXT", "LAUNCH_APP", "VPN_ACTION", "AMBILIGHT_ACTION"] as const;

const wsMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("INPUT_KEY"), payload: keyBodySchema }),
  z.object({ type: z.literal("INPUT_TEXT"), payload: textBodySchema }),
  z.object({ type: z.literal("LAUNCH_APP"), payload: launchBodySchema }),
  z.object({ type: z.literal("VPN_ACTION"), payload: vpnActionSchema }),
  z.object({ type: z.literal("AMBILIGHT_ACTION"), payload: ambilightBodySchema }),
]);

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Error with an HTTP status, used for failures detected by the API itself. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

function formatZod(err: z.ZodError, prefix: string): string {
  return err.issues.map((i) => `${[prefix, ...i.path].filter((p) => p !== "").join(".")}: ${i.message}`).join("; ");
}

function parse<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, value: unknown, prefix = "body"): T {
  const r = schema.safeParse(value);
  if (!r.success) throw new ApiError(400, "validation_error", formatZod(r.error, prefix), r.error.issues);
  return r.data;
}

export interface MappedError {
  status: number;
  code: string;
  message: string;
  details?: unknown;
}

/** Maps domain errors onto HTTP status codes. */
export function mapError(err: unknown): MappedError {
  if (err instanceof ApiError) return { status: err.status, code: err.code, message: err.message, details: err.details };
  if (err instanceof NordVpnError) {
    const status = err.code === "unknown_country" ? 400 : err.code === "disposed" ? 503 : 502;
    return { status, code: err.code, message: err.message };
  }
  if (err instanceof HyperionError) {
    const status = err.code === "invalid_argument" ? 400 : err.code === "rpc_error" ? 502 : 503;
    return { status, code: err.code, message: err.message };
  }
  if (err instanceof SystemPowerError) return { status: 501, code: "unsupported", message: err.message };
  const message = err instanceof Error ? err.message : String(err);
  return { status: 500, code: "internal_error", message };
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

export interface ListenInfo {
  host: string;
  port: number;
  url: string;
}

export const API_WS_PATH = "/ws";

export class DaemonApiServer {
  readonly app: FastifyInstance;
  readonly wss: WebSocketServer;
  private readonly server: QouchPotatoConfig["server"];
  private readonly deps: DaemonApiDeps & { power: SystemPowerController };
  private readonly unsubscribe: () => void;
  private closed = false;
  private listening: ListenInfo | null = null;

  constructor(config: Pick<QouchPotatoConfig, "server">, deps: DaemonApiDeps) {
    this.server = config.server;
    this.deps = { ...deps, power: deps.power ?? new WindowsSystemPowerController() };
    this.app = Fastify({ logger: deps.logger ?? false });
    this.wss = new WebSocketServer({ noServer: true });

    this.registerCors();
    const ui: ResolvedUi = {
      ...(resolveUiDir(deps.staticUi?.launcherDistDir) ? { launcher: resolveUiDir(deps.staticUi?.launcherDistDir) } : {}),
      ...(resolveUiDir(deps.staticUi?.remoteDistDir) ? { remote: resolveUiDir(deps.staticUi?.remoteDistDir) } : {}),
    };
    this.registerErrorHandling(ui);
    this.registerRoutes();
    this.registerStaticUi(ui);
    this.attachWebSocket();
    this.unsubscribe = deps.state.subscribe((event) => this.broadcast({ type: "STATE_UPDATED", payload: event.state }));
  }

  get address(): ListenInfo | null {
    return this.listening;
  }

  /** Number of currently open WebSocket clients. */
  get clientCount(): number {
    return [...this.wss.clients].filter((c) => c.readyState === WebSocket.OPEN).length;
  }

  /** Starts listening (defaults to `config.server`; port 0 picks a free port). */
  async start(options: { host?: string; port?: number } = {}): Promise<ListenInfo> {
    if (this.closed) throw new Error("DaemonApiServer is closed");
    if (this.listening) return this.listening;
    const host = options.host ?? this.server.host;
    const port = options.port ?? this.server.port;
    await this.app.listen({ host, port });
    const addr = this.app.server.address() as AddressInfo;
    const shownHost = addr.address === "0.0.0.0" || addr.address === "::" ? "127.0.0.1" : addr.address;
    this.listening = { host: addr.address, port: addr.port, url: `http://${shownHost}:${addr.port}` };
    return this.listening;
  }

  /** Closes WebSocket clients and the HTTP server. Idempotent. */
  async stop(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe();
    for (const client of this.wss.clients) client.terminate();
    this.wss.close();
    this.listening = null;
    await this.app.close();
  }

  close(): Promise<void> {
    return this.stop();
  }

  // ---- shared actions (REST + WebSocket) -----------------------------------

  private launchApp(app: AppId): Promise<AppLaunchResult> {
    return this.deps.apps.launch(app);
  }

  private sendKey(key: RemoteKey): void {
    const input = this.deps.input;
    if (input.routeKey) input.routeKey(key);
    else if (input.sendKey) input.sendKey(key);
    else throw new ApiError(500, "internal_error", "no input handler configured");
  }

  private sendText(text: string, submit = false): void {
    this.deps.input.sendText(text, submit);
  }

  private async vpnAction(action: "connect" | "disconnect", country?: string): Promise<VpnState> {
    if (action === "connect") return this.deps.vpn.connect(country as string);
    return this.deps.vpn.disconnect();
  }

  private async ambilightAction(patch: AmbilightPatch): Promise<void> {
    if (this.deps.ambilight.enabled === false) {
      throw new ApiError(503, "hyperion_disabled", "Hyperion integration is disabled");
    }
    await this.deps.ambilight.applyState(patch);
  }

  private async powerAction(action: SystemPowerAction): Promise<Record<string, unknown>> {
    switch (action) {
      case "suspend":
      case "reboot":
      case "poweroff":
        await this.deps.power[action]();
        return {};
      case "tv_on":
        if (!this.deps.cec.powerOnTv()) throw new ApiError(503, "cec_unavailable", "HDMI-CEC is not running");
        return { ambilight_synced: await this.syncAmbilight(() => this.deps.ambilight.handleTvWake()) };
      case "tv_standby":
        if (!this.deps.cec.standbyTv()) throw new ApiError(503, "cec_unavailable", "HDMI-CEC is not running");
        return { ambilight_synced: await this.syncAmbilight(() => this.deps.ambilight.handleTvStandby()) };
    }
  }

  /** Hyperion auto-sync is best effort: a failing Hyperion must not fail the TV power command. */
  private async syncAmbilight(fn: () => Promise<boolean>): Promise<boolean> {
    try {
      return await fn();
    } catch {
      return false;
    }
  }

  // ---- HTTP ----------------------------------------------------------------

  private registerCors(): void {
    this.app.addHook("onRequest", async (req, reply) => {
      reply.header("Access-Control-Allow-Origin", "*");
      reply.header("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      reply.header("Access-Control-Allow-Headers", req.headers["access-control-request-headers"] ?? "Content-Type, Authorization");
      reply.header("Access-Control-Max-Age", "600");
      if (req.method === "OPTIONS") return reply.code(204).send();
    });
  }

  /** Mounts the UI bundles. Real files via @fastify/static, SPA routes via the not-found handler. */
  private registerStaticUi(ui: ResolvedUi): void {
    let first = true;
    const mount = (root: string, prefix: string): void => {
      void this.app.register(fastifyStatic, { root, prefix, wildcard: false, index: ["index.html"], decorateReply: first });
      first = false;
    };
    if (ui.remote) {
      mount(ui.remote, `${REMOTE_UI_PATH}/`);
      this.app.get(REMOTE_UI_PATH, async (req, reply) => {
        const q = req.url.indexOf("?");
        return reply.redirect(`${REMOTE_UI_PATH}/${q >= 0 ? req.url.slice(q) : ""}`, 301);
      });
    }
    if (ui.launcher) mount(ui.launcher, "/");
  }

  /** SPA fallback root for a request, or `undefined` (API, WebSocket, asset-like paths, unmounted UIs). */
  private spaRootFor(method: string, url: string, ui: ResolvedUi): string | undefined {
    if (method !== "GET" && method !== "HEAD") return undefined;
    let pathname: string;
    try {
      pathname = decodeURIComponent(new URL(url, "http://localhost").pathname);
    } catch {
      return undefined;
    }
    const under = (p: string): boolean => pathname === p || pathname.startsWith(`${p}/`);
    if (under("/api") || under(API_WS_PATH)) return undefined;
    if (path.posix.extname(pathname) !== "") return undefined; // missing asset -> real 404
    return under(REMOTE_UI_PATH) ? ui.remote : ui.launcher;
  }

  private registerErrorHandling(ui: ResolvedUi): void {
    const send = (reply: FastifyReply, m: MappedError): FastifyReply =>
      reply
        .code(m.status)
        .send({ ok: false, error: m.code, message: m.message, ...(m.details !== undefined ? { details: m.details } : {}) });

    this.app.setErrorHandler((err, _req, reply) => {
      const status = (err as { statusCode?: number }).statusCode;
      if (typeof status === "number" && status >= 400 && status < 500) {
        return send(reply, { status, code: status === 400 ? "bad_request" : "request_error", message: err instanceof Error ? err.message : String(err) });
      }
      return send(reply, mapError(err));
    });
    this.app.setNotFoundHandler((req, reply) => {
      const root = this.spaRootFor(req.method, req.url, ui);
      if (root) return reply.type("text/html; charset=utf-8").sendFile("index.html", root);
      return send(reply, { status: 404, code: "not_found", message: `Route ${req.method} ${req.url} not found` });
    });
  }

  private registerRoutes(): void {
    const { app } = this;
    app.get("/api/v1/state", async () => this.deps.state.getState());

    app.post("/api/v1/apps/launch", async (req) => {
      const { app: target } = parse(launchBodySchema, req.body);
      return { ok: true, result: await this.launchApp(target) };
    });

    app.post("/api/v1/input/key", async (req) => {
      const { key } = parse(keyBodySchema, req.body);
      this.sendKey(key);
      return { ok: true };
    });

    app.post("/api/v1/input/text", async (req) => {
      const { text, submit } = parse(textBodySchema, req.body);
      this.sendText(text, submit ?? false);
      return { ok: true };
    });

    app.post("/api/v1/vpn/connect", async (req) => {
      const { country } = parse(vpnConnectBodySchema, req.body);
      return { ok: true, vpn: await this.vpnAction("connect", country) };
    });

    app.post("/api/v1/vpn/disconnect", async () => ({ ok: true, vpn: await this.vpnAction("disconnect") }));

    app.post("/api/v1/ambilight/state", async (req) => {
      await this.ambilightAction(parse(ambilightBodySchema, req.body) as AmbilightPatch);
      return { ok: true, ambilight: this.deps.state.getState().ambilight };
    });

    app.post("/api/v1/system/power", async (req) => {
      const { action } = parse(powerBodySchema, req.body);
      return { ok: true, action, ...(await this.powerAction(action)) };
    });
  }

  // ---- WebSocket -----------------------------------------------------------

  private attachWebSocket(): void {
    this.app.server.on("upgrade", (req, socket, head) => {
      let path = "";
      try {
        path = new URL(req.url ?? "/", "http://localhost").pathname;
      } catch {
        /* invalid URL -> rejected below */
      }
      if (path !== API_WS_PATH || this.closed) {
        socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.wss.emit("connection", ws, req));
    });

    this.wss.on("connection", (ws) => {
      ws.on("error", () => ws.terminate());
      ws.on("message", (data, isBinary) => void this.onMessage(ws, data.toString(), isBinary));
      this.sendTo(ws, { type: "STATE_UPDATED", payload: this.deps.state.getState() });
    });
  }

  private async onMessage(ws: WebSocket, raw: string, isBinary: boolean): Promise<void> {
    try {
      if (isBinary) throw new ApiError(400, "invalid_message", "binary messages are not supported");
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch {
        throw new ApiError(400, "invalid_json", "Invalid JSON message");
      }
      const type = typeof json === "object" && json !== null ? (json as { type?: unknown }).type : undefined;
      if (typeof type !== "string") {
        throw new ApiError(400, "invalid_message", "Message must be an object with a string 'type'");
      }
      if (!(WS_TYPES as readonly string[]).includes(type)) {
        throw new ApiError(400, "unknown_type", `Unknown message type "${type}"`);
      }
      const msg = parse(wsMessageSchema, json, "");
      switch (msg.type) {
        case "INPUT_KEY":
          this.sendKey(msg.payload.key);
          break;
        case "INPUT_TEXT":
          this.sendText(msg.payload.text, msg.payload.submit ?? false);
          break;
        case "LAUNCH_APP":
          await this.launchApp(msg.payload.app);
          break;
        case "VPN_ACTION":
          await this.vpnAction(msg.payload.action, msg.payload.country);
          break;
        case "AMBILIGHT_ACTION":
          await this.ambilightAction(msg.payload as AmbilightPatch);
          break;
      }
    } catch (err) {
      this.sendTo(ws, { type: "ERROR", payload: { message: mapError(err).message } });
    }
  }

  private sendTo(ws: WebSocket, message: unknown): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(message));
    } catch {
      /* client gone */
    }
  }

  private broadcast(message: unknown): void {
    const data = JSON.stringify(message);
    for (const client of this.wss.clients) {
      if (client.readyState !== WebSocket.OPEN) continue;
      try {
        client.send(data);
      } catch {
        /* client gone */
      }
    }
  }
}

export function createDaemonApiServer(config: Pick<QouchPotatoConfig, "server">, deps: DaemonApiDeps): DaemonApiServer {
  return new DaemonApiServer(config, deps);
}
