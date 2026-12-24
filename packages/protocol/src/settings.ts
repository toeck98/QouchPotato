import { z } from "zod";
import { CATALOG_SECTIONS } from "./constants.js";
import type { DeepPartial } from "./type-utils.js";

/**
 * User-facing runtime settings (`GET/PATCH /api/v1/settings`, persisted by the daemon in
 * `<dataDir>/state/settings.json`). Strict schema (`schema_version: 1`): unknown fields are rejected.
 * Settings never contain secrets (server URLs with embedded `user:password@` are rejected).
 *
 * The daemon's `SettingsStore` (PR 08) validates, migrates and persists with exactly these schemas.
 */

export const SETTINGS_SCHEMA_VERSION = 1;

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
    /** Check GitHub releases on start (~2 min after boot) and every `check_interval_hours`. */
    auto_check: z.boolean().default(true),
    /** Install new releases automatically once the IdleGate allows it (`updates.policy: enabled` only). */
    auto_install: z.boolean().default(false),
    /** Hours between two automatic release checks (1 h … 30 days); applied live without a restart. */
    check_interval_hours: z.number().int().min(1).max(720).default(24),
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
    /** Maximum distance (px) of the pixel shift from the regular position. */
    pixel_shift_px: z.number().int().min(0).max(16).default(4),
    /** Minutes between two pixel shift positions. */
    pixel_shift_interval_min: z.number().int().min(1).max(30).default(3),
    /** Brightness cap of the launcher UI in percent (100 = pure white text). */
    max_ui_luminance_pct: z.number().int().min(50).max(100).default(80),
    /** Section the launcher opens with. */
    default_section: z.enum(CATALOG_SECTIONS).default("home"),
  })
  .strict();

export const JELLYFIN_MAX_ACCOUNTS = 20;
export const JELLYFIN_DEFAULT_ACCOUNT_COLOR = "#38bdf8";

/**
 * Metadata of a connected Jellyfin account. The access token lives in the SecretStore; `pin_hash` is
 * `scrypt$<saltHex>$<hashHex>` (never a plaintext PIN) and is redacted from `GET /api/v1/settings`.
 */
export const jellyfinAccountSettingsSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]{1,64}$/),
    user_id: z.string().trim().min(1).max(128),
    name: z.string().trim().min(1).max(128),
    color: z.string().trim().min(1).max(32).default(JELLYFIN_DEFAULT_ACCOUNT_COLOR),
    trailers_enabled: z.boolean().default(true),
    pin_hash: z
      .string()
      .regex(/^scrypt\$[0-9a-f]{16,128}\$[0-9a-f]{32,256}$/)
      .nullable()
      .default(null),
    /**
     * Origin (`scheme://host[:port]`) of the server that issued this account's access token. The daemon sends the
     * token to no other origin.
     */
    server_origin: z.string().min(1).max(2048).optional(),
  })
  .strict();

export const jellyfinSettingsSchema = z
  .object({
    enabled: z.boolean().default(false),
    server_url: serverUrl,
    player_mode: z.enum(["auto", "jmp", "mpv"]).default("auto"),
    active_profile_id: z.string().trim().min(1).max(128).nullable().default(null),
    /** Managed through `/api/v1/jellyfin/profiles` only. */
    accounts: z.array(jellyfinAccountSettingsSchema).max(JELLYFIN_MAX_ACCOUNTS).default([]),
    default_account_id: z.string().trim().min(1).max(128).nullable().default(null),
    dashboard_mode: z.enum(["all", "active"]).default("all"),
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

export const youtubeIdSchema = z.string().regex(/^[A-Za-z0-9_-]{11}$/);
export const TRAILER_MAX_OVERRIDES = 500;

export const trailerSettingsSchema = z
  .object({
    enabled: z.boolean().default(true),
    cache_enabled: z.boolean().default(true),
    max_height: z.number().int().min(144).max(2160).default(2160),
    max_cache_gb: z.number().min(0.5).max(1000).default(50),
    /** No downloads while less than this is free on the drive. */
    min_free_gb: z.number().min(1).max(2000).default(100),
    /** Days a trailer is kept after its title left the dashboard. */
    retention_days: z.number().int().min(1).max(365).default(14),
    start_muted: z.boolean().default(true),
    debounce_ms: z.number().int().min(0).max(10_000).default(800),
    /** Seconds without an input until only the trailer is visible; 0 = never. */
    cinema_idle_s: z.number().int().min(0).max(600).default(6),
    /** No trailer downloads while the VPN tunnel is up. */
    pause_on_vpn: z.boolean().default(true),
    /** Chosen by hand through `POST /api/v1/trailers/override`; `video` null = no trailer. */
    overrides: z
      .array(z.object({ title: z.string().min(1).max(200), video: youtubeIdSchema.nullable() }))
      .max(TRAILER_MAX_OVERRIDES)
      .default([]),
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

export type TrailerSettings = z.output<typeof trailerSettingsSchema>;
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

/** `GET /api/v1/settings` and `PATCH /api/v1/settings` response body. */
export const settingsResponseSchema = z.object({ ok: z.literal(true), settings: settingsSchema });
export type SettingsResponse = z.output<typeof settingsResponseSchema>;
