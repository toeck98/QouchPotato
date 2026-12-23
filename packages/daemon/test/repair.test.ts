import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseArgs, USAGE } from "../src/cli.js";
import {
  type AclRepairHook,
  aclRepairCommands,
  createIcaclsAclRepairHook,
  DATA_DIR_KEYS,
  formatRepairSummary,
  getDataDirs,
  runRepair,
} from "../src/index.js";

const posixIt = it.skipIf(process.platform === "win32");
const modeOf = (p: string): number => statSync(p).mode & 0o777;
const FIXED_NOW = new Date("2026-12-23T20:41:00.000Z");
const STAMP = "2026-12-23T20-41-00-000Z";

let dir: string;
let dataDir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "qp-repair-"));
  dataDir = path.join(dir, "data");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Repair with an isolated install dir (no install.json unless a test writes one). */
const repair = (extra: Parameters<typeof runRepair>[0] = {}) =>
  runRepair({ installDir: dir, env: {}, now: () => FIXED_NOW, dataDir, ...extra });

describe("runRepair: data directories", () => {
  it("recreates all 12 standard sub directories and reports them", async () => {
    const s = await repair();
    expect(s.ok).toBe(true);
    expect(s.dataDir).toBe(dataDir);
    expect(DATA_DIR_KEYS).toHaveLength(12);
    const dirs = getDataDirs(dataDir);
    for (const key of DATA_DIR_KEYS) expect(existsSync(dirs[key])).toBe(true);
    expect(s.createdDirs).toEqual([dataDir, ...DATA_DIR_KEYS.map((k) => dirs[k])]);
    expect(s.errors).toEqual([]);
  });

  it("only reports directories that were actually missing (idempotent)", async () => {
    await repair();
    const dirs = getDataDirs(dataDir);
    rmSync(dirs.cacheTrailers, { recursive: true });
    rmSync(dirs.logs, { recursive: true });
    const s = await repair();
    expect(s.ok).toBe(true);
    expect(s.createdDirs).toEqual([dirs.cacheTrailers, dirs.logs]);
    expect((await repair()).createdDirs).toEqual([]);
  });

  it("uses install.json (mode + data_dir) when no --data-dir is given", async () => {
    writeFileSync(
      path.join(dir, "install.json"),
      `\uFEFF${JSON.stringify({ schema_version: 1, mode: "user", data_dir: "data", installer_version: "0.2.6" })}`,
    );
    const s = await runRepair({ installDir: dir, env: {}, now: () => FIXED_NOW });
    expect(s).toMatchObject({ ok: true, mode: "user", dataDir });
    expect(existsSync(getDataDirs(dataDir).secrets)).toBe(true);
  });

  it("reports a corrupt install.json as an error and never rewrites it", async () => {
    const file = path.join(dir, "install.json");
    writeFileSync(file, "{ not json");
    const withoutDataDir = await runRepair({ installDir: dir, env: {} });
    expect(withoutDataDir.ok).toBe(false);
    expect(withoutDataDir.errors.join("\n")).toMatch(/Invalid JSON in install metadata/);
    expect(withoutDataDir.errors.join("\n")).toMatch(/pass --data-dir/);
    expect(existsSync(dataDir)).toBe(false);

    // With an explicit data dir the data directory is still repaired, but the run is not "ok".
    const withDataDir = await repair();
    expect(withDataDir.ok).toBe(false);
    expect(withDataDir.createdDirs.length).toBe(13);
    expect(readFileSync(file, "utf8")).toBe("{ not json");
  });

  it("rejects schema-invalid install.json values", async () => {
    writeFileSync(path.join(dir, "install.json"), JSON.stringify({ schema_version: 2, mode: "user" }));
    const s = await repair();
    expect(s.ok).toBe(false);
    expect(s.errors[0]).toMatch(/schema_version/);
  });

  it("warns when CLI flags override install.json", async () => {
    writeFileSync(path.join(dir, "install.json"), JSON.stringify({ mode: "system", data_dir: "elsewhere" }));
    const s = await repair({ mode: "user" });
    expect(s.ok).toBe(true);
    expect(s.mode).toBe("user");
    expect(s.warnings.join("\n")).toMatch(/install mode overridden/);
    expect(s.warnings.join("\n")).toMatch(/data directory overridden \(option\)/);
  });
});

describe("runRepair: settings.json", () => {
  const seed = () => {
    const dirs = getDataDirs(dataDir);
    mkdirSync(dirs.state, { recursive: true });
    mkdirSync(dirs.secrets, { recursive: true });
    writeFileSync(path.join(dirs.secrets, "api-token"), "fixture-token-value\n");
    writeFileSync(path.join(dirs.secrets, "jellyfin.api_key.secret"), "fixture-secret-value");
    const devices = JSON.stringify({ version: 1, devices: [] });
    writeFileSync(path.join(dirs.state, "devices.json"), devices);
    return { dirs, devices, settings: path.join(dirs.state, "settings.json") };
  };

  it("moves corrupt JSON aside (settings.json.bak-<ts>) and keeps secrets/ and devices.json untouched", async () => {
    const { dirs, devices, settings } = seed();
    writeFileSync(settings, "{ broken");
    const s = await repair();
    expect(s.ok).toBe(true);
    expect(existsSync(settings)).toBe(false);
    const backup = `${settings}.bak-${STAMP}`;
    expect(readFileSync(backup, "utf8")).toBe("{ broken");
    expect(s.warnings.join("\n")).toContain(backup);
    expect(s.warnings.join("\n")).toMatch(/not valid JSON/);
    expect(readdirSync(dirs.secrets).sort()).toEqual(["api-token", "jellyfin.api_key.secret"]);
    expect(readFileSync(path.join(dirs.secrets, "api-token"), "utf8")).toBe("fixture-token-value\n");
    expect(readFileSync(path.join(dirs.state, "devices.json"), "utf8")).toBe(devices);
  });

  it("moves schema-invalid settings aside", async () => {
    const { settings } = seed();
    writeFileSync(settings, JSON.stringify({ schema_version: 1, ui: { nope: true }, bogus: 1 }));
    const s = await repair();
    expect(s.ok).toBe(true);
    expect(existsSync(`${settings}.bak-${STAMP}`)).toBe(true);
    expect(s.warnings.join("\n")).toMatch(/invalid settings/);
  });

  it("leaves valid, migratable and newer-version settings alone", async () => {
    const { settings } = seed();
    writeFileSync(settings, JSON.stringify({ schema_version: 1 }));
    expect((await repair()).warnings).toEqual([]);
    writeFileSync(settings, JSON.stringify({}));
    expect((await repair()).warnings).toEqual([]);
    expect(existsSync(settings)).toBe(true);

    writeFileSync(settings, JSON.stringify({ schema_version: 99 }));
    const s = await repair();
    expect(s.ok).toBe(true);
    expect(s.warnings.join("\n")).toMatch(/newer version/);
    expect(readFileSync(settings, "utf8")).toBe(JSON.stringify({ schema_version: 99 }));
  });

  it("does nothing when settings.json does not exist", async () => {
    const s = await repair();
    expect(s.warnings).toEqual([]);
    expect(existsSync(path.join(getDataDirs(dataDir).state, "settings.json"))).toBe(false);
  });
});

describe("runRepair: permissions", () => {
  posixIt("tightens secrets/ to 0700 and secret, device and log files to 0600", async () => {
    const dirs = getDataDirs(dataDir);
    for (const d of [dirs.secrets, dirs.state, dirs.logs]) mkdirSync(d, { recursive: true });
    const token = path.join(dirs.secrets, "api-token");
    const devices = path.join(dirs.state, "devices.json");
    const log = path.join(dirs.logs, "daemon-2026-12-23.log");
    const settings = path.join(dirs.state, "settings.json");
    for (const f of [token, devices, log]) writeFileSync(f, "x");
    writeFileSync(settings, JSON.stringify({ schema_version: 1 }));
    for (const f of [token, devices, log, settings]) chmodSync(f, 0o644);
    chmodSync(dirs.secrets, 0o755);

    const s = await repair();
    expect(s.ok).toBe(true);
    expect(modeOf(dirs.secrets)).toBe(0o700);
    for (const f of [token, devices, log]) expect(modeOf(f)).toBe(0o600);
    expect(modeOf(settings)).toBe(0o644); // not a secret
    expect(s.permissionFixes.join("\n")).toContain(token);
    expect(s.permissionFixes.join("\n")).toContain(devices);
    expect(s.permissionFixes.join("\n")).toContain(log);
    expect((await repair()).permissionFixes).toEqual([]);
  });

  posixIt("never follows symlinks inside secrets/", async () => {
    const dirs = getDataDirs(dataDir);
    mkdirSync(dirs.secrets, { recursive: true });
    const outside = path.join(dir, "outside.txt");
    writeFileSync(outside, "x");
    chmodSync(outside, 0o644);
    symlinkSync(outside, path.join(dirs.secrets, "link"));
    await repair();
    expect(modeOf(outside)).toBe(0o644);
  });

  it("invokes the ACL hook only for Windows system installs", async () => {
    const calls: string[] = [];
    const hook: AclRepairHook = (ctx) => {
      calls.push(`${ctx.mode}:${ctx.dirs.secrets}`);
      return { fixes: ["acl ok"], warnings: ["not elevated"] };
    };
    const fakeWin = { platform: "win32" as const, dataDir: "C:\\QP\\data", installJsonPath: null };
    const fs = {
      existsSync: () => true,
      mkdirSync: () => undefined,
      statSync: () => ({ mode: 0o700 }),
      lstatSync: () => ({ mode: 0o700, isFile: () => false, isDirectory: () => true }),
      chmodSync: () => undefined,
      readFileSync: () => {
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      },
      renameSync: () => undefined,
      readdirSync: () => [],
    } as unknown as NonNullable<Parameters<typeof runRepair>[0]>["fs"];

    const sys = await runRepair({ ...fakeWin, mode: "system", env: {}, fs, aclRepairHook: hook });
    expect(sys).toMatchObject({ ok: true, mode: "system", permissionFixes: ["acl ok"], warnings: ["not elevated"] });
    expect(calls).toEqual(["system:C:\\QP\\data\\secrets"]);

    const user = await runRepair({ ...fakeWin, mode: "user", env: {}, fs, aclRepairHook: hook });
    expect(user.ok).toBe(true);
    expect(calls).toHaveLength(1);

    const noHook = await runRepair({ ...fakeWin, mode: "system", env: {}, fs });
    expect(noHook.warnings.join("\n")).toMatch(/ACLs .* not checked/);

    const throwing = await runRepair({
      ...fakeWin,
      mode: "system",
      env: {},
      fs,
      aclRepairHook: () => {
        throw new Error("boom");
      },
    });
    expect(throwing.ok).toBe(true);
    expect(throwing.warnings.join("\n")).toMatch(/ACL repair failed: boom/);
  });
});

describe("icacls ACL hook", () => {
  const dirs = getDataDirs("C:\\ProgramData\\QouchPotato", "win32");

  it("builds argument arrays (no shell strings) with well-known SIDs", () => {
    const cmds = aclRepairCommands(dirs);
    expect(cmds.map((c) => c.dir)).toEqual([dirs.secrets, dirs.updates, dirs.vpn]);
    for (const c of cmds) {
      expect(c.args[0]).toBe(c.dir);
      expect(c.args).toContain("/inheritance:r");
      expect(c.args).toContain("*S-1-5-18:(OI)(CI)F");
      expect(c.args).toContain("*S-1-5-32-544:(OI)(CI)F");
      expect(c.args).not.toContain("/T");
    }
    expect(cmds[1]?.args).toContain("*S-1-5-32-545:(OI)(CI)RX");
    expect(cmds[0]?.args.join(" ")).not.toMatch(/S-1-5-32-545/);
  });

  it("runs icacls.exe per directory and turns failures into warnings", async () => {
    const runs: { file: string; args: readonly string[] }[] = [];
    const hook = createIcaclsAclRepairHook({
      env: { SystemRoot: "C:\\Windows" },
      execFile: async (file, args) => {
        runs.push({ file, args });
        if (args[0] === dirs.vpn) throw new Error("Access is denied.");
      },
    });
    const r = await hook({ mode: "system", dataDir: dirs.root, dirs });
    expect(runs.map((x) => x.file)).toEqual(Array(3).fill("C:\\Windows\\System32\\icacls.exe"));
    expect(r.fixes).toHaveLength(2);
    expect(r.warnings).toEqual([expect.stringMatching(/vpn.*Access is denied/)]);
  });
});

describe("repair CLI", () => {
  it("parses the repair sub command and its flags", () => {
    expect(parseArgs(["repair"])).toEqual({ command: "repair" });
    expect(parseArgs(["repair", "--data-dir", "/x", "--install-mode", "user", "--json"])).toEqual({
      command: "repair",
      dataDir: "/x",
      installMode: "user",
      json: true,
    });
    expect(parseArgs(["repair", "--data-dir=/y", "--install-mode=system", "-h"])).toEqual({
      command: "repair",
      dataDir: "/y",
      installMode: "system",
      help: true,
    });
  });

  it("rejects run-only flags, bad modes and a misplaced sub command", () => {
    expect(() => parseArgs(["repair", "--simulate"])).toThrow(/not supported by "repair"/);
    expect(() => parseArgs(["repair", "--config", "a.yaml"])).toThrow(/not supported by "repair"/);
    expect(() => parseArgs(["repair", "--install-mode", "root"])).toThrow(/--install-mode must be one of/);
    expect(() => parseArgs(["repair", "--data-dir"])).toThrow(/--data-dir requires a directory/);
    expect(() => parseArgs(["--simulate", "repair"])).toThrow(/must be the first argument/);
    expect(() => parseArgs(["--json"])).toThrow(/Unknown argument/);
  });

  it("keeps the daemon flags unchanged", () => {
    expect(parseArgs([])).toEqual({});
    expect(parseArgs(["--config", "c.yaml", "--data-dir=/d", "--install-mode", "dev", "--simulate", "--help"])).toEqual(
      { configPath: "c.yaml", dataDir: "/d", installMode: "dev", simulate: true, help: true },
    );
    expect(USAGE).toMatch(/qouchpotato-daemon repair \[--data-dir <dir>\]/);
  });

  it("formats a concise summary", async () => {
    const s = await repair();
    const text = formatRepairSummary(s);
    expect(text).toMatch(/^QouchPotato repair: OK/);
    expect(text).toContain(`data dir:  ${dataDir}`);
    expect(text).toContain("13 directories");
    expect(formatRepairSummary({ ...s, ok: false, errors: ["bad"] })).toMatch(/FAILED[\s\S]*error: {3}bad/);
  });
});
