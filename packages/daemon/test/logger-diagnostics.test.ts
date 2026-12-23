import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildRedactPaths,
  createDaemon,
  createLogger,
  DaemonApiServer,
  dailyLogFileName,
  DAEMON_VERSION,
  loadConfig,
  MemorySecretStore,
  REDACT_CENSOR,
  scrubText,
  SettingsStore,
  StateStore,
  type ConsoleSink,
  type QouchPotatoDaemon,
  type StructuredLogger,
} from "../src/index.js";

const posixIt = it.skipIf(process.platform === "win32");

let dir: string;
const loggers: StructuredLogger[] = [];
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "qp-logs-"));
});
afterEach(async () => {
  await Promise.all(loggers.splice(0).map((l) => l.close()));
  rmSync(dir, { recursive: true, force: true });
});

const SECRET = `test-${"value-".repeat(4)}end`;
const FIXED = new Date(2026, 11, 23, 14, 30, 0); // local time

function makeLogger(opts: Parameters<typeof createLogger>[0] = {}) {
  const consoleLines: string[] = [];
  const sink: ConsoleSink = { write: (line) => consoleLines.push(line) };
  const logger = createLogger({ env: {}, logDir: dir, fileLogging: true, console: sink, now: () => FIXED, ...opts });
  loggers.push(logger);
  return { logger, consoleLines, file: () => path.join(dir, dailyLogFileName(FIXED)) };
}

describe("logger", () => {
  it("names daily files daemon-YYYY-MM-DD.log (local date)", () => {
    expect(dailyLogFileName(new Date(2026, 0, 5, 23, 59))).toBe("daemon-2026-01-05.log");
    expect(dailyLogFileName(FIXED)).toBe("daemon-2026-12-23.log");
  });

  it("writes NDJSON to the daily file and switches files when the date changes", async () => {
    let now = FIXED;
    const { logger } = makeLogger({ now: () => now });
    logger.info("[api] first");
    now = new Date(2026, 11, 24, 0, 0, 1);
    logger.warn("[api] second");
    await logger.close();
    expect(readdirSync(dir).sort()).toEqual(["daemon-2026-12-23.log", "daemon-2026-12-24.log"]);
    const first = JSON.parse(readFileSync(path.join(dir, "daemon-2026-12-23.log"), "utf8").trim());
    expect(first).toMatchObject({ level: 30, msg: "[api] first", time: FIXED.toISOString() });
  });

  posixIt("log files are private (0600)", () => {
    const { logger, file } = makeLogger();
    logger.info("x");
    expect(statSync(file()).mode & 0o777).toBe(0o600);
  });

  it("never writes secrets to the file, the console or the ring buffer", async () => {
    const { logger, consoleLines, file } = makeLogger();
    logger.addRedactedValues([SECRET]);
    logger.warn("[jellyfin] request failed", {
      token: SECRET,
      apiKey: SECRET,
      config: { api_key: SECRET, password: SECRET, nested: { client_secret: SECRET } },
      req: { headers: { authorization: `Bearer ${SECRET}`, cookie: `sid=${SECRET}`, "x-api-key": SECRET } },
      refresh_token: SECRET,
      master_token: SECRET,
      signing_key: SECRET,
    });
    logger.error(`[hyperion] free text containing the token ${SECRET} and url http://h/x?token=${SECRET}`);
    logger.error("[mqtt] failure", { err: new Error(`connect failed with password ${SECRET}`) });
    logger.warn(`[api] header was Bearer abc.def-unknown-credential`);
    logger.child("vpn").error("tunnel down", { secret: SECRET });
    await logger.close();

    const fileText = readFileSync(file(), "utf8");
    const ring = JSON.stringify(logger.recentErrors());
    for (const text of [fileText, consoleLines.join(""), ring]) {
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain("abc.def-unknown-credential");
    }
    expect(fileText).toContain(REDACT_CENSOR);
    const first = JSON.parse(fileText.split("\n")[0] as string);
    expect(first.req.headers).toEqual({
      authorization: REDACT_CENSOR,
      cookie: REDACT_CENSOR,
      "x-api-key": REDACT_CENSOR,
    });
    expect(first.config).toEqual({
      api_key: REDACT_CENSOR,
      password: REDACT_CENSOR,
      nested: { client_secret: REDACT_CENSOR },
    });
  });

  it("keeps the most recent warnings/errors (with component) in a bounded ring buffer", () => {
    const { logger } = makeLogger({ ringBufferSize: 3 });
    logger.info("[api] info is not kept");
    for (let i = 1; i <= 5; i++) logger.warn(`[cec] warning ${i}`);
    logger.child("vpn").error("tunnel down");
    const entries = logger.recentErrors();
    expect(entries.map((e) => e.msg)).toEqual(["[cec] warning 4", "[cec] warning 5", "tunnel down"]);
    expect(entries.map((e) => e.component)).toEqual(["cec", "cec", "vpn"]);
    expect(entries[2]).toMatchObject({ level: "error", ts: FIXED.toISOString() });
  });

  it("level: env QOUCHPOTATO_LOG_LEVEL > option > info; invalid levels fall back to info", () => {
    expect(makeLogger({ env: { QOUCHPOTATO_LOG_LEVEL: "debug" }, level: "error" }).logger.level).toBe("debug");
    expect(makeLogger({ level: "warn" }).logger.level).toBe("warn");
    expect(makeLogger().logger.level).toBe("info");
    const bad = makeLogger({ level: "loud" });
    expect(bad.logger.level).toBe("info");
    expect(bad.logger.recentErrors()[0]?.msg).toMatch(/unknown log level "loud"/);
  });

  it("file logging can be disabled (option or env) and never creates files then", () => {
    makeLogger({ fileLogging: false }).logger.info("x");
    createLogger({ env: { QOUCHPOTATO_LOG_FILE: "0" }, logDir: dir, console: false }).info("x");
    expect(readdirSync(dir)).toEqual([]);
  });

  it("redaction helpers", () => {
    expect(buildRedactPaths(["token", "x-api-key"], 1)).toEqual([
      "token",
      "*.token",
      '["x-api-key"]',
      '*["x-api-key"]',
    ]);
    expect(scrubText(`a ${SECRET} b`, [SECRET])).toBe(`a ${REDACT_CENSOR} b`);
    expect(scrubText("GET /ws?token=abc&x=1")).toBe(`GET /ws?token=${REDACT_CENSOR}&x=1`);
    expect(scrubText("short pw ab", ["ab"])).toBe("short pw ab"); // too short to scrub as free text
  });
});

// ---------------------------------------------------------------------------------------------------------
// REST: /api/v1/settings and /api/v1/diagnostics
// ---------------------------------------------------------------------------------------------------------

const TOKEN = "diagnostics-test-token-0123456789";
const AUTH = { authorization: `Bearer ${TOKEN}` };

function makeServer(extra: Partial<ConstructorParameters<typeof DaemonApiServer>[1]> = {}) {
  const state = new StateStore();
  const settings = new SettingsStore({ file: path.join(dir, "state", "settings.json"), debounceMs: 10_000 });
  const api = new DaemonApiServer(
    { server: { host: "127.0.0.1", port: 0, auth_token: TOKEN } },
    {
      state,
      apps: { launch: vi.fn() },
      input: { routeKey: vi.fn(), sendText: vi.fn() },
      vpn: { connect: vi.fn(), disconnect: vi.fn() },
      ambilight: { applyState: vi.fn(), handleTvStandby: vi.fn(), handleTvWake: vi.fn() },
      cec: { powerOnTv: vi.fn(), standbyTv: vi.fn() },
      settings,
      ...extra,
    },
  );
  return { api, settings };
}

describe("GET/PATCH /api/v1/settings", () => {
  const servers: DaemonApiServer[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => s.stop()));
  });

  it("require auth (401) like every /api/v1 route", async () => {
    const { api } = makeServer();
    servers.push(api);
    expect((await api.app.inject({ method: "GET", url: "/api/v1/settings" })).statusCode).toBe(401);
    const patch = await api.app.inject({
      method: "PATCH",
      url: "/api/v1/settings",
      payload: { ui: { language: "en" } },
    });
    expect(patch.statusCode).toBe(401);
    expect((await api.app.inject({ method: "GET", url: "/api/v1/diagnostics" })).statusCode).toBe(401);
  });

  it("GET returns the settings, PATCH validates, persists immediately and returns the result", async () => {
    const { api, settings } = makeServer();
    servers.push(api);
    const get = await api.app.inject({ method: "GET", url: "/api/v1/settings", headers: AUTH });
    expect(get.statusCode).toBe(200);
    expect(get.json()).toMatchObject({ ok: true, settings: { schema_version: 1, ui: { language: "de" } } });

    const res = await api.app.inject({
      method: "PATCH",
      url: "/api/v1/settings",
      headers: AUTH,
      payload: { ui: { language: "en" }, trailers: { start_muted: false } },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().settings).toMatchObject({ ui: { language: "en" }, trailers: { start_muted: false } });
    // flushed despite the 10 s debounce
    expect(JSON.parse(readFileSync(settings.file, "utf8")).ui.language).toBe("en");
  });

  it("PATCH rejects invalid fields/types with 400 validation_error and changes nothing", async () => {
    const { api, settings } = makeServer();
    servers.push(api);
    for (const payload of [{ ui: { language: "fr" } }, { ui: { nope: 1 } }, { api_token: "x" }, [1, 2]]) {
      const res = await api.app.inject({ method: "PATCH", url: "/api/v1/settings", headers: AUTH, payload });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(res.json()).toMatchObject({ ok: false, error: "validation_error" });
      expect(Array.isArray(res.json().details)).toBe(true);
    }
    const bad = await api.app.inject({
      method: "PATCH",
      url: "/api/v1/settings",
      headers: { ...AUTH, "content-type": "application/json" },
      payload: "{broken",
    });
    expect(bad.statusCode).toBe(400);
    expect(settings.get().ui.language).toBe("de");
  });

  it("503 when the server has no settings/diagnostics provider", async () => {
    const { api } = makeServer({ settings: undefined });
    servers.push(api);
    expect((await api.app.inject({ method: "GET", url: "/api/v1/settings", headers: AUTH })).json()).toMatchObject({
      error: "settings_unavailable",
    });
    const diag = await api.app.inject({ method: "GET", url: "/api/v1/diagnostics", headers: AUTH });
    expect(diag.statusCode).toBe(503);
  });
});

describe("GET /api/v1/diagnostics (createDaemon end to end)", () => {
  const daemons: QouchPotatoDaemon[] = [];
  afterEach(async () => {
    await Promise.all(daemons.splice(0).map((d) => d.stop()));
  });

  it("reports install/runtime facts and secret names, never secret values", async () => {
    const base = loadConfig();
    const secrets = new MemorySecretStore({
      "jellyfin.api_key": "jf-secret-value-123456",
      "tmdb.read_access_token": "tmdb-secret-value-123456",
    });
    const logger = createLogger({ env: {}, console: false, fileLogging: false });
    const d = createDaemon({
      config: {
        ...base,
        server: { ...base.server, host: "127.0.0.1", port: 0, auth_token: TOKEN },
        cec: { ...base.cec, enabled: false },
        hyperion: { ...base.hyperion, enabled: false },
        mqtt: { ...base.mqtt, enabled: false },
        vpn: { ...base.vpn, mode: "nordvpn_cli" as const },
      },
      simulate: true,
      autoLaunch: false,
      staticUi: {},
      env: {},
      dataDir: path.join(dir, "data"),
      secretStore: secrets,
      logger,
      closeLoggerOnStop: true,
    });
    daemons.push(d);
    const info = await d.start();
    // Errors that mention secrets (in text and fields) end up in the ring buffer – redacted.
    logger.addRedactedValues(["jf-secret-value-123456"]);
    logger.error(`[media] jellyfin rejected key jf-secret-value-123456 (token ${TOKEN})`, {
      api_key: "tmdb-secret-value-123456",
    });

    const unauth = await fetch(`${info.url}/api/v1/diagnostics`);
    expect(unauth.status).toBe(401);
    const res = await fetch(`${info.url}/api/v1/diagnostics`, {
      headers: { ...AUTH, cookie: "session=jf-secret-value-123456", "x-api-key": "tmdb-secret-value-123456" },
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    const { diagnostics } = JSON.parse(text);
    expect(diagnostics).toMatchObject({
      version: DAEMON_VERSION,
      install_mode: process.platform === "win32" ? "user" : "dev",
      data_dir: path.join(dir, "data"),
      config_path: "(inline config)",
      secret_backend: "memory",
      simulate: true,
      node_version: process.version,
      platform: process.platform,
      configured_secrets: ["jellyfin.api_key", "tmdb.read_access_token"],
    });
    expect(diagnostics.uptime_s).toBeGreaterThanOrEqual(0);
    expect(diagnostics.services).toMatchObject({
      api: { auth_enabled: true },
      cec: { status: "disabled" },
      mqtt: { enabled: false },
      vpn: { mode: "nordvpn_cli", connected: false },
    });
    expect(diagnostics.recent_errors.at(-1)).toMatchObject({ level: "error", component: "media" });
    for (const secret of ["jf-secret-value-123456", "tmdb-secret-value-123456", TOKEN]) {
      expect(text).not.toContain(secret);
    }
    expect(DAEMON_VERSION).toMatch(/^\d+\.\d+\.\d+/);

    // Settings are wired too and flushed on stop.
    const patch = await fetch(`${info.url}/api/v1/settings`, {
      method: "PATCH",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({ music: { enabled: true } }),
    });
    expect(patch.status).toBe(200);
    await d.settings.patch({ ui: { language: "en" } }); // debounced, written by stop()
    await d.stop();
    const saved = JSON.parse(readFileSync(path.join(dir, "data", "state", "settings.json"), "utf8"));
    expect(saved).toMatchObject({ music: { enabled: true }, ui: { language: "en" } });
    expect(JSON.stringify(saved)).not.toContain(TOKEN);
  });
});
