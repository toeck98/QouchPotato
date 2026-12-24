import { createRequire } from "node:module";
import * as nodeFs from "node:fs/promises";
import path from "node:path";
import { API_TOKEN_ENV, isUsableStoredApiToken } from "../security/api-token.js";
import { atomicWriteFile } from "./atomic-write.js";
import type { InstallMode } from "./install-context.js";

/**
 * Secret storage. Secrets live outside the YAML config and outside `settings.json`, keyed by a fixed allow-list
 * ({@link SECRET_KEYS}). Backends:
 *
 * - `dpapi`  – Windows DPAPI (`CryptProtectData`) blobs in `<dataDir>/secrets/<key>.dpapi` (via optional koffi)
 * - `file`   – plaintext files `<dataDir>/secrets/<key>.secret` (`0600` in a `0700` directory on POSIX)
 * - `memory` – process memory only (tests, `--simulate`)
 *
 * Values never appear in errors, logs or {@link SecretStore.listConfigured} (key names only).
 */

export const SECRET_KEYS = [
  "api.master_token",
  "jellyfin.api_key",
  "immich.api_key",
  "steam.web_api_key",
  "steamgriddb.api_key",
  "tmdb.read_access_token",
  "igdb.client_secret",
  "kinocheck.api_key",
  "twitch.refresh_token",
  "ytmusic.api_token",
  "mqtt.password",
  "hyperion.token",
  "media.url_signing_key",
] as const;
export type StaticSecretKey = (typeof SECRET_KEYS)[number];
/** Per-account Jellyfin access token; the only key family that is not a fixed name. */
export type JellyfinTokenKey = `jellyfin.account.${string}.token`;
export type SecretKey = StaticSecretKey | JellyfinTokenKey;
export type SecretBackend = "dpapi" | "file" | "memory";

/** Environment variables that override the stored value (highest precedence). */
export const SECRET_ENV_VARS: Readonly<Record<StaticSecretKey, string>> = Object.freeze({
  "api.master_token": API_TOKEN_ENV,
  "jellyfin.api_key": "QOUCHPOTATO_JELLYFIN_API_KEY",
  "immich.api_key": "QOUCHPOTATO_IMMICH_API_KEY",
  "steam.web_api_key": "QOUCHPOTATO_STEAM_WEB_API_KEY",
  "steamgriddb.api_key": "QOUCHPOTATO_STEAMGRIDDB_API_KEY",
  "tmdb.read_access_token": "QOUCHPOTATO_TMDB_READ_ACCESS_TOKEN",
  "igdb.client_secret": "QOUCHPOTATO_IGDB_CLIENT_SECRET",
  "kinocheck.api_key": "QOUCHPOTATO_KINOCHECK_API_KEY",
  "twitch.refresh_token": "QOUCHPOTATO_TWITCH_REFRESH_TOKEN",
  "ytmusic.api_token": "QOUCHPOTATO_YTMUSIC_API_TOKEN",
  "mqtt.password": "QOUCHPOTATO_MQTT_PASSWORD",
  "hyperion.token": "QOUCHPOTATO_HYPERION_TOKEN",
  "media.url_signing_key": "QOUCHPOTATO_MEDIA_URL_SIGNING_KEY",
});

/** Upper bound for a single secret value (64 KiB). */
export const MAX_SECRET_LENGTH = 64 * 1024;
export const SECRET_FILE_MODE = 0o600;
export const SECRET_DIR_MODE = 0o700;

const SECRET_KEY_SET: ReadonlySet<string> = new Set(SECRET_KEYS);

/** The account id is restricted to `[a-z0-9-]`, so a key can never escape the secrets directory. */
const JELLYFIN_TOKEN_KEY = /^jellyfin\.account\.[a-z0-9-]{1,64}\.token$/;

const isStaticSecretKey = (v: string): v is StaticSecretKey => SECRET_KEY_SET.has(v);

export function isSecretKey(v: unknown): v is SecretKey {
  return typeof v === "string" && (SECRET_KEY_SET.has(v) || JELLYFIN_TOKEN_KEY.test(v));
}

/** Configured keys in a stable order: the fixed ones first, then the account tokens (sorted). */
function orderKeys(present: ReadonlySet<string>): SecretKey[] {
  const accounts = [...present].filter((k): k is JellyfinTokenKey => JELLYFIN_TOKEN_KEY.test(k));
  return [...SECRET_KEYS.filter((k) => present.has(k)), ...accounts.sort()];
}

export type SecretStoreErrorCode = "invalid_key" | "invalid_value" | "decrypt_failed" | "encrypt_failed";

/** Store failure. The message names the key at most – never the value. */
export class SecretStoreError extends Error {
  constructor(
    readonly code: SecretStoreErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SecretStoreError";
  }
}

export interface SecretStore {
  readonly backend: SecretBackend;
  /** Stored value, `null` if not configured. */
  get(key: SecretKey): Promise<string | null>;
  set(key: SecretKey, value: string): Promise<void>;
  /** Removes the secret (no-op if absent). */
  delete(key: SecretKey): Promise<void>;
  has(key: SecretKey): Promise<boolean>;
  /** Names of the configured secrets ({@link SECRET_KEYS} order, then account tokens) – never their values. */
  listConfigured(): Promise<SecretKey[]>;
}

function assertKey(key: unknown): asserts key is SecretKey {
  // The rejected key is deliberately not echoed: a caller mixing up arguments could pass a value here.
  if (!isSecretKey(key)) throw new SecretStoreError("invalid_key", "Unknown secret key (not in the allow-list)");
}

function assertValue(key: SecretKey, value: unknown): asserts value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_SECRET_LENGTH) {
    throw new SecretStoreError(
      "invalid_value",
      `Secret ${key} must be a non-empty string of at most ${MAX_SECRET_LENGTH} characters`,
    );
  }
}

// ---------------------------------------------------------------------------
// Memory
// ---------------------------------------------------------------------------

export class MemorySecretStore implements SecretStore {
  readonly backend = "memory" as const;
  private readonly values = new Map<SecretKey, string>();

  constructor(initial: Partial<Record<SecretKey, string>> = {}) {
    for (const [k, v] of Object.entries(initial)) {
      assertKey(k);
      assertValue(k, v);
      this.values.set(k, v);
    }
  }

  async get(key: SecretKey): Promise<string | null> {
    assertKey(key);
    return this.values.get(key) ?? null;
  }

  async set(key: SecretKey, value: string): Promise<void> {
    assertKey(key);
    assertValue(key, value);
    this.values.set(key, value);
  }

  async delete(key: SecretKey): Promise<void> {
    assertKey(key);
    this.values.delete(key);
  }

  async has(key: SecretKey): Promise<boolean> {
    assertKey(key);
    return this.values.has(key);
  }

  async listConfigured(): Promise<SecretKey[]> {
    return orderKeys(new Set(this.values.keys()));
  }
}

// ---------------------------------------------------------------------------
// File based (shared by the plaintext and the DPAPI backend)
// ---------------------------------------------------------------------------

export type SecretFs = Pick<
  typeof nodeFs,
  "readFile" | "readdir" | "mkdir" | "stat" | "chmod" | "unlink" | "open" | "rename"
>;

export interface FileSecretStoreOptions {
  platform?: NodeJS.Platform;
  fs?: SecretFs;
}

const isErrno = (e: unknown, code: string): boolean => (e as NodeJS.ErrnoException | null)?.code === code;

abstract class FileBackedSecretStore implements SecretStore {
  abstract readonly backend: SecretBackend;
  protected abstract readonly extension: string;
  protected readonly fs: SecretFs;
  protected readonly platform: NodeJS.Platform;
  protected readonly posix: boolean;

  constructor(
    /** `<dataDir>/secrets` */
    readonly dir: string,
    options: FileSecretStoreOptions = {},
  ) {
    this.fs = options.fs ?? nodeFs;
    this.platform = options.platform ?? process.platform;
    this.posix = this.platform !== "win32";
  }

  protected abstract encode(key: SecretKey, value: string): Buffer;
  protected abstract decode(key: SecretKey, blob: Buffer): string;

  /** File of a key. Keys come from the fixed allow-list, so no path traversal is possible. */
  fileFor(key: SecretKey): string {
    assertKey(key);
    return path.join(this.dir, `${key}${this.extension}`);
  }

  async get(key: SecretKey): Promise<string | null> {
    const file = this.fileFor(key);
    let blob: Buffer;
    try {
      blob = await this.fs.readFile(file);
    } catch (e) {
      if (isErrno(e, "ENOENT")) return null;
      throw e;
    }
    if (this.posix) await this.tighten(file, SECRET_FILE_MODE);
    return this.decode(key, blob);
  }

  async set(key: SecretKey, value: string): Promise<void> {
    const file = this.fileFor(key);
    assertValue(key, value);
    const blob = this.encode(key, value);
    await this.ensureDir();
    await atomicWriteFile(file, blob, { mode: SECRET_FILE_MODE, fs: this.fs, platform: this.platform });
  }

  async delete(key: SecretKey): Promise<void> {
    try {
      await this.fs.unlink(this.fileFor(key));
    } catch (e) {
      if (!isErrno(e, "ENOENT")) throw e;
    }
  }

  async has(key: SecretKey): Promise<boolean> {
    try {
      return (await this.fs.stat(this.fileFor(key))).isFile();
    } catch (e) {
      if (isErrno(e, "ENOENT")) return false;
      throw e;
    }
  }

  async listConfigured(): Promise<SecretKey[]> {
    let names: string[];
    try {
      names = (await this.fs.readdir(this.dir)).map(String);
    } catch (e) {
      if (isErrno(e, "ENOENT")) return [];
      throw e;
    }
    const stems = names.filter((n) => n.endsWith(this.extension)).map((n) => n.slice(0, -this.extension.length));
    return orderKeys(new Set(stems));
  }

  private async ensureDir(): Promise<void> {
    await this.fs.mkdir(this.dir, { recursive: true, mode: SECRET_DIR_MODE });
    if (this.posix) await this.tighten(this.dir, SECRET_DIR_MODE);
  }

  /** `mkdir -p` keeps the mode of existing entries and copied-in files may be loose: tighten explicitly. */
  private async tighten(target: string, mode: number): Promise<void> {
    try {
      if (((await this.fs.stat(target)).mode & 0o077) !== 0) await this.fs.chmod(target, mode);
    } catch {
      /* best effort */
    }
  }
}

/** Plaintext secret files (`<key>.secret`), protected by file permissions only. */
export class FileSecretStore extends FileBackedSecretStore {
  readonly backend = "file" as const;
  protected readonly extension = ".secret";

  protected encode(_key: SecretKey, value: string): Buffer {
    return Buffer.from(value, "utf8");
  }

  protected decode(_key: SecretKey, blob: Buffer): string {
    return blob.toString("utf8");
  }
}

// ---------------------------------------------------------------------------
// DPAPI
// ---------------------------------------------------------------------------

/** Windows DPAPI (`CryptProtectData` / `CryptUnprotectData`); mockable for tests. */
export interface DpapiAdapter {
  protect(data: Buffer): Buffer;
  /** Must throw for blobs that were tampered with or belong to another user/machine. */
  unprotect(blob: Buffer): Buffer;
}

/** DPAPI-encrypted blobs (`<key>.dpapi`). Plaintext never touches the disk. */
export class DpapiSecretStore extends FileBackedSecretStore {
  readonly backend = "dpapi" as const;
  protected readonly extension = ".dpapi";

  constructor(
    dir: string,
    private readonly dpapi: DpapiAdapter,
    options: FileSecretStoreOptions = {},
  ) {
    super(dir, options);
  }

  protected encode(key: SecretKey, value: string): Buffer {
    try {
      return this.dpapi.protect(Buffer.from(value, "utf8"));
    } catch {
      throw new SecretStoreError("encrypt_failed", `Encrypting secret ${key} with DPAPI failed`);
    }
  }

  protected decode(key: SecretKey, blob: Buffer): string {
    let plain: Buffer;
    try {
      plain = this.dpapi.unprotect(blob);
    } catch {
      throw new SecretStoreError(
        "decrypt_failed",
        `Decrypting secret ${key} failed (blob corrupted, or written by another user/machine)`,
      );
    }
    return plain.toString("utf8");
  }
}

/** `CRYPTPROTECT_UI_FORBIDDEN`: never show a prompt (the daemon runs headless / as a service). */
export const CRYPTPROTECT_UI_FORBIDDEN = 0x1;
/** `CRYPTPROTECT_LOCAL_MACHINE`: any account on this machine may decrypt (system installs). */
export const CRYPTPROTECT_LOCAL_MACHINE = 0x4;
/** App-specific DPAPI entropy: blobs of other applications using the same scope do not decrypt as ours. */
const DPAPI_ENTROPY = Buffer.from("QouchPotato.SecretStore.v1", "utf8");

export type DpapiScope = "user" | "machine";

/** Minimal structural subset of koffi that is used (avoids a compile-time dependency). */
interface KoffiLib {
  func(signature: string): (...args: any[]) => any;
}
interface KoffiModule {
  load(name: string): KoffiLib;
  struct(name: string, def: Record<string, string>): unknown;
  decode(ptr: unknown, type: string, len: number): ArrayLike<number>;
}

interface DpapiBindings {
  CryptProtectData: (...args: any[]) => any;
  CryptUnprotectData: (...args: any[]) => any;
  LocalFree: (...args: any[]) => any;
  decode: KoffiModule["decode"];
}
/** koffi type names are process-global: bind once. */
let dpapiBindings: DpapiBindings | null = null;

export interface KoffiDpapiOptions {
  /** `machine` for system installs (service account + UI user), `user` otherwise. */
  scope?: DpapiScope;
  platform?: NodeJS.Platform;
  loadKoffi?: () => unknown;
  /** Called with the reason when DPAPI is unavailable (the caller then falls back to the file store). */
  onUnavailable?: (reason: string) => void;
}

/**
 * DPAPI via the optional `koffi` FFI module (loaded lazily, never a hard dependency). Returns `null` on non-Windows,
 * without koffi, or if a protect/unprotect self-test fails – `createDefaultSecretStore()` then falls back to
 * {@link FileSecretStore}.
 */
export function createKoffiDpapiAdapter(options: KoffiDpapiOptions = {}): DpapiAdapter | null {
  const platform = options.platform ?? process.platform;
  const unavailable = (reason: string): null => {
    options.onUnavailable?.(reason);
    return null;
  };
  if (platform !== "win32") return unavailable(`DPAPI is only available on Windows (platform: ${platform})`);
  try {
    if (!dpapiBindings) {
      const koffi = (options.loadKoffi ?? (() => createRequire(import.meta.url)("koffi")))() as KoffiModule;
      const crypt32 = koffi.load("crypt32.dll");
      const kernel32 = koffi.load("kernel32.dll");
      koffi.struct("QP_DATA_BLOB", { cbData: "uint32", pbData: "void *" });
      dpapiBindings = {
        CryptProtectData: crypt32.func(
          "bool __stdcall CryptProtectData(QP_DATA_BLOB *pDataIn, str16 szDataDescr, QP_DATA_BLOB *pOptionalEntropy, void *pvReserved, void *pPromptStruct, uint32 dwFlags, _Out_ QP_DATA_BLOB *pDataOut)",
        ),
        CryptUnprotectData: crypt32.func(
          "bool __stdcall CryptUnprotectData(QP_DATA_BLOB *pDataIn, void *ppszDataDescr, QP_DATA_BLOB *pOptionalEntropy, void *pvReserved, void *pPromptStruct, uint32 dwFlags, _Out_ QP_DATA_BLOB *pDataOut)",
        ),
        LocalFree: kernel32.func("void * __stdcall LocalFree(void *hMem)"),
        decode: koffi.decode.bind(koffi),
      };
    }
    const b = dpapiBindings;
    const flags = CRYPTPROTECT_UI_FORBIDDEN | (options.scope === "machine" ? CRYPTPROTECT_LOCAL_MACHINE : 0);
    const blob = (buf: Buffer) => ({ cbData: buf.length, pbData: buf });
    const call = (fn: (...args: any[]) => any, second: string | null, input: Buffer): Buffer => {
      const out: { cbData?: number; pbData?: unknown } = {};
      if (!fn(blob(input), second, blob(DPAPI_ENTROPY), null, null, flags, out)) throw new Error("DPAPI call failed");
      try {
        return Buffer.from(b.decode(out.pbData, "uint8_t", out.cbData ?? 0) as Uint8Array);
      } finally {
        b.LocalFree(out.pbData);
      }
    };
    const adapter: DpapiAdapter = {
      protect: (data) => call(b.CryptProtectData, "QouchPotato secret", data),
      unprotect: (data) => call(b.CryptUnprotectData, null, data),
    };
    const probe = Buffer.from("qouchpotato-dpapi-self-test", "utf8");
    if (!adapter.unprotect(adapter.protect(probe)).equals(probe)) throw new Error("self-test round trip mismatch");
    return adapter;
  } catch (e) {
    return unavailable(`DPAPI unavailable (optional dependency "koffi"): ${(e as Error).message}`);
  }
}

// ---------------------------------------------------------------------------
// Default store
// ---------------------------------------------------------------------------

export interface CreateDefaultSecretStoreOptions extends FileSecretStoreOptions {
  /** `<dataDir>/secrets` */
  secretsDir: string;
  /** Install mode: `system` uses machine-scoped DPAPI, everything else user scope. */
  mode?: InstallMode;
  /** Force a backend; default: DPAPI on Windows (if koffi works), else the file store. */
  backend?: SecretBackend;
  /** DPAPI adapter override (`null` = DPAPI unavailable). */
  dpapiAdapter?: DpapiAdapter | null;
  loadKoffi?: () => unknown;
  onWarning?: (message: string) => void;
}

export function createDefaultSecretStore(options: CreateDefaultSecretStoreOptions): SecretStore {
  const fileOptions: FileSecretStoreOptions = {
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.fs ? { fs: options.fs } : {}),
  };
  if (options.backend === "memory") return new MemorySecretStore();
  if (options.backend === "file") return new FileSecretStore(options.secretsDir, fileOptions);
  const platform = options.platform ?? process.platform;
  if (platform !== "win32" && options.backend !== "dpapi") return new FileSecretStore(options.secretsDir, fileOptions);
  let reason = "";
  const adapter =
    options.dpapiAdapter !== undefined
      ? options.dpapiAdapter
      : createKoffiDpapiAdapter({
          scope: options.mode === "system" ? "machine" : "user",
          platform,
          ...(options.loadKoffi ? { loadKoffi: options.loadKoffi } : {}),
          onUnavailable: (r) => {
            reason = r;
          },
        });
  if (adapter) return new DpapiSecretStore(options.secretsDir, adapter, fileOptions);
  options.onWarning?.(
    `${reason || "DPAPI unavailable"}; falling back to plaintext secret files protected by file permissions`,
  );
  return new FileSecretStore(options.secretsDir, fileOptions);
}

/**
 * Moves secrets from one store into another (e.g. plaintext files → DPAPI after koffi got installed). Keys that
 * already exist in `to` are left alone; the source entry is deleted after a successful copy. Returns moved keys.
 */
export async function moveSecrets(from: SecretStore, to: SecretStore): Promise<SecretKey[]> {
  const moved: SecretKey[] = [];
  for (const key of await from.listConfigured()) {
    if (await to.has(key)) continue;
    const value = await from.get(key);
    if (value === null || value === "") continue;
    await to.set(key, value);
    await from.delete(key);
    moved.push(key);
  }
  return moved;
}

// ---------------------------------------------------------------------------
// Layered resolution: env > SecretStore > legacy YAML
// ---------------------------------------------------------------------------

export type SecretSource = "env" | "store" | "legacy_yaml" | "none";

export interface ResolvedSecret {
  key: SecretKey;
  /** `null` = not configured anywhere. */
  value: string | null;
  source: SecretSource;
}

export interface ResolveSecretOptions {
  env?: NodeJS.ProcessEnv;
  store?: SecretStore | null;
  /** Value of the legacy YAML field (plaintext in the config file). */
  legacyValue?: string | undefined;
  /** Name of the legacy YAML field for the warning, e.g. `media.jellyfin.api_key`. */
  legacyField?: string;
  /** Redaction-safe warnings (legacy fallback, unreadable store entry). */
  warn?: (message: string) => void;
}

export async function resolveSecret(key: SecretKey, options: ResolveSecretOptions = {}): Promise<ResolvedSecret> {
  assertKey(key);
  const env = options.env ?? process.env;
  const envName = isStaticSecretKey(key) ? SECRET_ENV_VARS[key] : undefined;
  const fromEnv = envName ? env[envName]?.trim() : undefined;
  if (fromEnv) return { key, value: fromEnv, source: "env" };
  if (options.store) {
    try {
      const stored = await options.store.get(key);
      if (stored) return { key, value: stored, source: "store" };
    } catch (e) {
      options.warn?.(
        `[secrets] reading ${key} from the ${options.store.backend} store failed: ${(e as Error).message}`,
      );
    }
  }
  const legacy = options.legacyValue?.trim();
  if (legacy) {
    options.warn?.(
      `[secrets] ${key} is read from the plaintext YAML config${options.legacyField ? ` (${options.legacyField})` : ""}; ` +
        `move it to the secret store${envName ? ` or set ${envName}` : ""}`,
    );
    return { key, value: legacy, source: "legacy_yaml" };
  }
  return { key, value: null, source: "none" };
}

// ---------------------------------------------------------------------------
// PR 03 migration: <secretsDir>/api-token → api.master_token
// ---------------------------------------------------------------------------

export type LegacyApiTokenMigrationStatus = "migrated" | "already_present" | "no_legacy_file" | "invalid_legacy_file";

export interface LegacyApiTokenMigration {
  status: LegacyApiTokenMigrationStatus;
  /** Legacy file that was checked. It is never deleted (README/SECURITY document it for HA/scripts). */
  path: string;
}

/**
 * Copies the trimmed PR 03 token file into `api.master_token` unless the store already holds a master token.
 * The legacy file is kept on purpose: it is the documented place to read the token for Home Assistant and
 * scripts, and older daemon versions (rollback) keep working with it.
 */
export async function migrateLegacyApiToken(
  store: SecretStore,
  legacyFile: string,
  fs: Pick<typeof nodeFs, "readFile"> = nodeFs,
): Promise<LegacyApiTokenMigration> {
  if (await store.has("api.master_token")) return { status: "already_present", path: legacyFile };
  let token: string;
  try {
    token = String(await fs.readFile(legacyFile, "utf8")).trim();
  } catch (e) {
    if (isErrno(e, "ENOENT")) return { status: "no_legacy_file", path: legacyFile };
    throw e;
  }
  if (!isUsableStoredApiToken(token)) return { status: "invalid_legacy_file", path: legacyFile };
  await store.set("api.master_token", token);
  return { status: "migrated", path: legacyFile };
}
