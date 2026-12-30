import { z } from "zod";
import {
  AMBILIGHT_MODES,
  APP_IDS,
  type AmbilightMode,
  type AppId,
  BLUETOOTH_DEVICE_CATEGORIES,
  type BluetoothDeviceCategory,
  MEDIA_PLAYBACK_STATES,
  MEDIA_SOURCES,
  type MediaPlaybackState,
  type MediaSource,
  VPN_MODES,
  type VpnMode,
} from "./constants.js";
import { type MusicState, musicStateSchema } from "./music.js";
import { PLAYER_TRACK_KINDS, type PlayerTrack } from "./tracks.js";
import type { Equals } from "./type-utils.js";
import { type UpdateStatusDto, updateStatusSchema } from "./updates.js";

/**
 * Daemon state DTO: `GET /api/v1/state`, v1 `STATE_UPDATED.payload`, v2 `SNAPSHOT.state` (+ `PATCH` ops on it).
 *
 * Two views of the same document:
 * - {@link DaemonState}: exactly what this daemon version emits (every field present).
 * - {@link SystemState}: what clients must accept; fields added after 0.2 (`bluetooth` on very old daemons,
 *   `vpn.countries`) are optional so UIs keep working against older daemons.
 *
 * The interfaces are the source of truth for TypeScript (readonly where the daemon hands out frozen data); the
 * Zod schemas below are checked against them at compile time (see the `Equals` assertions).
 */

export type RgbColor = readonly [number, number, number];

export interface BluetoothDevice {
  id: string;
  name: string;
  category: BluetoothDeviceCategory;
  paired: boolean;
  connected: boolean;
  battery_percent: number | null;
  rssi: number | null;
}

export interface BluetoothState {
  available: boolean;
  powered: boolean;
  scanning: boolean;
  devices: readonly BluetoothDevice[];
}

export interface MediaState {
  state: MediaPlaybackState;
  title: string | null;
  artist_or_series: string | null;
  position_sec: number;
  duration_sec: number;
  /** ISO timestamp of the last position update (`null` while idle); basis for client-side interpolation. */
  position_at: string | null;
  /** Playback speed (1.0 normal, 0 while paused/idle): `position_sec + (now - position_at) * playback_rate`. */
  playback_rate: number;
  /** Backend that supplies this block (`none` while idle; older daemons omit it, parsers default to `none`). */
  source: MediaSource;
  /** Catalog item id (`jf:…`) of what is playing, when the daemon knows it. */
  item_id?: string | null;
  /** Artwork of what is playing (URL the client can load without credentials). */
  artwork_url?: string | null;
  /** Profile / account that is playing (`JellyfinAccountSummary.id`). */
  account_id?: string | null;
  /** Tracks of the built-in player (`source: "mpv"`); switched with `POST /api/v1/player/tracks`. */
  tracks?: readonly PlayerTrack[] | null;
}

/** Public view of a Jellyfin account: never carries the token or the PIN hash. */
export interface JellyfinAccountSummary {
  id: string;
  user_id: string;
  name: string;
  color: string;
  avatar_url?: string;
  trailers_enabled: boolean;
  has_pin: boolean;
}

/** Public view of a local Steam account. The login name (`AccountName`) never leaves the daemon. */
export interface SteamAccountSummary {
  /** SteamID64. */
  steam_id: string;
  /** Public profile name. */
  persona: string;
  avatar_url?: string;
  is_active: boolean;
  allow_auto_login: boolean;
}

export interface ProfilesState {
  jellyfin_active: string | null;
  jellyfin_accounts: JellyfinAccountSummary[];
  /** Local Steam accounts; absent without a Steam library. */
  steam_accounts?: SteamAccountSummary[];
}

/** The game that is running right now. */
export interface GamingState {
  running_appid: number;
  title: string | null;
  /** ISO timestamp of when the daemon first saw the game. */
  started_at: string;
  source: "steam";
  /** SteamID64 of the signed-in account, when known. */
  account_id?: string | null;
}

export const STEAM_SWITCH_PHASES = ["shutting_down", "starting", "waiting_for_login", "failed"] as const;
export type SteamSwitchPhase = (typeof STEAM_SWITCH_PHASES)[number];

/** A Steam account switch in progress (or, for a few seconds, how it failed). */
export interface SteamSwitchState {
  phase: SteamSwitchPhase;
  /** SteamID64 of the account that is being signed in. */
  steam_id: string;
  persona: string;
  started_at: string;
  /** Reason of `failed`, in the language of the appliance. */
  message?: string;
}

/** Activity / inhibitor block (only what clients can control or need to display). */
export interface ActivityState {
  /** The user blocks ambient mode and automatic updates (`activity.set_manual_inhibitor`). */
  manual_inhibitor: boolean;
}

/** VPN block as clients see it (`countries` is absent on daemons ≤ 0.2.x). */
export interface VpnState {
  connected: boolean;
  provider: "nordvpn";
  mode: VpnMode;
  country: string | null;
  city: string | null;
  ip: string | null;
  isp: string | null;
  /** Countries the daemon can connect to (`vpn.countries` of the config); drives the UIs' country pickers. */
  countries?: string[];
}

export interface DaemonVpnState extends VpnState {
  countries: string[];
}

export interface AmbilightState {
  reachable: boolean;
  enabled: boolean;
  grabber_active: boolean;
  /** 0-100 */
  brightness: number;
  mode: AmbilightMode;
  active_effect: string | null;
  /** Effect names reported by Hyperion/HyperHDR `serverinfo.effects` (empty until known). */
  effects: string[];
  color_rgb: RgbColor | null;
}

export const TRAILER_SYNC_PHASES = ["idle", "scanning", "resolving", "downloading", "paused", "disabled"] as const;
export type TrailerSyncPhase = (typeof TRAILER_SYNC_PHASES)[number];
export const TRAILER_PAUSE_REASONS = ["gaming", "foreground_media", "vpn", "app", "disk", "manual"] as const;
export type TrailerPauseReason = (typeof TRAILER_PAUSE_REASONS)[number];
export const TRAILER_WAIT_REASONS = ["hourly_limit", "daily_limit", "network"] as const;
export type TrailerWaitReason = (typeof TRAILER_WAIT_REASONS)[number];

/** Background download of the dashboard trailers. */
export interface TrailerSyncState {
  phase: TrailerSyncPhase;
  /** `vpn` only stops YouTube. */
  paused_reasons: TrailerPauseReason[];
  queued: number;
  ready: number;
  /** Titles without a trailer that works. */
  failed: number;
  youtube_breaker: { state: "closed" | "open" | "half_open"; until: string | null; reason: string | null };
  /** Rejections by YouTube, counted on this computer; absent on older daemons. */
  youtube_stats?: {
    bot_checks: number;
    rate_limits: number;
    /** Videos that were gone, blocked or unsuitable. */
    unsuitable: number;
    /** ISO time the pace was reduced to `gentle` after a rejection; `null`: it was not, or was changed since. */
    slowed_down_at: string | null;
  };
  /** Downloads are due but held back by a limit or after network failures; absent on older daemons. */
  waiting?: { reason: TrailerWaitReason; until: string } | null;
  disk_used_mb: number;
  disk_budget_mb: number;
  /** Media tools the daemon loads itself (Windows); absent elsewhere and until the first attempt. */
  tools?: "installing" | "ready" | "failed";
  /** Why the tools could not be loaded. */
  tool_error?: string | null;
  /** Error code of the last download that failed for a reason other than the video itself. */
  last_error?: string | null;
}

export const PREVIEW_PHASES = ["idle", "loading", "playing", "cinema"] as const;
export type PreviewPhase = (typeof PREVIEW_PHASES)[number];

/** Trailer behind the focused card, as reported by the launcher. */
export interface PreviewState {
  phase: PreviewPhase;
  item_id: string | null;
  muted: boolean;
  /** Start of the phase. */
  since: string;
}

/** Screensaver of the launcher. */
export interface AmbientState {
  active: boolean;
  /** `idle`: nobody was there; `manual`: started by a person. */
  reason: "idle" | "manual" | null;
  since: string | null;
  /** What currently keeps it from starting by itself. */
  inhibited_by: string[];
}

/** State document as accepted by clients (tolerant towards older daemons). */
export interface SystemState {
  active_app: AppId;
  tv_cec_connected: boolean;
  media: MediaState;
  vpn: VpnState;
  ambilight: AmbilightState;
  bluetooth?: BluetoothState;
  /**
   * Self-update status (daemons ≥ 0.3, PR 15). Absent until the update service published its first status and on
   * older daemons; drives Home Assistant's `update` entity and the launcher's update banner.
   */
  updates?: UpdateStatusDto;
  /** Absent until the manual inhibitor was set for the first time and on older daemons (= not inhibited). */
  activity?: ActivityState;
  /** Viewer profiles; absent until an account was connected and on older daemons. */
  profiles?: ProfilesState;
  /** Running game (`null`: none). Absent without Steam game detection and on older daemons. */
  gaming?: GamingState | null;
  /** Steam account switch (`null`: none). Absent until the first one and on older daemons. */
  steam_switch?: SteamSwitchState | null;
  /** Absent in simulate mode and on older daemons. */
  trailers?: TrailerSyncState;
  /** Absent until the launcher played a trailer and on older daemons. */
  preview?: PreviewState;
  /** Absent on older daemons. */
  ambient?: AmbientState;
  /** Background music; absent on older daemons. */
  music?: MusicState;
}

/** State document exactly as emitted by this daemon version. */
export interface DaemonState extends SystemState {
  vpn: DaemonVpnState;
  bluetooth: BluetoothState;
}

// ---------------------------------------------------------------------------
// Zod schemas
// ---------------------------------------------------------------------------

const nullableString = z.string().nullable();
const rgbChannel = z.number().int().min(0).max(255);

export const appIdSchema = z.enum(APP_IDS);
export const rgbColorSchema = z.tuple([rgbChannel, rgbChannel, rgbChannel]).readonly();

export const bluetoothDeviceSchema = z.object({
  id: z.string(),
  name: z.string(),
  category: z.enum(BLUETOOTH_DEVICE_CATEGORIES),
  paired: z.boolean(),
  connected: z.boolean(),
  battery_percent: z.number().nullable(),
  rssi: z.number().nullable(),
});

export const bluetoothStateSchema = z.object({
  available: z.boolean(),
  powered: z.boolean(),
  scanning: z.boolean(),
  devices: z.array(bluetoothDeviceSchema).readonly(),
});

export const mediaStateSchema = z.object({
  state: z.enum(MEDIA_PLAYBACK_STATES),
  title: nullableString,
  artist_or_series: nullableString,
  position_sec: z.number().min(0),
  duration_sec: z.number().min(0),
  position_at: nullableString,
  playback_rate: z.number(),
  source: z.enum(MEDIA_SOURCES).default("none"),
  item_id: nullableString.optional(),
  artwork_url: nullableString.optional(),
  account_id: nullableString.optional(),
  tracks: z
    .array(
      z.object({
        id: z.number().int(),
        kind: z.enum(PLAYER_TRACK_KINDS),
        title: nullableString,
        lang: nullableString,
        codec: nullableString,
        channels: z.number().nullable(),
        selected: z.boolean(),
        default: z.boolean(),
        forced: z.boolean(),
        external: z.boolean(),
      }),
    )
    .readonly()
    .nullable()
    .optional(),
});

export const jellyfinAccountSummarySchema = z.object({
  id: z.string().min(1).max(128),
  user_id: z.string().min(1).max(128),
  name: z.string().max(128),
  color: z.string().max(32),
  avatar_url: z.string().max(4096).optional(),
  trailers_enabled: z.boolean(),
  has_pin: z.boolean(),
});

export const steamAccountSummarySchema = z.object({
  steam_id: z.string().min(1).max(32),
  persona: z.string().max(128),
  avatar_url: z.string().max(4096).optional(),
  is_active: z.boolean(),
  allow_auto_login: z.boolean(),
});

export const profilesStateSchema = z.object({
  jellyfin_active: nullableString,
  jellyfin_accounts: z.array(jellyfinAccountSummarySchema).max(20),
  steam_accounts: z.array(steamAccountSummarySchema).max(20).optional(),
});

export const gamingStateSchema = z.object({
  running_appid: z.number().int().min(1),
  title: nullableString,
  started_at: z.string(),
  source: z.literal("steam"),
  account_id: nullableString.optional(),
});

export const steamSwitchStateSchema = z.object({
  phase: z.enum(STEAM_SWITCH_PHASES),
  steam_id: z.string().min(1).max(32),
  persona: z.string().max(128),
  started_at: z.string(),
  message: z.string().max(512).optional(),
});

const wholeNumber = z.number().int().min(0);
export const trailerSyncStateSchema = z.object({
  phase: z.enum(TRAILER_SYNC_PHASES),
  paused_reasons: z.array(z.enum(TRAILER_PAUSE_REASONS)),
  queued: wholeNumber,
  ready: wholeNumber,
  failed: wholeNumber,
  youtube_breaker: z.object({
    state: z.enum(["closed", "open", "half_open"]),
    until: nullableString,
    reason: nullableString,
  }),
  youtube_stats: z
    .object({
      bot_checks: wholeNumber,
      rate_limits: wholeNumber,
      unsuitable: wholeNumber,
      slowed_down_at: nullableString,
    })
    .optional(),
  waiting: z
    .object({ reason: z.enum(TRAILER_WAIT_REASONS), until: z.string() })
    .nullable()
    .optional(),
  disk_used_mb: wholeNumber,
  disk_budget_mb: wholeNumber,
  tools: z.enum(["installing", "ready", "failed"]).optional(),
  tool_error: nullableString.optional(),
  last_error: nullableString.optional(),
});

export const previewStateSchema = z.object({
  phase: z.enum(PREVIEW_PHASES),
  item_id: nullableString,
  muted: z.boolean(),
  since: z.string(),
});

export const activityStateSchema = z.object({ manual_inhibitor: z.boolean() });

const vpnBase = {
  connected: z.boolean(),
  provider: z.literal("nordvpn"),
  mode: z.enum(VPN_MODES),
  country: nullableString,
  city: nullableString,
  ip: nullableString,
  isp: nullableString,
};

export const vpnStateSchema = z.object({ ...vpnBase, countries: z.array(z.string()).optional() });
export const daemonVpnStateSchema = z.object({ ...vpnBase, countries: z.array(z.string()) });

export const ambilightStateSchema = z.object({
  reachable: z.boolean(),
  enabled: z.boolean(),
  grabber_active: z.boolean(),
  brightness: z.number().min(0).max(100),
  mode: z.enum(AMBILIGHT_MODES),
  active_effect: nullableString,
  effects: z.array(z.string()),
  color_rgb: rgbColorSchema.nullable(),
});

export const ambientStateSchema = z.object({
  active: z.boolean(),
  reason: z.enum(["idle", "manual"]).nullable(),
  since: nullableString,
  inhibited_by: z.array(z.string()),
});

/** Client view of the state document (see {@link SystemState}). */
export const systemStateSchema = z.object({
  active_app: appIdSchema,
  tv_cec_connected: z.boolean(),
  media: mediaStateSchema,
  vpn: vpnStateSchema,
  ambilight: ambilightStateSchema,
  bluetooth: bluetoothStateSchema.optional(),
  updates: updateStatusSchema.optional(),
  activity: activityStateSchema.optional(),
  profiles: profilesStateSchema.optional(),
  gaming: gamingStateSchema.nullable().optional(),
  steam_switch: steamSwitchStateSchema.nullable().optional(),
  trailers: trailerSyncStateSchema.optional(),
  preview: previewStateSchema.optional(),
  ambient: ambientStateSchema.optional(),
  music: musicStateSchema.optional(),
});

/** Exactly what this daemon version emits (see {@link DaemonState}). */
export const daemonStateSchema = z.object({
  ...systemStateSchema.shape,
  vpn: daemonVpnStateSchema,
  bluetooth: bluetoothStateSchema,
});

/** Alias used by the WebSocket v2 docs (`SNAPSHOT.state`). */
export const stateSnapshotSchema = systemStateSchema;

// Compile-time drift guards: the interfaces above and the schema outputs must describe the same shape.
const _profilesMatches: Equals<z.output<typeof profilesStateSchema>, ProfilesState> = true;
void _profilesMatches;
const _systemStateMatches: Equals<z.output<typeof systemStateSchema>, SystemState> = true;
const _daemonStateMatches: Equals<z.output<typeof daemonStateSchema>, DaemonState> = true;
void _systemStateMatches;
void _daemonStateMatches;
