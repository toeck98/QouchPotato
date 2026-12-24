import { createPrivateKey, X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import type http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import net from "node:net";

/**
 * Optional HTTPS listener next to the HTTP one: `https://` and `wss://` with certificate files that something else
 * renews (certbot, acme.sh, Caddy, …). The files are re-read regularly and swapped in without a restart; a renewal
 * that is incomplete or invalid leaves the current certificate in place. Polling instead of `fs.watch`: renewals
 * replace files or symlinks, often on a network share.
 */

export const TLS_POLL_MS = 30_000;
/** Let's Encrypt certificates are renewed about 30 days before they expire: with less left, something is broken. */
export const TLS_EXPIRY_WARNING_DAYS = 21;
const DAY_MS = 86_400_000;

export interface TlsOptions {
  port: number;
  cert_file: string;
  key_file: string;
  /** Names the certificate has to cover (empty: not checked). */
  hostnames: readonly string[];
  reload: "watch" | "off";
}

export interface TlsStatus {
  listening: boolean;
  port: number;
  /** End of validity of the certificate in use (ISO timestamp). */
  not_after: string | null;
  days_left: number | null;
  /** Why the listener is not running, or why the files on disk are not used. */
  error: string | null;
}

/** The files cannot be used; the message is safe to log and to show. */
export class TlsCertificateError extends Error {}

export interface TlsCertificate {
  notAfter: Date;
  /** Things that work but will surprise somebody. */
  warnings: string[];
}

/** Checks a PEM certificate (chain) and its key. Throws {@link TlsCertificateError}. */
export function checkTlsCertificate(
  cert: string,
  key: string,
  options: { hostnames: readonly string[]; now: number },
): TlsCertificate {
  let leaf: X509Certificate;
  try {
    leaf = new X509Certificate(cert);
  } catch {
    throw new TlsCertificateError("cert_file is not a PEM certificate");
  }
  let matches: boolean;
  try {
    matches = leaf.checkPrivateKey(createPrivateKey(key));
  } catch {
    throw new TlsCertificateError("key_file is not an unencrypted PEM private key");
  }
  if (!matches) throw new TlsCertificateError("key_file does not belong to cert_file");
  const notAfter = new Date(leaf.validTo);
  if (notAfter.getTime() <= options.now) {
    throw new TlsCertificateError(`the certificate expired on ${notAfter.toISOString()}`);
  }
  if (new Date(leaf.validFrom).getTime() > options.now) {
    throw new TlsCertificateError("the certificate is not valid yet (check the clock)");
  }
  const missing = options.hostnames.filter((name) =>
    net.isIP(name) ? leaf.checkIP(name) === undefined : leaf.checkHost(name, { subject: "never" }) === undefined,
  );
  if (missing.length > 0) throw new TlsCertificateError(`the certificate does not cover ${missing.join(", ")}`);
  const chainLength = cert.split("-----BEGIN CERTIFICATE-----").length - 1;
  return {
    notAfter,
    warnings:
      chainLength === 1 && leaf.issuer !== leaf.subject
        ? ["cert_file has no intermediate certificate, some clients will refuse it (use fullchain.pem)"]
        : [],
  };
}

export interface TlsListenerOptions {
  config: TlsOptions;
  /** Address to bind, the same as for HTTP. */
  host: string;
  /** The HTTP server whose requests and upgrades this listener feeds. */
  target: http.Server;
  log?: { info(message: string): void; warn(message: string): void };
  now?: () => number;
  pollMs?: number;
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class TlsListener {
  private readonly now: () => number;
  private server: https.Server | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private stopped = false;
  /** Files in use. */
  private active: { cert: string; key: string; notAfter: Date } | null = null;
  private error: string | null = null;
  private warnedOn: number | null = null;

  constructor(private readonly options: TlsListenerOptions) {
    this.now = options.now ?? Date.now;
  }

  /** Never rejects: HTTP keeps working without TLS, and a missing certificate may still arrive. */
  async start(): Promise<void> {
    await this.check();
    if (this.stopped || this.timer) return;
    this.timer = setInterval(() => void this.check(), this.options.pollMs ?? TLS_POLL_MS);
    this.timer.unref();
  }

  status(): TlsStatus {
    const address = this.server?.address() as AddressInfo | null | undefined;
    const notAfter = this.active?.notAfter ?? null;
    return {
      listening: this.server !== null,
      port: address?.port ?? this.options.config.port,
      not_after: notAfter?.toISOString() ?? null,
      days_left: notAfter ? this.daysLeft(notAfter) : null,
      error: this.error,
    };
  }

  /** Reads the files and starts the listener or replaces its certificate if they changed. */
  check(): Promise<void> {
    this.running ??= this.update().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /** Call after the API was stopped, so its clients got their goodbye. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running;
    const { server } = this;
    this.server = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  // ---- internals -------------------------------------------------------------

  private daysLeft(notAfter: Date): number {
    return Math.floor((notAfter.getTime() - this.now()) / DAY_MS);
  }

  private async update(): Promise<void> {
    const { config } = this.options;
    if (!this.server || config.reload === "watch") {
      try {
        await this.reload();
        this.error = null;
      } catch (e) {
        this.fail(e instanceof TlsCertificateError ? e.message : `the HTTPS listener failed: ${errMsg(e)}`);
      }
    }
    this.warnBeforeExpiry();
  }

  private async reload(): Promise<void> {
    const { config, log } = this.options;
    const read = (name: "cert_file" | "key_file"): Promise<string> =>
      readFile(config[name], "utf8").catch((e: NodeJS.ErrnoException) => {
        throw new TlsCertificateError(`${name} cannot be read (${e.code ?? "error"})`);
      });
    const cert = await read("cert_file");
    const key = await read("key_file");
    if (this.server && cert === this.active?.cert && key === this.active.key) return;
    const { notAfter, warnings } = checkTlsCertificate(cert, key, { hostnames: config.hostnames, now: this.now() });
    if (this.stopped) return;
    const until = notAfter.toISOString().slice(0, 10);
    if (this.server) {
      this.server.setSecureContext({ cert, key, minVersion: "TLSv1.2" });
      log?.info(`[tls] certificate replaced, valid until ${until}`);
    } else {
      this.server = await this.listen(cert, key);
      log?.info(`[tls] HTTPS on port ${this.status().port}, certificate valid until ${until}`);
    }
    this.active = { cert, key, notAfter };
    this.warnedOn = null;
    for (const warning of warnings) log?.warn(`[tls] ${warning}`);
  }

  private async listen(cert: string, key: string): Promise<https.Server> {
    const { target, host, config } = this.options;
    const server = https.createServer({ cert, key, minVersion: "TLSv1.2" });
    server.keepAliveTimeout = target.keepAliveTimeout;
    server.headersTimeout = target.headersTimeout;
    server.requestTimeout = target.requestTimeout;
    // Same routes, checks and WebSocket handling as on the HTTP port.
    server.on("request", (req, res) => target.emit("request", req, res));
    server.on("upgrade", (req, socket, head) => target.emit("upgrade", req, socket, head));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen({ host, port: config.port }, () => {
        server.off("error", reject);
        resolve();
      });
    });
    server.on("error", (e) => this.fail(`the HTTPS listener failed: ${errMsg(e)}`));
    return server;
  }

  /** Logged once, not on every poll. */
  private fail(message: string): void {
    if (message !== this.error) {
      this.options.log?.warn(`[tls] ${message}${this.server ? " – keeping the current certificate" : ""}`);
    }
    this.error = message;
  }

  private warnBeforeExpiry(): void {
    if (!this.active) return;
    const days = this.daysLeft(this.active.notAfter);
    if (days >= TLS_EXPIRY_WARNING_DAYS || days === this.warnedOn) return;
    this.warnedOn = days;
    this.options.log?.warn(
      days < 0 ? "[tls] the certificate has expired" : `[tls] the certificate expires in ${days} day(s)`,
    );
  }
}
