import * as nodeFs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { DEFAULT_CONFIG_PATH } from "../config/loader.js";

/**
 * Install context: how the daemon was installed (`system` service, per-`user` install, or a `dev` checkout) and
 * where its writable data lives. Everything the daemon persists (config override, settings, secrets, caches,
 * logs, …) is located under one data directory:
 *
 * 1. explicit option / CLI `--data-dir` / env `QOUCHPOTATO_DATA_DIR`
 * 2. `data_dir` of the installer's `install.json` (read-only metadata next to the installed app)
 * 3. mode default:
 *    - `system`: `%ProgramData%\QouchPotato` (POSIX: `/var/lib/qouchpotato`)
 *    - `user`:   `%LOCALAPPDATA%\QouchPotato` (POSIX: like `dev`)
 *    - `dev`:    `$XDG_CONFIG_HOME/qouchpotato` / `~/.config/qouchpotato` (Windows: like `user`)
 *
 * Without `install.json` the mode defaults to `user` on Windows and `dev` elsewhere, so the data directory is
 * exactly the parent of the PR 03 token file (`<dataDir>/secrets/api-token`, see `defaultApiTokenPath`).
 */

export const INSTALL_MODES = ["system", "user", "dev"] as const;
export type InstallMode = (typeof INSTALL_MODES)[number];

export const DATA_DIR_ENV = "QOUCHPOTATO_DATA_DIR";
export const INSTALL_MODE_ENV = "QOUCHPOTATO_INSTALL_MODE";
/** Directory that contains `install.json` (default: the app root, i.e. the repo root in a dev checkout). */
export const INSTALL_DIR_ENV = "QOUCHPOTATO_INSTALL_DIR";
export const CONFIG_PATH_ENV = "QOUCHPOTATO_CONFIG";
export const INSTALL_JSON_FILE_NAME = "install.json";
/** Name of the config override inside `<dataDir>/config/`. */
export const DATA_DIR_CONFIG_FILE_NAME = "config.yaml";

/** App root (`packages/daemon/{src,dist}/core` → four levels up). */
export const DEFAULT_INSTALL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

export class InstallContextError extends Error {
  constructor(
    message: string,
    readonly file?: string,
    readonly issues: string[] = [],
  ) {
    super(message);
    this.name = "InstallContextError";
  }
}

export function isInstallMode(v: unknown): v is InstallMode {
  return typeof v === "string" && (INSTALL_MODES as readonly string[]).includes(v);
}

// ---------------------------------------------------------------------------
// install.json
// ---------------------------------------------------------------------------

/**
 * Read-only metadata written by the installer. Unknown keys (from a newer installer) are ignored with a
 * warning; wrong types or an unsupported `schema_version` are a hard {@link InstallContextError}.
 */
export const installJsonSchema = z.object({
  schema_version: z.literal(1).default(1),
  mode: z.enum(INSTALL_MODES),
  /** Absolute, or relative to the directory containing `install.json`. */
  data_dir: z.string().trim().min(1).optional(),
  install_dir: z.string().trim().min(1).optional(),
  installed_at: z.iso.datetime({ offset: true }).optional(),
  installer_version: z.string().trim().min(1).max(64).optional(),
  channel: z.enum(["stable", "beta"]).default("stable"),
  /** Named pipe of the privileged helper/broker (system installs), e.g. `\\.\pipe\qouchpotato-broker`. */
  broker_pipe: z.string().trim().min(1).max(256).optional(),
  service_name: z.string().trim().min(1).max(256).optional(),
});
export type InstallJson = z.infer<typeof installJsonSchema>;

const INSTALL_JSON_KEYS = new Set(Object.keys(installJsonSchema.shape));

export interface InstallJsonResult {
  data: InstallJson;
  warnings: string[];
}

/** Parses already-read `install.json` content. Throws {@link InstallContextError} on invalid content. */
export function parseInstallJson(text: string, file = INSTALL_JSON_FILE_NAME): InstallJsonResult {
  let raw: unknown;
  try {
    // Tolerate a UTF-8 BOM (Windows editors / PowerShell 5.1 `-Encoding UTF8` write one).
    raw = JSON.parse(text.replace(/^﻿/, ""));
  } catch (e) {
    throw new InstallContextError(`Invalid JSON in install metadata "${file}": ${(e as Error).message}`, file);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new InstallContextError(`Install metadata "${file}" must be a JSON object`, file);
  }
  const r = installJsonSchema.safeParse(raw);
  if (!r.success) {
    const issues = r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new InstallContextError(
      `Invalid install metadata "${file}":\n${issues.map((i) => `  - ${i}`).join("\n")}`,
      file,
      issues,
    );
  }
  const unknown = Object.keys(raw).filter((k) => !INSTALL_JSON_KEYS.has(k));
  return {
    data: r.data,
    warnings: unknown.length > 0 ? [`ignoring unknown keys in ${file}: ${unknown.join(", ")}`] : [],
  };
}

/** Reads `install.json`; `null` if the file does not exist. */
export function readInstallJson(
  file: string,
  fs: Pick<typeof nodeFs, "readFileSync"> = nodeFs,
): InstallJsonResult | null {
  let text: string;
  try {
    text = String(fs.readFileSync(file, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
    throw new InstallContextError(`Cannot read install metadata "${file}": ${(e as Error).message}`, file);
  }
  return parseInstallJson(text, file);
}

// ---------------------------------------------------------------------------
// Data directories
// ---------------------------------------------------------------------------

/** Standard sub directories of the data directory (relative path segments). */
export const DATA_SUBDIRS = {
  config: ["config"],
  state: ["state"],
  secrets: ["secrets"],
  cacheImages: ["cache", "images"],
  /** Only filled with `cache.jellyfin_image_cache_enabled`. */
  cacheJellyfinImages: ["cache", "jellyfin-images"],
  cacheSteam: ["cache", "steam"],
  cacheImmich: ["cache", "immich"],
  cacheTrailers: ["cache", "trailers"],
  cacheYtDlp: ["cache", "yt-dlp"],
  tools: ["tools"],
  logs: ["logs"],
  updates: ["updates"],
  vpn: ["vpn"],
  /** Pictures the user puts there for the launcher background. */
  backgrounds: ["backgrounds"],
} as const satisfies Record<string, readonly string[]>;
export type DataDirKey = keyof typeof DATA_SUBDIRS;
export const DATA_DIR_KEYS = Object.keys(DATA_SUBDIRS) as DataDirKey[];

export type DataDirs = { readonly root: string } & { readonly [K in DataDirKey]: string };

export const SECRETS_DIR_MODE = 0o700;

const pathFor = (platform: NodeJS.Platform) => (platform === "win32" ? path.win32 : path.posix);

/** Absolute paths of all standard sub directories of `dataDir` (pure, no I/O). */
export function getDataDirs(dataDir: string, platform: NodeJS.Platform = process.platform): DataDirs {
  const p = pathFor(platform);
  const out: Record<string, string> = { root: dataDir };
  for (const key of DATA_DIR_KEYS) out[key] = p.join(dataDir, ...DATA_SUBDIRS[key]);
  return out as DataDirs;
}

export interface DefaultDataDirOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
}

/** Mode default of the data directory (step 3 of the resolution order). */
export function defaultDataDir(mode: InstallMode, options: DefaultDataDirOptions = {}): string {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.homedir ?? os.homedir();
  const absEnv = (p: typeof path.posix, name: string): string | undefined => {
    const v = env[name]?.trim();
    return v && p.isAbsolute(v) ? v : undefined;
  };
  if (platform === "win32") {
    const p = path.win32;
    if (mode === "system")
      return p.join(absEnv(p, "ProgramData") ?? absEnv(p, "PROGRAMDATA") ?? "C:\\ProgramData", "QouchPotato");
    return p.join(absEnv(p, "LOCALAPPDATA") ?? p.join(home, "AppData", "Local"), "QouchPotato");
  }
  const p = path.posix;
  if (mode === "system") return "/var/lib/qouchpotato";
  // XDG Base Directory spec: relative values must be ignored (same rule as the PR 03 token file).
  return p.join(absEnv(p, "XDG_CONFIG_HOME") ?? p.join(home, ".config"), "qouchpotato");
}

// ---------------------------------------------------------------------------
// Install context
// ---------------------------------------------------------------------------

export type InstallValueSource = "option" | "env" | "install_json" | "default";

export interface InstallContext {
  readonly mode: InstallMode;
  readonly modeSource: InstallValueSource;
  readonly dataDir: string;
  readonly dataDirSource: InstallValueSource;
  readonly dirs: DataDirs;
  /** Directory searched for `install.json`. */
  readonly installDir: string;
  /** `install.json` location that was checked (`null`: lookup disabled). */
  readonly installJsonPath: string | null;
  /** Parsed `install.json`, `null` if there is none. */
  readonly install: InstallJson | null;
  readonly platform: NodeJS.Platform;
  /** Non-fatal findings (e.g. unknown `install.json` keys). */
  readonly warnings: readonly string[];
}

export interface ResolveInstallContextOptions extends DefaultDataDirOptions {
  /** Explicit data directory (CLI `--data-dir`); wins over env and `install.json`. */
  dataDir?: string;
  /** Explicit mode (CLI `--install-mode`). */
  mode?: InstallMode;
  /** Directory containing `install.json` (default: env `QOUCHPOTATO_INSTALL_DIR`, else the app root). */
  installDir?: string;
  /** Explicit `install.json` path; `null` disables the lookup. */
  installJsonPath?: string | null;
  /** Base for relative explicit data dirs (default `process.cwd()`). */
  cwd?: string;
  fs?: Pick<typeof nodeFs, "readFileSync">;
}

/** Resolves mode and data directory (reads `install.json` if present; creates nothing). */
export function resolveInstallContext(options: ResolveInstallContextOptions = {}): InstallContext {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const p = pathFor(platform);
  const warnings: string[] = [];

  const installDir = options.installDir ?? (env[INSTALL_DIR_ENV]?.trim() || DEFAULT_INSTALL_DIR);
  const installJsonPath =
    options.installJsonPath !== undefined ? options.installJsonPath : path.join(installDir, INSTALL_JSON_FILE_NAME);
  const installJson = installJsonPath === null ? null : readInstallJson(installJsonPath, options.fs);
  if (installJson) warnings.push(...installJson.warnings);
  const install = installJson?.data ?? null;

  let mode: InstallMode;
  let modeSource: InstallValueSource;
  const envMode = env[INSTALL_MODE_ENV]?.trim();
  if (options.mode !== undefined) {
    if (!isInstallMode(options.mode)) throw new InstallContextError(`Invalid install mode "${String(options.mode)}"`);
    [mode, modeSource] = [options.mode, "option"];
  } else if (envMode) {
    if (!isInstallMode(envMode)) {
      throw new InstallContextError(
        `${INSTALL_MODE_ENV} must be one of ${INSTALL_MODES.join(", ")} (got "${envMode}")`,
      );
    }
    [mode, modeSource] = [envMode, "env"];
  } else if (install) {
    [mode, modeSource] = [install.mode, "install_json"];
  } else {
    [mode, modeSource] = [platform === "win32" ? "user" : "dev", "default"];
  }

  const absolute = (dir: string, base: string): string =>
    p.isAbsolute(dir) ? p.normalize(dir) : path.resolve(base, dir);
  let dataDir: string;
  let dataDirSource: InstallValueSource;
  const envDataDir = env[DATA_DIR_ENV]?.trim();
  if (options.dataDir?.trim()) {
    [dataDir, dataDirSource] = [absolute(options.dataDir.trim(), options.cwd ?? process.cwd()), "option"];
  } else if (envDataDir) {
    [dataDir, dataDirSource] = [absolute(envDataDir, options.cwd ?? process.cwd()), "env"];
  } else if (install?.data_dir) {
    const base = installJsonPath ? path.dirname(installJsonPath) : installDir;
    [dataDir, dataDirSource] = [absolute(install.data_dir, base), "install_json"];
  } else {
    [dataDir, dataDirSource] = [defaultDataDir(mode, options), "default"];
  }

  return {
    mode,
    modeSource,
    dataDir,
    dataDirSource,
    dirs: getDataDirs(dataDir, platform),
    installDir,
    installJsonPath,
    install,
    platform,
    warnings,
  };
}

export type EnsureDataDirsFs = Pick<typeof nodeFs, "mkdirSync" | "statSync" | "chmodSync">;

export interface EnsureDataDirsResult {
  dirs: DataDirs;
  /** Permission fixes; never fatal. */
  warnings: string[];
}

/**
 * Creates the data directory and every standard sub directory (`mkdir -p`). `secrets` is created with `0700`
 * and tightened if an existing directory is more permissive (POSIX; Windows uses the profile/ProgramData ACLs).
 */
export function ensureDataDirs(
  target: InstallContext | DataDirs,
  options: { platform?: NodeJS.Platform; fs?: EnsureDataDirsFs } = {},
): EnsureDataDirsResult {
  const fs = options.fs ?? nodeFs;
  const dirs = "dirs" in target ? target.dirs : target;
  const platform = options.platform ?? ("platform" in target ? target.platform : process.platform);
  const warnings: string[] = [];
  fs.mkdirSync(dirs.root, { recursive: true });
  for (const key of DATA_DIR_KEYS) {
    const dir = dirs[key];
    if (key === "secrets") {
      fs.mkdirSync(dir, { recursive: true, mode: SECRETS_DIR_MODE });
      if (platform !== "win32" && (fs.statSync(dir).mode & 0o077) !== 0) {
        fs.chmodSync(dir, SECRETS_DIR_MODE);
        warnings.push(`tightened permissions of ${dir} to 0700`);
      }
    } else {
      fs.mkdirSync(dir, { recursive: true });
    }
  }
  return { dirs, warnings };
}

// ---------------------------------------------------------------------------
// Config path
// ---------------------------------------------------------------------------

export type ConfigPathSource = "cli" | "env" | "data_dir" | "default";

export interface ResolvedConfigPath {
  /** Effective file shown in diagnostics (the override, or `config/default.yaml`). */
  path: string;
  /** Override to deep-merge over `config/default.yaml` (`undefined`: defaults only). */
  override: string | undefined;
  source: ConfigPathSource;
}

export interface ResolveConfigPathOptions {
  /** CLI `--config` (highest priority). */
  cliPath?: string | undefined;
  env?: NodeJS.ProcessEnv;
  /** Data directory (or its resolved dirs) searched for `config/config.yaml`. */
  dataDir?: string | DataDirs;
  platform?: NodeJS.Platform;
  defaultPath?: string;
  exists?: (file: string) => boolean;
}

/** `--config` > `QOUCHPOTATO_CONFIG` > `<dataDir>/config/config.yaml` (if it exists) > `config/default.yaml`. */
export function resolveConfigPath(options: ResolveConfigPathOptions = {}): ResolvedConfigPath {
  const env = options.env ?? process.env;
  const cli = options.cliPath?.trim();
  if (cli) return { path: cli, override: cli, source: "cli" };
  const fromEnv = env[CONFIG_PATH_ENV]?.trim();
  if (fromEnv) return { path: fromEnv, override: fromEnv, source: "env" };
  if (options.dataDir !== undefined) {
    const dirs = typeof options.dataDir === "string" ? getDataDirs(options.dataDir, options.platform) : options.dataDir;
    const candidate = pathFor(options.platform ?? process.platform).join(dirs.config, DATA_DIR_CONFIG_FILE_NAME);
    if ((options.exists ?? nodeFs.existsSync)(candidate))
      return { path: candidate, override: candidate, source: "data_dir" };
  }
  return { path: options.defaultPath ?? DEFAULT_CONFIG_PATH, override: undefined, source: "default" };
}
