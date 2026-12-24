/** PR 27: HTTPS listener with hot reload, trusted reverse proxies. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { connect, type TLSSocket } from "node:tls";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  checkTlsCertificate,
  configSchema,
  DaemonApiServer,
  type DaemonApiDeps,
  isProxyRange,
  StateStore,
  TlsCertificateError,
  TlsListener,
  type TlsOptions,
  TrustedProxies,
} from "../src/index.js";
import { testCertificate as issue } from "./helpers/certificate.js";

const MASTER = ["tls", "listener", "test"].join("-");
const DAY = 86_400_000;

let dir: string;
let api: DaemonApiServer | null = null;
let tls: TlsListener | null = null;
let blocker: Server | null = null;
/** Every certificate of the current test; the clients below trust these and nothing else. */
let issued: string[] = [];
const testCertificate: typeof issue = (options) => {
  const pair = issue(options);
  issued.push(pair.cert);
  return pair;
};
/** The clients connect by IP address, the certificates carry other names. */
const trust = () => ({ ca: issued, checkServerIdentity: () => undefined });
const log = { info: vi.fn(), warn: vi.fn() };
const warnings = () => log.warn.mock.calls.map(([m]) => String(m));

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "qp-tls-"));
  vi.clearAllMocks();
  issued = [];
});
afterEach(async () => {
  await api?.stop();
  await tls?.stop();
  await new Promise<void>((resolve) => (blocker ? blocker.close(() => resolve()) : resolve()));
  api = null;
  tls = null;
  blocker = null;
  rmSync(dir, { recursive: true, force: true });
});

const files = () => ({ cert_file: path.join(dir, "fullchain.pem"), key_file: path.join(dir, "privkey.pem") });
function write({ cert, key }: { cert?: string; key?: string }): void {
  if (cert !== undefined) writeFileSync(files().cert_file, cert);
  if (key !== undefined) writeFileSync(files().key_file, key);
}

async function startAll(options: Partial<TlsOptions> = {}, now?: () => number, server: object = {}) {
  const deps = {
    state: new StateStore(),
    apps: { launch: vi.fn() },
    input: { sendKey: vi.fn(), sendText: vi.fn() },
    vpn: { connect: vi.fn(), disconnect: vi.fn() },
    ambilight: { applyState: vi.fn() },
    cec: { powerOnTv: vi.fn(), standbyTv: vi.fn() },
    rateLimit: false,
  } as unknown as DaemonApiDeps;
  api = new DaemonApiServer({ server: { host: "127.0.0.1", port: 0, auth_token: MASTER, ...server } }, deps);
  await api.start();
  tls = new TlsListener({
    config: { port: 0, hostnames: [], reload: "watch", ...files(), ...options },
    host: "127.0.0.1",
    target: api.app.server,
    log,
    pollMs: 3_600_000,
    ...(now ? { now } : {}),
  });
  await tls.start();
  return tls;
}

const get = (port: number, url: string, headers: Record<string, string> = {}) =>
  new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
    https
      .get({ host: "127.0.0.1", port, path: url, headers, agent: false, ...trust() }, (res) => {
        let body = "";
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode, body }));
      })
      .on("error", reject);
  });

const servedCertificate = (port: number) =>
  new Promise<string>((resolve, reject) => {
    const socket: TLSSocket = connect({ host: "127.0.0.1", port, ...trust() }, () => {
      resolve(socket.getPeerX509Certificate()?.toString() ?? "");
      socket.destroy();
    });
    socket.on("error", reject);
  });

describe("checkTlsCertificate", () => {
  const now = Date.now();
  const check = (cert: string, key: string, hostnames: string[] = []) =>
    checkTlsCertificate(cert, key, { hostnames, now });

  it("accepts a certificate that covers every name", () => {
    const { cert, key } = testCertificate({ names: ["*.home.example", "192.0.2.7"] });
    const result = check(cert, key, ["qp.home.example", "192.0.2.7"]);
    expect(result.warnings).toEqual([]);
    expect(result.notAfter.getTime()).toBeGreaterThan(now + 89 * DAY);
  });

  it("explains what is wrong", () => {
    const { cert, key } = testCertificate({ names: ["a.example"] });
    expect(() => check("nonsense", key)).toThrow("cert_file is not a PEM certificate");
    expect(() => check(cert, "nonsense")).toThrow("key_file is not an unencrypted PEM private key");
    expect(() => check(cert, testCertificate().key)).toThrow("does not belong");
    expect(() => check(cert, key, ["a.example", "b.example", "192.0.2.7"])).toThrow(
      "does not cover b.example, 192.0.2.7",
    );
    const expired = testCertificate({ notBefore: new Date(now - 9 * DAY), notAfter: new Date(now - DAY) });
    expect(() => check(expired.cert, expired.key)).toThrow(TlsCertificateError);
    expect(() => check(expired.cert, expired.key)).toThrow("expired on");
    const early = testCertificate({ notBefore: new Date(now + DAY) });
    expect(() => check(early.cert, early.key)).toThrow("not valid yet");
  });

  it("points out a missing intermediate certificate", () => {
    const { cert, key } = testCertificate({ issuer: "Some CA" });
    expect(check(cert, key).warnings).toEqual([expect.stringContaining("fullchain.pem")]);
    expect(check(cert + testCertificate().cert, key).warnings).toEqual([]);
  });
});

describe("TlsListener", () => {
  it("serves the API and its WebSocket over TLS with the same checks", async () => {
    write(testCertificate());
    const { port, listening, error, days_left } = (await startAll()).status();
    expect({ listening, error, days_left }).toEqual({ listening: true, error: null, days_left: 89 });
    expect((await get(port, "/health")).status).toBe(200);
    expect((await get(port, "/api/v1/state")).status).toBe(401);
    expect((await get(port, "/api/v1/state", { Authorization: `Bearer ${MASTER}` })).status).toBe(200);
    expect((await get(port, "/health", { Host: "evil.example" })).status).toBe(400);

    const ws = new WebSocket(`wss://127.0.0.1:${port}/ws`, {
      ...trust(),
      headers: { Authorization: `Bearer ${MASTER}` },
    });
    const first = await new Promise((resolve, reject) => {
      ws.once("message", (data) => resolve(JSON.parse(String(data)).type));
      ws.once("error", reject);
    });
    expect(first).toBe("STATE_UPDATED");
    ws.terminate();
  });

  it("takes over a renewed certificate without a restart and keeps the old one if the new one is broken", async () => {
    const old = testCertificate();
    write(old);
    const listener = await startAll();
    const { port } = listener.status();
    expect(await servedCertificate(port)).toBe(old.cert);

    // Half a renewal: the key is still the old one.
    const renewed = testCertificate({ notAfter: new Date(Date.now() + 200 * DAY) });
    write({ cert: renewed.cert });
    await listener.check();
    await listener.check();
    expect(await servedCertificate(port)).toBe(old.cert);
    expect(listener.status()).toMatchObject({ listening: true, error: expect.stringContaining("does not belong") });
    expect(warnings()).toHaveLength(1);

    write({ key: renewed.key });
    await listener.check();
    expect(await servedCertificate(port)).toBe(renewed.cert);
    expect(listener.status()).toMatchObject({ port, error: null, days_left: 199 });
  });

  it("does not read the files again with reload: off", async () => {
    const old = testCertificate();
    write(old);
    const listener = await startAll({ reload: "off" });
    write(testCertificate());
    await listener.check();
    expect(await servedCertificate(listener.status().port)).toBe(old.cert);
  });

  it("starts as soon as the files are there", async () => {
    const listener = await startAll();
    expect(listener.status()).toMatchObject({
      listening: false,
      not_after: null,
      error: "cert_file cannot be read (ENOENT)",
    });
    write(testCertificate());
    await listener.check();
    expect(listener.status()).toMatchObject({ listening: true, error: null });
  });

  it("reports a port that is taken", async () => {
    write(testCertificate());
    blocker = createServer();
    await new Promise<void>((resolve) => blocker?.listen(0, "127.0.0.1", resolve));
    const { port } = blocker.address() as { port: number };
    const listener = await startAll({ port });
    expect(listener.status()).toMatchObject({ listening: false, error: expect.stringContaining("EADDRINUSE") });
  });

  it("warns once a day before the certificate expires and keeps serving it", async () => {
    write(testCertificate({ notAfter: new Date(Date.now() + 30 * DAY) }));
    let now = Date.now();
    const listener = await startAll({}, () => now);
    expect(warnings()).toEqual([]);
    now += 10 * DAY;
    await listener.check();
    await listener.check();
    expect(warnings()).toEqual(["[tls] the certificate expires in 19 day(s)"]);
    now += 21 * DAY;
    await listener.check();
    expect(warnings().at(-1)).toBe("[tls] the certificate has expired");
    expect(listener.status().listening).toBe(true);
  });
});

describe("trusted proxies", () => {
  const request = (remoteAddress: string, forwarded?: string) =>
    ({ socket: { remoteAddress }, headers: forwarded ? { "x-forwarded-for": forwarded } : {} }) as never;

  it("believes X-Forwarded-For only from a configured proxy", () => {
    const proxies = new TrustedProxies(["192.168.1.10", "10.0.0.0/8", "fd00::/8"]);
    expect(proxies.clientIp(request("192.168.1.10", "203.0.113.5"))).toBe("203.0.113.5");
    expect(proxies.clientIp(request("::ffff:192.168.1.10", "203.0.113.5"))).toBe("203.0.113.5");
    expect(proxies.clientIp(request("192.168.1.11", "203.0.113.5"))).toBe("192.168.1.11");
    // What the client itself sent is on the left.
    expect(proxies.clientIp(request("fd00::1", "198.51.100.1, 203.0.113.5, 10.1.1.1"))).toBe("203.0.113.5");
    expect(proxies.clientIp(request("10.1.1.1", "nonsense"))).toBe("10.1.1.1");
    expect(proxies.clientIp(request("10.1.1.1"))).toBe("10.1.1.1");
    expect(new TrustedProxies().clientIp(request("127.0.0.1", "203.0.113.5"))).toBe("127.0.0.1");
  });

  it("validates the entries", () => {
    expect(["192.168.1.10", "10.0.0.0/8", "::1", "fd00::/8"].every(isProxyRange)).toBe(true);
    expect(["proxy", "10.0.0.0/33", "10.0.0.0/", "10.0.0.0/8/8", ""].some(isProxyRange)).toBe(false);
    expect(() => new TrustedProxies(["proxy"])).toThrow(TypeError);
  });

  it("counts the WebSocket connections of the clients behind the proxy", async () => {
    write(testCertificate());
    await startAll({}, undefined, { trusted_proxies: ["127.0.0.1"], max_ws_per_ip: 1 });
    const port = Number(new URL((await api?.start())?.url ?? "").port);
    const open = (client: string) =>
      new Promise<string>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
          headers: { Authorization: `Bearer ${MASTER}`, "X-Forwarded-For": client },
        });
        ws.once("open", () => resolve("open"));
        ws.once("error", (e) => resolve(e.message));
      });
    expect(await open("203.0.113.5")).toBe("open");
    expect(await open("203.0.113.6")).toBe("open");
    expect(await open("203.0.113.6")).toContain("429");
  });
});

describe("config", () => {
  const server = (tlsConfig: object, extra: object = {}) =>
    configSchema.shape.server.safeParse({ host: "0.0.0.0", port: 8080, tls: tlsConfig, ...extra });

  it("is off by default and needs both files", () => {
    expect(configSchema.shape.server.parse({ host: "0.0.0.0", port: 8080 })).toMatchObject({
      tls: { enabled: false, port: 8443, reload: "watch", hostnames: [] },
      trusted_proxies: [],
    });
    const both = { enabled: true, cert_file: "a.pem", key_file: "b.pem" };
    expect(server({ ...both, hostnames: ["QP.home.example"] }).data?.tls.hostnames).toEqual(["qp.home.example"]);
    expect(server({ enabled: true, cert_file: "a.pem" }).success).toBe(false);
    expect(server({ ...both, port: 8080 }).success).toBe(false);
    expect(server({ ...both, hostnames: ["https://qp"] }).success).toBe(false);
    expect(server({}, { trusted_proxies: ["proxy.example"] }).success).toBe(false);
  });
});
