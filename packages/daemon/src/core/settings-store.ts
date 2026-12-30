import * as nodeFs from "node:fs/promises";
import path from "node:path";
import {
  SETTINGS_SCHEMA_VERSION,
  type Settings,
  type SettingsPatch,
  SETTINGS_SECTIONS,
  defaultSettings,
  settingsSchema,
} from "@qouchpotato/protocol";
import type { z } from "zod";
import { deepMerge } from "../config/loader.js";
import type { DeepReadonly } from "../state/types.js";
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
 *
 * The schemas themselves live in `@qouchpotato/protocol` (shared with the UIs and the JSON Schema export) and
 * are re-exported here unchanged.
 */

export {
  SETTINGS_SCHEMA_VERSION,
  SETTINGS_SECTIONS,
  defaultSettings,
  immichSettingsSchema,
  jellyfinSettingsSchema,
  musicSettingsSchema,
  pairingSettingsSchema,
  ambientSettingsSchema,
  settingsSchema,
  trailerSettingsSchema,
  uiSettingsSchema,
  updateSettingsSchema,
  type Settings,
  type SettingsPatch,
  type SettingsSection,
} from "@qouchpotato/protocol";

export const SETTINGS_FILE_NAME = "settings.json";
export const DEFAULT_SETTINGS_DEBOUNCE_MS = 500;

/**
 * Files written before trailers existed contain the defaults of that time (they are saved as a whole). Nobody chose
 * them, so today's defaults apply. `min_free_gb` came with the feature: its absence marks such a file.
 */
function withoutUnusedTrailerDefaults(data: Record<string, unknown>): Record<string, unknown> {
  const trailers = data["trailers"];
  if (typeof trailers !== "object" || trailers === null || "min_free_gb" in trailers) return data;
  const old: Record<string, unknown> = { max_height: 1080, max_cache_gb: 5, retention_days: 30, cinema_idle_s: 8 };
  const kept = Object.entries(trailers).filter(([key, value]) => !(key in old && old[key] === value));
  return { ...data, trailers: Object.fromEntries(kept) };
}

/**
 * The delay before a trailer could not be set in the launcher until `cinema_sound` came: a file without that field
 * holds the old default, so today's applies.
 */
function withoutOldTrailerDelay(data: Record<string, unknown>): Record<string, unknown> {
  const trailers = data["trailers"];
  if (typeof trailers !== "object" || trailers === null || "cinema_sound" in trailers) return data;
  const { debounce_ms, ...rest } = trailers as Record<string, unknown>;
  return debounce_ms === 800 ? { ...data, trailers: rest } : data;
}

/**
 * 4K used to be the default and could not be changed in the launcher: a file without `pace`, which came with the new
 * default of 1080p, holds 2160 only because it was saved as a whole.
 */
function withoutOldTrailerHeight(data: Record<string, unknown>): Record<string, unknown> {
  const trailers = data["trailers"];
  if (typeof trailers !== "object" || trailers === null || "pace" in trailers) return data;
  const { max_height, ...rest } = trailers as Record<string, unknown>;
  return max_height === 2160 ? { ...data, trailers: rest } : data;
}

/** The timing of the slideshow used to belong to `immich`. Values that differ from the old defaults are kept. */
function withAmbientSection(data: Record<string, unknown>): Record<string, unknown> {
  const { immich } = data;
  if (typeof immich !== "object" || immich === null) return data;
  const { idle_start_minutes, slide_duration_s, max_duration_minutes: _, ...rest } = immich as Record<string, unknown>;
  const ambient = {
    ...(idle_start_minutes === undefined || idle_start_minutes === 10 ? {} : { idle_start_minutes }),
    ...(slide_duration_s === undefined || slide_duration_s === 10 ? {} : { slide_duration_s }),
    ...(data["ambient"] as object | undefined),
  };
  return { ...data, immich: rest, ambient };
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
  /**
   * Appliance-specific defaults (e.g. the `ui` section of the YAML config), used for everything the settings file
   * does not contain. Persisted values always win; the first write stores the complete settings.
   */
  defaults?: SettingsPatch;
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
  private readonly defaults: DeepReadonly<Settings>;
  private current: DeepReadonly<Settings>;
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
    this.defaults = deepFreeze(settingsSchema.parse(deepMerge(defaultSettings(), options.defaults ?? {})));
    this.current = this.defaults;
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
    const upgraded = withoutOldTrailerHeight(withoutOldTrailerDelay(withoutUnusedTrailerDefaults(migrated.data)));
    const data = deepMerge(this.defaults, withAmbientSection(upgraded)) as Record<string, unknown>;
    const parsed = settingsSchema.safeParse(data);
    let next: Settings;
    if (parsed.success) {
      next = parsed.data;
    } else {
      await this.backup("invalid", warnings);
      next = this.salvage(data, warnings);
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
        out[section] = this.defaults[section];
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
