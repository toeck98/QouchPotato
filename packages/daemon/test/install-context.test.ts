import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DATA_DIR_KEYS,
  DEFAULT_CONFIG_PATH,
  defaultApiTokenPath,
  defaultDataDir,
  ensureDataDirs,
  getDataDirs,
  InstallContextError,
  parseInstallJson,
  readInstallJson,
  resolveConfigPath,
  resolveInstallContext,
} from "../src/index.js";

const posixIt = it.skipIf(process.platform === "win32");
const mode = (p: string): number => statSync(p).mode & 0o777;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "qp-install-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const writeInstallJson = (content: unknown, file = path.join(dir, "install.json")): string => {
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  return file;
};

describe("defaultDataDir per mode", () => {
  const winEnv = { ProgramData: "D:\\ProgramData", LOCALAPPDATA: "C:\\Users\\tv\\AppData\\Local" };

  it("Windows: system → %ProgramData%, user/dev → %LOCALAPPDATA% (fallbacks for missing/relative values)", () => {
    const o = { platform: "win32" as const, env: winEnv, homedir: "C:\\Users\\tv" };
    expect(defaultDataDir("system", o)).toBe("D:\\ProgramData\\QouchPotato");
    expect(defaultDataDir("user", o)).toBe("C:\\Users\\tv\\AppData\\Local\\QouchPotato");
    expect(defaultDataDir("dev", o)).toBe("C:\\Users\\tv\\AppData\\Local\\QouchPotato");
    const bare = { platform: "win32" as const, env: { LOCALAPPDATA: "relative" }, homedir: "C:\\Users\\tv" };
    expect(defaultDataDir("system", bare)).toBe("C:\\ProgramData\\QouchPotato");
    expect(defaultDataDir("user", bare)).toBe("C:\\Users\\tv\\AppData\\Local\\QouchPotato");
  });

  it("POSIX: dev/user → $XDG_CONFIG_HOME/qouchpotato (fallback ~/.config), system → /var/lib/qouchpotato", () => {
    const o = { platform: "linux" as const, env: { XDG_CONFIG_HOME: "/xdg" }, homedir: "/home/tv" };
    expect(defaultDataDir("dev", o)).toBe("/xdg/qouchpotato");
    expect(defaultDataDir("user", o)).toBe("/xdg/qouchpotato");
    expect(defaultDataDir("system", o)).toBe("/var/lib/qouchpotato");
    expect(defaultDataDir("dev", { ...o, env: { XDG_CONFIG_HOME: "rel" } })).toBe("/home/tv/.config/qouchpotato");
  });

  it("stays backward compatible with the PR 03 token file location", () => {
    for (const [platform, env, home] of [
      ["win32", { LOCALAPPDATA: "C:\\Users\\tv\\AppData\\Local" }, "C:\\Users\\tv"],
      ["win32", {}, "C:\\Users\\tv"],
      ["linux", { XDG_CONFIG_HOME: "/xdg" }, "/home/tv"],
      ["darwin", {}, "/Users/tv"],
    ] as const) {
      const ctx = resolveInstallContext({ platform, env, homedir: home, installJsonPath: null });
      const p = platform === "win32" ? path.win32 : path.posix;
      expect(p.join(ctx.dirs.secrets, "api-token")).toBe(defaultApiTokenPath({ platform, env, homedir: home }));
    }
  });
});

describe("resolveInstallContext", () => {
  const base = { homedir: "/home/tv", env: { XDG_CONFIG_HOME: "/xdg" } };

  it("defaults: user on Windows, dev elsewhere (no install.json)", () => {
    const win = resolveInstallContext({ platform: "win32", env: { LOCALAPPDATA: "C:\\L" }, installJsonPath: null });
    expect(win).toMatchObject({ mode: "user", modeSource: "default", dataDir: "C:\\L\\QouchPotato", install: null });
    expect(win.dirs.secrets).toBe("C:\\L\\QouchPotato\\secrets");
    const linux = resolveInstallContext({ ...base, platform: "linux", installJsonPath: null });
    expect(linux).toMatchObject({
      mode: "dev",
      modeSource: "default",
      dataDir: "/xdg/qouchpotato",
      dataDirSource: "default",
    });
    expect(linux.dirs.cacheYtDlp).toBe("/xdg/qouchpotato/cache/yt-dlp");
  });

  it("explicit mode and data dir win over env, env wins over install.json", () => {
    const file = writeInstallJson({ schema_version: 1, mode: "system", data_dir: "/from/install-json" });
    const env = { ...base.env, QOUCHPOTATO_INSTALL_MODE: "user", QOUCHPOTATO_DATA_DIR: "/from/env" };
    const fromEnv = resolveInstallContext({ ...base, env, platform: "linux", installJsonPath: file });
    expect(fromEnv).toMatchObject({ mode: "user", modeSource: "env", dataDir: "/from/env", dataDirSource: "env" });
    const explicit = resolveInstallContext({
      ...base,
      env,
      platform: "linux",
      installJsonPath: file,
      mode: "dev",
      dataDir: "/from/option",
    });
    expect(explicit).toMatchObject({
      mode: "dev",
      modeSource: "option",
      dataDir: "/from/option",
      dataDirSource: "option",
    });
  });

  it("install.json provides mode and data_dir (relative to its directory)", () => {
    const file = writeInstallJson({
      schema_version: 1,
      mode: "system",
      data_dir: "data",
      installed_at: "2026-12-01T10:00:00Z",
      installer_version: "0.3.0",
      channel: "beta",
      broker_pipe: "\\\\.\\pipe\\qouchpotato-broker",
    });
    const ctx = resolveInstallContext({ platform: process.platform, env: {}, installJsonPath: file });
    expect(ctx).toMatchObject({ mode: "system", modeSource: "install_json", dataDirSource: "install_json" });
    expect(ctx.dataDir).toBe(path.join(dir, "data"));
    expect(ctx.install).toMatchObject({ channel: "beta", installer_version: "0.3.0" });
    expect(ctx.warnings).toEqual([]);
  });

  it("install.json without data_dir falls back to the mode default (system → ProgramData)", () => {
    const file = writeInstallJson({ mode: "system" });
    const ctx = resolveInstallContext({ platform: "win32", env: { ProgramData: "C:\\PD" }, installJsonPath: file });
    expect(ctx).toMatchObject({ mode: "system", dataDir: "C:\\PD\\QouchPotato", dataDirSource: "default" });
    expect(ctx.install).toMatchObject({ schema_version: 1, channel: "stable" });
  });

  it("finds install.json in the install dir (option or QOUCHPOTATO_INSTALL_DIR)", () => {
    writeInstallJson({ mode: "user", data_dir: path.join(dir, "d") });
    expect(resolveInstallContext({ env: {}, installDir: dir }).installJsonPath).toBe(path.join(dir, "install.json"));
    const ctx = resolveInstallContext({ env: { QOUCHPOTATO_INSTALL_DIR: dir } });
    expect(ctx).toMatchObject({ mode: "user", dataDir: path.join(dir, "d"), installDir: dir });
  });

  it("rejects an invalid install mode from the env", () => {
    expect(() => resolveInstallContext({ env: { QOUCHPOTATO_INSTALL_MODE: "root" }, installJsonPath: null })).toThrow(
      InstallContextError,
    );
  });
});

describe("install.json parsing", () => {
  it("unknown keys are ignored with a warning", () => {
    const r = parseInstallJson(JSON.stringify({ mode: "user", future_field: 1 }), "install.json");
    expect(r.data.mode).toBe("user");
    expect(r.warnings).toEqual(["ignoring unknown keys in install.json: future_field"]);
  });

  it("invalid JSON, wrong types, unsupported schema_version and non-objects throw a clear InstallContextError", () => {
    const cases: [string, RegExp][] = [
      ["{not json", /Invalid JSON in install metadata/],
      ["[]", /must be a JSON object/],
      [JSON.stringify({ mode: "root" }), /mode/],
      [JSON.stringify({ mode: "user", schema_version: 2 }), /schema_version/],
      [JSON.stringify({ mode: "user", installed_at: "yesterday" }), /installed_at/],
      [JSON.stringify({ mode: "user", data_dir: 42 }), /data_dir/],
    ];
    for (const [text, re] of cases) {
      const file = writeInstallJson(text);
      let err: unknown;
      try {
        readInstallJson(file);
      } catch (e) {
        err = e;
      }
      expect(err, text).toBeInstanceOf(InstallContextError);
      expect((err as Error).message, text).toMatch(re);
      expect((err as InstallContextError).file).toBe(file);
      // resolveInstallContext surfaces the same error instead of silently ignoring the file.
      expect(() => resolveInstallContext({ env: {}, installJsonPath: file })).toThrow(InstallContextError);
    }
  });

  it("a missing install.json is fine", () => {
    expect(readInstallJson(path.join(dir, "missing.json"))).toBeNull();
  });
});

describe("getDataDirs / ensureDataDirs", () => {
  it("lists the 14 standard sub directories (platform-specific separators)", () => {
    expect(DATA_DIR_KEYS).toHaveLength(14);
    const win = getDataDirs("C:\\QP", "win32");
    expect(win).toMatchObject({
      root: "C:\\QP",
      config: "C:\\QP\\config",
      cacheImages: "C:\\QP\\cache\\images",
      cacheYtDlp: "C:\\QP\\cache\\yt-dlp",
      vpn: "C:\\QP\\vpn",
    });
    const posix = getDataDirs("/qp", "linux");
    expect(Object.values(posix).sort()).toEqual(
      [
        "/qp",
        "/qp/config",
        "/qp/state",
        "/qp/secrets",
        "/qp/cache/images",
        "/qp/cache/jellyfin-images",
        "/qp/cache/steam",
        "/qp/cache/immich",
        "/qp/cache/trailers",
        "/qp/cache/yt-dlp",
        "/qp/tools",
        "/qp/logs",
        "/qp/updates",
        "/qp/vpn",
        "/qp/backgrounds",
      ].sort(),
    );
  });

  it("creates all sub directories and is idempotent", () => {
    const ctx = resolveInstallContext({ dataDir: path.join(dir, "data"), env: {}, installJsonPath: null });
    const r = ensureDataDirs(ctx);
    for (const key of DATA_DIR_KEYS) expect(statSync(ctx.dirs[key]).isDirectory(), key).toBe(true);
    expect(r.warnings).toEqual([]);
    expect(ensureDataDirs(ctx).warnings).toEqual([]);
  });

  posixIt("enforces 0700 on secrets, also for an existing loose directory", () => {
    const dirs = getDataDirs(path.join(dir, "data"));
    ensureDataDirs(dirs);
    expect(mode(dirs.secrets)).toBe(0o700);
    chmodSync(dirs.secrets, 0o755);
    const r = ensureDataDirs(dirs);
    expect(mode(dirs.secrets)).toBe(0o700);
    expect(r.warnings).toEqual([`tightened permissions of ${dirs.secrets} to 0700`]);
  });
});

describe("resolveConfigPath: --config > QOUCHPOTATO_CONFIG > <dataDir>/config/config.yaml > default", () => {
  it("follows the precedence", () => {
    const dataDir = path.join(dir, "data");
    const inData = path.join(dataDir, "config", "config.yaml");
    expect(resolveConfigPath({ env: {}, dataDir })).toEqual({
      path: DEFAULT_CONFIG_PATH,
      override: undefined,
      source: "default",
    });
    mkdirSync(path.dirname(inData), { recursive: true });
    writeFileSync(inData, "server: {}\n");
    expect(existsSync(inData)).toBe(true);
    expect(resolveConfigPath({ env: {}, dataDir })).toEqual({ path: inData, override: inData, source: "data_dir" });
    const env = { QOUCHPOTATO_CONFIG: "/etc/qp/env.yaml" };
    expect(resolveConfigPath({ env, dataDir })).toMatchObject({ path: "/etc/qp/env.yaml", source: "env" });
    expect(resolveConfigPath({ env, dataDir, cliPath: "/cli.yaml" })).toEqual({
      path: "/cli.yaml",
      override: "/cli.yaml",
      source: "cli",
    });
  });
});
