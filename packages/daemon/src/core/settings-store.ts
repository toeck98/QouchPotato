import * as nodeFs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { deepMerge } from "../config/loader.js";
import type { DeepPartial, DeepReadonly } from "../state/types.js";
import { type AtomicWriteFs, atomicWriteFile } from "./atomic-write.js";

/**
 * User-facing runtime settings (`<dataDir>/state/settings.json`), changed through the UIs via
 * `PATCH /api/v1/settings`. Unlike the YAML config they are written by the daemon itself:
 *
 * - validated with a strict Zod schema (`schema_version: 1`), unknown fields are rejected
 * - versioned: {@link migrateSettings} upgrades older files step by step before validation
 * - persisted atomically (temp file + rename), serialized (one write at a time) and debounced; `flush()` on
 *   shutdown writes pending changes
 *
 * Settings never contain secrets: credentials belong in the SecretStore (server URLs with embedded
 * `user:password@` are rejected).
 */

export const SETTINGS_SCHEMA_VERSION = 1;
export const SETTINGS_FILE_NAME = "settings.json";
export const DEFAULT_SETTINGS_DEBOUNCE_MS = 500;

/** `""` or an `http(s)://` URL without embedded credentials. */
const serverUrl = z
  .string()
  .trim()
  .max(2048)
  .refine((v) => {
    if (v === "") return true;
    try {
      const u = new URL(v);
      return (u.protocol === "http:" || u.protocol === "https:") && u.username === "" && u.password === "";
    } catch {
      return false;
    }
  }, "must be empty or an http(s) URL without credentials")
  .default("");

const isoTimestamp = z.iso.datetime({ offset: true });

export const updateSettingsSchema = z
  .object({
    channel: z.enum(["stable", "beta"]).default("stable"),
    auto_check: z.boolean().default(true),
    auto_install: z.boolean().default(false),
    check_interval_hours: z.number().int().min(1).max(168).default(24),
    /** Minimum idle time before an update may be installed automatically. */
    idle_minutes: z.number().int().min(1).max(1440).default(30),
    /** Version the user chose to skip. */
    deferred_version: z.string().trim().min(1).max(64).nullable().default(null),
    last_check_at: isoTimestamp.nullable().default(null),
  })
  .strict();

export const uiSettingsSchema = z
  .object({
    language: z.enum(["de", "en"]).default("de"),
    animations: z.enum(["full", "reduced"]).default("full"),
    /** TV overscan compensation in percent of each screen edge. */
    safe_area_pct: z.number().min(0).max(15).default(0),
    /** Shift static UI elements slightly over time (OLED burn-in protection). */
    pixel_shift_enabled: z.boolean().default(true),
  })
  .strict();

export const jellyfinSettingsSchema = z
  .object({
    enabled: z.boolean().default(false),
    server_url: serverUrl,
    player_mode: z.enum(["auto", "jmp", "mpv"]).default("auto"),
    active_profile_id: z.string().trim().min(1).max(128).nullable().default(null),
  })
  .strict();

export const immichSettingsSchema = z
  .object({
    enabled: z.boolean().default(false),
    server_url: serverUrl,
    album_ids: z.array(z.string().trim().min(1).max(128)).max(200).default([]),
    memories_enabled: z.boolean().default(true),
    slide_duration_s: z.number().int().min(3).max(300).default(10),
    idle_start_minutes: z.number().int().min(1).max(240).default(10),
    max_duration_minutes: z.number().int().min(1).max(1440).default(60),
  })
  .strict();

export const musicSettingsSchema = z
  .object({
    enabled: z.boolean().default(false),
    resume_on_return: z.enum(["ask", "auto", "never"]).default("ask"),
    on_game: z.enum(["pause", "keep"]).default("pause"),
  })
  .strict();

export const trailerSettingsSchema = z
  .object({
    enabled: z.boolean().default(true),
    cache_enabled: z.boolean().default(true),
    max_height: z.number().int().min(144).max(2160).default(1080),
    max_cache_gb: z.number().min(0.5).max(1000).default(5),
    retention_days: z.number().int().min(1).max(365).default(30),
    start_muted: z.boolean().default(true),
    debounce_ms: z.number().int().min(0).max(10_000).default(800),
    cinema_idle_s: z.number().int().min(0).max(600).default(8),
    /** No trailer downloads while the VPN tunnel is up. */
    pause_on_vpn: z.boolean().default(true),
  })
  .strict();

export const pairingSettingsSchema = z
  .object({
    pin_ttl_s: z.number().int().min(30).max(900).default(120),
    max_attempts: z.number().int().min(1).max(20).default(5),
  })
  .strict();

export const settingsSchema = z
  .object({
    schema_version: z.literal(SETTINGS_SCHEMA_VERSION).default(SETTINGS_SCHEMA_VERSION),
    updates: updateSettingsSchema.prefault({}),
    ui: uiSettingsSchema.prefault({}),
    jellyfin: jellyfinSettingsSchema.prefault({}),
    immich: immichSettingsSchema.prefault({}),
    music: musicSettingsSchema.prefault({}),
    trailers: trailerSettingsSchema.prefault({}),
    pairing: pairingSettingsSchema.prefault({}),
  })
  .strict();

export type Settings = z.output<typeof settingsSchema>;
export type SettingsPatch = DeepPartial<Settings>;
export type SettingsSection = Exclude<keyof Settings, "schema_version">;
export const SETTINGS_SECTIONS = Object.keys(settingsSchema.shape).filter(
  (k) => k !== "schema_version",
) as SettingsSection[];

/** Fresh copy of the defaults. */
export function defaultSettings(): Settings {
  return settingsSchema.parse({});
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export interface SettingsIssue {
  path: string;
  message: string;
}

/** Rejected patch (HTTP 400). */
export class SettingsValidationError extends Error {
  constructor(readonly issues: SettingsIssue[]) {
    super(`Invalid settings: ${issues.map((i) => `${i.path || "(root)"}: ${i.message}`).join("; ")}`);
    this.name = "SettingsValidationError";
  }
}

/** Unreadable / unmigratable settings file. */
export class SettingsMigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettingsMigrationError";
  }
}

const toIssues = (err: z.ZodError, prefix: string[] = []): SettingsIssue[] =>
  err.issues.map((i) => ({ path: [...prefix, ...i.path.map(String)].join("."), message: i.message }));

// ---------------------------------------------------------------------------
// Migrations
// ---------------------------------------------------------------------------

/** Upgrades a raw settings object from version `n` to (at least) `n + 1`. */
export type SettingsMigration = (raw: Record<string, unknown>) => Record<string, unknown>;

/**
 * Registered upgrades, keyed by the version they migrate *from*. A file without `schema_version` is treated as
 * version 0 (hand-written / pre-release files). Add `1: (raw) => ({ ...raw, …, schema_version: 2 })` when the
 * schema changes incompatibly.
 */
export const SETTINGS_MIGRATIONS: Readonly<Record<number, SettingsMigration>> = Object.freeze({
  0: (raw: Record<string, unknown>) => ({ ...raw, schema_version: 1 }),
});

export interface MigrateSettingsResult {
  data: Record<string, unknown>;
  fromVersion: number;
  migrated: boolean;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function migrateSettings(
  raw: unknown,
  migrations: Readonly<Record<number, SettingsMigration>> = SETTINGS_MIGRATIONS,
  targetVersion: number = SETTINGS_SCHEMA_VERSION,
): MigrateSettingsResult {
  if (!isPlainObject(raw)) throw new SettingsMigrationError("settings must be a JSON object");
  const version0 = raw["schema_version"] ?? 0;
  if (typeof version0 !== "number" || !Number.isInteger(version0) || version0 < 0) {
    throw new SettingsMigrationError(`invalid schema_version ${JSON.stringify(version0)}`);
  }
  if (version0 > targetVersion) {
    throw new SettingsMigrationError(
      `settings were written by a newer version (schema_version ${version0} > ${targetVersion})`,
    );
  }
  let data = raw;
  let version = version0;
  while (version < targetVersion) {
    const step = migrations[version];
    if (!step) throw new SettingsMigrationError(`no migration from schema_version ${version}`);
    data = step({ ...data });
    const next = data["schema_version"];
    if (typeof next !== "number" || next <= version) {
      throw new SettingsMigrationError(`migration from schema_version ${version} did not advance the version`);
    }
    version = next;
  }
  return { data, fromVersion: version0, migrated: version0 !== targetVersion };
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export type SettingsFs = AtomicWriteFs & Pick<typeof nodeFs, "readFile" | "mkdir" | "copyFile">;

export type SettingsListener = (settings: DeepReadonly<Settings>, previous: DeepReadonly<Settings>) => void;

export interface SettingsStoreOptions {
  /** `<dataDir>/state/settings.json` */
  file: string;
  /** Delay before a patch is written (trailing debounce). Default 500 ms; 0 writes on the next tick. */
  debounceMs?: number;
  fs?: SettingsFs;
  platform?: NodeJS.Platform;
  migrations?: Readonly<Record<number, SettingsMigration>>;
  /** Failures of debounced background writes (explicit `flush()` calls reject instead). */
  onError?: (error: unknown) => void;
  now?: () => Date;
}

export interface SettingsPatchOptions {
  /** Write before resolving (instead of the debounced write). */
  flush?: boolean;
}

function deepFreeze<T>(value: T): DeepReadonly<T> {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value as DeepReadonly<T>;
}

export class SettingsStore {
  readonly file: string;
  private readonly fs: SettingsFs;
  private readonly debounceMs: number;
  private readonly platform: NodeJS.Platform | undefined;
  private readonly migrations: Readonly<Record<number, SettingsMigration>>;
  private readonly onError: (error: unknown) => void;
  private readonly now: () => Date;
  private current: DeepReadonly<Settings> = deepFreeze(defaultSettings());
  private readonly listeners = new Set<SettingsListener>();
  private loading: Promise<string[]> | null = null;
  private dirty = false;
  private timer: NodeJS.Timeout | null = null;
  /** Tail of the write queue: writes never overlap. */
  private queue: Promise<void> = Promise.resolve();
  private closed = false;
  /** Successful writes (diagnostics / tests). */
  writeCount = 0;

  constructor(options: SettingsStoreOptions) {
    this.file = options.file;
    this.fs = options.fs ?? nodeFs;
    this.debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_SETTINGS_DEBOUNCE_MS);
    this.platform = options.platform;
    this.migrations = options.migrations ?? SETTINGS_MIGRATIONS;
    this.onError = options.onError ?? (() => {});
    this.now = options.now ?? (() => new Date());
  }

  /** Current settings (deeply frozen). */
  get(): DeepReadonly<Settings> {
    return this.current;
  }

  get pendingWrite(): boolean {
    return this.dirty;
  }

  subscribe(listener: SettingsListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Reads the file once (later calls return the same result). Missing file → defaults. A corrupt, unmigratable
   * or partially invalid file never fails the start: it is copied to `settings.json.<reason>-<time>.bak`, broken
   * sections fall back to their defaults, and the returned warnings say what happened.
   */
  load(): Promise<string[]> {
    this.loading ??= this.doLoad();
    return this.loading;
  }

  private async doLoad(): Promise<string[]> {
    const warnings: string[] = [];
    let text: string;
    try {
      text = String(await this.fs.readFile(this.file, "utf8"));
    } catch (e) {
      if ((e as NodeJS.ErrnoException | null)?.code === "ENOENT") return warnings;
      warnings.push(`cannot read ${this.file}: ${(e as Error).message}; using defaults`);
      return warnings;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (e) {
      await this.backup("corrupt", warnings);
      warnings.push(`${this.file} is not valid JSON (${(e as Error).message}); using defaults`);
      return warnings;
    }
    let migrated: MigrateSettingsResult;
    try {
      migrated = migrateSettings(raw, this.migrations);
    } catch (e) {
      await this.backup("unsupported", warnings);
      warnings.push(`${this.file}: ${(e as Error).message}; using defaults`);
      return warnings;
    }
    const parsed = settingsSchema.safeParse(migrated.data);
    let next: Settings;
    if (parsed.success) {
      next = parsed.data;
    } else {
      await this.backup("invalid", warnings);
      next = this.salvage(migrated.data, warnings);
    }
    this.current = deepFreeze(next);
    if (migrated.migrated || !parsed.success) {
      if (migrated.migrated) warnings.push(`migrated ${this.file} from schema_version ${migrated.fromVersion}`);
      this.dirty = true;
      this.schedule();
    }
    return warnings;
  }

  /** Keeps every section that validates on its own; broken sections and unknown keys fall back to defaults. */
  private salvage(data: Record<string, unknown>, warnings: string[]): Settings {
    const out: Record<string, unknown> = { schema_version: SETTINGS_SCHEMA_VERSION };
    for (const section of SETTINGS_SECTIONS) {
      const r = settingsSchema.shape[section].safeParse(data[section]);
      if (r.success) {
        out[section] = r.data;
      } else {
        out[section] = settingsSchema.shape[section].parse(undefined);
        const issues = toIssues(r.error, [section]).map((i) => `${i.path}: ${i.message}`);
        warnings.push(`settings section "${section}" reset to defaults (${issues.join("; ")})`);
      }
    }
    const unknown = Object.keys(data).filter(
      (k) => k !== "schema_version" && !(SETTINGS_SECTIONS as string[]).includes(k),
    );
    if (unknown.length > 0) warnings.push(`dropped unknown settings keys: ${unknown.join(", ")}`);
    return settingsSchema.parse(out);
  }

  private async backup(reason: string, warnings: string[]): Promise<void> {
    const stamp = this.now().toISOString().replace(/[:.]/g, "-");
    const target = `${this.file}.${reason}-${stamp}.bak`;
    try {
      await this.fs.copyFile(this.file, target);
      warnings.push(`kept a copy of the previous settings at ${target}`);
    } catch (e) {
      warnings.push(`could not back up ${this.file}: ${(e as Error).message}`);
    }
  }

  /**
   * Deep-merges `patch` (objects merged, arrays/scalars replaced, `null` sets nullable fields) into the current
   * settings and validates the result. Invalid patches throw {@link SettingsValidationError} and change nothing.
   */
  async patch(patch: unknown, options: SettingsPatchOptions = {}): Promise<DeepReadonly<Settings>> {
    if (!isPlainObject(patch)) {
      throw new SettingsValidationError([{ path: "", message: "settings patch must be a JSON object" }]);
    }
    const r = settingsSchema.safeParse(deepMerge(this.current, patch));
    if (!r.success) throw new SettingsValidationError(toIssues(r.error));
    const previous = this.current;
    if (JSON.stringify(r.data) !== JSON.stringify(previous)) {
      this.current = deepFreeze(r.data);
      this.dirty = true;
      for (const l of this.listeners) {
        try {
          l(this.current, previous);
        } catch {
          /* a faulty listener must not break the patch */
        }
      }
    }
    if (options.flush || this.closed) await this.flush();
    else if (this.dirty) this.schedule();
    return this.current;
  }

  /** Writes pending changes now (no-op if nothing changed). Rejects if the write fails. */
  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    return this.enqueueWrite();
  }

  /** Flushes and stops the debounce timer; later patches are written immediately. */
  async close(): Promise<void> {
    this.closed = true;
    await this.flush();
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.enqueueWrite().catch((e) => this.onError(e));
    }, this.debounceMs);
    this.timer.unref?.();
  }

  private enqueueWrite(): Promise<void> {
    const run = async (): Promise<void> => {
      if (!this.dirty) return;
      this.dirty = false;
      const snapshot = `${JSON.stringify(this.current, null, 2)}\n`;
      try {
        await this.fs.mkdir(path.dirname(this.file), { recursive: true });
        await atomicWriteFile(this.file, snapshot, {
          fs: this.fs,
          ...(this.platform ? { platform: this.platform } : {}),
        });
        this.writeCount++;
      } catch (e) {
        this.dirty = true; // retried by the next flush / patch
        throw e;
      }
    };
    const write = this.queue.then(run);
    this.queue = write.catch(() => {});
    return write;
  }
}
