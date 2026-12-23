import * as nodeFs from "node:fs";
import path from "node:path";
import { pino, type Logger as PinoLogger, type LevelWithSilent } from "pino";

/**
 * Structured logging (pino, NDJSON). Every line passes two redaction layers before it reaches any sink:
 *
 * 1. pino `redact`: values of sensitive keys (`authorization`, `cookie`, `*.token`, `*.api_key`, `*.password`, …)
 *    up to four levels deep are replaced by `[REDACTED]`.
 * 2. text scrubbing of the serialized line: registered secret values (master token, API keys, …), `Bearer …`
 *    credentials and `?token=` / `?api_key=` query parameters are replaced as well – this also covers free
 *    text messages and error stacks.
 *
 * Sinks: daily file `<logDir>/daemon-YYYY-MM-DD.log` (optional, `0600`), a human-readable console stream and an
 * in-memory ring buffer of the most recent warnings/errors for `GET /api/v1/diagnostics`.
 */

export const LOG_LEVEL_ENV = "QOUCHPOTATO_LOG_LEVEL";
/** `0`/`false`/`off` disables, `1`/`true`/`on` enables file logging (CLI/option still win). */
export const LOG_FILE_ENV = "QOUCHPOTATO_LOG_FILE";
export const LOG_LEVELS = ["trace", "debug", "info", "warn", "error", "fatal", "silent"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];
export const REDACT_CENSOR = "[REDACTED]";
export const DEFAULT_RING_BUFFER_SIZE = 50;
export const LOG_FILE_MODE = 0o600;

/** Keys whose values are always redacted (matched at any of the first four nesting levels). */
export const SENSITIVE_LOG_KEYS = [
  "authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-api-token",
  "token",
  "auth_token",
  "access_token",
  "accessToken",
  "refresh_token",
  "refreshToken",
  "read_access_token",
  "master_token",
  "api_key",
  "apiKey",
  "web_api_key",
  "password",
  "passwd",
  "secret",
  "client_secret",
  "clientSecret",
  "signing_key",
  "url_signing_key",
  "private_key",
] as const;

/** pino redact paths for `keys` at nesting depth 0…`depth` (`token`, `*.token`, `*.*.token`, …). */
export function buildRedactPaths(keys: readonly string[] = SENSITIVE_LOG_KEYS, depth = 3): string[] {
  const out: string[] = [];
  for (const key of keys) {
    const plain = /^[A-Za-z_$][\w$]*$/.test(key);
    for (let d = 0; d <= depth; d++) {
      const prefix = "*.".repeat(d);
      if (plain) out.push(`${prefix}${key}`);
      else out.push(d === 0 ? `["${key}"]` : `${prefix.slice(0, -1)}["${key}"]`);
    }
  }
  return out;
}

/** `daemon-YYYY-MM-DD.log` (local date). */
export function dailyLogFileName(date: Date, prefix = "daemon"): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${prefix}-${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}.log`;
}

/** Parses `0/1/true/false/on/off/yes/no`; `undefined` for anything else. */
export function parseBooleanEnv(value: string | undefined): boolean | undefined {
  const v = value?.trim().toLowerCase();
  if (v === "1" || v === "true" || v === "on" || v === "yes") return true;
  if (v === "0" || v === "false" || v === "off" || v === "no") return false;
  return undefined;
}

const isLogLevel = (v: unknown): v is LogLevel =>
  typeof v === "string" && (LOG_LEVELS as readonly string[]).includes(v);

// ---------------------------------------------------------------------------
// Text scrubbing
// ---------------------------------------------------------------------------

const BEARER_RE = /(Bearer\s+)[^\s"'\\,;]+/gi;
const QUERY_SECRET_RE = /([?&](?:token|access_token|api_key|apikey|key|password|secret|signature)=)[^&\s"'\\#]+/gi;
/** Secrets shorter than this are not scrubbed as free text (would mangle unrelated words). */
const MIN_SCRUB_LENGTH = 4;

/** Replaces known secret values and credential patterns in `text`. */
export function scrubText(text: string, secrets: Iterable<string> = []): string {
  let out = text;
  for (const s of secrets) {
    if (s.length < MIN_SCRUB_LENGTH) continue;
    out = out.split(s).join(REDACT_CENSOR);
    const escaped = JSON.stringify(s).slice(1, -1); // form inside a JSON string
    if (escaped !== s) out = out.split(escaped).join(REDACT_CENSOR);
  }
  return out.replace(BEARER_RE, `$1${REDACT_CENSOR}`).replace(QUERY_SECRET_RE, `$1${REDACT_CENSOR}`);
}

// ---------------------------------------------------------------------------
// Sinks
// ---------------------------------------------------------------------------

export interface LogEntry {
  /** ISO timestamp */
  ts: string;
  level: "warn" | "error" | "fatal";
  msg: string;
  component?: string;
}

const LEVEL_NAMES: Record<number, string> = {
  10: "trace",
  20: "debug",
  30: "info",
  40: "warn",
  50: "error",
  60: "fatal",
};

/** Appends to `<dir>/daemon-YYYY-MM-DD.log`, switching files when the (local) date changes. Never throws. */
export class DailyFileWriter {
  private fd: number | null = null;
  private name: string | null = null;
  /** Failed writes (disk full, permissions, …); logging never crashes the daemon. */
  errors = 0;

  constructor(
    readonly dir: string,
    private readonly now: () => Date = () => new Date(),
    private readonly fs: Pick<typeof nodeFs, "mkdirSync" | "openSync" | "writeSync" | "closeSync"> = nodeFs,
  ) {}

  /** Current file (`null` before the first write). */
  get file(): string | null {
    return this.name ? path.join(this.dir, this.name) : null;
  }

  write(line: string): void {
    try {
      const name = dailyLogFileName(this.now());
      if (name !== this.name || this.fd === null) {
        this.closeFd();
        this.fs.mkdirSync(this.dir, { recursive: true });
        this.fd = this.fs.openSync(path.join(this.dir, name), "a", LOG_FILE_MODE);
        this.name = name;
      }
      this.fs.writeSync(this.fd, line);
    } catch {
      this.errors++;
    }
  }

  close(): void {
    this.closeFd();
  }

  private closeFd(): void {
    if (this.fd === null) return;
    try {
      this.fs.closeSync(this.fd);
    } catch {
      /* already closed */
    }
    this.fd = null;
  }
}

/** Receives finished (already redacted) console lines. */
export interface ConsoleSink {
  write(line: string, level: number): void;
}

const processConsole: ConsoleSink = {
  write: (line, level) => (level >= 40 ? process.stderr : process.stdout).write(line),
};

function formatConsoleLine(obj: Record<string, unknown>): string {
  const level = (LEVEL_NAMES[Number(obj["level"])] ?? "info").toUpperCase().padEnd(5);
  const err = obj["err"] as { stack?: unknown; message?: unknown } | undefined;
  const detail =
    typeof err?.stack === "string" ? `\n${err.stack}` : typeof err?.message === "string" ? ` (${err.message})` : "";
  return `${String(obj["time"] ?? "")} ${level} ${String(obj["msg"] ?? "")}${detail}\n`;
}

// ---------------------------------------------------------------------------
// Logger
// ---------------------------------------------------------------------------

export interface CreateLoggerOptions {
  /** Level (env `QOUCHPOTATO_LOG_LEVEL` wins, default `info`). */
  level?: string;
  env?: NodeJS.ProcessEnv;
  /** Directory of the daily log files (`<dataDir>/logs`). */
  logDir?: string;
  /** File logging on/off (default: env `QOUCHPOTATO_LOG_FILE`, else on when `logDir` is given). */
  fileLogging?: boolean;
  /** `true` (default): stdout/stderr; `false`: off; or a custom sink. */
  console?: boolean | ConsoleSink;
  /** Recent warnings/errors kept for diagnostics (default 50). */
  ringBufferSize?: number;
  /** Secret values to scrub from every line (more can be added with `addRedactedValues`). */
  redactValues?: Iterable<string | null | undefined>;
  now?: () => Date;
  /** Static fields on every line (default `{ pid }`). */
  base?: Record<string, unknown>;
}

/** Minimal message logger (compatible with `DaemonLogger`). */
export interface MessageLogger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
  debug(message: string, fields?: Record<string, unknown>): void;
}

const bindLogger = (p: PinoLogger): MessageLogger => ({
  info: (m, f) => (f ? p.info(f, m) : p.info(m)),
  warn: (m, f) => (f ? p.warn(f, m) : p.warn(m)),
  error: (m, f) => (f ? p.error(f, m) : p.error(m)),
  debug: (m, f) => (f ? p.debug(f, m) : p.debug(m)),
});

export class StructuredLogger implements MessageLogger {
  readonly pino: PinoLogger;
  readonly level: LogLevel;
  readonly fileLogging: boolean;
  /** Problems detected while creating the logger (e.g. invalid level), already logged as warnings. */
  readonly warnings: string[] = [];
  private readonly file: DailyFileWriter | null;
  private readonly consoleSink: ConsoleSink | null;
  private readonly ring: LogEntry[] = [];
  private readonly ringSize: number;
  private readonly secrets = new Set<string>();
  private readonly bound: MessageLogger;
  private closed = false;

  constructor(options: CreateLoggerOptions = {}) {
    const env = options.env ?? process.env;
    const requested = env[LOG_LEVEL_ENV]?.trim().toLowerCase() || options.level?.trim().toLowerCase() || "info";
    if (isLogLevel(requested)) {
      this.level = requested;
    } else {
      this.level = "info";
      this.warnings.push(`[log] unknown log level "${requested}", using "info"`);
    }
    this.fileLogging =
      (options.fileLogging ?? parseBooleanEnv(env[LOG_FILE_ENV]) ?? options.logDir !== undefined) &&
      options.logDir !== undefined;
    this.file = this.fileLogging ? new DailyFileWriter(options.logDir as string, options.now) : null;
    this.consoleSink =
      options.console === false
        ? null
        : options.console === undefined || options.console === true
          ? processConsole
          : options.console;
    this.ringSize = Math.max(0, options.ringBufferSize ?? DEFAULT_RING_BUFFER_SIZE);
    this.addRedactedValues(options.redactValues ?? []);

    const now = options.now;
    this.pino = pino(
      {
        level: this.level as LevelWithSilent,
        base: options.base ?? { pid: process.pid },
        timestamp: now ? () => `,"time":"${now().toISOString()}"` : pino.stdTimeFunctions.isoTime,
        redact: { paths: buildRedactPaths(), censor: REDACT_CENSOR },
        serializers: { err: pino.stdSerializers.err },
      },
      { write: (line: string) => this.dispatch(line) },
    );
    this.bound = bindLogger(this.pino);
    for (const w of this.warnings) this.warn(w);
  }

  /** Path of the current log file (`null` if file logging is off or nothing was written yet). */
  get filePath(): string | null {
    return this.file?.file ?? null;
  }

  info(message: string, fields?: Record<string, unknown>): void {
    this.bound.info(message, fields);
  }
  warn(message: string, fields?: Record<string, unknown>): void {
    this.bound.warn(message, fields);
  }
  error(message: string, fields?: Record<string, unknown>): void {
    this.bound.error(message, fields);
  }
  debug(message: string, fields?: Record<string, unknown>): void {
    this.bound.debug(message, fields);
  }

  /** Logger whose lines carry `component` (shown in diagnostics). */
  child(component: string): MessageLogger {
    return bindLogger(this.pino.child({ component }));
  }

  /** Registers secret values that must never appear in any log line (empty/short values are ignored). */
  addRedactedValues(values: Iterable<string | null | undefined>): void {
    for (const v of values) {
      const s = v?.trim();
      if (s && s.length >= MIN_SCRUB_LENGTH) this.secrets.add(s);
    }
  }

  /** Most recent warnings/errors (oldest first), already redacted. */
  recentErrors(): LogEntry[] {
    return this.ring.map((e) => ({ ...e }));
  }

  /** Closes the log file. Lines logged afterwards only reach the console/ring buffer. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.pino.flush?.();
    this.file?.close();
  }

  private dispatch(rawLine: string): void {
    const line = scrubText(rawLine, this.secrets);
    if (this.file && !this.closed) this.file.write(line);
    if (!this.consoleSink && this.ringSize === 0) return;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const level = Number(obj["level"]);
    this.consoleSink?.write(formatConsoleLine(obj), level);
    if (level >= 40 && this.ringSize > 0) this.remember(obj, level);
  }

  private remember(obj: Record<string, unknown>, level: number): void {
    const err = obj["err"] as { message?: unknown } | undefined;
    let msg = typeof obj["msg"] === "string" ? obj["msg"] : "";
    if (!msg && typeof err?.message === "string") msg = err.message;
    const component =
      typeof obj["component"] === "string" ? obj["component"] : (/^\[([\w-]+)\]/.exec(msg)?.[1] ?? undefined);
    this.ring.push({
      ts: typeof obj["time"] === "string" ? obj["time"] : new Date().toISOString(),
      level: level >= 60 ? "fatal" : level >= 50 ? "error" : "warn",
      msg: msg.length > 1000 ? `${msg.slice(0, 1000)}…` : msg,
      ...(component ? { component } : {}),
    });
    if (this.ring.length > this.ringSize) this.ring.splice(0, this.ring.length - this.ringSize);
  }
}

export function createLogger(options: CreateLoggerOptions = {}): StructuredLogger {
  return new StructuredLogger(options);
}

/** True for loggers that provide the diagnostics ring buffer. */
export function hasRecentErrors(v: unknown): v is { recentErrors(): LogEntry[] } {
  return typeof (v as { recentErrors?: unknown } | null)?.recentErrors === "function";
}

/** True for loggers that accept additional secret values to scrub. */
export function hasRedaction(
  v: unknown,
): v is { addRedactedValues(values: Iterable<string | null | undefined>): void } {
  return typeof (v as { addRedactedValues?: unknown } | null)?.addRedactedValues === "function";
}
