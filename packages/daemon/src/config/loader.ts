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

export function loadConfig(options: LoadConfigOptions = {}): QouchPotatoConfig {
  const defaultPath = options.defaultPath ?? DEFAULT_CONFIG_PATH;
  const base = readYamlFile(defaultPath);
  if (options.path === undefined) {
    return parseConfig(base, defaultPath);
  }
  const override = readYamlFile(options.path);
  if (override !== null && override !== undefined && !isPlainObject(override)) {
    throw new ConfigError(`Config override "${options.path}" must be a YAML mapping`, options.path);
  }
  return parseConfig(deepMerge(base, override ?? {}), options.path);
}
