// TypeScript bridge to the native Windows helper (native/src/Qp.WinHelper, NativeAOT).
// Protocol: NDJSON-RPC over stdin/stdout, camelCase JSON. Method names and shapes mirror
// native/src/Qp.Common/Helper/HelperContracts.cs and Rpc/RpcModels.cs.
import { type ChildProcess, spawn } from "node:child_process";

export const WIN_HELPER_METHODS = {
  ping: "helper.ping",
  capabilities: "helper.capabilities",
  getIdle: "idle.get",
  setExecutionState: "power.setExecutionState",
  getAudioEndpoints: "audio.getEndpoints",
  selectAudioEndpoint: "audio.selectEndpoint",
  getSmtcState: "smtc.getState",
  getSteamRunningAppId: "steam.getRunningAppId",
  getDisplayTopology: "display.getTopology",
  spawnInJob: "process.spawnInJob",
  launchBreakaway: "process.launchBreakaway",
} as const;

export const WIN_HELPER_EVENTS = {
  smtcChanged: "smtc.changed",
  shutdownRequested: "system.shutdownRequested",
} as const;

/** Stable codes from the helper (RpcErrorCodes) plus bridge-local ones. */
export type WinHelperErrorCode =
  | "parse_error"
  | "invalid_request"
  | "request_too_large"
  | "method_not_found"
  | "invalid_params"
  | "not_supported"
  | "forbidden"
  | "failed"
  | "internal_error"
  | "timeout"
  | "unavailable"
  | "stopped"
  | "spawn_failed";

export class WinHelperError extends Error {
  constructor(
    readonly code: WinHelperErrorCode | (string & {}),
    message: string,
  ) {
    super(message);
    this.name = "WinHelperError";
  }
}

export interface WinHelperPingResult {
  pong: boolean;
  version: string;
  pid: number;
  platform: string;
  protocolVersion: number;
}

export interface WinHelperCapabilities {
  platform: string;
  version: string;
  idle: boolean;
  executionState: boolean;
  audioEndpoints: boolean;
  audioVolume: boolean;
  smtc: boolean;
  steam: boolean;
  displayTopology: boolean;
  jobObjects: boolean;
  shutdownEvent: boolean;
  methods: string[];
}

export interface WinHelperIdleInfo {
  supported: boolean;
  idleMs?: number | null;
  reason?: string | null;
}

export interface WinHelperExecutionStateRequest {
  keepAwake: boolean;
  keepDisplayOn?: boolean;
}

export interface WinHelperExecutionStateResult {
  supported: boolean;
  keepAwake: boolean;
  keepDisplayOn: boolean;
}

export interface WinHelperAudioEndpoint {
  id: string;
  name: string;
  flow: string;
  isDefault?: boolean | null;
  volume?: number | null;
  muted?: boolean | null;
}

export interface WinHelperAudioEndpoints {
  supported: boolean;
  source?: string | null;
  volumeSupported: boolean;
  endpoints: WinHelperAudioEndpoint[];
  reason?: string | null;
}

/** Makes an endpoint the default output; `volume` 0..1 also unmutes it. */
export interface WinHelperAudioSelectRequest {
  id: string;
  volume?: number;
}

export interface WinHelperAudioSelectResult {
  supported: boolean;
  id: string;
}

export type WinHelperPlaybackStatus = "playing" | "paused" | "stopped" | "changing" | "closed" | "unknown";

export interface WinHelperSmtcSession {
  appId: string;
  title?: string | null;
  artist?: string | null;
  albumTitle?: string | null;
  playbackStatus: WinHelperPlaybackStatus | (string & {});
  positionMs?: number | null;
  durationMs?: number | null;
}

export interface WinHelperSmtcSnapshot {
  supported: boolean;
  current?: WinHelperSmtcSession | null;
  sessions: WinHelperSmtcSession[];
  reason?: string | null;
}

export interface WinHelperSteamState {
  supported: boolean;
  steamInstalled: boolean;
  runningAppId: number;
  reason?: string | null;
}

export interface WinHelperGpuAdapter {
  name: string;
  vendorId: number;
  deviceId: number;
  dedicatedVideoMemoryBytes: number;
  sharedSystemMemoryBytes: number;
  software: boolean;
  luid?: string | null;
}

export interface WinHelperDisplayOutput {
  deviceName: string;
  adapterName: string;
  monitorName?: string | null;
  primary: boolean;
  attachedToDesktop: boolean;
  width?: number | null;
  height?: number | null;
  refreshHz?: number | null;
  bitsPerPixel?: number | null;
  positionX?: number | null;
  positionY?: number | null;
}

export interface WinHelperDecoderProbe {
  codec: string;
  status: "supported" | "unsupported" | "unknown";
}

export interface WinHelperDisplayTopology {
  supported: boolean;
  adapters: WinHelperGpuAdapter[];
  displays: WinHelperDisplayOutput[];
  decoders: WinHelperDecoderProbe[];
  reason?: string | null;
}

export interface WinHelperSpawnRequest {
  /** Absolute path to an existing .exe; shell hosts are rejected by the helper. */
  executable: string;
  args?: string[];
  cwd?: string;
}

export interface WinHelperSpawnResult {
  pid: number;
  mode: "job" | "breakaway";
}

export interface WinHelperEvent {
  event: string;
  data?: unknown;
}

export type WinHelperEventListener = (event: WinHelperEvent) => void;

export interface WinHelperClient {
  ping(): Promise<WinHelperPingResult>;
  getCapabilities(): Promise<WinHelperCapabilities>;
  getIdleMs(): Promise<WinHelperIdleInfo>;
  setExecutionState(request: WinHelperExecutionStateRequest): Promise<WinHelperExecutionStateResult>;
  getAudioEndpoints(): Promise<WinHelperAudioEndpoints>;
  selectAudioEndpoint(request: WinHelperAudioSelectRequest): Promise<WinHelperAudioSelectResult>;
  getSmtcState(): Promise<WinHelperSmtcSnapshot>;
  getSteamRunningAppId(): Promise<WinHelperSteamState>;
  getDisplayTopology(): Promise<WinHelperDisplayTopology>;
  spawnInJob(request: WinHelperSpawnRequest): Promise<WinHelperSpawnResult>;
  launchBreakaway(request: WinHelperSpawnRequest): Promise<WinHelperSpawnResult>;
  /** Subscribe to unsolicited helper events (smtc.changed, system.shutdownRequested). Returns an unsubscribe fn. */
  onEvent(listener: WinHelperEventListener): () => void;
  stop(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Process-backed client
// ---------------------------------------------------------------------------

export const WIN_HELPER_MAX_LINE_BYTES = 1024 * 1024;

export interface ProcessWinHelperClientOptions {
  /** Helper binary; default `qp-winhelper.exe` (resolved via PATH / cwd by the OS). */
  command?: string;
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Per-request timeout. Default 5000 ms. */
  requestTimeoutMs?: number;
  /** Max bytes per NDJSON line in either direction. Default 1 MiB. */
  maxLineBytes?: number;
  /** Consecutive failed restarts tolerated before giving up. Default 5. */
  maxRestarts?: number;
  restartBaseDelayMs?: number;
  restartMaxDelayMs?: number;
  /** A restarted helper that stays alive this long resets the restart counter. Default 10000 ms. */
  stableAfterMs?: number;
  /** How long stop() waits for a graceful exit (stdin EOF) before killing. Default 2000 ms. */
  stopGraceMs?: number;
  /** Receives helper stderr lines (diagnostics only; never parsed as protocol). */
  onStderr?: (line: string) => void;
  /** Receives bridge-level problems (bad lines, oversized lines, unexpected exits, restarts). */
  onDiagnostic?: (message: string) => void;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class ProcessWinHelperClient implements WinHelperClient {
  private readonly command: string;
  private readonly args: string[];
  private readonly cwd?: string;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly requestTimeoutMs: number;
  private readonly maxLineBytes: number;
  private readonly maxRestarts: number;
  private readonly restartBaseDelayMs: number;
  private readonly restartMaxDelayMs: number;
  private readonly stableAfterMs: number;
  private readonly stopGraceMs: number;
  private readonly onStderr?: (line: string) => void;
  private readonly onDiagnostic?: (message: string) => void;

  private child: ChildProcess | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Set<WinHelperEventListener>();
  private stopped = false;
  private gaveUp = false;
  private restartAttempts = 0;
  private restartTimer: NodeJS.Timeout | undefined;
  private stableTimer: NodeJS.Timeout | undefined;

  private stdoutChunks: Buffer[] = [];
  private stdoutBytes = 0;
  private discarding = false;
  private stderrBuffer = "";

  constructor(options: ProcessWinHelperClientOptions = {}) {
    this.command = options.command ?? "qp-winhelper.exe";
    this.args = options.args ?? [];
    this.cwd = options.cwd;
    this.env = options.env;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 5000;
    this.maxLineBytes = options.maxLineBytes ?? WIN_HELPER_MAX_LINE_BYTES;
    this.maxRestarts = options.maxRestarts ?? 5;
    this.restartBaseDelayMs = options.restartBaseDelayMs ?? 250;
    this.restartMaxDelayMs = options.restartMaxDelayMs ?? 10_000;
    this.stableAfterMs = options.stableAfterMs ?? 10_000;
    this.stopGraceMs = options.stopGraceMs ?? 2000;
    this.onStderr = options.onStderr;
    this.onDiagnostic = options.onDiagnostic;
  }

  ping(): Promise<WinHelperPingResult> {
    return this.call(WIN_HELPER_METHODS.ping);
  }
  getCapabilities(): Promise<WinHelperCapabilities> {
    return this.call(WIN_HELPER_METHODS.capabilities);
  }
  getIdleMs(): Promise<WinHelperIdleInfo> {
    return this.call(WIN_HELPER_METHODS.getIdle);
  }
  setExecutionState(request: WinHelperExecutionStateRequest): Promise<WinHelperExecutionStateResult> {
    return this.call(WIN_HELPER_METHODS.setExecutionState, {
      keepAwake: request.keepAwake,
      keepDisplayOn: request.keepDisplayOn ?? false,
    });
  }
  getAudioEndpoints(): Promise<WinHelperAudioEndpoints> {
    return this.call(WIN_HELPER_METHODS.getAudioEndpoints);
  }

  selectAudioEndpoint(request: WinHelperAudioSelectRequest): Promise<WinHelperAudioSelectResult> {
    return this.call(WIN_HELPER_METHODS.selectAudioEndpoint, request);
  }
  getSmtcState(): Promise<WinHelperSmtcSnapshot> {
    return this.call(WIN_HELPER_METHODS.getSmtcState);
  }
  getSteamRunningAppId(): Promise<WinHelperSteamState> {
    return this.call(WIN_HELPER_METHODS.getSteamRunningAppId);
  }
  getDisplayTopology(): Promise<WinHelperDisplayTopology> {
    return this.call(WIN_HELPER_METHODS.getDisplayTopology);
  }
  spawnInJob(request: WinHelperSpawnRequest): Promise<WinHelperSpawnResult> {
    return this.call(WIN_HELPER_METHODS.spawnInJob, request);
  }
  launchBreakaway(request: WinHelperSpawnRequest): Promise<WinHelperSpawnResult> {
    return this.call(WIN_HELPER_METHODS.launchBreakaway, request);
  }

  onEvent(listener: WinHelperEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Generic RPC call. Starts the helper lazily on first use. */
  call<T>(method: string, params?: unknown): Promise<T> {
    if (this.stopped) return Promise.reject(new WinHelperError("stopped", "Helper client is stopped."));
    if (this.gaveUp) {
      return Promise.reject(new WinHelperError("unavailable", "Helper exited repeatedly; giving up."));
    }
    if (!this.child) {
      if (this.restartTimer) {
        return Promise.reject(new WinHelperError("unavailable", "Helper is restarting."));
      }
      try {
        this.startChild();
      } catch (err) {
        return Promise.reject(new WinHelperError("spawn_failed", (err as Error).message));
      }
    }
    const child = this.child;
    const stdin = child?.stdin;
    if (!stdin?.writable) {
      return Promise.reject(new WinHelperError("unavailable", "Helper stdin is not writable."));
    }

    const id = this.nextId++;
    const line = JSON.stringify(params === undefined ? { id, method } : { id, method, params });
    if (Buffer.byteLength(line, "utf8") > this.maxLineBytes) {
      return Promise.reject(new WinHelperError("request_too_large", `Request exceeds ${this.maxLineBytes} bytes.`));
    }
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new WinHelperError("timeout", `${method} timed out after ${this.requestTimeoutMs} ms.`));
      }, this.requestTimeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      stdin.write(`${line}\n`, (err) => {
        if (err) this.settle(id, undefined, new WinHelperError("unavailable", `Write failed: ${err.message}`));
      });
    });
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    if (this.stableTimer) clearTimeout(this.stableTimer);
    this.restartTimer = undefined;
    this.stableTimer = undefined;
    this.rejectAll(new WinHelperError("stopped", "Helper client stopped."));
    this.listeners.clear();

    const child = this.child;
    this.child = undefined;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      const kill = setTimeout(() => child.kill(), this.stopGraceMs);
      const done = () => {
        clearTimeout(kill);
        resolve();
      };
      child.once("exit", done);
      child.once("error", done);
      child.stdin?.end(); // EOF makes the helper exit with code 0
    });
  }

  // -- internals ----------------------------------------------------------

  private diag(message: string): void {
    try {
      this.onDiagnostic?.(message);
    } catch {
      /* callback errors are ignored */
    }
  }

  private startChild(): void {
    this.stdoutChunks = [];
    this.stdoutBytes = 0;
    this.discarding = false;
    this.stderrBuffer = "";
    const child = spawn(this.command, this.args, {
      cwd: this.cwd,
      env: this.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;

    child.stdout?.on("data", (chunk: Buffer) => this.onStdout(chunk));
    child.stderr?.on("data", (chunk: Buffer) => this.onStderrData(chunk));
    child.stdin?.on("error", () => {
      /* surfaced through write callbacks / exit handling */
    });
    child.on("error", (err) => {
      // ENOENT and friends: no 'exit' event follows a failed spawn.
      if (child.pid === undefined) this.handleExit(child, `spawn failed: ${err.message}`);
    });
    child.on("exit", (code, signal) => this.handleExit(child, `exited (code=${code}, signal=${signal})`));

    this.stableTimer = setTimeout(() => {
      this.restartAttempts = 0;
    }, this.stableAfterMs);
    this.stableTimer.unref?.();
  }

  private handleExit(child: ChildProcess, reason: string): void {
    if (this.child !== child) return; // already handled or stopped
    this.child = undefined;
    if (this.stableTimer) clearTimeout(this.stableTimer);
    this.stableTimer = undefined;
    this.flushStderr();
    if (this.stopped) return;
    this.diag(`helper ${reason}`);
    this.rejectAll(new WinHelperError("unavailable", `Helper ${reason}.`));

    if (this.restartAttempts >= this.maxRestarts) {
      this.gaveUp = true;
      this.diag(`helper restart limit (${this.maxRestarts}) reached`);
      return;
    }
    const delay = Math.min(this.restartBaseDelayMs * 2 ** this.restartAttempts, this.restartMaxDelayMs);
    this.restartAttempts++;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      if (this.stopped) return;
      try {
        this.startChild();
        this.diag(`helper restarted (attempt ${this.restartAttempts})`);
      } catch (err) {
        this.diag(`helper restart failed: ${(err as Error).message}`);
      }
    }, delay);
    this.restartTimer.unref?.();
  }

  private onStdout(chunk: Buffer): void {
    let start = 0;
    for (;;) {
      const nl = chunk.indexOf(0x0a, start);
      if (nl === -1) {
        this.appendPartial(chunk.subarray(start));
        return;
      }
      this.appendPartial(chunk.subarray(start, nl));
      const wasDiscarding = this.discarding;
      const lineBuf = Buffer.concat(this.stdoutChunks);
      this.stdoutChunks = [];
      this.stdoutBytes = 0;
      this.discarding = false;
      if (!wasDiscarding) this.handleLine(lineBuf.toString("utf8"));
      start = nl + 1;
    }
  }

  private appendPartial(part: Buffer): void {
    if (part.length === 0 || this.discarding) return;
    this.stdoutBytes += part.length;
    if (this.stdoutBytes > this.maxLineBytes) {
      this.diag(`helper stdout line exceeds ${this.maxLineBytes} bytes; discarding`);
      this.stdoutChunks = [];
      this.stdoutBytes = 0;
      this.discarding = true;
      return;
    }
    this.stdoutChunks.push(part);
  }

  private handleLine(raw: string): void {
    const line = raw.trim();
    if (line === "") return;
    let msg: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
      msg = parsed as Record<string, unknown>;
    } catch {
      this.diag("helper stdout line is not valid JSON; ignored");
      return;
    }

    if (typeof msg["event"] === "string") {
      const event: WinHelperEvent = { event: msg["event"], data: msg["data"] };
      for (const listener of [...this.listeners]) {
        try {
          listener(event);
        } catch {
          /* listener errors must not break the protocol loop */
        }
      }
      return;
    }

    const error = msg["error"] as { code?: string; message?: string } | null | undefined;
    const id = msg["id"];
    if (typeof id !== "number") {
      // Id-less error (parse error / oversized line) cannot be correlated.
      this.diag(`helper uncorrelated error: ${error?.code ?? "unknown"}`);
      return;
    }
    if (error) {
      this.settle(id, undefined, new WinHelperError(error.code ?? "internal_error", error.message ?? "Helper error."));
    } else {
      this.settle(id, msg["result"]);
    }
  }

  private settle(id: number, result: unknown, error?: Error): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    if (error) p.reject(error);
    else p.resolve(result);
  }

  private rejectAll(error: Error): void {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      this.pending.delete(id);
      p.reject(error);
    }
  }

  private onStderrData(chunk: Buffer): void {
    this.stderrBuffer += chunk.toString("utf8");
    let nl = this.stderrBuffer.indexOf("\n");
    while (nl !== -1) {
      this.emitStderr(this.stderrBuffer.slice(0, nl));
      this.stderrBuffer = this.stderrBuffer.slice(nl + 1);
      nl = this.stderrBuffer.indexOf("\n");
    }
    if (this.stderrBuffer.length > this.maxLineBytes) {
      this.emitStderr(this.stderrBuffer);
      this.stderrBuffer = "";
    }
  }

  private flushStderr(): void {
    if (this.stderrBuffer !== "") this.emitStderr(this.stderrBuffer);
    this.stderrBuffer = "";
  }

  private emitStderr(line: string): void {
    const trimmed = line.replace(/\r$/, "");
    if (trimmed === "") return;
    try {
      this.onStderr?.(trimmed);
    } catch {
      /* callback errors are ignored */
    }
  }
}

// ---------------------------------------------------------------------------
// Simulated helper (Linux, tests, --simulate)
// ---------------------------------------------------------------------------

export interface SimulatedWinHelperOptions {
  idleMs?: number;
  steamRunningAppId?: number;
  smtc?: WinHelperSmtcSnapshot;
  audioEndpoints?: WinHelperAudioEndpoint[];
  displays?: WinHelperDisplayOutput[];
  firstPid?: number;
}

export interface SimulatedSpawnRecord extends WinHelperSpawnRequest {
  pid: number;
  mode: "job" | "breakaway";
}

const SHELL_HOSTS = new Set(["cmd.exe", "powershell.exe", "pwsh.exe", "wscript.exe", "cscript.exe", "mshta.exe"]);

export class SimulatedWinHelper implements WinHelperClient {
  readonly spawned: SimulatedSpawnRecord[] = [];
  private idleMs: number;
  private steamAppId: number;
  private smtc: WinHelperSmtcSnapshot;
  private readonly audio: WinHelperAudioEndpoint[];
  private readonly displays: WinHelperDisplayOutput[];
  private nextPid: number;
  private stopped = false;
  private readonly listeners = new Set<WinHelperEventListener>();

  constructor(options: SimulatedWinHelperOptions = {}) {
    this.idleMs = options.idleMs ?? 0;
    this.steamAppId = options.steamRunningAppId ?? 0;
    this.smtc = options.smtc ?? { supported: true, current: null, sessions: [] };
    this.audio = options.audioEndpoints ?? [
      { id: "sim-render-0", name: "Simulated Speakers", flow: "render", isDefault: true, volume: 0.5, muted: false },
    ];
    this.displays = options.displays ?? [
      {
        deviceName: "\\\\.\\DISPLAY1",
        adapterName: "Simulated GPU",
        monitorName: "Simulated Display",
        primary: true,
        attachedToDesktop: true,
        width: 1920,
        height: 1080,
        refreshHz: 60,
        bitsPerPixel: 32,
        positionX: 0,
        positionY: 0,
      },
    ];
    this.nextPid = options.firstPid ?? 1000;
  }

  // Test / simulation controls
  setIdleMs(ms: number): void {
    this.idleMs = ms;
  }
  setSteamRunningAppId(appId: number): void {
    this.steamAppId = appId;
  }
  setSmtcState(snapshot: WinHelperSmtcSnapshot): void {
    this.smtc = snapshot;
    this.emit({ event: WIN_HELPER_EVENTS.smtcChanged, data: snapshot });
  }
  emit(event: WinHelperEvent): void {
    for (const l of [...this.listeners]) l(event);
  }

  private guard(): void {
    if (this.stopped) throw new WinHelperError("stopped", "Helper client stopped.");
  }

  async ping(): Promise<WinHelperPingResult> {
    this.guard();
    return { pong: true, version: "0.0.0-simulated", pid: 0, platform: "simulated", protocolVersion: 1 };
  }

  async getCapabilities(): Promise<WinHelperCapabilities> {
    this.guard();
    return {
      platform: "simulated",
      version: "0.0.0-simulated",
      idle: true,
      executionState: true,
      audioEndpoints: true,
      audioVolume: true,
      smtc: true,
      steam: true,
      displayTopology: true,
      jobObjects: true,
      shutdownEvent: false,
      methods: Object.values(WIN_HELPER_METHODS),
    };
  }

  async getIdleMs(): Promise<WinHelperIdleInfo> {
    this.guard();
    return { supported: true, idleMs: this.idleMs };
  }

  async setExecutionState(request: WinHelperExecutionStateRequest): Promise<WinHelperExecutionStateResult> {
    this.guard();
    return {
      supported: true,
      keepAwake: request.keepAwake,
      keepDisplayOn: request.keepAwake && (request.keepDisplayOn ?? false),
    };
  }

  async getAudioEndpoints(): Promise<WinHelperAudioEndpoints> {
    this.guard();
    return {
      supported: true,
      source: "simulated",
      volumeSupported: true,
      endpoints: this.audio.map((e) => ({ ...e })),
    };
  }

  async selectAudioEndpoint({ id, volume }: WinHelperAudioSelectRequest): Promise<WinHelperAudioSelectResult> {
    this.guard();
    const target = this.audio.find((e) => e.id === id);
    if (!target) throw new WinHelperError("invalid_params", "Unknown audio endpoint.");
    for (const e of this.audio) e.isDefault = e === target;
    if (volume !== undefined) Object.assign(target, { volume, muted: false });
    return { supported: true, id };
  }

  async getSmtcState(): Promise<WinHelperSmtcSnapshot> {
    this.guard();
    return structuredClone(this.smtc);
  }

  async getSteamRunningAppId(): Promise<WinHelperSteamState> {
    this.guard();
    return { supported: true, steamInstalled: true, runningAppId: this.steamAppId };
  }

  async getDisplayTopology(): Promise<WinHelperDisplayTopology> {
    this.guard();
    return {
      supported: true,
      adapters: [
        {
          name: "Simulated GPU",
          vendorId: 0,
          deviceId: 0,
          dedicatedVideoMemoryBytes: 0,
          sharedSystemMemoryBytes: 0,
          software: true,
          luid: null,
        },
      ],
      displays: this.displays.map((d) => ({ ...d })),
      decoders: [{ codec: "h264", status: "unknown" }],
    };
  }

  spawnInJob(request: WinHelperSpawnRequest): Promise<WinHelperSpawnResult> {
    return this.spawnSim(request, "job");
  }

  launchBreakaway(request: WinHelperSpawnRequest): Promise<WinHelperSpawnResult> {
    return this.spawnSim(request, "breakaway");
  }

  private async spawnSim(request: WinHelperSpawnRequest, mode: "job" | "breakaway"): Promise<WinHelperSpawnResult> {
    this.guard();
    const exe = request.executable;
    if (typeof exe !== "string" || exe === "") {
      throw new WinHelperError("invalid_params", "executable is required.");
    }
    const isAbsolute = /^[A-Za-z]:[\\/]/.test(exe) || exe.startsWith("\\\\");
    if (!isAbsolute || !exe.toLowerCase().endsWith(".exe")) {
      throw new WinHelperError("invalid_params", "executable must be an absolute path to an .exe.");
    }
    const base = exe.split(/[\\/]/).pop()!.toLowerCase();
    if (SHELL_HOSTS.has(base)) throw new WinHelperError("forbidden", `Shell host '${base}' is not allowed.`);
    const pid = this.nextPid++;
    this.spawned.push({ ...request, pid, mode });
    return { pid, mode };
  }

  onEvent(listener: WinHelperEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.listeners.clear();
  }
}
