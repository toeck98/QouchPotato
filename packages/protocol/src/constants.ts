/**
 * Protocol constants and enumerations shared by the daemon, the UIs and external clients (Home Assistant).
 * This module has no runtime dependencies (no Zod), so browser bundles that only need constants stay small.
 */

/** Current WebSocket/REST protocol generation. v1 = legacy `STATE_UPDATED` pushes, v2 = HELLO/SNAPSHOT/PATCH. */
export const PROTOCOL_VERSION = 2 as const;
export type ProtocolVersion = 1 | typeof PROTOCOL_VERSION;
/** Every protocol version this package can speak (lowest first). */
export const SUPPORTED_PROTOCOL_VERSIONS = [1, PROTOCOL_VERSION] as const;

/**
 * Values of `state.active_app`. `steam_game` is set by the daemon while a game started through Steam runs; it is a
 * state, not an app that can be launched. `desktop` closes the launcher and leaves the Windows desktop on screen until
 * something else is launched.
 */
export const APP_IDS = [
  "launcher",
  "youtube",
  "jellyfin",
  "twitch",
  "steam",
  "emulationstation",
  "moonlight",
  "steam_game",
  "desktop",
] as const;
export type AppId = (typeof APP_IDS)[number];

/** Apps that represent a gaming or game-streaming session (Ambilight, idle lock, polling pauses, audio class). */
export const GAMING_APPS: readonly AppId[] = ["steam", "emulationstation", "moonlight", "steam_game"];

export const isGamingApp = (app: string): boolean => (GAMING_APPS as readonly string[]).includes(app);

export const REMOTE_KEYS = [
  "UP",
  "DOWN",
  "LEFT",
  "RIGHT",
  "ENTER",
  "BACK",
  "HOME",
  "PLAY_PAUSE",
  "STOP",
  "NEXT",
  "PREV",
  "VOL_UP",
  "VOL_DOWN",
  "MUTE",
  "RED",
  "GREEN",
  "YELLOW",
  "BLUE",
] as const;
export type RemoteKey = (typeof REMOTE_KEYS)[number];

export const SYSTEM_POWER_ACTIONS = ["suspend", "reboot", "poweroff", "tv_on", "tv_standby"] as const;
export type SystemPowerAction = (typeof SYSTEM_POWER_ACTIONS)[number];
/** UI name of {@link SystemPowerAction}. */
export type PowerAction = SystemPowerAction;

/** `POST /api/v1/system/app`: leave for the Windows desktop, or quit QouchPotato (only from the launcher). */
export const SYSTEM_APP_ACTIONS = ["desktop", "quit"] as const;
export type SystemAppAction = (typeof SYSTEM_APP_ACTIONS)[number];

/** `state.updates.state` values during which an updater is at work: QouchPotato must not be quit then. */
export const UPDATE_RUNNING_STATES: readonly string[] = ["downloading", "verifying", "installing"];

/**
 * Commands the daemon pushes to the UIs (v1: `UI_COMMAND`, v2: `EVENT { name: "ui_command" }`).
 *
 * - `toggle_vpn_overlay`: blue remote key → the launcher toggles its VPN drawer.
 * - `PREVIEW_RELEASE`: an app is about to start → the launcher stops video/audio previews (decoder + audio device)
 *   and answers `UI_ACK { request_id }`. The daemon waits at most ~300 ms for the ack, then launches anyway.
 *   Before the screensaver it comes with `fade_ms`: the preview fades out first, the ack follows afterwards.
 * - `open_jellyfin_profile_picker`: Jellyfin is about to start and several accounts are connected → the launcher
 *   asks „Wer schaut?“ and starts it through `POST /api/v1/jellyfin/app-launch`.
 * - `UI_REVEAL`: somebody uses the appliance from elsewhere while the launcher shows nothing but a trailer → it
 *   brings its menu back.
 * - `PREVIEW_MUTE`: somebody has started music → the launcher mutes the trailer, which plays on.
 */
export const UI_COMMANDS = [
  "toggle_vpn_overlay",
  "PREVIEW_RELEASE",
  "open_jellyfin_profile_picker",
  "UI_REVEAL",
  "PREVIEW_MUTE",
] as const;
export type UiCommand = (typeof UI_COMMANDS)[number];

/** UI commands that carry a `request_id` and expect a `UI_ACK` from the UI. */
export const ACKED_UI_COMMANDS: readonly UiCommand[] = ["PREVIEW_RELEASE"];

export const MEDIA_PLAYBACK_STATES = ["idle", "playing", "paused"] as const;
export type MediaPlaybackState = (typeof MEDIA_PLAYBACK_STATES)[number];

/** `state.media.source`: which backend supplies the mirrored playback (`none` while idle / unknown). */
export const MEDIA_SOURCES = ["smtc", "jellyfin", "mpv", "twitch", "ytmusic", "none"] as const;
export type MediaSource = (typeof MEDIA_SOURCES)[number];

/** Actions of `POST /api/v1/media/transport` and the `media.transport` REQUEST. */
export const MEDIA_TRANSPORT_ACTIONS = ["play", "pause", "toggle", "stop", "next", "previous", "seek"] as const;
export type MediaTransportActionName = (typeof MEDIA_TRANSPORT_ACTIONS)[number];

/** Remote keys that change the volume (the only ones that may be sent with `target: "cec"`). */
export const VOLUME_KEYS = ["VOL_UP", "VOL_DOWN", "MUTE"] as const satisfies readonly RemoteKey[];
export type VolumeKey = (typeof VOLUME_KEYS)[number];
/** Where a key press goes: `windows` = injected on the appliance (default), `cec` = sent to the TV / AV receiver. */
export const KEY_TARGETS = ["windows", "cec"] as const;
export type KeyTarget = (typeof KEY_TARGETS)[number];

export const VPN_MODES = ["wireguard_service", "nordvpn_cli"] as const;
export type VpnMode = (typeof VPN_MODES)[number];

export const AMBILIGHT_MODES = ["ambilight", "bias_light", "effect", "off"] as const;
export type AmbilightMode = (typeof AMBILIGHT_MODES)[number];

export const BLUETOOTH_DEVICE_CATEGORIES = ["gamepad", "audio", "remote", "keyboard", "mouse", "other"] as const;
export type BluetoothDeviceCategory = (typeof BLUETOOTH_DEVICE_CATEGORIES)[number];

export const INSTALL_MODES = ["system", "user", "dev"] as const;
export type InstallMode = (typeof INSTALL_MODES)[number];

export const SECRET_BACKENDS = ["dpapi", "file", "memory"] as const;
export type SecretBackend = (typeof SECRET_BACKENDS)[number];

/** `HELLO.client_kind`. */
export const CLIENT_KINDS = ["launcher", "remote", "ha", "other"] as const;
export type ClientKind = (typeof CLIENT_KINDS)[number];

/** `BYE.reason`: why the daemon closes a v2 connection. */
export const BYE_REASONS = ["shutdown", "update", "token_revoked", "protocol_mismatch", "idle_timeout"] as const;
export type ByeReason = (typeof BYE_REASONS)[number];

/**
 * `SUBSCRIBE.topics`. `state` = SNAPSHOT + PATCH, `events` = EVENT messages (UI commands, …), `diagnostics` is
 * reserved for live diagnostics. Unknown topics are ignored by the daemon (forward compatibility).
 */
export const WS_TOPICS = ["state", "events", "diagnostics"] as const;
export type WsTopic = (typeof WS_TOPICS)[number];
/** Topics used when `SUBSCRIBE.topics` is omitted. */
export const DEFAULT_WS_TOPICS: readonly WsTopic[] = ["state", "events"];

/** Well-known `CapabilitiesResponse.features` flags (the record accepts further boolean flags). */
export const FEATURE_FLAGS = [
  "pairing",
  "self_update",
  "broker",
  "trailers",
  "immich",
  "ambient",
  "ytmusic",
  "twitch",
] as const;
export type FeatureFlag = (typeof FEATURE_FLAGS)[number];

/**
 * Well-known keys of `CapabilitiesResponse.capabilities` (runtime capabilities probed by the daemon's
 * `CapabilityProbe`). The record accepts further keys; clients must ignore unknown ones.
 */
export const CAPABILITY_KEYS = [
  "pairing",
  "vpn",
  "vpn_elevated",
  "firewall_status",
  "self_update",
  "idle_detection",
  "execution_state",
  "audio_endpoints",
  "smtc",
  "steam",
  "display_topology",
  "job_objects",
] as const;
export type CapabilityKey = (typeof CAPABILITY_KEYS)[number];

/** `EVENT.name` of a UI command push. */
export const UI_COMMAND_EVENT = "ui_command";
/**
 * `EVENT.name` of a key pressed on the physical TV remote (HDMI-CEC), payload `{ key: RemoteKey, source: "cec" }`.
 * Keys sent through the API are not echoed.
 */
export const REMOTE_KEY_EVENT = "remote_key";

/**
 * Fallback VPN countries for UIs talking to a daemon that does not report `vpn.countries` yet (≤ 0.2.x).
 * Mirrors `vpn.countries` of `config/default.yaml`.
 */
export const DEFAULT_VPN_COUNTRIES: readonly string[] = [
  "Germany",
  "United States",
  "Switzerland",
  "Netherlands",
  "United Kingdom",
  "Austria",
];

/** Fallback Hyperion effects while the daemon has not reported `ambilight.effects` (yet). */
export const DEFAULT_AMBILIGHT_EFFECTS: readonly string[] = ["Knight Rider", "Rainbow Swirl"];

// ---------------------------------------------------------------------------
// Media catalog (launcher shell v2); schemas and DTO types live in `catalog.ts`
// ---------------------------------------------------------------------------

export const CATALOG_PROVIDERS = ["jellyfin", "steam", "twitch", "ytmusic"] as const;
export type CatalogProviderId = (typeof CATALOG_PROVIDERS)[number];

/** Browsable launcher sections (`GET /api/v1/catalog/:section`, `settings.ui.default_section`). */
export const CATALOG_SECTIONS = ["home", "movies", "series", "games", "live", "music", "photos"] as const;
export type CatalogSection = (typeof CATALOG_SECTIONS)[number];

export const CATALOG_ITEM_KINDS = ["movie", "episode", "series", "game", "stream", "playlist", "track"] as const;
export type CatalogItemKind = (typeof CATALOG_ITEM_KINDS)[number];

export const CATALOG_ROW_LAYOUTS = ["poster", "landscape", "hero", "square"] as const;
export type CatalogRowLayout = (typeof CATALOG_ROW_LAYOUTS)[number];

export const CATALOG_ACTIONS = ["play", "resume", "restart", "details"] as const;
export type CatalogAction = (typeof CATALOG_ACTIONS)[number];

/** Well-known `CatalogItem.badges`; the field accepts further strings, clients render unknown ones as plain text. */
export const CATALOG_BADGES = [
  "4K",
  "HDR10",
  "DV",
  "ATMOS",
  "TRUEHD",
  "CONTROLLER_FULL",
  "CONTROLLER_PARTIAL",
  "NOT_INSTALLED",
  "INSTALLED",
  "UPDATE_PENDING",
  "LIVE",
  "HEURISTIC",
] as const;
export type CatalogBadge = (typeof CATALOG_BADGES)[number];

/**
 * `EVENT.name`: cached catalog content is outdated, payload `{ provider?: CatalogProviderId, profile?: string }`
 * (an omitted field means "all"). Clients re-fetch the sections they currently show.
 */
export const CATALOG_INVALIDATED_EVENT = "catalog_invalidated";
/** `EVENT.name`: the list of viewer profiles (or the active one) changed. */
export const PROFILES_UPDATED_EVENT = "profiles_updated";
