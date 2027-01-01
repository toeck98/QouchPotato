import { z } from "zod";
import { CATALOG_SECTIONS } from "./constants.js";
import { MUSIC_MAX_FAVORITES, musicEntrySchema } from "./music.js";
import { PHOTO_MAX_ALBUMS, PHOTO_ORDERS } from "./photos.js";
import { setupSettingsSchema } from "./setup.js";
import { TWITCH_PLAYER_MODES, twitchClientIdSchema, twitchLoginSchema } from "./twitch.js";
import type { DeepPartial } from "./type-utils.js";
import { YOUTUBE_UA_PRESET_IDS, youtubeUserAgentCustomSchema } from "./youtube-ua.js";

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

/** What the launcher shows behind the catalog while no title is selected. */
export const IDLE_BACKGROUNDS = ["default", "static", "immich"] as const;
export type IdleBackgroundMode = (typeof IDLE_BACKGROUNDS)[number];

/**
 * File name of a picture in `<dataDir>/backgrounds`: never a path or a URL, so the daemon fetches nothing and reads
 * nothing outside that folder.
 */
export const backgroundImageNameSchema = z
  .string()
  .max(128)
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it keeps out
  .regex(/^(?!\.)[^/\\:\u0000-\u001f]+\.([Jj][Pp][Ee]?[Gg]|[Pp][Nn][Gg]|[Ww][Ee][Bb][Pp]|[Aa][Vv][Ii][Ff])$/);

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
    idle_background: z.enum(IDLE_BACKGROUNDS).default("default"),
    /** Picture of `idle_background: "static"`; `""` = none chosen. */
    idle_background_image: z.union([z.literal(""), backgroundImageNameSchema]).default(""),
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
    album_ids: z.array(z.string().trim().min(1).max(128)).max(PHOTO_MAX_ALBUMS).default([]),
    memories_enabled: z.boolean().default(true),
  })
  .strict();

export const AMBIENT_TRANSITIONS = ["kenburns", "crossfade"] as const;
export const AMBIENT_PORTRAIT_MODES = ["blur", "pair", "contain"] as const;
/** `palette`: average colour of the photo. `keep`: the light stays as it is. */
export const AMBIENT_LIGHT_MODES = ["grabber", "palette", "bias_light", "keep", "off"] as const;

/** Screensaver of the launcher. */
export const ambientSettingsSchema = z
  .object({
    /** Start by itself; by hand always works. */
    enabled: z.boolean().default(true),
    idle_start_minutes: z.number().int().min(1).max(240).default(10),
    /** `false`: also over apps that are open but neither play anything nor are games. */
    only_in_launcher: z.boolean().default(true),
    /** Minutes of screensaver until the TV goes into standby; 0 = never. */
    tv_standby_after_min: z.number().int().min(0).max(1440).default(120),
    slide_duration_s: z.number().int().min(3).max(300).default(12),
    transition: z.enum(AMBIENT_TRANSITIONS).default("kenburns"),
    transition_ms: z.number().int().min(0).max(5000).default(1500),
    /** Photos in portrait format: blurred background, two side by side, or black bars. */
    portrait_mode: z.enum(AMBIENT_PORTRAIT_MODES).default("blur"),
    order: z.enum(PHOTO_ORDERS).default("shuffle"),
    overlays: z
      .object({
        clock: z.boolean().default(true),
        date: z.boolean().default(true),
        album: z.boolean().default(false),
        location: z.boolean().default(true),
        taken_at: z.boolean().default(true),
        now_playing: z.boolean().default(true),
        /** World map with a pin where the photo was taken; only for photos with a position. */
        map: z.boolean().default(true),
      })
      .strict()
      .prefault({}),
    ambilight: z.enum(AMBIENT_LIGHT_MODES).default("grabber"),
  })
  .strict();
export type AmbientSettings = z.output<typeof ambientSettingsSchema>;

export const musicSettingsSchema = z
  .object({
    enabled: z.boolean().default(false),
    resume_on_return: z.enum(["ask", "auto", "never"]).default("ask"),
    on_game: z.enum(["pause", "keep"]).default("pause"),
    /** Managed through `/api/v1/music/favorites`. */
    favorites: z.array(musicEntrySchema).max(MUSIC_MAX_FAVORITES).default([]),
  })
  .strict();

/** The account is written by the login (`/api/v1/twitch/auth/device`); the tokens are in the secret store. */
export const twitchSettingsSchema = z
  .object({
    enabled: z.boolean().default(false),
    client_id: z.union([z.literal(""), twitchClientIdSchema]).default(""),
    user_id: z
      .string()
      .regex(/^\d{0,20}$/)
      .default(""),
    user_login: z.union([z.literal(""), twitchLoginSchema]).default(""),
    user_name: z.string().max(100).default(""),
    /** The chat beside the stream. */
    chat: z.boolean().default(true),
    /** Official embed, or the built-in mpv player with yt-dlp. */
    player: z.enum(TWITCH_PLAYER_MODES).default("embed"),
  })
  .strict();

export const youtubeIdSchema = z.string().regex(/^[A-Za-z0-9_-]{11}$/);
export const TRAILER_MAX_OVERRIDES = 500;

/**
 * How fast trailers are loaded from YouTube. The daemon falls back to `gentle` by itself when YouTube rejects a
 * download.
 */
export const TRAILER_PACES = ["gentle", "normal", "fast"] as const;
export type TrailerPace = (typeof TRAILER_PACES)[number];
export const TRAILER_PACE_LIMITS: Readonly<Record<TrailerPace, { per_hour: number; per_day: number }>> = {
  gentle: { per_hour: 60, per_day: 300 },
  normal: { per_hour: 120, per_day: 600 },
  fast: { per_hour: 200, per_day: 1000 },
};

/** `visible`: what the start page and the sections show; `all`: also whole libraries and hidden accounts. */
export const TRAILER_LOAD_SCOPES = ["visible", "all"] as const;
export type TrailerLoadScope = (typeof TRAILER_LOAD_SCOPES)[number];

export const trailerSettingsSchema = z
  .object({
    enabled: z.boolean().default(true),
    cache_enabled: z.boolean().default(true),
    /** Highest resolution of new downloads; 2160 = 4K. */
    max_height: z.number().int().min(144).max(2160).default(1080),
    pace: z.enum(TRAILER_PACES).default("normal"),
    load_scope: z.enum(TRAILER_LOAD_SCOPES).default("visible"),
    /** Ask KinoCheck for trailers; `metadata.kinocheck.enabled: false` in the config wins. */
    kinocheck: z.boolean().default(true),
    max_cache_gb: z.number().min(0.5).max(1000).default(50),
    /** No downloads while less than this is free on the drive. */
    min_free_gb: z.number().min(1).max(2000).default(100),
    /** Days a trailer is kept after its title left the dashboard. */
    retention_days: z.number().int().min(1).max(365).default(14),
    start_muted: z.boolean().default(true),
    /** Switches the sound on for as long as cinema mode lasts; only matters with `start_muted`. */
    cinema_sound: z.boolean().default(false),
    /** How long the focus rests on a card before its trailer starts. */
    debounce_ms: z.number().int().min(0).max(10_000).default(3000),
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

/** Limits of the opt-in cache for Jellyfin images, in GB. */
export const JELLYFIN_IMAGE_CACHE_MIN_GB = 0.5;
export const JELLYFIN_IMAGE_CACHE_MAX_GB = 50;
export const JELLYFIN_IMAGE_CACHE_DEFAULT_GB = 2;

/** The cache menu. */
export const cacheSettingsSchema = z
  .object({
    /** List entries of PIN protected accounts (titles, previews) as well. */
    show_protected_in_cache: z.boolean().default(false),
    /**
     * Opt-in: Jellyfin images get a cache of their own and are loaded ahead while nobody uses the computer. Off:
     * they share the image cache with everything else.
     */
    jellyfin_image_cache_enabled: z.boolean().default(false),
    jellyfin_image_cache_max_gb: z
      .number()
      .min(JELLYFIN_IMAGE_CACHE_MIN_GB)
      .max(JELLYFIN_IMAGE_CACHE_MAX_GB)
      .default(JELLYFIN_IMAGE_CACHE_DEFAULT_GB),
    /** Also load ahead for the following episodes and the next film of a collection. */
    jellyfin_image_cache_smart_next: z.boolean().default(false),
  })
  .strict();

/** Options still being tried out. */
export const experimentalSettingsSchema = z
  .object({
    /** User-Agent of YouTube TV; applies with its next start. */
    youtube_user_agent_preset: z.enum(YOUTUBE_UA_PRESET_IDS).default("default"),
    /** Used with the preset `custom`. */
    youtube_user_agent_custom: youtubeUserAgentCustomSchema.default(""),
    /** Load the Edge extension (`youtube-bridge`) into the YouTube kiosk; off by default, applies with the next start. */
    youtube_extension_enabled: z.boolean().default(false),
    /** Extension feature: pressing Back on the YouTube start page exits YouTube. */
    youtube_extension_back_exit: z.boolean().default(true),
    /** Extension feature: pressing Home pauses YouTube in the background instead of closing it. */
    youtube_extension_pause_on_home: z.boolean().default(true),
    /** Extension feature: inject `kiosk.css` (hide scrollbars, cursor and default focus outline). */
    youtube_extension_kiosk_css: z.boolean().default(true),
    /** Show the player HUD as a transparent HTML page on top of mpv. Stored only: there is no WebView2 host yet. */
    player_html_overlay: z.boolean().default(false),
    /** Show the status bar and the legend of the colour keys at the bottom of „Start“. */
    dashboard_bars: z.boolean().default(false),
  })
  .strict();

/** Licensed audio formats the built-in player can hand to the TV / receiver undecoded (bitstreaming). */
export const AUDIO_PASSTHROUGH_FORMATS = ["ac3", "eac3", "dts", "dts_hd", "truehd"] as const;
export type AudioPassthroughFormat = (typeof AUDIO_PASSTHROUGH_FORMATS)[number];

/** The built-in player (mpv); applies to the next playback. */
export const playerSettingsSchema = z
  .object({
    /**
     * `false`: the format is decoded and output as PCM. Limits `player.mpv.audio_spdif` of the configuration, it
     * never adds to it. Without `dts` there is no `dts_hd` either; without `dts_hd` its DTS core is passed through.
     */
    audio_passthrough: z
      .object({
        /** Dolby Digital. */
        ac3: z.boolean().default(true),
        /** Dolby Digital Plus, also with Atmos. */
        eac3: z.boolean().default(true),
        dts: z.boolean().default(true),
        /** DTS-HD Master Audio / High Resolution, DTS:X. */
        dts_hd: z.boolean().default(true),
        /** Dolby TrueHD, also with Atmos. */
        truehd: z.boolean().default(true),
      })
      .strict()
      .prefault({}),
  })
  .strict();
export type PlayerSettings = z.output<typeof playerSettingsSchema>;

export const settingsSchema = z
  .object({
    schema_version: z.literal(SETTINGS_SCHEMA_VERSION).default(SETTINGS_SCHEMA_VERSION),
    updates: updateSettingsSchema.prefault({}),
    ui: uiSettingsSchema.prefault({}),
    jellyfin: jellyfinSettingsSchema.prefault({}),
    immich: immichSettingsSchema.prefault({}),
    ambient: ambientSettingsSchema.prefault({}),
    music: musicSettingsSchema.prefault({}),
    twitch: twitchSettingsSchema.prefault({}),
    trailers: trailerSettingsSchema.prefault({}),
    player: playerSettingsSchema.prefault({}),
    pairing: pairingSettingsSchema.prefault({}),
    setup: setupSettingsSchema.prefault({}),
    experimental: experimentalSettingsSchema.prefault({}),
    cache: cacheSettingsSchema.prefault({}),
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

/** `GET /api/v1/backgrounds`: the pictures available for `ui.idle_background: "static"`. */
export const backgroundsResponseSchema = z.object({
  ok: z.literal(true),
  /** Folder on the HTPC the pictures are read from. */
  directory: z.string(),
  images: z.array(
    z.object({
      name: backgroundImageNameSchema,
      /** Signed and relative. */
      url: z.string().min(1),
    }),
  ),
});
export type BackgroundsResponse = z.output<typeof backgroundsResponseSchema>;
export type BackgroundImage = BackgroundsResponse["images"][number];

/** `GET /api/v1/settings` and `PATCH /api/v1/settings` response body. */
export const settingsResponseSchema = z.object({ ok: z.literal(true), settings: settingsSchema });
export type SettingsResponse = z.output<typeof settingsResponseSchema>;
