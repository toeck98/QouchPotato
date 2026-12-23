import { execFile } from "node:child_process";
import * as nodeFs from "node:fs";
import path from "node:path";
import { SETTINGS_SCHEMA_VERSION, settingsSchema } from "@qouchpotato/protocol";
import { DEVICES_FILE_MODE, DEVICES_FILE_NAME } from "../security/pairing.js";
import {
  DATA_DIR_ENV,
  DATA_DIR_KEYS,
  type DataDirs,
  ensureDataDirs,
  type InstallContext,
  InstallContextError,
  type InstallMode,
  type ResolveInstallContextOptions,
  resolveInstallContext,
  SECRETS_DIR_MODE,
} from "./install-context.js";
import { LOG_FILE_MODE } from "./logger.js";
import { SECRET_FILE_MODE } from "./secret-store.js";
import { migrateSettings, SETTINGS_FILE_NAME } from "./settings-store.js";

/**
 * `qouchpotato-daemon repair`: brings an existing installation's data directory back into a startable state
 * without touching user data that is still valid.
 *
 * - resolves the install context exactly like the daemon (`--data-dir` > env > `install.json` > mode default)
 * - validates `install.json` (read-only installer metadata: reported, never rewritten)
 * - recreates every missing standard sub directory of the data directory
 * - moves an unreadable / invalid `state/settings.json` aside (`settings.json.bak-<timestamp>`) so the daemon
 *   starts with defaults; `secrets/` and `state/devices.json` are never modified (only their POSIX modes)
 * - POSIX: tightens `secrets/` to `0700` and secret, device and log files to `0600`
 * - Windows `system` installs: re-applies the data directory ACLs through {@link AclRepairHook}
 */

export type RepairFs = Pick<
  typeof nodeFs,
  "existsSync" | "mkdirSync" | "statSync" | "lstatSync" | "chmodSync" | "readFileSync" | "renameSync" | "readdirSync"
>;

export interface AclRepairContext {
  mode: InstallMode;
  dataDir: string;
  dirs: DataDirs;
}

export interface AclRepairResult {
  /** Applied changes (human readable). */
  fixes: string[];
  /** Non-fatal problems (e.g. not elevated). */
  warnings: string[];
}

/**
 * Re-applies Windows ACLs of a `system` install's data directory. Invoked only on Windows in `system` mode.
 * Implementations must not build shell command strings (use argument arrays, see {@link createIcaclsAclRepairHook}).
 */
export type AclRepairHook = (ctx: AclRepairContext) => AclRepairResult | Promise<AclRepairResult>;

export interface RepairOptions
  extends Pick<ResolveInstallContextOptions, "dataDir" | "mode" | "installDir" | "installJsonPath" | "cwd" | "env"> {
  platform?: NodeJS.Platform;
  homedir?: string;
  fs?: RepairFs;
  now?: () => Date;
  /** Windows ACL repair for `system` installs (`null`/omitted: ACLs are reported as not checked). */
  aclRepairHook?: AclRepairHook | null;
}

export interface RepairSummary {
  /** `false` if at least one entry in {@link errors}. */
  ok: boolean;
  mode: InstallMode | null;
  dataDir: string | null;
  /** Directories that did not exist and were created. */
  createdDirs: string[];
  permissionFixes: string[];
  warnings: string[];
  errors: string[];
}

const errMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const errCode = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | null)?.code;

/** `2026-12-23T20-41-00-000Z` (file name safe). */
const fileStamp = (d: Date): string => d.toISOString().replace(/[:.]/g, "-");

export async function runRepair(options: RepairOptions = {}): Promise<RepairSummary> {
  const fs = options.fs ?? nodeFs;
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date());
  const summary: RepairSummary = {
    ok: false,
    mode: null,
    dataDir: null,
    createdDirs: [],
    permissionFixes: [],
    warnings: [],
    errors: [],
  };
  const finish = (): RepairSummary => {
    summary.ok = summary.errors.length === 0;
    return summary;
  };

  // --- 1. install context + install.json ------------------------------------------------------------------
  const resolveOptions: ResolveInstallContextOptions = {
    platform,
    env,
    fs,
    ...(options.dataDir !== undefined ? { dataDir: options.dataDir } : {}),
    ...(options.mode !== undefined ? { mode: options.mode } : {}),
    ...(options.installDir !== undefined ? { installDir: options.installDir } : {}),
    ...(options.installJsonPath !== undefined ? { installJsonPath: options.installJsonPath } : {}),
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.homedir !== undefined ? { homedir: options.homedir } : {}),
  };
  let ctx: InstallContext;
  try {
    ctx = resolveInstallContext(resolveOptions);
  } catch (e) {
    if (!(e instanceof InstallContextError) || e.file === undefined) {
      summary.errors.push(errMessage(e));
      return finish();
    }
    // Broken installer metadata: report it, never rewrite it (it belongs to the installer).
    summary.errors.push(
      `${e.message}\n  install.json is written by the installer and is not modified by repair; re-run the installer to restore it.`,
    );
    const explicitDataDir = options.dataDir?.trim() || env[DATA_DIR_ENV]?.trim();
    if (!explicitDataDir) {
      summary.errors.push(
        "data directory unknown without a valid install.json: pass --data-dir <dir> to repair the data directory anyway",
      );
      return finish();
    }
    ctx = resolveInstallContext({ ...resolveOptions, installJsonPath: null });
  }
  summary.mode = ctx.mode;
  summary.dataDir = ctx.dataDir;
  summary.warnings.push(...ctx.warnings);
  if (ctx.install) {
    if (ctx.install.mode !== ctx.mode) {
      summary.warnings.push(`install mode overridden: install.json says "${ctx.install.mode}", using "${ctx.mode}"`);
    }
    if (ctx.install.data_dir && ctx.dataDirSource !== "install_json") {
      summary.warnings.push(
        `data directory overridden (${ctx.dataDirSource}): install.json says "${ctx.install.data_dir}"`,
      );
    }
  }

  // --- 2. data directories ------------------------------------------------------------------------------
  const missing = [ctx.dirs.root, ...DATA_DIR_KEYS.map((k) => ctx.dirs[k])].filter((d) => !fs.existsSync(d));
  try {
    const ensured = ensureDataDirs(ctx, { platform, fs });
    summary.createdDirs.push(...missing);
    summary.permissionFixes.push(...ensured.warnings);
  } catch (e) {
    summary.errors.push(`cannot create data directories under ${ctx.dataDir}: ${errMessage(e)}`);
    return finish();
  }

  // --- 3. settings.json ---------------------------------------------------------------------------------
  repairSettings(path.join(ctx.dirs.state, SETTINGS_FILE_NAME), fs, now, summary);

  // --- 4. permissions -----------------------------------------------------------------------------------
  if (platform !== "win32") {
    repairPosixModes(ctx.dirs, fs, summary);
  } else if (ctx.mode === "system") {
    if (options.aclRepairHook) {
      try {
        const r = await options.aclRepairHook({ mode: ctx.mode, dataDir: ctx.dataDir, dirs: ctx.dirs });
        summary.permissionFixes.push(...r.fixes);
        summary.warnings.push(...r.warnings);
      } catch (e) {
        summary.warnings.push(`ACL repair failed: ${errMessage(e)}`);
      }
    } else {
      summary.warnings.push("Windows ACLs of the system data directory were not checked (no ACL repair hook)");
    }
  }

  return finish();
}

function repairSettings(file: string, fs: RepairFs, now: () => Date, summary: RepairSummary): void {
  let text: string;
  try {
    text = String(fs.readFileSync(file, "utf8"));
  } catch (e) {
    if (errCode(e) === "ENOENT") return; // the daemon starts with defaults
    summary.errors.push(`cannot read ${file}: ${errMessage(e)}`);
    return;
  }
  let problem: string | null = null;
  try {
    const raw: unknown = JSON.parse(text);
    const version = (raw as Record<string, unknown> | null)?.["schema_version"];
    if (typeof version === "number" && version > SETTINGS_SCHEMA_VERSION) {
      // Written by a newer daemon (downgrade): keep it for the next upgrade.
      summary.warnings.push(
        `${file} was written by a newer version (schema_version ${version} > ${SETTINGS_SCHEMA_VERSION}); left unchanged`,
      );
      return;
    }
    const migrated = migrateSettings(raw);
    const parsed = settingsSchema.safeParse(migrated.data);
    if (!parsed.success) {
      problem = `invalid settings (${parsed.error.issues
        .slice(0, 5)
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("; ")})`;
    }
  } catch (e) {
    problem = e instanceof SyntaxError ? `not valid JSON (${e.message})` : errMessage(e);
  }
  if (problem === null) return;
  const backup = `${file}.bak-${fileStamp(now())}`;
  try {
    fs.renameSync(file, backup);
    summary.warnings.push(
      `${file}: ${problem}; moved to ${backup} – the daemon starts with default settings (secrets and paired devices are unaffected)`,
    );
  } catch (e) {
    summary.errors.push(`${file}: ${problem}; could not move it to ${backup}: ${errMessage(e)}`);
  }
}

function tightenFile(file: string, mode: number, fs: RepairFs, summary: RepairSummary): void {
  try {
    const st = fs.lstatSync(file);
    // Never follow symlinks (chmod would change the link target).
    if (!st.isFile() || (st.mode & 0o777 & ~mode) === 0) return;
    fs.chmodSync(file, mode);
    summary.permissionFixes.push(`tightened permissions of ${file} to 0${mode.toString(8)}`);
  } catch (e) {
    if (errCode(e) !== "ENOENT") summary.warnings.push(`cannot fix permissions of ${file}: ${errMessage(e)}`);
  }
}

function listFiles(dir: string, fs: RepairFs, filter: (name: string) => boolean): string[] {
  try {
    return fs
      .readdirSync(dir)
      .map(String)
      .filter(filter)
      .map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

function repairPosixModes(dirs: DataDirs, fs: RepairFs, summary: RepairSummary): void {
  // ensureDataDirs() already tightened secrets/ itself; double-check in case it was replaced concurrently.
  try {
    const st = fs.lstatSync(dirs.secrets);
    if (st.isDirectory() && (st.mode & 0o077) !== 0) {
      fs.chmodSync(dirs.secrets, SECRETS_DIR_MODE);
      summary.permissionFixes.push(`tightened permissions of ${dirs.secrets} to 0700`);
    }
  } catch (e) {
    summary.warnings.push(`cannot check permissions of ${dirs.secrets}: ${errMessage(e)}`);
  }
  for (const file of listFiles(dirs.secrets, fs, () => true)) tightenFile(file, SECRET_FILE_MODE, fs, summary);
  tightenFile(path.join(dirs.state, DEVICES_FILE_NAME), DEVICES_FILE_MODE, fs, summary);
  for (const file of listFiles(dirs.logs, fs, (n) => n.endsWith(".log"))) tightenFile(file, LOG_FILE_MODE, fs, summary);
}

// ---------------------------------------------------------------------------
// Windows ACL hook (system installs)
// ---------------------------------------------------------------------------

/** Well-known SIDs (language independent, unlike account names). */
const SID_SYSTEM = "*S-1-5-18";
const SID_ADMINISTRATORS = "*S-1-5-32-544";
const SID_USERS = "*S-1-5-32-545";

export type ExecFileFn = (file: string, args: readonly string[]) => Promise<void>;

const defaultExecFile: ExecFileFn = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, [...args], { windowsHide: true, timeout: 30_000 }, (error, _stdout, stderr) => {
      if (error) reject(new Error(`${path.basename(file)} failed: ${String(stderr).trim() || error.message}`));
      else resolve();
    });
  });

/**
 * `icacls` arguments that restore the installer's restrictive ACLs on `secrets`, `updates` and `vpn`. Inherited
 * entries are removed (`/inheritance:r`, which keeps explicit entries such as the installer's grant for the
 * daemon's user account) and SYSTEM / Administrators get full control; `updates` stays readable for Users.
 */
export function aclRepairCommands(dirs: DataDirs): { dir: string; args: string[] }[] {
  const full = (sid: string) => ["/grant", `${sid}:(OI)(CI)F`];
  const base = (dir: string) => [dir, "/inheritance:r", ...full(SID_SYSTEM), ...full(SID_ADMINISTRATORS)];
  return [
    { dir: dirs.secrets, args: base(dirs.secrets) },
    { dir: dirs.updates, args: [...base(dirs.updates), "/grant", `${SID_USERS}:(OI)(CI)RX`] },
    { dir: dirs.vpn, args: base(dirs.vpn) },
  ];
}

/** Default {@link AclRepairHook}: runs `icacls.exe` with argument arrays (no shell). Needs elevation. */
export function createIcaclsAclRepairHook(
  options: { execFile?: ExecFileFn; icaclsPath?: string; env?: NodeJS.ProcessEnv } = {},
): AclRepairHook {
  const run = options.execFile ?? defaultExecFile;
  const env = options.env ?? process.env;
  const icacls = options.icaclsPath ?? path.win32.join(env["SystemRoot"] ?? "C:\\Windows", "System32", "icacls.exe");
  return async ({ dirs }) => {
    const result: AclRepairResult = { fixes: [], warnings: [] };
    for (const { dir, args } of aclRepairCommands(dirs)) {
      try {
        await run(icacls, args);
        result.fixes.push(`re-applied restrictive ACL on ${dir}`);
      } catch (e) {
        result.warnings.push(`cannot re-apply ACL on ${dir} (run repair as Administrator): ${errMessage(e)}`);
      }
    }
    return result;
  };
}

/** Concise human-readable summary for the CLI. */
export function formatRepairSummary(s: RepairSummary): string {
  const lines = [
    `QouchPotato repair: ${s.ok ? "OK" : "FAILED"}`,
    `  mode:      ${s.mode ?? "(unknown)"}`,
    `  data dir:  ${s.dataDir ?? "(unknown)"}`,
    `  created:   ${s.createdDirs.length === 0 ? "nothing missing" : `${s.createdDirs.length} director${s.createdDirs.length === 1 ? "y" : "ies"}`}`,
  ];
  for (const d of s.createdDirs) lines.push(`    + ${d}`);
  if (s.permissionFixes.length > 0) {
    lines.push(`  permissions fixed: ${s.permissionFixes.length}`);
    for (const f of s.permissionFixes) lines.push(`    * ${f}`);
  }
  for (const w of s.warnings) lines.push(`  warning: ${w}`);
  for (const e of s.errors) lines.push(`  error:   ${e}`);
  return lines.join("\n");
}
