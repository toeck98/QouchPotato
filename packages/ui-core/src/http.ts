/**
 * REST helper for `/api/v1/*`: base URL, Bearer token, JSON bodies, typed errors and abort/timeout support.
 * `fetch` is looked up lazily (at call time), so test fakes installed after import are honoured.
 */

/** Shown when the daemon cannot be reached at all. */
export const DAEMON_UNREACHABLE = "Daemon nicht erreichbar";

/** Default text for a rejected (missing or wrong) API token – authentication is always on. */
export const DAEMON_UNAUTHORIZED = "Zugangs-Token fehlt oder ist ungültig";

/** HTTP error response of the daemon (`{ ok: false, error: <code>, message }`). */
export class DaemonHttpError extends Error {
  /** `error` code of the body, else `http_<status>`. */
  readonly code: string;
  constructor(
    readonly status: number,
    code: string | undefined,
    message: string,
    readonly body?: unknown,
  ) {
    super(message);
    this.name = "DaemonHttpError";
    this.code = code ?? `http_${status}`;
  }

  /** 401: token missing/invalid → the UI should guide the user through pairing. */
  get needsPairing(): boolean {
    return this.status === 401;
  }
}

/** Network failure (daemon down, DNS, CORS, …). */
export class DaemonUnreachableError extends Error {
  constructor(message = DAEMON_UNREACHABLE, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "DaemonUnreachableError";
  }
}

/** The request did not finish within its timeout. */
export class DaemonTimeoutError extends DaemonUnreachableError {
  constructor(readonly timeoutMs: number) {
    super(`Daemon did not answer within ${timeoutMs} ms`);
    this.name = "DaemonTimeoutError";
  }
}

/** The caller aborted the request (own `signal`, unmount, reconnect). */
export class DaemonAbortError extends Error {
  constructor() {
    super("Request aborted");
    this.name = "DaemonAbortError";
  }
}

export function authHeaders(token: string | null | undefined): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

const nonBlank = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

/** Human-readable message of a daemon error body: `message`, else `error`, else `HTTP <status>`. */
export function errorMessageFromBody(status: number, body: unknown): string {
  const b = typeof body === "object" && body !== null ? (body as { message?: unknown; error?: unknown }) : {};
  if (nonBlank(b.message)) return b.message;
  if (nonBlank(b.error)) return b.error;
  return `HTTP ${status}`;
}

/** JSON body of a response, `undefined` if it is empty or not JSON. */
export async function readJsonBody(res: Response): Promise<unknown> {
  try {
    const text = await res.text();
    return text ? (JSON.parse(text) as unknown) : undefined;
  } catch {
    return undefined;
  }
}

/** Typed error of a non-2xx daemon response. */
export function httpErrorFrom(status: number, body: unknown): DaemonHttpError {
  const code = (body as { error?: unknown } | null | undefined)?.error;
  return new DaemonHttpError(status, nonBlank(code) ? code : undefined, errorMessageFromBody(status, body), body);
}

/** Text to show for a failed call: the daemon's own (German) message, else the generic „unreachable“ text. */
export function daemonErrorMessage(e: unknown): string {
  return e instanceof DaemonHttpError ? e.message : DAEMON_UNREACHABLE;
}

export type DaemonHttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface DaemonRequestOptions {
  body?: unknown;
  /** Additional request headers, e.g. `If-None-Match`. */
  headers?: Readonly<Record<string, string>>;
  signal?: AbortSignal;
  /** Abort after this many ms (`0` = no timeout; default: the client's `timeoutMs`). */
  timeoutMs?: number;
}

export interface DaemonHttpOptions {
  baseUrl: string;
  token?: string | null;
  /** Default timeout of {@link DaemonHttp.request} (default 10 s; `0` disables it). */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export class DaemonHttp {
  readonly baseUrl: string;
  readonly token: string | null;
  readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch | undefined;
  /** Running requests: aborted (and their timers cleared) synchronously by {@link abortAll}. */
  private readonly inflight = new Set<{
    controller: AbortController;
    timer: ReturnType<typeof setTimeout> | undefined;
  }>();

  constructor(options: DaemonHttpOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token ?? null;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.fetchImpl = options.fetch;
  }

  url(path: string): string {
    return `${this.baseUrl}${path}`;
  }

  /**
   * Low-level call returning the raw `Response` (non-2xx responses resolve). GETs send exactly
   * `{ headers?: Authorization + options.headers, signal }`; DELETEs add `method` (no body, no content type – Fastify rejects empty
   * JSON bodies); requests with a body add `method` and the JSON content type.
   */
  async raw(method: DaemonHttpMethod, path: string, options: DaemonRequestOptions = {}): Promise<Response> {
    const timeoutMs = options.timeoutMs ?? 0;
    const entry = { controller: new AbortController(), timer: undefined as ReturnType<typeof setTimeout> | undefined };
    const external = options.signal;
    const onAbort = () => entry.controller.abort();
    if (external?.aborted) entry.controller.abort();
    else external?.addEventListener("abort", onAbort, { once: true });
    let timedOut = false;
    if (timeoutMs > 0) {
      entry.timer = setTimeout(() => {
        timedOut = true;
        entry.controller.abort();
      }, timeoutMs);
    }
    this.inflight.add(entry);
    const headers = { ...options.headers, ...authHeaders(this.token) };
    const init: RequestInit =
      method === "GET"
        ? { ...(Object.keys(headers).length > 0 ? { headers } : {}), signal: entry.controller.signal }
        : method === "DELETE"
          ? { method, headers, signal: entry.controller.signal }
          : {
              method,
              headers: { "Content-Type": "application/json", ...headers },
              body: JSON.stringify(options.body ?? {}),
              signal: entry.controller.signal,
            };
    try {
      const f = this.fetchImpl ?? globalThis.fetch;
      return await f(this.url(path), init);
    } catch (e) {
      if (timedOut) throw new DaemonTimeoutError(timeoutMs);
      if (entry.controller.signal.aborted) throw new DaemonAbortError();
      throw new DaemonUnreachableError(DAEMON_UNREACHABLE, { cause: e });
    } finally {
      clearTimeout(entry.timer);
      external?.removeEventListener("abort", onAbort);
      this.inflight.delete(entry);
    }
  }

  /** JSON request; non-2xx → {@link DaemonHttpError}, network → {@link DaemonUnreachableError}. */
  async request<T = unknown>(method: DaemonHttpMethod, path: string, options: DaemonRequestOptions = {}): Promise<T> {
    const res = await this.raw(method, path, { ...options, timeoutMs: options.timeoutMs ?? this.timeoutMs });
    const body = await readJsonBody(res);
    if (!res.ok) throw httpErrorFrom(res.status, body);
    return body as T;
  }

  get<T = unknown>(path: string, options: Omit<DaemonRequestOptions, "body"> = {}): Promise<T> {
    return this.request<T>("GET", path, options);
  }

  post<T = unknown>(path: string, body?: unknown, options: Omit<DaemonRequestOptions, "body"> = {}): Promise<T> {
    return this.request<T>("POST", path, { ...options, body });
  }

  patch<T = unknown>(path: string, body: unknown, options: Omit<DaemonRequestOptions, "body"> = {}): Promise<T> {
    return this.request<T>("PATCH", path, { ...options, body });
  }

  delete<T = unknown>(path: string, options: Omit<DaemonRequestOptions, "body"> = {}): Promise<T> {
    return this.request<T>("DELETE", path, options);
  }

  /** Aborts every running request and clears their timers (synchronously). */
  abortAll(): void {
    for (const entry of this.inflight) {
      clearTimeout(entry.timer);
      entry.controller.abort();
    }
    this.inflight.clear();
  }
}
