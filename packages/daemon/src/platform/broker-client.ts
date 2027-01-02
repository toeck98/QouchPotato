// TypeScript client of the privileged QouchPotatoBroker service (native/src/Qp.Broker, PR 11).
// Protocol: one NDJSON request line → one NDJSON response line over the Windows named pipe
// `\\.\pipe\QouchPotato.Broker` (camelCase JSON). Shapes mirror native/src/Qp.Common/Broker/BrokerContracts.cs:
//   request  {"id":1,"command":"vpn_connect","profile":"nordlynx-germany"}
//   response {"id":1,"ok":true,"result":{…}} | {"id":1,"ok":false,"error":{"code":"…","message":"…"}}
// The broker only accepts the fixed command whitelist below; there is no free-form command or path anywhere.
import net from "node:net";

/** Full pipe path of the broker (`BrokerServer.PipeName`). */
export const BROKER_PIPE_PATH = "\\\\.\\pipe\\QouchPotato.Broker";
/** Windows service name of the broker (`BrokerServer.ServiceName`). */
export const BROKER_SERVICE_NAME = "QouchPotatoBroker";

/** The complete broker command whitelist (`BrokerCommands.All`). */
export const BROKER_COMMANDS = [
  "vpn_connect",
  "vpn_disconnect",
  "vpn_status",
  "firewall_status",
  "firewall_allow_lan",
  "service_status",
  "update_apply",
] as const;
export type BrokerCommand = (typeof BROKER_COMMANDS)[number];

/** Largest request the broker accepts (`BrokerRequestValidator.MaxRequestBytes`). */
export const BROKER_MAX_REQUEST_BYTES = 16 * 1024;
/** Largest response line the client accepts (guards the daemon against a misbehaving peer). */
export const BROKER_MAX_LINE_BYTES = 1024 * 1024;

/** Tunnel/profile names accepted by `vpn_connect` (`BrokerRequestValidator.IsValidProfileName`). */
export const BROKER_PROFILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** Broker error codes (`RpcErrorCodes`) plus client-local ones. */
export type BrokerErrorCode =
  | "parse_error"
  | "invalid_request"
  | "request_too_large"
  | "method_not_found"
  | "invalid_params"
  | "not_supported"
  | "forbidden"
  | "failed"
  | "internal_error"
  // client-local
  | "unavailable"
  | "permission_denied"
  | "timeout"
  | "protocol_error"
  | "response_too_large"
  | "closed";

export class BrokerError extends Error {
  constructor(
    readonly code: BrokerErrorCode | (string & {}),
    message: string,
  ) {
    super(message);
    this.name = "BrokerError";
  }
}

/** The broker cannot be used at all right now (not installed, not running, no access, closed client). */
export function isBrokerUnreachable(err: unknown): boolean {
  return (
    err instanceof BrokerError &&
    (err.code === "unavailable" || err.code === "permission_denied" || err.code === "closed")
  );
}

/** Result of `service_status` (`BrokerServiceStatus`). */
export interface BrokerServiceStatus {
  service: string;
  version: string;
  /** `service` (Windows service host) or `console`. */
  mode: string;
  uptimeSeconds: number;
  /** Commands that work on this computer (no `vpn_*` without WireGuard). */
  commands: string[];
}

/** Result of `vpn_connect` / `vpn_disconnect` / `vpn_status`. */
export interface BrokerVpnStatus {
  connected: boolean;
  /** Active tunnel/profile name, if any. */
  profile?: string | null;
  [key: string]: unknown;
}

/** Result of `firewall_status` / `firewall_allow_lan`: what the LAN can reach, `{ api, discovery, blocked }`. */
export type BrokerFirewallStatus = Record<string, unknown>;

/** TCP ports of the daemon. Everything else about the firewall rules is fixed in the broker. */
export interface BrokerFirewallPorts {
  port: number;
  /** HTTPS listener, if it is enabled. */
  tlsPort?: number;
}

/**
 * `update_apply` (PR 15): the broker copies its own `qp-updater.exe` into the protected staging directory
 * (`<dataDir>\updates\run\<guid>\`) and starts it detached (no kill-on-close job). The updater then downloads,
 * verifies (signed SHA256SUMS.txt) and installs release `version` itself – the daemon never hands over a
 * path, URL or executable.
 */
export interface BrokerUpdateApplyRequest {
  /** Target release, strict `MAJOR.MINOR.PATCH` (no `v`, no pre-release). */
  version: string;
  /** PID of the daemon the updater waits for (it never terminates it). */
  pid: number;
}

/** Result of `update_apply`: `{ accepted: true, runId, updaterPid }` (unknown fields are passed through). */
export type BrokerUpdateApplyResult = Record<string, unknown>;

/** `update_apply.version`: exactly what `Qp.Broker` accepts. */
export const BROKER_UPDATE_VERSION_PATTERN = /^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$/;

export interface BrokerClient {
  /** True if the broker answers `service_status` right now. Never throws. */
  isAvailable(): Promise<boolean>;
  /** `service_status` of the broker itself (doubles as a liveness check). */
  ping(): Promise<BrokerServiceStatus>;
  /** Brings the WireGuard tunnel `target` (profile name, e.g. `nordlynx-germany`) up. */
  vpnConnect(target: string): Promise<BrokerVpnStatus>;
  vpnDisconnect(): Promise<BrokerVpnStatus>;
  vpnStatus(): Promise<BrokerVpnStatus>;
  /** Without `ports` the broker looks at TCP 8080. */
  getFirewallStatus(ports?: BrokerFirewallPorts): Promise<BrokerFirewallStatus>;
  /** Creates the LAN-only firewall rules for the daemon if they are missing. */
  allowLanFirewall(ports: BrokerFirewallPorts): Promise<BrokerFirewallStatus>;
  /** Status of a service the broker reports on – currently only the broker itself ({@link BROKER_SERVICE_NAME}). */
  getServiceStatus(serviceName?: string): Promise<BrokerServiceStatus>;
  /** Asks the broker to start the native updater for release `version` (see {@link BrokerUpdateApplyRequest}). */
  requestUpdateApply(request?: BrokerUpdateApplyRequest): Promise<BrokerUpdateApplyResult>;
  /** Aborts pending requests; later calls reject with `closed`. Idempotent. */
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Validation shared by both implementations
// ---------------------------------------------------------------------------

function validateProfile(target: unknown): string {
  if (typeof target !== "string" || !BROKER_PROFILE_PATTERN.test(target)) {
    throw new BrokerError("invalid_params", "Invalid VPN profile name (allowed: A-Z a-z 0-9 _ -, max 64 chars).");
  }
  return target;
}

function validateUpdateRequest(request: BrokerUpdateApplyRequest | undefined): BrokerUpdateApplyRequest {
  // Same checks as the broker (`BrokerRequestValidator`), which re-validates everything anyway.
  if (!request || typeof request.version !== "string" || !BROKER_UPDATE_VERSION_PATTERN.test(request.version)) {
    throw new BrokerError("invalid_params", "update_apply needs a release version MAJOR.MINOR.PATCH.");
  }
  if (!Number.isSafeInteger(request.pid) || request.pid < 1 || request.pid > 0x7fffffff) {
    throw new BrokerError("invalid_params", "update_apply needs the positive PID of the daemon.");
  }
  return { version: request.version, pid: request.pid };
}

function validatePorts(ports: BrokerFirewallPorts): Record<string, number> {
  const valid = (p: unknown): boolean => Number.isInteger(p) && (p as number) >= 1 && (p as number) <= 65_535;
  if (!valid(ports.port) || (ports.tlsPort !== undefined && !valid(ports.tlsPort))) {
    throw new BrokerError("invalid_params", "Firewall ports must be between 1 and 65535.");
  }
  return { port: ports.port, ...(ports.tlsPort !== undefined ? { tlsPort: ports.tlsPort } : {}) };
}

function validateServiceName(serviceName: string | undefined): void {
  if (serviceName !== undefined && serviceName !== BROKER_SERVICE_NAME) {
    throw new BrokerError("not_supported", `The broker only reports its own service (${BROKER_SERVICE_NAME}).`);
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function asServiceStatus(v: unknown): BrokerServiceStatus {
  if (!isRecord(v) || typeof v["service"] !== "string") {
    throw new BrokerError("protocol_error", "Malformed service_status result.");
  }
  return {
    service: v["service"],
    version: typeof v["version"] === "string" ? v["version"] : "",
    mode: typeof v["mode"] === "string" ? v["mode"] : "",
    uptimeSeconds: typeof v["uptimeSeconds"] === "number" ? v["uptimeSeconds"] : 0,
    commands: Array.isArray(v["commands"]) ? v["commands"].filter((c): c is string => typeof c === "string") : [],
  };
}

function asVpnStatus(v: unknown): BrokerVpnStatus {
  if (!isRecord(v) || typeof v["connected"] !== "boolean") {
    throw new BrokerError("protocol_error", "Malformed VPN status result.");
  }
  return { ...v, connected: v["connected"] };
}

function asRecord(v: unknown, what: string): Record<string, unknown> {
  if (!isRecord(v)) throw new BrokerError("protocol_error", `Malformed ${what} result.`);
  return v;
}

// ---------------------------------------------------------------------------
// Named pipe client
// ---------------------------------------------------------------------------

/** Minimal socket surface used by the client (lets tests inject fakes). */
export type BrokerSocketFactory = (path: string) => net.Socket;

export interface NamedPipeBrokerClientOptions {
  /** Pipe path (Windows) or Unix socket path (tests). Default {@link BROKER_PIPE_PATH}. */
  path?: string;
  /** Per-request timeout incl. connecting. Default 5000 ms. */
  requestTimeoutMs?: number;
  /** Timeout of `vpn_connect` / `vpn_disconnect`, which wait for the tunnel service. Default 60 s. */
  vpnTimeoutMs?: number;
  /** Timeout of `firewall_allow_lan`, which runs netsh several times. Default 60 s. */
  firewallTimeoutMs?: number;
  /** Timeout of the `isAvailable()` probe. Default 1500 ms. */
  probeTimeoutMs?: number;
  /** Max bytes of one response line. Default 1 MiB. */
  maxLineBytes?: number;
  connect?: BrokerSocketFactory;
  /** Receives non-fatal problems (bad lines, unexpected closes). */
  onDiagnostic?: (message: string) => void;
}

/** Maps socket errors to stable, non-crashing broker errors. */
function socketError(err: NodeJS.ErrnoException, path: string): BrokerError {
  switch (err.code) {
    case "ENOENT":
      return new BrokerError(
        "unavailable",
        `Broker pipe ${path} not found (QouchPotatoBroker not installed or not running).`,
      );
    case "EACCES":
    case "EPERM":
      return new BrokerError("permission_denied", `Access to the broker pipe ${path} was denied.`);
    case "ETIMEDOUT":
      return new BrokerError("timeout", `Connecting to the broker pipe ${path} timed out.`);
    default:
      return new BrokerError("unavailable", `Broker pipe ${path} is not usable: ${err.message}`);
  }
}

/**
 * Broker client over the named pipe. Requests are serialised (the broker serves at most 4 pipe instances) and
 * every request uses its own short-lived connection: connect → write one line → read one line → close. A missing
 * pipe, denied access, timeouts, oversized or malformed responses all reject with a {@link BrokerError}; nothing
 * here throws synchronously or emits unhandled `error` events.
 */
export class NamedPipeBrokerClient implements BrokerClient {
  readonly path: string;
  private readonly requestTimeoutMs: number;
  private readonly vpnTimeoutMs: number;
  private readonly firewallTimeoutMs: number;
  private readonly probeTimeoutMs: number;
  private readonly maxLineBytes: number;
  private readonly connectFn: BrokerSocketFactory;
  private readonly onDiagnostic: ((message: string) => void) | undefined;
  private readonly sockets = new Set<net.Socket>();
  private readonly aborts = new Set<(err: BrokerError) => void>();
  private queue: Promise<unknown> = Promise.resolve();
  private nextId = 1;
  private closed = false;

  constructor(options: NamedPipeBrokerClientOptions = {}) {
    this.path = options.path ?? BROKER_PIPE_PATH;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 5000;
    this.vpnTimeoutMs = options.vpnTimeoutMs ?? 60_000;
    this.firewallTimeoutMs = options.firewallTimeoutMs ?? 60_000;
    this.probeTimeoutMs = options.probeTimeoutMs ?? 1500;
    this.maxLineBytes = options.maxLineBytes ?? BROKER_MAX_LINE_BYTES;
    this.connectFn = options.connect ?? ((p) => net.connect({ path: p }));
    this.onDiagnostic = options.onDiagnostic;
  }

  async isAvailable(): Promise<boolean> {
    try {
      await this.send("service_status", {}, this.probeTimeoutMs);
      return true;
    } catch {
      return false;
    }
  }

  async ping(): Promise<BrokerServiceStatus> {
    return asServiceStatus(await this.send("service_status"));
  }

  async vpnConnect(target: string): Promise<BrokerVpnStatus> {
    const profile = validateProfile(target);
    return asVpnStatus(await this.send("vpn_connect", { profile }, this.vpnTimeoutMs));
  }

  async vpnDisconnect(): Promise<BrokerVpnStatus> {
    return asVpnStatus(await this.send("vpn_disconnect", {}, this.vpnTimeoutMs));
  }

  async vpnStatus(): Promise<BrokerVpnStatus> {
    return asVpnStatus(await this.send("vpn_status"));
  }

  async getFirewallStatus(ports?: BrokerFirewallPorts): Promise<BrokerFirewallStatus> {
    return asRecord(await this.send("firewall_status", ports ? validatePorts(ports) : {}), "firewall_status");
  }

  async allowLanFirewall(ports: BrokerFirewallPorts): Promise<BrokerFirewallStatus> {
    const fields = validatePorts(ports);
    return asRecord(await this.send("firewall_allow_lan", fields, this.firewallTimeoutMs), "firewall_allow_lan");
  }

  async getServiceStatus(serviceName?: string): Promise<BrokerServiceStatus> {
    validateServiceName(serviceName);
    return this.ping();
  }

  async requestUpdateApply(request?: BrokerUpdateApplyRequest): Promise<BrokerUpdateApplyResult> {
    const { version, pid } = validateUpdateRequest(request);
    return asRecord(await this.send("update_apply", { version, pid }), "update_apply");
  }

  /**
   * Sends one whitelisted command with its fields and resolves with the broker's `result`. Unknown commands and
   * requests above the broker's 16 KiB limit are rejected locally (`method_not_found` / `request_too_large`).
   */
  send(
    command: string,
    fields: Record<string, string | number> = {},
    timeoutMs = this.requestTimeoutMs,
  ): Promise<unknown> {
    if (this.closed) return Promise.reject(new BrokerError("closed", "Broker client is closed."));
    if (!(BROKER_COMMANDS as readonly string[]).includes(command)) {
      return Promise.reject(new BrokerError("method_not_found", `Unknown broker command "${command}".`));
    }
    const id = this.nextId++;
    const line = JSON.stringify({ id, command, ...fields });
    if (Buffer.byteLength(line, "utf8") > BROKER_MAX_REQUEST_BYTES) {
      return Promise.reject(new BrokerError("request_too_large", `Request exceeds ${BROKER_MAX_REQUEST_BYTES} bytes.`));
    }
    const run = this.queue.then(() => this.exchange(id, line, timeoutMs));
    this.queue = run.catch(() => undefined);
    return run;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const err = new BrokerError("closed", "Broker client is closed.");
    for (const abort of [...this.aborts]) abort(err);
    for (const socket of [...this.sockets]) socket.destroy();
    this.sockets.clear();
    await this.queue.catch(() => undefined);
  }

  // -- internals ----------------------------------------------------------

  private diag(message: string): void {
    try {
      this.onDiagnostic?.(message);
    } catch {
      /* callback errors are ignored */
    }
  }

  private exchange(id: number, line: string, timeoutMs: number): Promise<unknown> {
    if (this.closed) return Promise.reject(new BrokerError("closed", "Broker client is closed."));
    return new Promise<unknown>((resolve, reject) => {
      let socket: net.Socket;
      let settled = false;
      const chunks: Buffer[] = [];
      let bytes = 0;

      const finish = (err: Error | null, value?: unknown): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.aborts.delete(abort);
        if (socket) {
          this.sockets.delete(socket);
          socket.removeAllListeners("data");
          socket.removeAllListeners("connect");
          // Keep a no-op error listener: a late error on a destroyed socket must never become an uncaught exception.
          socket.on("error", () => {});
          socket.destroy();
        }
        if (err) reject(err);
        else resolve(value);
      };
      const abort = (err: BrokerError): void => finish(err);
      const timer = setTimeout(
        () => finish(new BrokerError("timeout", `Broker did not answer within ${timeoutMs} ms.`)),
        timeoutMs,
      );
      this.aborts.add(abort);

      try {
        socket = this.connectFn(this.path);
      } catch (err) {
        finish(socketError(err as NodeJS.ErrnoException, this.path));
        return;
      }
      this.sockets.add(socket);

      socket.once("connect", () => {
        socket.write(`${line}\n`, (err) => {
          if (err) finish(new BrokerError("unavailable", `Writing to the broker failed: ${err.message}`));
        });
      });
      socket.on("error", (err: NodeJS.ErrnoException) => finish(socketError(err, this.path)));
      socket.once("close", () =>
        finish(new BrokerError("unavailable", "Broker closed the connection without a response.")),
      );
      socket.on("data", (chunk: Buffer) => {
        const nl = chunk.indexOf(0x0a);
        const part = nl === -1 ? chunk : chunk.subarray(0, nl);
        bytes += part.length;
        if (bytes > this.maxLineBytes) {
          this.diag(`broker response exceeds ${this.maxLineBytes} bytes; connection dropped`);
          finish(new BrokerError("response_too_large", `Broker response exceeds ${this.maxLineBytes} bytes.`));
          return;
        }
        chunks.push(part);
        if (nl === -1) return;
        try {
          finish(null, this.parseResponse(id, Buffer.concat(chunks).toString("utf8")));
        } catch (err) {
          finish(err as Error);
        }
      });
    });
  }

  private parseResponse(id: number, raw: string): unknown {
    let msg: unknown;
    try {
      msg = JSON.parse(raw.trim());
    } catch {
      this.diag("broker response is not valid JSON");
      throw new BrokerError("protocol_error", "Broker response is not valid JSON.");
    }
    if (!isRecord(msg) || typeof msg["ok"] !== "boolean") {
      throw new BrokerError("protocol_error", "Broker response has no boolean 'ok'.");
    }
    const respId = msg["id"];
    // Errors for unreadable requests (parse error, oversized line) carry no id.
    if (respId !== id && !(msg["ok"] === false && (respId === null || respId === undefined))) {
      throw new BrokerError("protocol_error", `Broker answered request ${String(respId)} instead of ${id}.`);
    }
    if (msg["ok"]) return msg["result"];
    const error = isRecord(msg["error"]) ? msg["error"] : {};
    throw new BrokerError(
      typeof error["code"] === "string" ? error["code"] : "internal_error",
      typeof error["message"] === "string" ? error["message"] : "Broker error.",
    );
  }
}

// ---------------------------------------------------------------------------
// Simulated broker (Linux, tests, --simulate)
// ---------------------------------------------------------------------------

export interface SimulatedBrokerOptions {
  /** Broker reachable (default true). */
  available?: boolean;
  /** Commands that answer `not_supported` (like the PR 11 default handler for unimplemented commands). */
  unsupported?: readonly BrokerCommand[];
  firewall?: BrokerFirewallStatus;
  version?: string;
}

export interface SimulatedBrokerCall {
  command: BrokerCommand;
  fields: Record<string, string | number>;
}

/**
 * Deterministic in-memory broker: same validation and error codes as the real one, no I/O, no timers.
 * `available: false` behaves like a missing pipe (`unavailable`).
 */
export class SimulatedBrokerClient implements BrokerClient {
  readonly calls: SimulatedBrokerCall[] = [];
  private available: boolean;
  private readonly unsupported: Set<BrokerCommand>;
  private firewall: BrokerFirewallStatus;
  private readonly version: string;
  private profile: string | null = null;
  private closed = false;

  constructor(options: SimulatedBrokerOptions = {}) {
    this.available = options.available ?? true;
    this.unsupported = new Set(options.unsupported ?? []);
    this.firewall = options.firewall ?? { enabled: true, api: true, discovery: true, blocked: false };
    this.version = options.version ?? "0.0.0-simulated";
  }

  setAvailable(available: boolean): void {
    this.available = available;
  }

  get activeProfile(): string | null {
    return this.profile;
  }

  async isAvailable(): Promise<boolean> {
    return !this.closed && this.available;
  }

  async ping(): Promise<BrokerServiceStatus> {
    this.guard("service_status");
    return {
      service: BROKER_SERVICE_NAME,
      version: this.version,
      mode: "simulated",
      uptimeSeconds: 0,
      commands: [...BROKER_COMMANDS],
    };
  }

  async vpnConnect(target: string): Promise<BrokerVpnStatus> {
    const profile = validateProfile(target);
    this.guard("vpn_connect", { profile });
    this.profile = profile;
    return { connected: true, profile };
  }

  async vpnDisconnect(): Promise<BrokerVpnStatus> {
    this.guard("vpn_disconnect");
    this.profile = null;
    return { connected: false, profile: null };
  }

  async vpnStatus(): Promise<BrokerVpnStatus> {
    this.guard("vpn_status");
    return { connected: this.profile !== null, profile: this.profile };
  }

  async getFirewallStatus(ports?: BrokerFirewallPorts): Promise<BrokerFirewallStatus> {
    this.guard("firewall_status", ports ? validatePorts(ports) : {});
    return structuredClone(this.firewall);
  }

  async allowLanFirewall(ports: BrokerFirewallPorts): Promise<BrokerFirewallStatus> {
    this.guard("firewall_allow_lan", validatePorts(ports));
    if (this.firewall["blocked"] !== true) this.firewall = { ...this.firewall, api: true, discovery: true };
    return structuredClone(this.firewall);
  }

  async getServiceStatus(serviceName?: string): Promise<BrokerServiceStatus> {
    validateServiceName(serviceName);
    return this.ping();
  }

  async requestUpdateApply(request?: BrokerUpdateApplyRequest): Promise<BrokerUpdateApplyResult> {
    const { version, pid } = validateUpdateRequest(request);
    this.guard("update_apply", { version, pid });
    return { accepted: true, runId: "00000000000000000000000000000000", updaterPid: 0 };
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  private guard(command: BrokerCommand, fields: Record<string, string | number> = {}): void {
    if (this.closed) throw new BrokerError("closed", "Broker client is closed.");
    if (!this.available) throw new BrokerError("unavailable", "Simulated broker is not available.");
    this.calls.push({ command, fields });
    if (this.unsupported.has(command)) {
      throw new BrokerError("not_supported", `Broker command '${command}' is not implemented in this build.`);
    }
  }
}
