import { APP_IDS, type Settings, uiSettingsSchema, VPN_MODES } from "@qouchpotato/protocol";
import { z } from "zod";
import { isProxyRange } from "../security/trusted-proxies.js";

// Single source of truth: the wire protocol (shared with the UIs).
export { APP_IDS, VPN_MODES };
export const GAMING_AMBILIGHT_MODES = ["ambilight", "keep", "off"] as const;

const port = z.number().int().min(1).max(65535);
const nonEmpty = z.string().min(1);

/** `*` (any origin) or a browser origin such as `http://192.168.1.20:8080` (no path). */
const corsOrigin = z
  .string()
  .trim()
  .regex(/^(\*|https?:\/\/[^\s/?#]+\/?)$/i, 'must be "*" or an origin such as http://host:port');

/** `*` (any host) or a host name / IP, optionally with `:port` (ignored) or IPv6 brackets. */
const allowedHost = z
  .string()
  .trim()
  .regex(/^(\*|\[[0-9a-z:.%]+\](:\d{1,5})?|[^\s/\\?#@[\]]+)$/i, 'must be "*" or a host name / IP (optional :port)');

/** Host name or IP without a port. */
const hostname = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[0-9a-z_:.-]+$/, "must be a host name or IP without a port");

/** HTTPS in addition to HTTP, with certificate files that are renewed elsewhere (docs/user/https.md). */
const tlsSchema = z
  .object({
    enabled: z.boolean().default(false),
    port: port.default(8443),
    /** PEM certificate including the intermediate certificates (`fullchain.pem`). */
    cert_file: z.string().trim().default(""),
    /** Unencrypted PEM key (`privkey.pem`). */
    key_file: z.string().trim().default(""),
    /** Names the certificate has to cover; they are allowed `Host` values as well. */
    hostnames: z.array(hostname).default([]),
    /** `watch`: use a renewed certificate without a restart. */
    reload: z.enum(["watch", "off"]).default("watch"),
  })
  .strict()
  .refine((t) => !t.enabled || (t.cert_file !== "" && t.key_file !== ""), "needs cert_file and key_file");

export const serverSchema = z
  .object({
    host: nonEmpty,
    port,
    /**
     * Shared API token for `/api/v1/*` and `/ws`. Env `QOUCHPOTATO_API_TOKEN` wins. Empty = the daemon uses (and
     * on first start generates) a random token in the per-user secrets file. Authentication is always on.
     */
    auth_token: z.string().trim().default(""),
    /** Explicit opt-out: no authentication if no token is configured. Never use on a reachable network. */
    allow_insecure_no_auth: z.boolean().default(false),
    /** Allowed browser origins for CORS. Empty = same-origin only (no CORS headers); `*` = any origin. */
    cors_origins: z.array(corsOrigin).default([]),
    /**
     * Extra `Host` header values (DNS-rebinding guard). Always allowed: localhost, loopback, the machine's
     * interface addresses, `os.hostname()` and `<hostname>.local`. `*` disables the check.
     */
    allowed_hosts: z.array(allowedHost).default([]),
    /** Maximum concurrent WebSocket connections per client IP. */
    max_ws_per_ip: z.number().int().min(1).max(1000).default(20),
    tls: tlsSchema.prefault({}),
    /** Reverse proxies (IP or CIDR) whose `X-Forwarded-For` tells the client's address. */
    trusted_proxies: z
      .array(z.string().trim().refine(isProxyRange, "must be an IP address or a CIDR range"))
      .default([]),
  })
  .strict()
  .refine((s) => !s.tls.enabled || s.tls.port !== s.port, { path: ["tls", "port"], error: "must differ from port" });

export const launcherSchema = z
  .object({
    url: z.string().url(),
    /** Start the 10-foot launcher automatically when the daemon starts. */
    auto_launch: z.boolean().default(true),
  })
  .strict();

/**
 * Media telemetry bridge (Windows SMTC + optional Jellyfin `/Sessions` polling). Every level falls back to its
 * defaults (`prefault({})`), so a config without a `media:` section stays valid.
 */
export const mediaSchema = z
  .object({
    enabled: z.boolean().default(true),
    poll_interval_ms: z.number().int().min(250).default(2000),
    smtc: z
      .object({
        enabled: z.boolean().default(true),
      })
      .strict()
      .prefault({}),
    jellyfin: z
      .object({
        enabled: z.boolean().default(false),
        /** `http(s)://host:port` of the Jellyfin server; empty = adapter disabled. */
        server_url: z
          .string()
          .refine((v) => v === "" || /^https?:\/\/.+/.test(v), "must be empty or an http(s) URL")
          .default(""),
        /** Optional API key. Env: `QOUCHPOTATO_JELLYFIN_API_KEY`. Never logged. */
        api_key: z.string().default(""),
        /** Filter for `/Sessions` (matches `DeviceName` or `Client`, case-insensitive). Empty = first playing session. */
        device_name: z.string().default("QouchPotato"),
      })
      .strict()
      .prefault({}),
  })
  .strict();

export const UPDATE_POLICIES = ["enabled", "check_only", "disabled"] as const;
export type UpdatePolicy = (typeof UPDATE_POLICIES)[number];
export const DEFAULT_UPDATE_REPO = "toeck98/QouchPotato";

/**
 * GitHub repository as `owner/name` – never a URL, host or path: the daemon always talks to
 * `https://api.github.com/repos/<owner>/<name>/releases/latest` and nothing else. Owner: 1–39 letters, digits or
 * inner hyphens (GitHub rules); name: 1–100 of `[A-Za-z0-9._-]`, not `.` / `..`.
 */
export const GITHUB_REPO_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

/**
 * Self-update (PR 15). `policy` is an administrator decision and therefore lives in the config, not in the
 * runtime settings: `enabled` (check + install), `check_only` (check and report, never install), `disabled`.
 */
export const updatesConfigSchema = z
  .object({
    policy: z.enum(UPDATE_POLICIES).default("enabled"),
    repo: z
      .string()
      .trim()
      .regex(GITHUB_REPO_PATTERN, 'must be a GitHub repository "owner/name" (no URL)')
      .default(DEFAULT_UPDATE_REPO),
  })
  .strict();

/** Network facts the daemon reports to its clients. */
export const networkSchema = z
  .object({
    /**
     * MAC address for Wake-on-LAN (`aa:bb:cc:dd:ee:ff`, `-` / no separators are fine). Empty = the interface the
     * client is connected through is detected automatically.
     */
    wol_mac: z
      .string()
      .trim()
      .regex(/^$|^[0-9a-f]{2}(?:[:-]?[0-9a-f]{2}){5}$/i, "must be empty or a MAC address")
      .default(""),
  })
  .strict();

/**
 * Initial launcher UI settings of this appliance. They are only the starting point: as soon as the user changes a
 * setting in the launcher, `<dataDir>/state/settings.json` wins (see {@link uiSettingsDefaults}). The value ranges
 * are those of `settings.ui`.
 */
const uiSetting = uiSettingsSchema.shape;
export const uiConfigSchema = z
  .object({
    /** TV overscan compensation in percent of each screen edge. */
    safe_area_pct: uiSetting.safe_area_pct.unwrap().default(3),
    animations: uiSetting.animations,
    default_section: uiSetting.default_section,
    oled_protection: z
      .object({
        /** Maximum pixel shift distance; 0 disables it. */
        pixel_shift_px: uiSetting.pixel_shift_px,
        pixel_shift_interval_min: uiSetting.pixel_shift_interval_min,
        max_ui_luminance_pct: uiSetting.max_ui_luminance_pct,
      })
      .strict()
      .prefault({}),
  })
  .strict();
export type UiConfig = z.infer<typeof uiConfigSchema>;

/** `settings.ui` defaults derived from the `ui` config section. */
export function uiSettingsDefaults(ui: UiConfig): Partial<Settings["ui"]> {
  const { oled_protection, ...rest } = ui;
  return { ...rest, ...oled_protection };
}

export const JELLYFIN_ROWS = [
  "continue_watching",
  "next_up",
  "latest",
  "recommended_movies",
  "recommended_series",
  "favorites",
] as const;
export type JellyfinRowId = (typeof JELLYFIN_ROWS)[number];

/**
 * Jellyfin catalog with several accounts. The values are the appliance defaults: server URL, dashboard mode and
 * accounts changed in the launcher live in `settings.json` and win. Tokens are never part of the config.
 */
export const jellyfinConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    server_url: z
      .string()
      .refine((v) => v === "" || /^https?:\/\/[^/@]+(\/.*)?$/.test(v), "must be empty or an http(s) URL")
      .default(""),
    device_name: nonEmpty.default("QouchPotato"),
    jmp_device_name: nonEmpty.default("QouchPotato-JMP"),
    player: z.enum(["auto", "jmp_remote", "qp_mpv"]).default("auto"),
    prefer_jmp_ui: z.boolean().default(false),
    on_leave: z.enum(["stop", "pause", "keep"]).default("stop"),
    dashboard: z
      .object({
        mode: z.enum(["all", "active"]).default("all"),
        dedupe_shared: z.boolean().default(true),
      })
      .strict()
      .prefault({}),
    app_start: z
      .object({ profile_picker: z.boolean().default(true) })
      .strict()
      .prefault({}),
    /** Account id or name used when nothing else decides who plays. */
    default_account: z.string().default(""),
    rows: z.array(z.enum(JELLYFIN_ROWS)).default([...JELLYFIN_ROWS]),
    row_limit: z.number().int().min(1).max(100).default(20),
    images: z
      .object({
        backdrop_max_width: z.number().int().min(320).max(7680).default(3840),
        quality: z.number().int().min(1).max(100).default(85),
        format: z.enum(["webp", "jpg", "png"]).default("webp"),
      })
      .strict()
      .prefault({}),
  })
  .strict();
export type JellyfinConfig = z.infer<typeof jellyfinConfigSchema>;

/** Plain option value: one argv element without whitespace, quotes or shell metacharacters. */
const mpvToken = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.,-]*$/, "may only contain letters, digits and _ . , -");

/** Device names as Windows reports them (spaces and brackets are fine: there is no shell). */
const mpvDeviceName = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[^\p{Cc}]+$/u, "must not contain control characters");

/**
 * mpv options `extra_args` must never set: they execute code (scripts, input commands, config includes), open a
 * control channel, leak or override the request headers, weaken TLS, write files, or override what the daemon
 * sets itself. A name also covers every `name-*` option (including `-append` / `-add`), with or without `no-`.
 */
export const MPV_FORBIDDEN_OPTIONS = [
  "input-ipc-server",
  "input-ipc-client",
  "input-conf",
  "input-test",
  "input-file",
  "input-commands",
  "script",
  "scripts",
  "load-scripts",
  "include",
  "config-dir",
  "http-header-fields",
  "http-proxy",
  "cookies",
  "tls",
  "stream-lavf-o",
  "demuxer-lavf-o",
  "ytdl",
  "log-file",
  "dump-stats",
  "stream-dump",
  "stream-record",
  "o",
  "of",
  "ofopts",
  "ovc",
  "ovcopts",
  "oac",
  "oacopts",
  "playlist",
  "sub-file",
  "sub-files",
  "audio-file",
  "audio-files",
  "external-file",
  "external-files",
  "cover-art-file",
  "cover-art-files",
  "terminal",
  "idle",
  "keep-open",
] as const;

const mpvExtraArg = z
  .string()
  .max(256)
  .regex(
    /^--[a-z0-9][a-z0-9-]*(=[A-Za-z0-9_+.,:=/@%-]*)?$/,
    "must look like --option or --option=value without spaces, quotes or shell metacharacters",
  )
  .refine((v) => !v.includes("://"), "must not contain URLs")
  .refine((v) => {
    const name = v.slice(2).split("=")[0]!.replace(/^no-/, "");
    return !MPV_FORBIDDEN_OPTIONS.some((f) => name === f || name.startsWith(`${f}-`));
  }, "this mpv option is not allowed");

/** Built-in mpv player for Jellyfin (`player.mpv`). */
export const mpvConfigSchema = z
  .object({
    executable: nonEmpty.default("mpv"),
    /** Windows: load mpv from its GitHub releases if `executable` is the default and no mpv is installed. */
    auto_install: z.boolean().default(true),
    /** `auto` = the GPU that drives the TV (Windows), else an adapter name (prefix). */
    d3d11_adapter: mpvDeviceName.default("auto"),
    hwdec: mpvToken.default("d3d11va"),
    vo: mpvToken.default("gpu-next"),
    target_colorspace_hint: z.boolean().default(true),
    audio_exclusive: z.boolean().default(true),
    /** Codecs passed through to the TV / receiver; empty = decode everything. */
    audio_spdif: z
      .string()
      .regex(/^([a-z0-9-]+(,[a-z0-9-]+)*)?$/, "must be a comma separated codec list")
      .default("ac3,eac3,dts,dts-hd,truehd"),
    /** `auto` = the TV / HDMI output if it can be identified, else an mpv `--audio-device` value. */
    audio_device: mpvDeviceName.default("auto"),
    /** OLED guard: paused playback is stopped after this many minutes. */
    paused_timeout_min: z.number().int().min(1).max(240).default(20),
    /** Reserved: switching the display refresh rate is not implemented yet. */
    refresh_matching: z.boolean().default(false),
    extra_args: z.array(mpvExtraArg).max(32).default([]),
  })
  .strict();
export type MpvConfig = z.infer<typeof mpvConfigSchema>;

export const playerSchema = z.object({ mpv: mpvConfigSchema.prefault({}) }).strict();

/** `audio`: the Windows output that leads to the TV. */
export const audioSchema = z
  .object({
    /** `auto` = the TV / HDMI output of its graphics card, `off` = leave it alone, else a part of its name. */
    tv_output: nonEmpty.default("auto"),
    /** Windows at 100 %: the TV or the soundbar sets the volume. */
    tv_full_volume: z.boolean().default(true),
  })
  .strict();
export type AudioConfig = z.infer<typeof audioSchema>;

/** SteamID64 of an individual account. A string: the number does not survive a YAML / JSON double. */
const steamId64 = z.string().regex(/^7656119\d{10}$/, "expected a SteamID64 in quotes");

/** `apps.steam.library`: the local multi-account game library. */
export const steamLibrarySchema = z
  .object({
    enabled: z.boolean().default(true),
    /** Steam installation directory; empty = from the Windows registry. */
    steam_path: z.string().default(""),
    accounts: z.union([z.literal("auto"), steamId64]).default("auto"),
    account_switch: z.enum(["guided", "auto", "off"]).default("guided"),
    return_to: z.enum(["launcher", "bigpicture"]).default("launcher"),
    hide_appids: z.array(z.number().int().min(0).max(0xffffffff)).default([228980]),
    /** Descriptions, controller support and artwork from the Steam store (no key, no account data). */
    store: z
      .object({ enabled: z.boolean().default(true) })
      .strict()
      .prefault({}),
    /** Owned games that are not installed. Key: `QOUCHPOTATO_STEAM_WEB_API_KEY`; `steam_id` limits it to one account. */
    web_api: z
      .object({ enabled: z.boolean().default(false), steam_id: z.union([z.literal(""), steamId64]).default("") })
      .strict()
      .prefault({}),
    /** Artwork the store does not have. Key: `QOUCHPOTATO_STEAMGRIDDB_API_KEY`. */
    steamgriddb: z
      .object({ enabled: z.boolean().default(false) })
      .strict()
      .prefault({}),
  })
  .strict();
export type SteamLibraryConfig = z.output<typeof steamLibrarySchema>;

/** `metadata`: services that know the trailers of a title. Keys are secrets, never config. */
export const metadataSchema = z
  .object({
    /** Token: `QOUCHPOTATO_TMDB_READ_ACCESS_TOKEN`. */
    tmdb: z
      .object({ enabled: z.boolean().default(false) })
      .strict()
      .prefault({}),
    /**
     * On by default: works without a key; `QOUCHPOTATO_KINOCHECK_API_KEY` raises the quota. Can also be switched off
     * in the settings of the launcher.
     */
    kinocheck: z
      .object({ enabled: z.boolean().default(true) })
      .strict()
      .prefault({}),
    /** On by default: works without a key, by IMDb id. */
    cinemeta: z
      .object({ enabled: z.boolean().default(true) })
      .strict()
      .prefault({}),
    /** Client secret of an own confidential Twitch application: `QOUCHPOTATO_IGDB_CLIENT_SECRET`. */
    igdb: z
      .object({
        enabled: z.boolean().default(false),
        client_id: z
          .string()
          .regex(/^[a-z0-9]{0,64}$/, "expected a Twitch client id")
          .default(""),
      })
      .strict()
      .prefault({}),
  })
  .strict();
export type MetadataConfig = z.output<typeof metadataSchema>;

const seconds = z.number().int().min(0).max(86_400);

/** `trailers`: previews for the dashboard, loaded in the background and played from the local cache. */
export const trailersSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** Preferred first, ISO 639-1. */
    languages: z
      .array(z.string().regex(/^[a-z]{2}$/, "expected a language code such as de"))
      .min(1)
      .max(5)
      .default(["de", "en"]),
    /** Upper limit; the resolution of the TV can lower it further. */
    max_height: z.number().int().min(480).max(2160).default(2160),
    /** What the launcher can decode; `auto` = VP9 and H.264 until the launcher reports more. */
    codecs: z.union([z.literal("auto"), z.array(z.enum(["av1", "vp9", "h264"])).min(1)]).default("auto"),
    /** Longer videos are skipped, not cut. */
    reject_longer_than_s: seconds.min(30).default(600),
    youtube: z
      .object({
        enabled: z.boolean().default(true),
        /** Search YouTube by name and year for films and shows no other source has a working trailer for. */
        search: z.boolean().default(true),
        rate_limit_mbit: z.number().min(1).max(1000).default(50),
        min_interval_s: seconds.min(10).default(10),
        max_interval_s: seconds.default(30),
        /** Optional ceilings; without them the pace chosen in the settings of the launcher decides. */
        max_per_hour: z.number().int().min(1).max(200).optional(),
        max_per_day: z.number().int().min(1).max(1000).optional(),
      })
      .strict()
      .refine((v) => v.max_interval_s >= v.min_interval_s, "max_interval_s must not be below min_interval_s")
      .prefault({}),
    /** Media tools (Windows): loaded from the projects' GitHub releases, versions and checksums are fixed. */
    tools: z
      .object({
        auto_install: z.boolean().default(true),
        /** Weekly, only releases signed by the project. */
        update_yt_dlp: z.boolean().default(true),
      })
      .strict()
      .prefault({}),
    loudness: z
      .object({
        target_lufs: z.number().min(-40).max(-10).default(-23),
        true_peak_db: z.number().min(-9).max(0).default(-1),
      })
      .strict()
      .prefault({}),
  })
  .strict();
export type TrailersConfig = z.output<typeof trailersSchema>;

export const configSchema = z
  .object({
    server: serverSchema,
    apps: z
      .object({
        launcher: launcherSchema,
        youtube: z
          .object({
            executable: nonEmpty,
            url: z.string().url(),
            user_agent: nonEmpty,
            flags: z.array(z.string()),
          })
          .strict(),
        jellyfin: z
          .object({
            executable: nonEmpty,
            args: z.array(z.string()),
          })
          .strict(),
        steam: z
          .object({
            executable: nonEmpty,
            args: z.array(z.string()),
            bigpicture_uri: nonEmpty,
            allow_child_focus: z.boolean(),
            library: steamLibrarySchema.prefault({}),
          })
          .strict(),
        emulationstation: z
          .object({
            executable: nonEmpty,
            args: z.array(z.string()),
            allow_child_focus: z.boolean(),
          })
          .strict(),
        moonlight: z
          .object({
            executable: nonEmpty.default("C:\\Program Files\\Moonlight Game Streaming\\Moonlight.exe"),
            args: z.array(z.string()).default([]),
            host: z.string().default(""),
            app: z.string().default(""),
            allow_child_focus: z.boolean().default(true),
          })
          .strict()
          .prefault({}),
      })
      .strict(),
    cec: z
      .object({
        enabled: z.boolean(),
        client_executable: nonEmpty,
        com_port: z.string(),
        /** Legacy fallback for `osd_name` (older configs); `osd_name` is what cec-client announces. */
        device_name: z.string().optional(),
        osd_name: nonEmpty,
        hdmi_port: z.number().int().min(1).max(15),
        base_device: z.number().int().min(0).max(15),
        power_on_tv_on_start: z.boolean(),
        standby_tv_on_stop: z.boolean(),
      })
      .strict(),
    vpn: z
      .object({
        provider: z.literal("nordvpn"),
        mode: z.enum(VPN_MODES),
        wireguard: z
          .object({
            executable: nonEmpty,
            config_dir: nonEmpty,
            config_pattern: nonEmpty,
          })
          .strict(),
        cli: z.object({ executable: nonEmpty }).strict(),
        lan_bypass_subnets: z
          .array(z.string().regex(/^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/, "must be an IPv4 CIDR"))
          .min(1),
        countries: z.array(nonEmpty).min(1),
        default_country: nonEmpty,
        ip_insights_url: z.string().url(),
      })
      .strict()
      .refine((v) => v.countries.includes(v.default_country), {
        message: "default_country must be listed in countries",
        path: ["default_country"],
      }),
    hyperion: z
      .object({
        enabled: z.boolean(),
        json_rpc_url: z.string().url(),
        token: z.string(),
        instance: z.number().int().min(0),
        poll_interval_ms: z.number().int().min(250),
        default_brightness: z.number().min(0).max(100),
        auto_sync: z
          .object({
            enabled: z.boolean(),
            off_on_tv_standby: z.boolean(),
            on_on_tv_wake: z.boolean(),
            on_on_playback: z.boolean(),
            gaming_mode: z.enum(GAMING_AMBILIGHT_MODES),
          })
          .strict(),
      })
      .strict(),
    bluetooth: z
      .object({
        enabled: z.boolean(),
        poll_interval_ms: z.number().int().min(500),
        scan_duration_ms: z.number().int().min(1000).max(120000),
      })
      .strict(),
    media: mediaSchema.prefault({}),
    jellyfin: jellyfinConfigSchema.prefault({}),
    player: playerSchema.prefault({}),
    audio: audioSchema.prefault({}),
    metadata: metadataSchema.prefault({}),
    trailers: trailersSchema.prefault({}),
    updates: updatesConfigSchema.prefault({}),
    network: networkSchema.prefault({}),
    ui: uiConfigSchema.prefault({}),
    mqtt: z
      .object({
        enabled: z.boolean(),
        broker_url: z.string().regex(/^(mqtts?|wss?|tcp|ssl):\/\/.+/, "must be a broker URL such as mqtt://host:1883"),
        username: z.string(),
        password: z.string(),
        client_id: nonEmpty,
        availability_topic: nonEmpty,
        home_assistant: z
          .object({
            discovery_prefix: nonEmpty,
            node_id: z.string().regex(/^[a-zA-Z0-9_-]+$/, "node_id may only contain [a-zA-Z0-9_-]"),
          })
          .strict(),
      })
      .strict(),
    keymaps: z
      .object({
        global_intercept_keys: z.record(z.string(), nonEmpty),
        navigation_and_media_keys: z.record(z.string(), nonEmpty),
      })
      .strict(),
  })
  .strict();

export type QouchPotatoConfig = z.infer<typeof configSchema>;
export type MediaConfig = z.infer<typeof mediaSchema>;
export type ServerConfig = z.infer<typeof serverSchema>;
/** `server` section as written by hand: the optional fields fall back to their schema defaults. */
export type ServerConfigInput = z.input<typeof serverSchema>;

/**
 * A config object built in code (tests, embedders) that may omit fields added later with a schema default
 * (`server.auth_token`, `server.allow_insecure_no_auth`, `server.cors_origins`, `server.allowed_hosts`,
 * `server.max_ws_per_ip`, `apps.launcher.auto_launch`).
 */
export type QouchPotatoConfigInput = Omit<
  QouchPotatoConfig,
  "server" | "apps" | "media" | "jellyfin" | "player" | "audio" | "metadata" | "trailers" | "updates" | "network" | "ui"
> & {
  /** Optional: a missing `player` section falls back to the mpv defaults. */
  player?: z.input<typeof playerSchema>;
  /** Optional: a missing `audio` section falls back to the schema defaults. */
  audio?: z.input<typeof audioSchema>;
  /** Optional: a missing `trailers` section falls back to the schema defaults. */
  trailers?: z.input<typeof trailersSchema>;
  /** Optional: a missing `metadata` section means no online trailer search. */
  metadata?: z.input<typeof metadataSchema>;
  /** Optional: a missing `jellyfin` section falls back to the schema defaults (disabled). */
  jellyfin?: z.input<typeof jellyfinConfigSchema>;
  server: ServerConfigInput;
  apps: Omit<QouchPotatoConfig["apps"], "launcher" | "steam"> & {
    launcher: z.input<typeof launcherSchema>;
    /** Optional `library`: missing (fields of) it fall back to the schema defaults. */
    steam: Omit<QouchPotatoConfig["apps"]["steam"], "library"> & { library?: z.input<typeof steamLibrarySchema> };
  };
  /** Optional: a missing `media` section (or missing fields in it) falls back to the schema defaults. */
  media?: z.input<typeof mediaSchema>;
  /** Optional: a missing `updates` section falls back to `{ policy: "enabled", repo: "toeck98/QouchPotato" }`. */
  updates?: z.input<typeof updatesConfigSchema>;
  /** Optional: a missing `network` section means automatic Wake-on-LAN MAC detection. */
  network?: z.input<typeof networkSchema>;
  /** Optional: a missing `ui` section (or missing fields in it) falls back to the schema defaults. */
  ui?: z.input<typeof uiConfigSchema>;
};

/** Fills the schema defaults of {@link QouchPotatoConfigInput} without re-validating the rest. */
export function applyConfigDefaults(config: QouchPotatoConfigInput): QouchPotatoConfig {
  const media = config.media;
  // `updates` is security relevant (the repo is part of a URL): always validated, even for configs built in code.
  const updates = updatesConfigSchema.parse(config.updates ?? {});
  return {
    ...config,
    updates,
    network: { wol_mac: config.network?.wol_mac ?? "" },
    ui: uiConfigSchema.parse(config.ui ?? {}),
    jellyfin: jellyfinConfigSchema.parse(config.jellyfin ?? {}),
    metadata: metadataSchema.parse(config.metadata ?? {}),
    audio: audioSchema.parse(config.audio ?? {}),
    // Security relevant (argv of spawned tools): always validated, even for configs built in code.
    trailers: trailersSchema.parse(config.trailers ?? {}),
    // Security relevant (argv of a spawned process): always validated, even for configs built in code.
    player: playerSchema.parse(config.player ?? {}),
    media: {
      enabled: media?.enabled ?? true,
      poll_interval_ms: media?.poll_interval_ms ?? 2000,
      smtc: { enabled: media?.smtc?.enabled ?? true },
      jellyfin: {
        enabled: media?.jellyfin?.enabled ?? false,
        server_url: media?.jellyfin?.server_url ?? "",
        api_key: media?.jellyfin?.api_key ?? "",
        device_name: media?.jellyfin?.device_name ?? "QouchPotato",
      },
    },
    server: {
      ...config.server,
      auth_token: config.server.auth_token ?? "",
      allow_insecure_no_auth: config.server.allow_insecure_no_auth ?? false,
      cors_origins: config.server.cors_origins ?? [],
      allowed_hosts: config.server.allowed_hosts ?? [],
      max_ws_per_ip: config.server.max_ws_per_ip ?? 20,
      tls: tlsSchema.parse(config.server.tls ?? {}),
      trusted_proxies: config.server.trusted_proxies ?? [],
    },
    apps: {
      ...config.apps,
      launcher: { ...config.apps.launcher, auto_launch: config.apps.launcher.auto_launch ?? true },
      // Security relevant (files the daemon reads and serves): always validated, even for configs built in code.
      steam: { ...config.apps.steam, library: steamLibrarySchema.parse(config.apps.steam.library ?? {}) },
    },
  };
}
