import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  API_TOKEN_BYTES,
  API_TOKEN_ENV,
  createDaemon,
  defaultApiTokenPath,
  generateApiToken,
  loadConfig,
  loadOrCreateApiToken,
  resolveEffectiveApiToken,
  SimulatedWindowController,
  type CreateDaemonOptions,
  type QouchPotatoDaemon,
} from "../src/index.js";
import { FakeAppRunner, waitFor } from "./helpers/fakes.js";

/** Auto-generated master API token: location, permissions, persistence, precedence and log hygiene. */

const posixIt = it.skipIf(process.platform === "win32");
const mode = (p: string): number => statSync(p).mode & 0o777;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "qp-token-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("defaultApiTokenPath", () => {
  it("Windows: %LOCALAPPDATA%\\QouchPotato\\secrets\\api-token, fallback <home>\\AppData\\Local", () => {
    expect(
      defaultApiTokenPath({
        platform: "win32",
        env: { LOCALAPPDATA: "C:\\Users\\tv\\AppData\\Local" },
        homedir: "C:\\Users\\tv",
      }),
    ).toBe("C:\\Users\\tv\\AppData\\Local\\QouchPotato\\secrets\\api-token");
    for (const env of [{}, { LOCALAPPDATA: "" }, { LOCALAPPDATA: "relative\\dir" }]) {
      expect(defaultApiTokenPath({ platform: "win32", env, homedir: "C:\\Users\\tv" })).toBe(
        "C:\\Users\\tv\\AppData\\Local\\QouchPotato\\secrets\\api-token",
      );
    }
  });

  it("Linux/macOS: $XDG_CONFIG_HOME/qouchpotato/secrets/api-token, fallback ~/.config (relative XDG ignored)", () => {
    for (const platform of ["linux", "darwin"] as const) {
      expect(defaultApiTokenPath({ platform, env: { XDG_CONFIG_HOME: "/xdg" }, homedir: "/home/tv" })).toBe(
        "/xdg/qouchpotato/secrets/api-token",
      );
      for (const env of [{}, { XDG_CONFIG_HOME: "" }, { XDG_CONFIG_HOME: "rel/conf" }]) {
        expect(defaultApiTokenPath({ platform, env, homedir: "/home/tv" })).toBe(
          "/home/tv/.config/qouchpotato/secrets/api-token",
        );
      }
    }
  });
});

describe("generateApiToken", () => {
  it("is 256 bit of crypto randomness, hex encoded", () => {
    const sizes: number[] = [];
    const token = generateApiToken((n) => {
      sizes.push(n);
      return Buffer.alloc(n, 0xab);
    });
    expect(sizes).toEqual([32]);
    expect(API_TOKEN_BYTES).toBe(32);
    expect(token).toBe("ab".repeat(32));
    const a = generateApiToken();
    const b = generateApiToken();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
  });
});

describe("loadOrCreateApiToken", () => {
  posixIt("creates the token file with 0600 inside a 0700 directory on first run", () => {
    const file = path.join(dir, "qouchpotato", "secrets", "api-token");
    const r = loadOrCreateApiToken(file);
    expect(r).toMatchObject({ path: file, created: true, warnings: [] });
    expect(r.token).toMatch(/^[0-9a-f]{64}$/);
    expect(readFileSync(file, "utf8")).toBe(`${r.token}\n`);
    expect(mode(file)).toBe(0o600);
    expect(mode(path.dirname(file))).toBe(0o700);
    expect(readdirSync(path.dirname(file))).toEqual(["api-token"]); // no temp files left behind
  });

  it("returns the persisted token on every later run (survives restarts)", () => {
    const file = path.join(dir, "secrets", "api-token");
    const first = loadOrCreateApiToken(file);
    const second = loadOrCreateApiToken(file);
    expect(second).toEqual({ token: first.token, path: file, created: false, warnings: [] });
  });

  it("accepts a hand-written token file (trimmed)", () => {
    const file = path.join(dir, "api-token");
    writeFileSync(file, "  my-own-very-long-token-value  \n", { mode: 0o600 });
    expect(loadOrCreateApiToken(file).token).toBe("my-own-very-long-token-value");
  });

  posixIt("tightens loose permissions of an existing directory and token file", () => {
    const secrets = path.join(dir, "secrets");
    mkdirSync(secrets, { mode: 0o755 });
    chmodSync(secrets, 0o755);
    const file = path.join(secrets, "api-token");
    writeFileSync(file, `${"a".repeat(64)}\n`);
    chmodSync(file, 0o644);
    const r = loadOrCreateApiToken(file);
    expect(r.created).toBe(false);
    expect(mode(file)).toBe(0o600);
    expect(mode(secrets)).toBe(0o700);
    expect(r.warnings).toHaveLength(2);
    expect(r.warnings.join(" ")).not.toContain("a".repeat(64));
  });

  it("replaces an empty or unusable token file with a fresh token", () => {
    const file = path.join(dir, "api-token");
    for (const content of ["", "   \n", "short", "has whitespace inside the token value"]) {
      writeFileSync(file, content);
      const r = loadOrCreateApiToken(file);
      expect(r.created).toBe(true);
      expect(r.token).toMatch(/^[0-9a-f]{64}$/);
      expect(r.warnings).toEqual([`replaced unusable token file ${file}`]);
    }
  });

  it("propagates unexpected read errors instead of silently overwriting the file", () => {
    const file = path.join(dir, "api-token");
    mkdirSync(file); // a directory where the file should be → EISDIR
    expect(() => loadOrCreateApiToken(file)).toThrow();
  });
});

describe("resolveEffectiveApiToken: QOUCHPOTATO_API_TOKEN > server.auth_token > token file", () => {
  const tokenPath = () => path.join(dir, "api-token");

  it("env wins over config and file; no file is touched", () => {
    const r = resolveEffectiveApiToken({
      env: { [API_TOKEN_ENV]: " env " },
      configToken: "cfg",
      tokenPath: tokenPath(),
    });
    expect(r).toEqual({ token: "env", source: "env", warnings: [] });
    expect(existsSync(tokenPath())).toBe(false);
  });

  it("config wins over the file", () => {
    const r = resolveEffectiveApiToken({
      env: { [API_TOKEN_ENV]: "  " },
      configToken: " cfg ",
      tokenPath: tokenPath(),
    });
    expect(r).toEqual({ token: "cfg", source: "config", warnings: [] });
    expect(existsSync(tokenPath())).toBe(false);
  });

  it("falls back to the (generated) token file", () => {
    const r = resolveEffectiveApiToken({ env: {}, configToken: "", tokenPath: tokenPath() });
    expect(r).toMatchObject({ source: "file", path: tokenPath(), created: true });
    expect(r.token).toBe(readFileSync(tokenPath(), "utf8").trim());
  });

  it("uses the per-user config dir from the given env for the default location", () => {
    // The temp dir is a real host path: on Windows it is not POSIX-absolute (XDG would ignore it), so the
    // platform has to match the host. Pure string cases for both platforms live in `defaultApiTokenPath` above.
    const win = process.platform === "win32";
    const env = win ? { LOCALAPPDATA: dir } : { XDG_CONFIG_HOME: dir };
    const r = resolveEffectiveApiToken({ env, platform: process.platform });
    expect(r.path).toBe(path.join(dir, win ? "QouchPotato" : "qouchpotato", "secrets", "api-token"));
    expect(existsSync(r.path!)).toBe(true);
  });

  it("allow_insecure_no_auth only disables auth when no explicit token exists, and never creates a file", () => {
    expect(resolveEffectiveApiToken({ env: {}, allowInsecureNoAuth: true, tokenPath: tokenPath() })).toEqual({
      token: "",
      source: "disabled",
      warnings: [],
    });
    expect(existsSync(tokenPath())).toBe(false);
    expect(
      resolveEffectiveApiToken({ env: {}, configToken: "cfg", allowInsecureNoAuth: true, tokenPath: tokenPath() }),
    ).toMatchObject({ token: "cfg", source: "config" });
  });
});

// ---------------------------------------------------------------------------------------------------------
// createDaemon: secure default end to end
// ---------------------------------------------------------------------------------------------------------

const daemons: QouchPotatoDaemon[] = [];
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const ws of sockets.splice(0)) {
    ws.on("error", () => {});
    ws.terminate();
  }
  await Promise.all(daemons.splice(0).map((d) => d.stop()));
});

/** Default config (no token, no insecure flag) with the token location under `XDG_CONFIG_HOME=<dir>`. */
function boot(opts: CreateDaemonOptions & { authToken?: string } = {}) {
  const base = loadConfig();
  const lines: string[] = [];
  const record = (m: string) => lines.push(m);
  const log = { info: vi.fn(record), warn: vi.fn(record), error: vi.fn(record) };
  const { authToken, ...rest } = opts;
  const d = createDaemon({
    config: {
      ...base,
      server: { ...base.server, host: "127.0.0.1", port: 0, ...(authToken ? { auth_token: authToken } : {}) },
      cec: { ...base.cec, enabled: false },
      hyperion: { ...base.hyperion, enabled: false },
      mqtt: { ...base.mqtt, enabled: false },
      vpn: { ...base.vpn, mode: "nordvpn_cli" as const },
    },
    simulate: true,
    autoLaunch: false,
    staticUi: {},
    env: { XDG_CONFIG_HOME: dir, LOCALAPPDATA: dir },
    logger: log,
    ...rest,
  });
  daemons.push(d);
  return { d, lines };
}

async function wsStatus(url: string, query = ""): Promise<number> {
  const ws = new WebSocket(`${url.replace(/^http/, "ws")}/ws${query}`);
  sockets.push(ws);
  return new Promise((resolve, reject) => {
    ws.once("open", () => resolve(101));
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    ws.once("error", reject);
  });
}

describe("createDaemon: authentication is on by default", () => {
  const expectedFile = () => defaultApiTokenPath({ env: { XDG_CONFIG_HOME: dir, LOCALAPPDATA: dir } });

  it("generates a token on first start, requires it on /api/v1/* and /ws, keeps /health open", async () => {
    const { d, lines } = boot();
    expect(d.apiToken).toEqual({ source: "file", path: expectedFile(), created: true });
    const token = readFileSync(expectedFile(), "utf8").trim();
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    const info = await d.start();
    expect(d.api.authEnabled).toBe(true);

    expect((await fetch(`${info.url}/health`)).status).toBe(200);
    for (const p of ["/api/v1/state", "/api/v1/does-not-exist"]) {
      expect((await fetch(`${info.url}${p}`)).status, p).toBe(401);
    }
    const power = await fetch(`${info.url}/api/v1/system/power`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "poweroff" }),
    });
    expect(power.status).toBe(401);
    expect((await fetch(`${info.url}/api/v1/state`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(
      200,
    );
    expect(await wsStatus(info.url)).toBe(401);
    expect(await wsStatus(info.url, "?token=wrong")).toBe(401);
    expect(await wsStatus(info.url, `?token=${token}`)).toBe(101);

    // Only the location is logged – never the token.
    expect(lines).toContain(`[api] generated a new API token, stored at ${expectedFile()}`);
    expect(lines.join("\n")).not.toContain(token);
  });

  it("reuses the persisted token after a restart", async () => {
    const first = boot();
    await first.d.start();
    const token = readFileSync(expectedFile(), "utf8").trim();
    await first.d.stop();

    const second = boot();
    expect(second.d.apiToken).toEqual({ source: "file", path: expectedFile(), created: false });
    const info = await second.d.start();
    expect((await fetch(`${info.url}/api/v1/state`, { headers: { "x-api-token": token } })).status).toBe(200);
    expect(second.lines).toContain(`[api] using the API token stored at ${expectedFile()}`);
    expect(second.lines.join("\n")).not.toContain(token);
  });

  it("hands the generated token to the kiosk launcher", async () => {
    const windows = new SimulatedWindowController();
    const runner = new FakeAppRunner(windows);
    const { d } = boot({
      windows,
      appRunner: runner,
      autoLaunch: true,
      appOptions: { windowTimeoutMs: 50, windowPollMs: 5, autoStartFocusGuard: false },
    });
    const token = readFileSync(expectedFile(), "utf8").trim();
    await d.start();
    await waitFor(() => runner.spawned.length === 1);
    expect(runner.spawned[0]!.args).toContain(`--app=http://127.0.0.1:8080/?token=${token}`);
  });

  it("precedence on a running daemon: env > config > file", async () => {
    // file exists from an earlier start …
    boot();
    const fileToken = readFileSync(expectedFile(), "utf8").trim();

    const cfg = boot({ authToken: "config-token-123" });
    expect(cfg.d.apiToken).toEqual({ source: "config" });
    const cfgInfo = await cfg.d.start();
    const get = (url: string, token: string) => fetch(`${url}/api/v1/state`, { headers: { "x-api-token": token } });
    expect((await get(cfgInfo.url, "config-token-123")).status).toBe(200);
    expect((await get(cfgInfo.url, fileToken)).status).toBe(401);
    expect(cfg.lines.join("\n")).not.toContain("config-token-123");

    const env = boot({
      authToken: "config-token-123",
      env: { XDG_CONFIG_HOME: dir, [API_TOKEN_ENV]: "env-token-456" },
    });
    expect(env.d.apiToken).toEqual({ source: "env" });
    const envInfo = await env.d.start();
    expect((await get(envInfo.url, "env-token-456")).status).toBe(200);
    expect((await get(envInfo.url, "config-token-123")).status).toBe(401);
    expect((await get(envInfo.url, fileToken)).status).toBe(401);
    expect(env.lines.join("\n")).not.toContain("env-token-456");
  });
});
