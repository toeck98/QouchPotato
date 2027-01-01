import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import type { RemoteKey, VolumeKey } from "@qouchpotato/protocol";
import type { QouchPotatoConfig } from "../config/index.js";
import {
  ACTION_SWITCH_TO_LAUNCHER,
  isGlobalAction,
  isVirtualKeyName,
  resolveVirtualKey,
  type GlobalAction,
  type InputInjector,
} from "../platform/win32-input.js";
import type { StateStore } from "../state/state-store.js";
import type { ProcessExit } from "./app-manager.js";
import type { MediaKey } from "./audio-arbiter.js";

/**
 * LG SIMPLINK / HDMI-CEC integration via the `cec-client` (libcec) subprocess.
 *
 * - `CecProcessRunner`      – injectable subprocess interface (stdin/stdout/stderr)
 * - `parseCecLine()`        – pure parser for cec-client output lines
 * - `CecSimplinkService`    – key mapping, TV power tracking, control commands, reconnect
 */

// ---------------------------------------------------------------------------
// Subprocess abstraction
// ---------------------------------------------------------------------------

export interface CecProcess {
  /** Writes one command line to stdin (a trailing newline is added). */
  write(line: string): void;
  kill(): void;
  /** Complete stdout lines. Returns unsubscribe. */
  onStdout(listener: (line: string) => void): () => void;
  /** Complete stderr lines. Returns unsubscribe. */
  onStderr(listener: (line: string) => void): () => void;
  /** Exit listener (also called for spawn errors). Returns unsubscribe. */
  onExit(listener: (exit: ProcessExit) => void): () => void;
}

export interface CecProcessRunner {
  spawn(command: string, args: readonly string[]): CecProcess;
}

/** Default runner based on `child_process.spawn` with piped stdio. */
export class ChildProcessCecRunner implements CecProcessRunner {
  spawn(command: string, args: readonly string[]): CecProcess {
    const child = spawn(command, [...args], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
    });
    const stdout = new Set<(line: string) => void>();
    const stderr = new Set<(line: string) => void>();
    const exits = new Set<(exit: ProcessExit) => void>();
    let exited: ProcessExit | null = null;

    const lineReader = (listeners: Set<(line: string) => void>) => {
      let pending = "";
      return (chunk: string): void => {
        pending += chunk;
        const parts = pending.split(/\r?\n/);
        pending = parts.pop() ?? "";
        for (const line of parts) for (const l of [...listeners]) l(line);
      };
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", lineReader(stdout));
    child.stderr.on("data", lineReader(stderr));
    child.stdin.on("error", () => {
      /* EPIPE after exit – the exit event reports the failure */
    });

    const finish = (exit: ProcessExit): void => {
      if (exited) return;
      exited = exit;
      for (const l of [...exits]) l(exit);
    };
    child.once("error", (error) => finish({ code: null, signal: null, error }));
    child.once("exit", (code, signal) => finish({ code, signal }));

    const subscribe = <T>(set: Set<T>, listener: T): (() => void) => {
      set.add(listener);
      return () => {
        set.delete(listener);
      };
    };
    return {
      write: (line) => {
        if (!child.stdin.destroyed) child.stdin.write(`${line}\n`);
      },
      kill: () => {
        child.kill();
      },
      onStdout: (l) => subscribe(stdout, l),
      onStderr: (l) => subscribe(stderr, l),
      onExit(listener) {
        if (exited) {
          queueMicrotask(() => listener(exited!));
          return () => {};
        }
        return subscribe(exits, listener);
      },
    };
  }
}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

/** libcec log mask: error | warning | notice | traffic (key presses are notice/traffic level). */
const CEC_LOG_LEVEL = "15";
/** CEC logical address of the TV. */
export const CEC_TV_ADDRESS = 0;

export function buildCecClientArgs(cec: QouchPotatoConfig["cec"]): string[] {
  // osd_name is the announced name; the legacy device_name is only a fallback for older override files.
  const osd = cec.osd_name.trim() || cec.device_name?.trim() || "QouchPotato";
  const args = [
    "-t",
    "p", // we are a playback device
    "-p",
    String(cec.hdmi_port),
    "-b",
    String(cec.base_device),
    "-o",
    osd,
    "-d",
    CEC_LOG_LEVEL,
  ];
  if (cec.com_port !== "") args.push(cec.com_port);
  return args;
}

// ---------------------------------------------------------------------------
// Output parsing
// ---------------------------------------------------------------------------

export type CecTvPower = "on" | "standby";

export type CecLineEvent =
  | { type: "key"; pressed: boolean; token: string; name: string; code: number | null }
  /**
   * `transition`: a real power change was observed (`changed from 'standby' to 'on'`, STANDBY broadcast). `false`
   * for a plain status snapshot (`power status: on`, REPORT_POWER_STATUS – e.g. the answer to our initial `pow 0`).
   */
  | { type: "power"; state: CecTvPower; transition: boolean }
  | { type: "ready" }
  | { type: "failure"; message: string };

/** CEC user-control code → token (the part after `CEC_USER_CONTROL_`). */
export const CEC_KEY_CODE_TOKENS: Readonly<Record<number, string>> = {
  0: "SELECT",
  1: "UP",
  2: "DOWN",
  3: "LEFT",
  4: "RIGHT",
  9: "ROOT_MENU",
  13: "EXIT",
  48: "CHANNEL_UP",
  49: "CHANNEL_DOWN",
  65: "VOLUME_UP",
  66: "VOLUME_DOWN",
  67: "MUTE",
  68: "PLAY",
  69: "STOP",
  70: "PAUSE",
  75: "FORWARD",
  76: "BACKWARD",
  113: "F1_BLUE",
  114: "F2_RED",
  115: "F3_GREEN",
  116: "F4_YELLOW",
  145: "AN_RETURN", // LG SIMPLINK "BACK"
};

/** CEC token → key name of the public API (`EVENT remote_key`). Other tokens are not forwarded. */
export const CEC_REMOTE_KEYS: Readonly<Record<string, RemoteKey>> = {
  UP: "UP",
  DOWN: "DOWN",
  LEFT: "LEFT",
  RIGHT: "RIGHT",
  SELECT: "ENTER",
  AN_RETURN: "BACK",
  EXIT: "BACK",
  ROOT_MENU: "HOME",
  PLAY: "PLAY_PAUSE",
  PAUSE: "PLAY_PAUSE",
  STOP: "STOP",
  FORWARD: "NEXT",
  BACKWARD: "PREV",
  VOLUME_UP: "VOL_UP",
  VOLUME_DOWN: "VOL_DOWN",
  MUTE: "MUTE",
  F1_BLUE: "BLUE",
  F2_RED: "RED",
  F3_GREEN: "GREEN",
  F4_YELLOW: "YELLOW",
};

/** Unlike the keys of a keyboard, a remote tells play from pause. */
const CEC_MEDIA_KEYS: Readonly<Record<string, Exclude<MediaKey, "toggle">>> = {
  PLAY: "play",
  PAUSE: "pause",
  STOP: "stop",
  FORWARD: "next",
  BACKWARD: "previous",
  CHANNEL_UP: "channel_up",
  CHANNEL_DOWN: "channel_down",
};

/** cec-client console commands for the volume of the TV / AV receiver. */
const CEC_VOLUME_COMMANDS: Readonly<Record<VolumeKey, string>> = {
  VOL_UP: "volup",
  VOL_DOWN: "voldown",
  MUTE: "mute",
};

const NAME_ALIASES: Readonly<Record<string, string>> = {
  RETURN: "AN_RETURN",
  BACK: "AN_RETURN",
  AN_RETURN: "AN_RETURN",
};

export const CEC_KEY_PREFIX = "CEC_USER_CONTROL_";

/** `"F1 (blue)"` → `"F1_BLUE"`, `"root menu"` → `"ROOT_MENU"`, `"Return"` → `"AN_RETURN"`. */
export function normalizeCecKeyName(name: string): string {
  const token = name
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return NAME_ALIASES[token] ?? token;
}

function resolveKeyToken(name: string, code: number | null): string | null {
  const byName = normalizeCecKeyName(name);
  if (byName !== "" && byName !== "UNKNOWN") return byName;
  if (code !== null) return CEC_KEY_CODE_TOKENS[code] ?? null;
  return null;
}

const KEY_RE = /key (pressed|released|auto-released):([^\r\n]*)/i;
// "select (0)", "F1 (blue) (71)", "volume up (41) current(0)"
const KEY_BODY_RE = /^(.*?)\s*\(([0-9a-f]{1,2})\)(?:[\s,]*current\s*\(\d+\))?$/i;
const POWER_CHANGED_RE = /power status changed from '([^']*)' to '([^']*)'/i;
const POWER_STATUS_RE = /\bpower status:\s*(on|standby|in transition[a-z ]*)\s*$/i;
const TRAFFIC_RE = />>\s*([0-9a-f]{2}):([0-9a-f]{2})((?::[0-9a-f]{2})*)/i;
const READY_RE = /waiting for input/i;
const FAILURE_RE =
  /unable to open the device|could not open|failed to open|can'?t open|no (?:cec )?adapters? found|could not start cec|unable to initiali[sz]e/i;

function powerFromText(text: string): CecTvPower | null {
  const t = text.trim().toLowerCase();
  if (t === "on" || /transition from standby to on/.test(t)) return "on";
  if (t === "standby" || /transition from on to standby/.test(t)) return "standby";
  return null;
}

/**
 * Parses one cec-client output line. Returns `null` for irrelevant lines (including `<<` traffic
 * we sent ourselves).
 */
export function parseCecLine(line: string, tvAddress: number = CEC_TV_ADDRESS): CecLineEvent | null {
  const key = KEY_RE.exec(line);
  if (key) {
    const pressed = key[1]!.toLowerCase() === "pressed";
    const body = key[2]!.trim();
    const m = KEY_BODY_RE.exec(body);
    const name = m ? m[1]! : body;
    const code = m ? Number.parseInt(m[2]!, 16) : null;
    const token = resolveKeyToken(name, code);
    return token === null ? null : { type: "key", pressed, token, name, code };
  }

  const changed = POWER_CHANGED_RE.exec(line);
  if (changed) {
    const from = powerFromText(changed[1]!);
    const to = powerFromText(changed[2]!);
    return to === null ? null : { type: "power", state: to, transition: from !== null && from !== to };
  }

  const status = POWER_STATUS_RE.exec(line);
  if (status) {
    const state = powerFromText(status[1]!);
    return state === null ? null : { type: "power", state, transition: false };
  }

  const traffic = TRAFFIC_RE.exec(line);
  if (traffic) {
    const source = Number.parseInt(traffic[1]!, 16) >> 4;
    const opcode = Number.parseInt(traffic[2]!, 16);
    const params = traffic[3]!.split(":").filter(Boolean);
    if (source === tvAddress) {
      if (opcode === 0x36) return { type: "power", state: "standby", transition: true }; // STANDBY broadcast
      if (opcode === 0x90 && params.length > 0) {
        // REPORT_POWER_STATUS (a status snapshot, not a transition): 00 on, 01 standby, 02 to standby, 03 to on
        const p = Number.parseInt(params[0]!, 16);
        if (p === 0 || p === 3) return { type: "power", state: "on", transition: false };
        if (p === 1 || p === 2) return { type: "power", state: "standby", transition: false };
      }
    }
    return null;
  }

  if (FAILURE_RE.test(line)) return { type: "failure", message: line.trim() };
  if (READY_RE.test(line)) return { type: "ready" };
  return null;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export type CecStatus = "disabled" | "stopped" | "starting" | "running" | "reconnecting" | "error";

export interface CecKeyEvent {
  /** Full config token, e.g. `CEC_USER_CONTROL_AN_RETURN`. */
  token: string;
  /** Injected virtual-key code. */
  vk: number;
}

export interface CecSimplinkEvents {
  /** Global intercept key (colour buttons, root menu, …). */
  /** `held`: a BACK that was held down, i.e. the viewer wants to leave the app. */
  action: [action: GlobalAction, token: string, held?: boolean];
  /** Navigation/media key that was injected via the InputInjector. */
  key: [event: CecKeyEvent];
  /** Key without (valid) mapping. */
  unmapped_key: [token: string];
  /** Every known key of the TV remote, in addition to the events above (for `EVENT remote_key`). */
  remote_key: [key: RemoteKey];
  /** TV went to standby (hook for Hyperion auto-sync). */
  tv_standby: [];
  /** TV woke up (hook for Hyperion auto-sync). */
  tv_wake: [];
  /** cec-client is connected to the adapter and accepts commands. */
  ready: [];
  status: [status: CecStatus];
  cec_error: [error: Error];
}

export interface CecSimplinkDeps {
  state: StateStore;
  injector: InputInjector;
  /** `true`: the key was handled and is not pressed on this computer. */
  onMediaKey?: (key: MediaKey) => boolean;
  /** The app on the screen takes its keys from the daemon. `true`: as above. */
  onAppKey?: (key: RemoteKey) => boolean;
  runner?: CecProcessRunner;
  /** Base reconnect delay (doubles per attempt: 1 s → 2 s → … → 60 s). Default 1000 ms. */
  reconnectDelayMs?: number;
  /** Upper bound of the exponential backoff phase. Default 60 s. */
  maxReconnectDelayMs?: number;
  /**
   * Number of backoff attempts (1 s, 2 s, 4 s, 8 s, 16 s, 32 s, 60 s = 7) before switching to the long-term
   * interval. The service never gives up: it keeps retrying until connected or `stop()`. Default 7.
   */
  maxReconnectAttempts?: number;
  /** Retry interval after the backoff phase. Default 300 000 ms (5 min). */
  longReconnectIntervalMs?: number;
  /** How long BACK has to be held to bring the launcher forward. Default {@link BACK_HOLD_MS}. */
  backHoldMs?: number;
  /** Time to wait for a graceful `q` before the process is killed. Default 2000 ms. */
  stopTimeoutMs?: number;
}

/** Holding BACK this long leaves the app on screen (a browser kiosk offers no way out of its own). */
export const BACK_HOLD_MS = 800;

const MAX_RECONNECT_DELAY_MS = 60_000;
const LONG_RECONNECT_INTERVAL_MS = 300_000;

export class CecSimplinkService extends EventEmitter<CecSimplinkEvents> {
  private readonly cec: QouchPotatoConfig["cec"];
  private readonly keymaps: QouchPotatoConfig["keymaps"];
  private readonly state: StateStore;
  private readonly injector: InputInjector;
  private readonly onMediaKey: CecSimplinkDeps["onMediaKey"];
  private readonly onAppKey: CecSimplinkDeps["onAppKey"];
  private readonly runner: CecProcessRunner;
  private readonly reconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly maxReconnectAttempts: number;
  private readonly longReconnectIntervalMs: number;
  private readonly stopTimeoutMs: number;
  private readonly backHoldMs: number;

  private proc: CecProcess | null = null;
  private unsubs: (() => void)[] = [];
  private _status: CecStatus;
  private ready = false;
  private stopping = false;
  private tvPower: CecTvPower | null = null;
  private attempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /** Set from a BACK press until a key is released or another one is pressed. */
  private backHold: ReturnType<typeof setTimeout> | null = null;
  /** Without releases every BACK would look held, so holding only counts once one has been seen. */
  private reportsReleases = false;

  constructor(config: Pick<QouchPotatoConfig, "cec" | "keymaps">, deps: CecSimplinkDeps) {
    super();
    this.cec = config.cec;
    this.keymaps = config.keymaps;
    this.state = deps.state;
    this.injector = deps.injector;
    this.onMediaKey = deps.onMediaKey;
    this.onAppKey = deps.onAppKey;
    this.runner = deps.runner ?? new ChildProcessCecRunner();
    this.reconnectDelayMs = deps.reconnectDelayMs ?? 1000;
    this.maxReconnectDelayMs = deps.maxReconnectDelayMs ?? MAX_RECONNECT_DELAY_MS;
    this.maxReconnectAttempts = deps.maxReconnectAttempts ?? 7;
    this.longReconnectIntervalMs = deps.longReconnectIntervalMs ?? LONG_RECONNECT_INTERVAL_MS;
    this.stopTimeoutMs = deps.stopTimeoutMs ?? 2000;
    this.backHoldMs = deps.backHoldMs ?? BACK_HOLD_MS;
    this._status = config.cec.enabled ? "stopped" : "disabled";
  }

  get status(): CecStatus {
    return this._status;
  }

  /** Last known TV power state (`null` = unknown). */
  get tvPowerState(): CecTvPower | null {
    return this.tvPower;
  }

  /** Starts cec-client. With `cec.enabled === false` this is a no-op (status `disabled`). */
  start(): void {
    if (!this.cec.enabled) {
      this.setStatus("disabled");
      return;
    }
    if (this.proc || this.reconnectTimer) return;
    this.stopping = false;
    this.attempts = 0;
    this.launch();
  }

  async stop(): Promise<void> {
    if (!this.cec.enabled) return;
    this.cancelReconnect();
    const proc = this.proc;
    if (!proc) {
      this.setStatus("stopped");
      return;
    }
    this.stopping = true;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        proc.kill();
        resolve();
      }, this.stopTimeoutMs);
      const off = proc.onExit(() => {
        clearTimeout(timer);
        off();
        resolve();
      });
      if (this.cec.standby_tv_on_stop && this.ready) proc.write(`standby ${CEC_TV_ADDRESS}`);
      proc.write("q");
    });
    this.detach();
    this.markDisconnected();
    this.setStatus("stopped");
  }

  async dispose(): Promise<void> {
    await this.stop();
    this.removeAllListeners();
  }

  /** `on 0` – returns false if cec-client is not running. */
  powerOnTv(): boolean {
    return this.command(`on ${CEC_TV_ADDRESS}`);
  }

  /** `standby 0` */
  standbyTv(): boolean {
    return this.command(`standby ${CEC_TV_ADDRESS}`);
  }

  /** `volup` / `voldown` / `mute` (toggle) – handled by the AV receiver or the TV. */
  sendVolumeKey(key: VolumeKey): boolean {
    return this.command(CEC_VOLUME_COMMANDS[key]);
  }

  /** `as` – claims the active source (switches the TV to our HDMI input). */
  setActiveSource(): boolean {
    return this.command("as");
  }

  /** Feeds one cec-client output line (also usable to replay logs). */
  handleLine(line: string): void {
    const event = parseCecLine(line);
    if (!event) return;
    switch (event.type) {
      case "key":
        if (event.pressed) this.handleKey(event.token);
        else this.handleRelease(event.token); // never a key event of its own → no duplicates
        break;
      case "power":
        this.setTvPower(event.state, event.transition);
        break;
      case "ready":
        this.handleReady();
        break;
      case "failure":
        this.emit("cec_error", new Error(`cec-client: ${event.message}`));
        this.markDisconnected();
        break;
    }
  }

  // -- internals ------------------------------------------------------------

  private command(line: string): boolean {
    if (!this.proc || !this.ready) return false;
    this.proc.write(line);
    return true;
  }

  private launch(): void {
    this.setStatus("starting");
    this.ready = false;
    let proc: CecProcess;
    try {
      proc = this.runner.spawn(this.cec.client_executable, buildCecClientArgs(this.cec));
    } catch (err) {
      this.emit("cec_error", err as Error);
      this.scheduleReconnect();
      return;
    }
    this.proc = proc;
    this.unsubs = [
      proc.onStdout((l) => this.handleLine(l)),
      proc.onStderr((l) => this.handleLine(l)),
      proc.onExit((exit) => this.handleExit(proc, exit)),
    ];
  }

  private handleExit(proc: CecProcess, exit: ProcessExit): void {
    if (this.proc !== proc) return;
    this.detach();
    this.markDisconnected();
    if (this.stopping) {
      this.setStatus("stopped");
      return;
    }
    const reason = exit.error?.message ?? `exit code ${exit.code ?? "null"}${exit.signal ? ` (${exit.signal})` : ""}`;
    this.emit("cec_error", exit.error ?? new Error(`cec-client exited unexpectedly: ${reason}`));
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.stopping || this.reconnectTimer) return;
    // Exponential backoff first, then a permanent slow retry – never give up while the service runs.
    const delay =
      this.attempts >= this.maxReconnectAttempts
        ? this.longReconnectIntervalMs
        : Math.min(this.reconnectDelayMs * 2 ** this.attempts, this.maxReconnectDelayMs);
    this.attempts++;
    this.setStatus("reconnecting");
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.launch();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private cancelReconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private handleRelease(token: string): void {
    if (Object.hasOwn(CEC_REMOTE_KEYS, token)) this.reportsReleases = true;
    this.endBackHold();
  }

  private startBackHold(token: string): void {
    if (!this.reportsReleases) return;
    this.backHold = setTimeout(() => this.emit("action", ACTION_SWITCH_TO_LAUNCHER, token, true), this.backHoldMs);
    this.backHold.unref?.();
  }

  private endBackHold(): void {
    if (this.backHold) clearTimeout(this.backHold);
    this.backHold = null;
  }

  private detach(): void {
    this.endBackHold();
    this.reportsReleases = false;
    for (const off of this.unsubs) off();
    this.unsubs = [];
    this.proc = null;
    this.ready = false;
  }

  private markDisconnected(): void {
    this.tvPower = null;
    this.state.setTvCecConnected(false);
  }

  private handleReady(): void {
    if (this.ready || !this.proc) return;
    this.ready = true;
    this.attempts = 0;
    this.setStatus("running");
    this.emit("ready");
    this.proc.write(`pow ${CEC_TV_ADDRESS}`); // query initial TV power state
    if (this.cec.power_on_tv_on_start) {
      this.proc.write(`on ${CEC_TV_ADDRESS}`);
      this.proc.write("as");
    }
  }

  /**
   * `transition = false` is a mere status snapshot: the first `pow 0` answer after a daemon start / cec-client
   * reconnect says "on" without the TV having just woken up – it syncs `tv_cec_connected` but must not fire
   * `tv_wake` (which would switch the LEDs on although the user never turned the TV on). A snapshot after a known
   * `standby` still counts as a wake (we missed the transition), and a real transition always fires.
   */
  private setTvPower(power: CecTvPower, transition: boolean): void {
    if (this.tvPower === power) return; // dedupe (log line + raw opcode)
    const prev = this.tvPower;
    this.tvPower = power;
    this.state.setTvCecConnected(power === "on");
    if (power === "on") {
      if (prev === "standby" || transition) this.emit("tv_wake");
    } else if (prev === "on" || transition) {
      this.emit("tv_standby");
    }
  }

  private handleKey(token: string): void {
    const full = `${CEC_KEY_PREFIX}${token}`;
    const remote = Object.hasOwn(CEC_REMOTE_KEYS, token) ? CEC_REMOTE_KEYS[token] : undefined;
    const back = remote === "BACK";
    if (back && this.backHold) return; // auto-repeat of a held BACK
    this.endBackHold();
    if (remote) this.emit("remote_key", remote);
    const action = this.keymaps.global_intercept_keys[full];
    if (action !== undefined && isGlobalAction(action)) {
      this.emit("action", action, full);
      return;
    }
    const media = Object.hasOwn(CEC_MEDIA_KEYS, token) ? CEC_MEDIA_KEYS[token] : undefined;
    if (media && this.onMediaKey?.(media)) return;
    if (remote && this.onAppKey?.(remote)) {
      // Its auto-repeat must not go on to whatever is on the screen next.
      if (back) this.startBackHold(full);
      return;
    }
    const vkName = this.keymaps.navigation_and_media_keys[full];
    if (vkName !== undefined && isVirtualKeyName(vkName)) {
      try {
        this.injector.sendVirtualKey(vkName);
        // The app gets the press at once; holding it additionally leaves the app.
        if (back) this.startBackHold(full);
      } catch (err) {
        this.emit("cec_error", err as Error);
        return;
      }
      this.emit("key", { token: full, vk: resolveVirtualKey(vkName) });
      return;
    }
    this.emit("unmapped_key", full);
  }

  private setStatus(status: CecStatus): void {
    if (this._status === status) return;
    this._status = status;
    this.emit("status", status);
  }
}
