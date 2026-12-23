import type { QouchPotatoConfig } from "../config/schema.js";
import type { SecretKey } from "./secret-store.js";

/**
 * Secrets that older configs keep in plaintext YAML. They are still honoured as the lowest-precedence source
 * (env > SecretStore > YAML, with a warning), and resolved values are written back into an in-memory copy of the
 * config so the services keep reading the familiar fields.
 */
export const LEGACY_YAML_SECRET_FIELDS = Object.freeze({
  "api.master_token": "server.auth_token",
  "jellyfin.api_key": "media.jellyfin.api_key",
  "hyperion.token": "hyperion.token",
  "mqtt.password": "mqtt.password",
} as const satisfies Partial<Record<SecretKey, string>>);

export type LegacyYamlSecretKey = keyof typeof LEGACY_YAML_SECRET_FIELDS;
export const LEGACY_YAML_SECRET_KEYS = Object.keys(LEGACY_YAML_SECRET_FIELDS) as LegacyYamlSecretKey[];

/** Plaintext value of a legacy YAML secret field ("" if unset). */
export function readLegacyYamlSecret(config: QouchPotatoConfig, key: LegacyYamlSecretKey): string {
  switch (key) {
    case "api.master_token":
      return config.server.auth_token;
    case "jellyfin.api_key":
      return config.media.jellyfin.api_key;
    case "hyperion.token":
      return config.hyperion.token;
    case "mqtt.password":
      return config.mqtt.password;
  }
}

/**
 * Copy of `config` with the given secret values applied to their legacy fields. `api.master_token` is not
 * applied (the API token is passed to the server separately so its source can be reported).
 */
export function applySecretsToConfig(
  config: QouchPotatoConfig,
  values: Partial<Record<SecretKey, string | null | undefined>>,
): QouchPotatoConfig {
  const jellyfin = values["jellyfin.api_key"];
  const hyperion = values["hyperion.token"];
  const mqtt = values["mqtt.password"];
  return {
    ...config,
    media: jellyfin ? { ...config.media, jellyfin: { ...config.media.jellyfin, api_key: jellyfin } } : config.media,
    hyperion: hyperion ? { ...config.hyperion, token: hyperion } : config.hyperion,
    mqtt: mqtt ? { ...config.mqtt, password: mqtt } : config.mqtt,
  };
}
