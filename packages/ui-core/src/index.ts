// QouchPotato UI core – shared daemon client and React hooks for ui-launcher and ui-remote.

// Wire types are re-exported so the UIs import everything daemon-related from one place.
export type * from "@qouchpotato/protocol";
export { hasTrackChoice, SETUP_STEPS, trackLabel } from "@qouchpotato/protocol";
export { DOWNLOAD_KINDS, DOWNLOAD_PROGRESS_EVENT, trailerDownloadId } from "@qouchpotato/protocol";
export { AUDIO_PASSTHROUGH_FORMATS, CACHE_CATEGORIES } from "@qouchpotato/protocol";
export {
  resolveYoutubeUserAgent,
  YOUTUBE_UA_MAX_LENGTH,
  YOUTUBE_UA_PRESET_IDS,
  YOUTUBE_UA_PRESETS,
  youtubeUserAgentCustomSchema,
} from "@qouchpotato/protocol";
export {
  APP_IDS,
  CATALOG_INVALIDATED_EVENT,
  CATALOG_PROVIDERS,
  CATALOG_SECTIONS,
  DEFAULT_AMBILIGHT_EFFECTS,
  DEFAULT_VPN_COUNTRIES,
  PAIRING_COMPLETED_EVENT,
  PAIRING_REVOKED_EVENT,
  PROFILES_UPDATED_EVENT,
  PROTOCOL_VERSION,
  REMOTE_KEY_EVENT,
  REMOTE_KEYS,
  SYSTEM_APP_ACTIONS,
  SYSTEM_POWER_ACTIONS,
  type SystemAppAction,
  UI_COMMANDS,
  UPDATE_RUNNING_STATES,
} from "@qouchpotato/protocol";

export * from "./capabilities.js";
export * from "./http.js";
export * from "./token.js";
export * from "./client.js";
export * from "./pairing.js";
export * from "./state-helpers.js";
export * from "./react.js";
export * from "./updates.js";
export * from "./downloads.js";
export * from "./cache.js";
export * from "./trailers.js";
export * from "./photos.js";
export * from "./music.js";
export * from "./twitch.js";
export * from "./input-gate.js";
export * from "./settings.js";
export * from "./catalog.js";
export * from "./catalog-format.js";
export * from "./jellyfin.js";
export * from "./blurhash.js";
export * from "./SafeMarkdown.js";
