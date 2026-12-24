import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, YAMLParseError } from "yaml";
import { configSchema, type QouchPotatoConfig } from "./schema.js";

export class ConfigError extends Error {
  constructor(
    message: string,
    readonly file?: string,
    readonly issues: string[] = [],
  ) {
    super(message);
    this.name = "ConfigError";
  }
}

/** Absolute path to the repo's config/default.yaml (works from src/ and dist/). */
export const DEFAULT_CONFIG_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../config/default.yaml",
);

export interface LoadConfigOptions {
  /**
   * Optional override file. Its values are deep-merged over config/default.yaml
   * (objects are merged, arrays and scalars are replaced).
   */
  path?: string;
  /** Replaces the location of the base defaults (mainly for tests). */
  defaultPath?: string;
  /** Receives deprecation warnings (default: `console.warn`). They never contain secrets. */
  warn?: (message: string) => void;
}

function readYamlFile(file: string): unknown {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new ConfigError(`Cannot read config file "${file}": ${reason}`, file);
  }
  try {
    return parseYaml(text);
  } catch (err) {
    const reason = err instanceof YAMLParseError ? err.message : String(err);
    throw new ConfigError(`Invalid YAML in "${file}": ${reason}`, file);
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function deepMerge(base: unknown, override: unknown): unknown {
  if (isPlainObject(base) && isPlainObject(override)) {
    const out: Record<string, unknown> = { ...base };
    for (const [k, v] of Object.entries(override)) {
      // defineProperty: a YAML key "__proto__" must stay a normal (and thus schema-rejected) key instead of
      // silently replacing the prototype; Object.hasOwn ignores inherited keys.
      Object.defineProperty(out, k, {
        value: Object.hasOwn(base, k) ? deepMerge(base[k], v) : v,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return override === undefined ? base : override;
}

/** Validates an already-parsed value against the config schema. */
export function parseConfig(raw: unknown, source = "<config>"): QouchPotatoConfig {
  const result = configSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new ConfigError(
      `Invalid configuration in ${source}:\n${issues.map((i) => `  - ${i}`).join("\n")}`,
      source,
      issues,
    );
  }
  return result.data;
}

/** Legacy `media.jellyfin` fields that moved to the top-level `jellyfin` block, with their old defaults. */
const LEGACY_JELLYFIN_FIELDS = Object.freeze({ enabled: false, server_url: "", device_name: "QouchPotato" });

export interface LegacyMigration {
  raw: unknown;
  /** Deprecation warnings (field names only, never values or the API key). */
  warnings: string[];
}

/**
 * Copies `media.jellyfin.{enabled,server_url,device_name}` of a hand-written config into `jellyfin`, unless the
 * field is already set there. Must run on the user's file *before* it is merged over the defaults (which set
 * every `jellyfin` field). The legacy block stays: `/Sessions` telemetry still reads it.
 */
export function migrateLegacy(raw: unknown): LegacyMigration {
  const unchanged: LegacyMigration = { raw, warnings: [] };
  if (!isPlainObject(raw) || !isPlainObject(raw["media"])) return unchanged;
  const legacy = raw["media"]["jellyfin"];
  const current = raw["jellyfin"] ?? {};
  if (!isPlainObject(legacy) || !isPlainObject(current)) return unchanged;
  const moved = Object.entries(LEGACY_JELLYFIN_FIELDS).filter(
    ([key, fallback]) => Object.hasOwn(legacy, key) && !Object.hasOwn(current, key) && legacy[key] !== fallback,
  );
  if (moved.length === 0) return unchanged;
  const jellyfin = { ...current, ...Object.fromEntries(moved.map(([key]) => [key, legacy[key]])) };
  const names = moved.map(([key]) => `media.jellyfin.${key}`).join(", ");
  return {
    raw: { ...raw, jellyfin },
    warnings: [`[config] ${names} is deprecated; move it to the top-level "jellyfin" section`],
  };
}

export function loadConfig(options: LoadConfigOptions = {}): QouchPotatoConfig {
  const defaultPath = options.defaultPath ?? DEFAULT_CONFIG_PATH;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const migrate = (raw: unknown): unknown => {
    const result = migrateLegacy(raw);
    for (const w of result.warnings) warn(w);
    return result.raw;
  };
  const base = readYamlFile(defaultPath);
  if (options.path === undefined) {
    return parseConfig(migrate(base), defaultPath);
  }
  const override = readYamlFile(options.path);
  if (override !== null && override !== undefined && !isPlainObject(override)) {
    throw new ConfigError(`Config override "${options.path}" must be a YAML mapping`, options.path);
  }
  return parseConfig(deepMerge(base, migrate(override ?? {})), options.path);
}
