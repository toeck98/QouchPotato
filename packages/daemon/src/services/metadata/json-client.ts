/** Small JSON client for one online service: one request at a time, paced, and paused after failures. */

const MAX_JSON_BYTES = 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
const PAUSE_FAILURE_MS = 10 * 60_000;
const PAUSE_REJECTED_MS = 6 * 3_600_000;
const MAX_PAUSE_MS = 24 * 3_600_000;

/** The service is paused, not configured or answered with an error. This is not the same as "no result". */
export class ServiceUnavailableError extends Error {}
/** HTTP 401 / 403. */
export class CredentialsRejectedError extends ServiceUnavailableError {}

export interface JsonClientOptions {
  /** For log messages. */
  name: string;
  fetch: typeof fetch;
  /** Minimum distance of two requests. */
  gapMs: number;
  /** Pause after HTTP 429 without a usable `Retry-After`. */
  limitPauseMs: number;
  /** `missing`: the service answers with a redirect for what it does not know. It is never followed. */
  redirects?: "error" | "missing";
  now?: () => number;
  log?: { warn(message: string): void };
}

export interface JsonRequest {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
}

export class JsonClient {
  private readonly now: () => number;
  private readonly abort = new AbortController();
  private queue: Promise<unknown> = Promise.resolve();
  private nextAt = 0;
  private pausedUntil = 0;

  constructor(private readonly options: JsonClientOptions) {
    this.now = options.now ?? Date.now;
  }

  get available(): boolean {
    return !this.abort.signal.aborted && this.now() >= this.pausedUntil;
  }

  /** JSON body, `null` for 404. Rejects with {@link ServiceUnavailableError} only. */
  request(url: string, init: JsonRequest = {}): Promise<unknown> {
    const run = this.queue.then(() => this.send(url, init));
    this.queue = run.catch(() => {});
    return run;
  }

  /** Stops asking for a while because the credentials do not work. */
  rejectCredentials(): void {
    this.pause(PAUSE_REJECTED_MS, "the credentials were rejected");
  }

  pause(ms: number, reason: string): void {
    if (this.abort.signal.aborted) return;
    this.pausedUntil = this.now() + ms;
    const wait = ms < 60_000 ? `${Math.ceil(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`;
    this.options.log?.warn(`[metadata] ${this.options.name}: ${reason}, next attempt in ${wait}`);
  }

  stop(): void {
    this.abort.abort();
  }

  private async send(url: string, init: JsonRequest): Promise<unknown> {
    if (this.available) await this.gap();
    if (!this.available) throw new ServiceUnavailableError(`${this.options.name} is not available`);
    let failure: { ms: number; reason: string };
    try {
      const response = await this.options.fetch(url, {
        method: init.method ?? "GET",
        headers: { Accept: "application/json", ...init.headers },
        ...(init.body === undefined ? {} : { body: init.body }),
        // A redirect must not carry a key to another host.
        redirect: this.options.redirects === "missing" ? "manual" : "error",
        signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      });
      if (response.ok) return JSON.parse(await readLimited(response, MAX_JSON_BYTES));
      await response.body?.cancel().catch(() => {});
      const { status } = response;
      if (status === 404) return null;
      if (this.options.redirects === "missing" && status >= 300 && status < 400) return null;
      if (status === 401 || status === 403) throw new CredentialsRejectedError(`HTTP ${status}`);
      failure =
        status === 429
          ? { ms: this.retryAfter(response) ?? this.options.limitPauseMs, reason: "rate limit reached" }
          : { ms: PAUSE_FAILURE_MS, reason: `HTTP ${status}` };
    } catch (e) {
      if (e instanceof CredentialsRejectedError) throw e;
      // The message of a network error can contain the URL.
      failure = { ms: PAUSE_FAILURE_MS, reason: e instanceof SyntaxError ? "invalid JSON" : "request failed" };
    }
    this.pause(failure.ms, failure.reason);
    throw new ServiceUnavailableError(`${this.options.name}: ${failure.reason}`);
  }

  private retryAfter(response: Response): number | null {
    const value = response.headers.get("retry-after");
    return value && /^\d{1,6}$/.test(value) ? Math.min(Math.max(Number(value), 1) * 1000, MAX_PAUSE_MS) : null;
  }

  private gap(): Promise<void> {
    const start = Math.max(this.now(), this.nextAt);
    this.nextAt = start + this.options.gapMs;
    const ms = start - this.now();
    const { signal } = this.abort;
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done);
    });
  }
}

export async function readLimited(response: Response, maxBytes: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new Error("answer is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}
