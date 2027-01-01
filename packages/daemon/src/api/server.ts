import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { Duplex } from "node:stream";
import fastifyRateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import {
  ambilightBodySchema,
  type ByeReason,
  type CapabilitiesResponse,
  type CapabilityEntries,
  CATALOG_INVALIDATED_EVENT,
  CATALOG_ITEM_ID_MAX_LENGTH,
  DOWNLOAD_PROGRESS_EVENT,
  type DownloadKind,
  type DownloadProgressPayload,
  type DownloadRetryResponse,
  type DownloadsResponse,
  CATALOG_SECTIONS,
  type CatalogInvalidatedPayload,
  catalogPlayRequestSchema,
  CACHE_CATEGORIES,
  type CacheActionResponse,
  cacheActionRequestSchema,
  type CacheClearResponse,
  type CacheItemsResponse,
  cacheItemsQuerySchema,
  type CacheOverviewResponse,
  TRAILER_READY_EVENT,
  type PreviewReport,
  previewReportSchema,
  type TrailerCodec,
  type TrailerPreviewResponse,
  type TrailerReadyPayload,
  type TrailerRef,
  type TrailerStatus,
  trailerErrorRequestSchema,
  type TrailerItemResponse,
  trailerOverrideRequestSchema,
  type TrailerSyncAction,
  trailerSyncRequestSchema,
  type TrailerQueueResponse,
  type ImageReloadResponse,
  trailerPreviewRequestSchema,
  catalogProfileIdSchema,
  CLIENT_CONTROL_MESSAGE_TYPES,
  COMMAND_MESSAGE_TYPES,
  type CommandMessage,
  commandMessageSchema,
  DEFAULT_WS_TOPICS,
  defaultFeatureFlags,
  diffState,
  type FeatureFlags,
  helloMessageSchema,
  type InstallMode,
  type IntegrationsInfo,
  type KeyTarget,
  keyBodySchema,
  launchBodySchema,
  type MediaTransportAction,
  type MediaTransportActionName,
  manualInhibitorBodySchema,
  mediaTransportActionSchema,
  PAIRING_COMPLETED_EVENT,
  PAIRING_REVOKED_EVENT,
  pairingCompleteBodySchema,
  PROFILES_UPDATED_EVENT,
  type ProfilesState,
  PROTOCOL_VERSION,
  pingMessageSchema,
  powerBodySchema,
  uiActivityMessageSchema,
  uiReadyMessageSchema,
  uiAckMessageSchema,
  type RequestMessage,
  requestMessageSchema,
  type ServerMessage,
  SYSTEM_POWER_ACTIONS,
  type SystemPowerAction,
  subscribeMessageSchema,
  systemAppBodySchema,
  textBodySchema,
  UI_COMMAND_EVENT,
  UI_COMMANDS,
  type UiCommand,
  UPDATE_RUNNING_STATES,
  type UpdateStatusDto,
  type UpdateTriggerSource,
  type VolumeKey,
  vpnConnectBodySchema,
  WS_TOPICS,
  type WsTopic,
  type AmbientState,
  ambientColorRequestSchema,
  ambientRequestSchema,
  immichConnectRequestSchema,
  musicFavoritesRequestSchema,
  type MusicLibraryResponse,
  musicModeRequestSchema,
  musicPlayRequestSchema,
  musicPlaylistsQuerySchema,
  musicSearchQuerySchema,
  type MusicSearchResponse,
  type MusicState,
  type MusicStateResponse,
  musicTransportRequestSchema,
  musicVolumeRequestSchema,
  twitchChatRequestSchema,
  twitchLoginRequestSchema,
  twitchPlayerRequestSchema,
  type TwitchStatus,
  type TwitchStatusResponse,
  type ImmichStatus,
  type ImmichStatusResponse,
  type PhotoAlbumsResponse,
  type PhotoGalleryResponse,
  photoGalleryQuerySchema,
  type PhotoPlaylistResponse,
  photoPlaylistQuerySchema,
  photoSelectionRequestSchema,
  PLAYER_TRACK_KINDS,
  INSTALLABLE_APPS,
  type BackgroundsResponse,
  type YoutubeUserAgentResponse,
} from "@qouchpotato/protocol";
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type onRequestHookHandler,
  type preHandlerHookHandler,
  type preValidationHookHandler,
  type RouteShorthandOptions,
} from "fastify";
import { WebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import type { ServerConfigInput } from "../config/index.js";
import { TrustedProxies } from "../security/trusted-proxies.js";
import { DAEMON_VERSION, type DiagnosticsReport } from "../core/diagnostics.js";
import { SettingsValidationError } from "../core/settings-store.js";
import type { WindowPresence } from "../core/splash-signal.js";
import type { RemoteKey } from "../platform/win32-input.js";
import { API_TOKEN_ENV } from "../security/api-token.js";
import { HostAllowlist, type HostAllowlistOptions } from "../security/host-allowlist.js";
import { MediaUrlSigner } from "../security/media-signer.js";
import {
  type ApiPermission,
  type AuthContext,
  createMemoryPairingService,
  type DeviceRole,
  MASTER_AUTH,
  PairingError,
  type PairingService,
  pairingLimitsFromSettings,
  roleAllows,
  routePermission,
} from "../security/pairing.js";
import { AppLaunchError, type AppLaunchParams, type AppLaunchResult } from "../services/app-manager.js";
import { type AppInstaller, AppInstallError } from "../services/app-installer.js";
import { DownloadError, DownloadRegistry } from "../services/downloads.js";
import { type LanFirewall, LanFirewallError, NoLanFirewall } from "../services/lan-firewall.js";
import type { MpvProvider } from "../services/mpv-provider.js";
import { HTML_OVERLAY_CSP, HTML_OVERLAY_PAGE, HTML_OVERLAY_ROUTE } from "../services/player/html-overlay.js";
import {
  HUD_ASPECT_OPTIONS,
  HUD_QUALITY_OPTIONS,
  HUD_SPEED_OPTIONS,
  HUD_SUBTITLE_OFFSET_MAX_MS,
  type HudAction,
} from "../services/player/player-hud.js";
import { PlayerError, type PlayerHost } from "../services/player-host.js";
import { BluetoothError } from "../services/bluetooth.js";
import { parseYoutubeVideo } from "../services/metadata/trailer-candidates.js";
import { sendFile } from "./file-range.js";
import { CatalogError, CatalogService } from "../services/catalog/catalog-service.js";
import { type JellyfinAccountManager, PIN_PATTERN } from "../services/catalog/jellyfin-account-manager.js";
import { JellyfinError } from "../services/catalog/jellyfin-client.js";
import { AmbientBlockedError, type AmbientService } from "../services/ambient-service.js";
import { MusicError } from "../services/music/music-backend.js";
import type { MusicService } from "../services/music/music-service.js";
import { TwitchError } from "../services/twitch/twitch-client.js";
import { TWITCH_PLAYER_PAGE, type TwitchPlayer } from "../services/twitch/twitch-player.js";
import type { TwitchService } from "../services/twitch/twitch-service.js";
import type { BackgroundLibrary } from "../services/backgrounds.js";
import { ImmichError } from "../services/photos/immich-client.js";
import { CacheError, type CacheService } from "../services/cache/cache-service.js";
import type { PhotoLibrary } from "../services/photos/photo-library.js";
import { HyperionError, type AmbilightPatch } from "../services/hyperion-ambilight.js";
import { ImageProxy, ImageProxyError, MAX_IMAGE_REF_LENGTH, PROVIDER_NAME_PATTERN } from "../services/image-proxy.js";
import { UpdateServiceError } from "../services/update-service.js";
import { NordVpnError } from "../services/vpn-nordvpn.js";
import type { StateStore } from "../state/state-store.js";
import type { AmbilightState, AppId, BluetoothState, StateSnapshot, VpnState } from "../state/types.js";

/**
 * Fastify REST API (`/api/v1/*`) and WebSocket (`/ws`) for Launcher, Mobile PWA and Home Assistant.
 * All collaborators are injected (`DaemonApiDeps`) so the whole API can be tested without hardware.
 */

// ---------------------------------------------------------------------------
// Injectable service interfaces
// ---------------------------------------------------------------------------

export { SYSTEM_POWER_ACTIONS, type SystemPowerAction };

export interface ApiAppManager {
  launch(app: AppId, params?: AppLaunchParams): Promise<AppLaunchResult>;
}

/** Built-in player (`PlayerHost`): `/api/v1/player/tracks` and experimental HTML overlay. */
export type ApiPlayer = Pick<PlayerHost, "getTracks" | "selectTrack"> &
  Partial<Pick<PlayerHost, "getOverlayState" | "dispatchOverlayAction">>;

/**
 * Key/text sink. `InputRouter` (`routeKey`, so HOME/colour keys become actions) or any `InputInjector`
 * (`sendKey`) can be passed; `routeKey` is preferred if present.
 */
export interface ApiInput {
  routeKey?(key: RemoteKey): unknown;
  sendKey?(key: RemoteKey): unknown;
  sendText(text: string, submit?: boolean): unknown;
}

export interface ApiVpn {
  connect(country: string): Promise<VpnState>;
  disconnect(): Promise<VpnState>;
}

export interface ApiAmbilight {
  /** Hyperion integration switched on in the config? (absent = assume yes) */
  readonly enabled?: boolean;
  applyState(patch: AmbilightPatch): Promise<AmbilightState | null>;
  handleTvStandby(): Promise<boolean>;
  handleTvWake(): Promise<boolean>;
}

export interface ApiCec {
  powerOnTv(): boolean;
  standbyTv(): boolean;
  /** Volume of the TV / AV receiver (`input.key` with `target: "cec"`). `false` = HDMI-CEC is not running. */
  sendVolumeKey?(key: VolumeKey): boolean;
}

/** Media bridge (`MediaBridgeService`): controls the player whose playback is mirrored in `state.media`. */
export interface ApiMedia {
  /** Resolves `false` if no player handled the action. */
  transport(action: MediaTransportActionName, positionSec?: number): Promise<boolean>;
}

export interface ApiBluetooth {
  readonly enabled?: boolean;
  refresh(): Promise<BluetoothState>;
  startScan(durationMs?: number): Promise<BluetoothState>;
  stopScan(): Promise<BluetoothState>;
  pair(deviceId: string): Promise<BluetoothState>;
  connect(deviceId: string): Promise<BluetoothState>;
  disconnect(deviceId: string): Promise<BluetoothState>;
  remove(deviceId: string): Promise<BluetoothState>;
  /** A UI registers/unregisters Bluetooth observation (fast polling while a Bluetooth page is open). */
  setBoostMode?(on: boolean): void;
}

/** Jellyfin accounts (`JellyfinAccountManager`). Nothing it returns contains a token or a PIN hash. */
export type ApiJellyfin = Pick<
  JellyfinAccountManager,
  | "profiles"
  | "defaultAccountId"
  | "startQuickConnect"
  | "quickConnectStatus"
  | "loginWithPassword"
  | "updateAccount"
  | "deleteAccount"
  | "setActiveProfile"
  | "on"
  | "off"
>;

/** PIN hashes never leave the daemon, not even to clients that may read the settings. */
export function redactSettings(settings: unknown): unknown {
  const jellyfin = (settings as { jellyfin?: { accounts?: readonly object[] } } | null)?.jellyfin;
  if (!jellyfin?.accounts?.length) return settings;
  const accounts = jellyfin.accounts.map((a) => ({ ...a, pin_hash: null }));
  return { ...(settings as object), jellyfin: { ...jellyfin, accounts } };
}

/** Runtime settings (`SettingsStore`). The returned objects never contain secrets. */
export interface ApiSettings {
  get(): unknown;
  /** Validates and applies a deep-partial patch; throws `SettingsValidationError` for invalid input. */
  patch(patch: unknown, options?: { flush?: boolean }): Promise<unknown>;
}

export interface ApiTrailers {
  preview(
    itemId: string,
    codecs?: readonly TrailerCodec[],
  ): Promise<{ status: TrailerStatus; file?: Omit<TrailerRef, "url"> }>;
  file(key: string): { path: string; bytes: number; sha256: string } | null;
  broken(key: string): Promise<void>;
  item(itemId: string): Promise<Omit<TrailerItemResponse, "ok">>;
  /** `video` undefined = choose automatically; `null`: the card cannot have a trailer. */
  override(itemId: string, video: string | null | undefined): Promise<Omit<TrailerItemResponse, "ok"> | null>;
  sync(action: TrailerSyncAction): Promise<void>;
  queue(): Omit<TrailerQueueResponse, "ok">;
  /** YouTube may be used. */
  youtube: boolean;
  /** Returns the unsubscribe function. */
  onReady(listener: (itemIds: string[]) => void): () => void;
}

/** Idle tracking hook: authenticated control requests and WS `UI_ACTIVITY` feed it. */
export interface ApiActivity {
  recordActivity(source: "api" | "ui"): void;
  /** `manual`: blocks ambient mode and automatic updates until it is released. */
  setInhibitor?(kind: "manual", active: boolean, reason?: string): void;
  setSoftInhibitor?(kind: "preview_playing" | "cinema_mode", active: boolean): void;
}

/** Builds the `GET /api/v1/diagnostics` report (secret names only, redacted log entries). */
export type ApiDiagnostics = () => Promise<DiagnosticsReport>;

/** Self-update (`UpdateService`, PR 15). Errors are `UpdateServiceError`s (`409 { error: <code> }`). */
export interface ApiUpdates {
  status(): UpdateStatusDto;
  check(): Promise<UpdateStatusDto>;
  install(source: UpdateTriggerSource): Promise<{ status: "started" | "deferred" }>;
  cancel(): { cancelled: boolean };
}

/** Header a master-token client (e.g. a script acting for HA) may use to declare a non-launcher install source. */
export const UPDATE_SOURCE_HEADER = "x-qp-update-source";
/** Bodies of the parameterless update routes are limited to this (only an empty body / `{}` is accepted). */
export const UPDATES_BODY_LIMIT = 1024;

export interface SystemPowerController {
  suspend(): Promise<void>;
  reboot(): Promise<void>;
  poweroff(): Promise<void>;
}

export class SystemPowerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SystemPowerError";
  }
}

export type PowerCommandRunner = (command: string, args: readonly string[]) => Promise<void>;

const defaultPowerRunner: PowerCommandRunner = (command, args) =>
  new Promise((resolve, reject) => {
    execFile(command, [...args], { windowsHide: true }, (err) => (err ? reject(err) : resolve()));
  });

/** Default controller: `shutdown.exe` / `rundll32` – Windows only. */
export class WindowsSystemPowerController implements SystemPowerController {
  private readonly platform: NodeJS.Platform;
  private readonly run: PowerCommandRunner;

  constructor(options: { platform?: NodeJS.Platform; run?: PowerCommandRunner } = {}) {
    this.platform = options.platform ?? process.platform;
    this.run = options.run ?? defaultPowerRunner;
  }

  suspend(): Promise<void> {
    return this.exec("rundll32.exe", ["powrprof.dll,SetSuspendState", "0,1,0"]);
  }

  reboot(): Promise<void> {
    return this.exec("shutdown.exe", ["/r", "/t", "0"]);
  }

  poweroff(): Promise<void> {
    return this.exec("shutdown.exe", ["/s", "/t", "0"]);
  }

  private async exec(command: string, args: readonly string[]): Promise<void> {
    if (this.platform !== "win32") throw new SystemPowerError("System power control is only supported on Windows");
    await this.run(command, args);
  }
}

/** Directories with the built UIs. A missing directory (or one without index.html) is skipped silently. */
export interface StaticUiOptions {
  /** `packages/ui-launcher/dist`, served at `/`. */
  launcherDistDir?: string;
  /** `packages/ui-remote/dist`, served at `/remote/`. */
  remoteDistDir?: string;
}

export const REMOTE_UI_PATH = "/remote";

interface ResolvedUi {
  launcher?: string;
  remote?: string;
}

function resolveUiDir(dir: string | undefined): string | undefined {
  if (!dir) return undefined;
  try {
    return statSync(dir).isDirectory() && existsSync(path.join(dir, "index.html")) ? path.resolve(dir) : undefined;
  } catch {
    return undefined;
  }
}

export interface DaemonApiDeps {
  state: StateStore;
  apps: ApiAppManager;
  input: ApiInput;
  vpn: ApiVpn;
  ambilight: ApiAmbilight;
  cec: ApiCec;
  bluetooth?: ApiBluetooth;
  /** `media.transport` (absent: every action falls back to the media keys). */
  media?: ApiMedia;
  /** `/api/v1/player/tracks` (absent: empty list, selecting answers 409). */
  player?: ApiPlayer;
  /** `GET /api/v1/player/mpv`, `POST /api/v1/player/mpv/install` (absent: 503 `mpv_unavailable`). */
  mpv?: Pick<MpvProvider, "status" | "install">;
  /** `GET /api/v1/setup/apps`, `POST /api/v1/setup/apps/:id/install` (absent: 503 `installer_unavailable`). */
  appInstaller?: AppInstaller;
  /** Default: `WindowsSystemPowerController`. */
  power?: SystemPowerController;
  /** `POST /api/v1/system/app` `quit`: stops the daemon once the request is answered (absent: 503). */
  quit?: () => void;
  /** `GET/PATCH /api/v1/settings` (absent: 503 `settings_unavailable`). */
  settings?: ApiSettings;
  /** `GET /api/v1/diagnostics` (absent: 503 `diagnostics_unavailable`). */
  diagnostics?: ApiDiagnostics;
  /** Activity tracker (`ActivityTracker`): mutating authed requests record `api`, `UI_ACTIVITY` records `ui`. */
  activity?: ApiActivity;
  /** Where the launcher's window is (`GET /api/v1/apps/launcher`); absent = cannot tell, counts as in front. */
  launcherWindow?: () => WindowPresence;
  /** Fastify logger (default off). */
  logger?: boolean;
  /** Optional static delivery of the built Launcher (`/`) and Mobile Remote (`/remote/`) UIs. */
  staticUi?: StaticUiOptions;
  /** Rate limits of the sensitive routes (default {@link DEFAULT_RATE_LIMITS}); `false` disables them. */
  rateLimit?: Partial<ApiRateLimits> | false;
  /** WebSocket ping interval; clients without a pong by the next tick are terminated (default 30 s). */
  wsHeartbeatMs?: number;
  /** Overrides for the `Host` allow-list (interfaces / hostname), mainly for tests. */
  hostAllowlist?: Omit<HostAllowlistOptions, "allowedHosts">;
  /** Appliance identity for capabilities / `HELLO_ACK` (default: an ephemeral id, install mode `dev`). */
  identity?: ApiIdentity;
  /**
   * Device pairing + device tokens (`/api/v1/pairing/*`). Default: an in-memory service (devices are lost on
   * restart) whose code TTL / attempt limit follow `settings.pairing`.
   */
  pairing?: PairingService;
  /** Signs/verifies media URLs (`/img/v1/*`). Default: an ephemeral random key (URLs die with the process). */
  mediaSigner?: MediaUrlSigner;
  /** Provider registry + cache behind `/img/v1/*`. Default: no providers, no disk cache. */
  imageProxy?: ImageProxy;
  /**
   * Runtime capability probe (`CapabilityProbe`): adds `capabilities` and probed feature flags (`broker`,
   * `self_update`) to `GET /api/v1/capabilities` and `HELLO_ACK`. Absent: the static PR 09/10 response.
   */
  capabilityProbe?: ApiCapabilityProbe;
  /** `/api/v1/updates/*` and the `updates.*` REQUEST methods (absent: 503 `updates_unavailable`). */
  updates?: ApiUpdates;
  /** Media catalog (`/api/v1/catalog/*`). Default: an empty catalog without providers. */
  catalog?: CatalogService;
  /** `/api/v1/jellyfin/profiles*` and `jellyfin.set_active_profile` (absent: 503 `jellyfin_unavailable`). */
  jellyfin?: ApiJellyfin;
  /** `POST /api/v1/jellyfin/app-launch`: PIN check, then JMP for that account (absent: 503). */
  jellyfinApp?: { launchApp(accountId: string, pin?: string): Promise<AppLaunchResult> };
  /** `/api/v1/steam/switch-account*` and `steam.switch_account` (absent: 503 `steam_unavailable`). */
  steam?: { switchTo(steamId: string): Promise<void>; cancel(): boolean };
  /** `/api/v1/downloads*` and `EVENT download.progress` (default: an empty list). */
  downloads?: DownloadRegistry;
  /** `/api/v1/trailers/*` and `/video/v1/trailer/:key` (absent: every trailer is `disabled`). */
  trailers?: ApiTrailers;
  /** `/api/v1/ambient*` (absent: 503 `ambient_unavailable`). */
  ambient?: Pick<AmbientService, "begin" | "finish" | "setColor">;
  /** `/api/v1/immich/*` and `/api/v1/photos/playlist` (absent: 503 `photos_unavailable`). */
  photos?: ApiPhotos;
  /** `apps.youtube.user_agent` for `GET /api/v1/apps/youtube/user-agent` (absent: 503 `settings_unavailable`). */
  youtubeUserAgent?: string;
  /** `/api/v1/youtube-bridge/*` for the extension in the YouTube kiosk (absent: 401). */
  youtubeBridge?: ApiYoutubeBridge;
  /** `GET /api/v1/backgrounds` (absent: empty list). */
  backgrounds?: Pick<BackgroundLibrary, "list">;
  /** `/api/v1/music/*` (absent: 503 `music_unavailable`). */
  music?: ApiMusic;
  /** `/api/v1/twitch/auth*` (absent: 503 `twitch_unavailable`). */
  twitch?: ApiTwitch;
  /** Plays Twitch; `/api/v1/twitch/chat` and `/api/v1/twitch/player`. */
  twitchPlayer?: Pick<TwitchPlayer, "registerRoutes" | "setChat" | "setPlayerMode" | "playerMode">;
  /** `/api/v1/cache*` (absent: 503 `cache_unavailable`). */
  cache?: ApiCache;
  /** `capabilities.integrations` (absent: not reported). */
  integrations?: IntegrationsInfo;
  /** `capabilities.network.wol_mac` for a client connected to `localAddress` (absent: not reported). */
  wolMac?: (localAddress?: string) => string | null;
  /** Mobile remote as the LAN reaches it, best URL first, for `POST /api/v1/pairing/start` (absent: not reported). */
  remoteUrls?: () => string[];
  /** `/api/v1/pairing/firewall` (absent: `unsupported`). */
  firewall?: LanFirewall;
}

export type ApiCache = Pick<CacheService, "overview" | "items" | "action" | "clear">;

export interface ApiYoutubeBridge {
  authorize(token: string | undefined): boolean;
  heartbeat(seq: number | null): Promise<{ seq: number; foreground: boolean }>;
  /** Leaves YouTube if it is on the screen. */
  exit(): Promise<void>;
}

export type ApiMusic = Pick<
  MusicService,
  "library" | "setFavorites" | "search" | "playlists" | "setup" | "transport" | "setVolume" | "setMode" | "play"
>;

export type ApiTwitch = Pick<TwitchService, "status" | "beginLogin" | "cancelLogin" | "disconnect">;

export type ApiPhotos = Pick<
  PhotoLibrary,
  "status" | "connect" | "disconnect" | "albums" | "select" | "playlist" | "gallery"
>;

/** What the API needs from the `CapabilityProbe`. */
export interface ApiCapabilityProbe {
  probe(): Promise<{ capabilities: CapabilityEntries; features: Partial<FeatureFlags> }>;
  readonly last: { capabilities: CapabilityEntries; features: Partial<FeatureFlags> } | null;
}

/** How long `HELLO_ACK` / `GET /api/v1/capabilities` wait for a (re-)probe before answering with the cache. */
export const CAPABILITY_PROBE_WAIT_MS = 2000;

/** Default wait for a `UI_ACK` (PREVIEW_RELEASE). */
export const UI_ACK_TIMEOUT_MS = 300;

export interface UiAckRequestOptions {
  /** Max wait for the first matching `UI_ACK` (default {@link UI_ACK_TIMEOUT_MS}). */
  timeoutMs?: number;
  /** Correlation id (default: a random UUID). */
  requestId?: string;
  /** Lets the launcher fade its preview out for this long before it acknowledges. */
  fadeMs?: number;
}

export interface UiAckResult {
  requestId: string;
  /** Clients the command was sent to (0: no launcher connected → resolved right away). */
  sent: number;
  /** A targeted client acknowledged in time. */
  acked: boolean;
  elapsedMs: number;
}

/** Per-client-IP request budgets per `timeWindowMs` for the sensitive REST routes. */
export interface ApiRateLimits {
  timeWindowMs: number;
  /** `POST /api/v1/system/power` and `/api/v1/system/app` */
  power: number;
  /** `POST /api/v1/input/*` (shared budget) */
  input: number;
  /** `/api/v1/bluetooth/*` (shared budget) */
  bluetooth: number;
  /** `PATCH /api/v1/settings` (every accepted patch is a disk write) */
  settings: number;
  /** `POST /api/v1/pairing/complete` (unauthenticated: guards the 6-digit code against guessing) */
  pairing: number;
  /** `GET /img/v1/*` (signed image proxy) */
  images: number;
  /** `GET /video/v1/*`: a browser asks for many parts of one video. */
  videos: number;
  /** `POST /api/v1/updates/check` (every check is a GitHub API request; GitHub rate-limits anonymous clients) */
  updatesCheck: number;
}

export const DEFAULT_RATE_LIMITS: Readonly<ApiRateLimits> = Object.freeze({
  timeWindowMs: 60_000,
  power: 10,
  // REST is only the fallback for key presses (the UIs use the WebSocket), but a held D-pad key repeats fast.
  input: 600,
  bluetooth: 60,
  settings: 120,
  pairing: 10,
  images: 600,
  videos: 600,
  updatesCheck: 1,
});

/** Minimum pause between two `updates.check` REQUESTs over WebSocket (same budget as the REST route). */
export const WS_UPDATE_CHECK_INTERVAL_MS = 60_000;

/** Clients tracked for the `system.power` REQUEST budget before expired entries are dropped. */
const WS_POWER_BUDGET_MAX_CLIENTS = 100;

/** Body limit of `POST /api/v1/pairing/complete`. */
export const PAIRING_BODY_LIMIT = 1024;

/** Public pairing route: exchanges a 6-digit code for a device token (no API token required). */
export const PAIRING_COMPLETE_PATH = "/api/v1/pairing/complete";

/** Routes of the YouTube extension: loopback only, with the token of the running YouTube instead of an API token. */
export const YOUTUBE_BRIDGE_ROUTES = {
  heartbeat: "/api/v1/youtube-bridge/heartbeat",
  exit: "/api/v1/youtube-bridge/exit",
} as const;
const YOUTUBE_BRIDGE_TOKEN_HEADER = "x-qp-bridge-token";
const youtubeHeartbeatSchema = z.object({ seq: z.number().int().min(0).nullable() }).strict();

/** Signed image proxy route (no API token: `<img>` cannot send headers; the URL signature authorises it). */
export const IMAGE_PROXY_ROUTE = "/img/v1/:provider/:ref";
/** Signed trailer files, for `<video>`. */
export const TRAILER_ROUTE = "/video/v1/trailer/:key";
const TRAILER_URL_TTL_S = 6 * 3600;
const TRAILER_URL_BUCKET_S = 3600;
/** Upper bound of `Cache-Control: max-age` for proxied images (also capped by the signature expiry). */
export const IMAGE_MAX_AGE_S = 86_400;

/** Catalog responses are personal and revalidated with their ETag on every request. */
export const CATALOG_CACHE_CONTROL = "private, max-age=0, must-revalidate";
/**
 * Longest URL parameter (still percent-encoded): catalog item ids and image references exceed the router's default
 * of 100 characters.
 */
export const MAX_ROUTE_PARAM_LENGTH = 3 * Math.max(CATALOG_ITEM_ID_MAX_LENGTH, MAX_IMAGE_REF_LENGTH);

/** CSP of proxied images: nothing may execute even if one is opened directly. */
export const IMAGE_CONTENT_SECURITY_POLICY = "default-src 'none'; sandbox";

declare module "fastify" {
  interface FastifyRequest {
    /** Who sent the request (`null` on public routes such as `/health`, the UIs, pairing completion, images). */
    auth: AuthContext | null;
  }
}

/**
 * The launcher calls these on its own: no sign of a viewer. The ambient service itself decides what a start or stop
 * means for the idle time.
 */
const AUTOMATIC_ROUTES: ReadonlySet<string> = new Set([
  ...["preview", "state", "error"].map((name) => `/api/v1/trailers/${name}`),
  "/api/v1/ambient",
  "/api/v1/ambient/color",
]);
const AUTOMATIC_METHODS: ReadonlySet<string> = new Set([
  "state.get",
  "capabilities.get",
  "ambient.start",
  "ambient.stop",
]);

/** Body limit of `PATCH /api/v1/settings` (the whole settings document is a few KiB). */
export const SETTINGS_BODY_LIMIT = 64 * 1024;

/** WebSocket frame/message size limit (64 KiB); larger messages close the socket with 1009. */
export const WS_MAX_PAYLOAD = 64 * 1024;
export const WS_HEARTBEAT_MS = 30_000;

/** Headers sent with every HTTP response. */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
});

/** CSP of the HTML documents (Launcher `/`, Mobile Remote `/remote/`). */
export const UI_CONTENT_SECURITY_POLICY =
  "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; " +
  "connect-src 'self' ws: wss:; frame-ancestors 'none'";

/** The page with the Twitch player: the only one that runs a script and shows frames of somebody else. */
export const TWITCH_CONTENT_SECURITY_POLICY =
  "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; " +
  "script-src 'self' https://player.twitch.tv; " +
  "frame-src https://player.twitch.tv https://www.twitch.tv; connect-src 'self'; frame-ancestors 'none'";

export type DaemonApiServerOptions = DaemonApiDeps;

// ---------------------------------------------------------------------------
// Validation schemas
// ---------------------------------------------------------------------------

// Command bodies are part of the wire protocol (shared by REST, WebSocket commands and v2 REQUEST params).
export {
  ambilightBodySchema,
  keyBodySchema,
  launchBodySchema,
  manualInhibitorBodySchema,
  mediaTransportActionSchema,
  powerBodySchema,
  textBodySchema,
  vpnConnectBodySchema,
};

export const bluetoothScanBodySchema = z
  .object({
    action: z.enum(["start", "stop"]),
    duration_ms: z.number().int().min(1000).max(120_000).optional(),
  })
  .strict();
export const bluetoothObserveBodySchema = z.object({ active: z.boolean() }).strict();
export const bluetoothDeviceBodySchema = z.object({ id: z.string().trim().min(1).max(256) }).strict();

const catalogSectionParamsSchema = z.object({ section: z.enum(CATALOG_SECTIONS) });
const catalogItemParamsSchema = z.object({ id: z.string().min(1).max(CATALOG_ITEM_ID_MAX_LENGTH) });
const catalogQuerySchema = z.object({ profile: catalogProfileIdSchema.optional() });
const cacheCategoryParamsSchema = z.object({ category: z.enum(CACHE_CATEGORIES) });
const cacheItemParamsSchema = cacheCategoryParamsSchema.extend({
  key: z.string().min(1).max(CATALOG_ITEM_ID_MAX_LENGTH),
});

const jellyfinAccountName = z.string().trim().min(1).max(128);
const jellyfinNewAccountShape = {
  name: jellyfinAccountName.optional(),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, "must be a #rrggbb color")
    .optional(),
  trailers_enabled: z.boolean().optional(),
};
const jellyfinQuickConnectBodySchema = z.object(jellyfinNewAccountShape).strict();
const jellyfinLoginBodySchema = z
  .object({
    ...jellyfinNewAccountShape,
    username: z.string().trim().min(1).max(128),
    password: z.string().max(512),
  })
  .strict();
const jellyfinPatchBodySchema = z
  .object({
    ...jellyfinNewAccountShape,
    pin: z.string().regex(PIN_PATTERN, "must have 4 to 8 digits").nullable().optional(),
    default: z.boolean().optional(),
  })
  .strict();
const jellyfinActiveBodySchema = z
  .object({ id: z.string().min(1).max(128), pin: z.string().max(16).optional() })
  .strict();
const jellyfinAppLaunchBodySchema = z
  .object({ account_id: z.string().min(1).max(128), pin: z.string().max(16).optional() })
  .strict();
const steamSwitchBodySchema = z.object({ steam_id: z.string().regex(/^\d{17}$/, "expected a SteamID64") }).strict();
const jellyfinIdParamsSchema = z.object({ id: z.string().min(1).max(128) });
const jellyfinSessionParamsSchema = z.object({ sessionId: z.string().min(1).max(64) });

/** Permission of every v1 command message. */
const COMMAND_PERMISSIONS: Readonly<Record<CommandMessage["type"], ApiPermission>> = Object.freeze({
  INPUT_KEY: "input",
  INPUT_TEXT: "input",
  LAUNCH_APP: "apps",
  VPN_ACTION: "vpn",
  AMBILIGHT_ACTION: "ambilight",
});

/** v2 `REQUEST` params of `vpn.disconnect`, `state.get`, `capabilities.get` (nothing or an empty object). */
const emptyParamsSchema = z.object({}).strict().optional();

/** `POST /api/v1/setup/apps/:id/install`: only an ID of the daemon's whitelist. */
const installAppParamsSchema = z.object({ id: z.enum(INSTALLABLE_APPS) }).strict();

/** `POST /api/v1/player/tracks`. */
const playerTrackBodySchema = z
  .object({
    kind: z.enum(PLAYER_TRACK_KINDS),
    id: z.union([z.number().int().min(1).max(10_000), z.literal("no")]),
  })
  .strict()
  .refine((b) => b.kind !== "video" || b.id !== "no", "The video track cannot be switched off");

/** Longest position or jump the overlay may ask for (a week). */
const OVERLAY_MAX_SEEK_S = 7 * 24 * 3600;
const overlayPlainAction = <T extends string>(type: T) => z.object({ type: z.literal(type) }).strict();

/** `POST /api/v1/player/overlay/action`: every {@link HudAction} but `none`, with the values the HUD itself offers. */
export const playerOverlayActionBodySchema: z.ZodType<HudAction> = z.discriminatedUnion("type", [
  overlayPlainAction("quit"),
  overlayPlainAction("play_pause"),
  overlayPlainAction("skip_intro"),
  overlayPlainAction("next_episode"),
  overlayPlainAction("prev_episode"),
  overlayPlainAction("toggle_stats"),
  overlayPlainAction("cancel_next_countdown"),
  z.object({ type: z.literal("open_preview"), direction: z.enum(["back", "forward"]) }).strict(),
  z.object({ type: z.literal("seek_absolute"), positionSec: z.number().min(0).max(OVERLAY_MAX_SEEK_S) }).strict(),
  z
    .object({ type: z.literal("seek_relative"), deltaSec: z.number().min(-OVERLAY_MAX_SEEK_S).max(OVERLAY_MAX_SEEK_S) })
    .strict(),
  z
    .object({
      type: z.literal("select_track"),
      kind: z.enum(["audio", "sub"]),
      id: z.union([z.number().int().min(1).max(10_000), z.literal("no")]),
    })
    .strict(),
  z
    .object({
      type: z.literal("set_subtitle_delay"),
      delayMs: z.number().int().min(-HUD_SUBTITLE_OFFSET_MAX_MS).max(HUD_SUBTITLE_OFFSET_MAX_MS),
    })
    .strict(),
  z.object({ type: z.literal("set_quality"), qualityId: z.enum(HUD_QUALITY_OPTIONS.map((q) => q.id)) }).strict(),
  z.object({ type: z.literal("set_speed"), speed: z.literal(HUD_SPEED_OPTIONS) }).strict(),
  z.object({ type: z.literal("set_aspect"), aspect: z.enum(HUD_ASPECT_OPTIONS.map((a) => a.id)) }).strict(),
  z.object({ type: z.literal("set_accent"), accent: z.enum(["jellyfin", "youtube"]) }).strict(),
]);

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Error with an HTTP status, used for failures detected by the API itself. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

function formatZod(err: z.ZodError, prefix: string): string {
  return err.issues.map((i) => `${[prefix, ...i.path].filter((p) => p !== "").join(".")}: ${i.message}`).join("; ");
}

function parse<T>(schema: z.ZodType<T>, value: unknown, prefix = "body"): T {
  const r = schema.safeParse(value);
  if (!r.success) throw new ApiError(400, "validation_error", formatZod(r.error, prefix), r.error.issues);
  return r.data;
}

export interface MappedError {
  status: number;
  code: string;
  message: string;
  details?: unknown;
}

/** Maps domain errors onto HTTP status codes. */
export function mapError(err: unknown): MappedError {
  if (err instanceof ApiError)
    return { status: err.status, code: err.code, message: err.message, details: err.details };
  if (err instanceof SettingsValidationError) {
    return { status: 400, code: "validation_error", message: err.message, details: err.issues };
  }
  if (err instanceof NordVpnError) {
    const status =
      err.code === "unknown_country" ? 400 : err.code === "disposed" || err.code === "unavailable" ? 503 : 502;
    return { status, code: err.code, message: err.message };
  }
  if (err instanceof AppLaunchError) {
    return { status: err.code === "invalid_params" ? 400 : 501, code: err.code, message: err.message };
  }
  if (err instanceof HyperionError) {
    const status = err.code === "invalid_argument" ? 400 : err.code === "rpc_error" ? 502 : 503;
    return { status, code: err.code, message: err.message };
  }
  if (err instanceof BluetoothError) {
    const status =
      err.code === "invalid_argument"
        ? 400
        : err.code === "not_found"
          ? 404
          : err.code === "operation_failed"
            ? 502
            : 503;
    return { status, code: err.code, message: err.message };
  }
  if (err instanceof SystemPowerError) return { status: 501, code: "unsupported", message: err.message };
  if (err instanceof PairingError) {
    const status =
      err.code === "pairing_locked"
        ? 429
        : err.code === "too_many_devices"
          ? 409
          : err.code === "not_found"
            ? 404
            : 401;
    return { status, code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) };
  }
  if (err instanceof PlayerError) return { status: err.status, code: err.code, message: err.message };
  if (err instanceof CatalogError) return { status: err.status, code: err.code, message: err.message };
  if (err instanceof JellyfinError) return { status: err.status, code: err.code, message: err.message };
  if (err instanceof AmbientBlockedError) return { status: err.status, code: err.code, message: err.message };
  if (err instanceof MusicError) return { status: err.status, code: err.code, message: err.message };
  if (err instanceof TwitchError) return { status: err.status, code: err.code, message: err.message };
  if (err instanceof ImmichError) return { status: err.status, code: err.code, message: err.message };
  if (err instanceof ImageProxyError) return { status: err.status, code: err.code, message: err.message };
  if (err instanceof CacheError) return { status: err.status, code: err.code, message: err.message };
  if (err instanceof UpdateServiceError) return { status: err.status, code: err.code, message: err.message };
  const message = err instanceof Error ? err.message : String(err);
  return { status: 500, code: "internal_error", message };
}

// ---------------------------------------------------------------------------
// Authentication & CORS helpers
// ---------------------------------------------------------------------------

/**
 * Explicit token: a non-empty `QOUCHPOTATO_API_TOKEN` wins over `server.auth_token`. "" = none configured
 * (the daemon bootstrap then falls back to the generated token file, see `resolveEffectiveApiToken`).
 */
export function resolveApiToken(configToken: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env[API_TOKEN_ENV]?.trim();
  return fromEnv ? fromEnv : (configToken ?? "").trim();
}

/** `If-None-Match` (weak comparison, RFC 9110 §13.1.2) against the current entity tag. */
export function etagMatches(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false;
  const opaque = (tag: string): string => tag.trim().replace(/^W\//, "");
  return header.trim() === "*" || header.split(",").some((tag) => opaque(tag) === opaque(etag));
}

const firstHeader = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);

/** Token from `Authorization: Bearer <token>` or `X-API-Token: <token>` (Bearer wins). */
export function extractRequestToken(headers: IncomingHttpHeaders): string | undefined {
  const auth = firstHeader(headers.authorization);
  const bearer = auth ? /^Bearer\s+(.+)$/i.exec(auth.trim())?.[1]?.trim() : undefined;
  if (bearer) return bearer;
  const header = firstHeader(headers["x-api-token"])?.trim();
  return header ? header : undefined;
}

/**
 * Constant-time token comparison. Both sides are hashed first, so neither the content nor the length of
 * the expected token leaks through timing (`timingSafeEqual` itself requires equal lengths).
 */
export function tokensEqual(provided: string | undefined | null, expected: string): boolean {
  if (typeof provided !== "string" || expected === "") return false;
  const a = createHash("sha256").update(provided, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

/**
 * Normalises configured origins. `null` = every origin is allowed (explicit `*` entry); an empty set (the
 * default) = same-origin only, i.e. no CORS headers at all.
 */
export function normalizeCorsOrigins(origins: readonly string[] | undefined): ReadonlySet<string> | null {
  const list = (origins ?? []).map((o) => o.trim().replace(/\/+$/, "").toLowerCase()).filter((o) => o !== "");
  if (list.includes("*")) return null;
  return new Set(list);
}

/** True if a browser `Origin` header value is allowed by the normalised list. */
export function isOriginAllowed(origin: string | undefined, allowed: ReadonlySet<string> | null): boolean {
  if (allowed === null) return true;
  return origin !== undefined && allowed.has(origin.trim().replace(/\/+$/, "").toLowerCase());
}

/** True if `Origin` names the same host:port the request was sent to (UIs served by the daemon itself). */
function isSameOrigin(origin: string | undefined, host: string | undefined): boolean {
  if (!origin || !host) return false;
  try {
    return new URL(origin).host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

/** Decoded request pathname, or `undefined` for unparsable URLs. */
function requestPath(url: string | undefined): string | undefined {
  try {
    return decodeURIComponent(new URL(url ?? "/", "http://localhost").pathname);
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Server → client UI commands
// ---------------------------------------------------------------------------

/**
 * Commands the daemon pushes to the UIs: v1 connections get `{ type: "UI_COMMAND", payload: { command } }`, v2
 * connections subscribed to `events` get `{ type: "EVENT", name: "ui_command", payload: { command } }`.
 */
export { UI_COMMANDS, type UiCommand };

// ---------------------------------------------------------------------------
// WebSocket protocol state
// ---------------------------------------------------------------------------

/** Identity reported by `GET /api/v1/capabilities`, `HELLO_ACK` and diagnostics. */
export interface ApiIdentity {
  /** Persistent appliance id (`<dataDir>/state/instance-id`). */
  instanceId: string;
  /** Default: the daemon package version. */
  version?: string;
  installMode: InstallMode;
  /** Default: `process.platform`. */
  platform?: string;
  /** Optional features switched on (all default to `false`). */
  features?: Partial<FeatureFlags>;
}

/** What the daemon knows about one WebSocket connection. */
export interface WsClientInfo {
  /** 1 until the client negotiated v2 with `HELLO`. */
  readonly protocol: 1 | 2;
  readonly topics: ReadonlySet<WsTopic>;
  readonly clientName?: string;
  readonly clientKind?: string;
  /** Role of the token the socket authenticated with (`master` also in the insecure no-auth mode). */
  readonly role: DeviceRole;
  /** Paired device behind the socket (`null`: master token) – revoking the device closes exactly these. */
  readonly deviceId: string | null;
}

interface WsClientState {
  auth: AuthContext;
  /** Client address (key of per-client budgets). */
  ip: string;
  /** Our own address on this connection (selects the interface for `network.wol_mac`). */
  localAddress?: string;
  protocol: 1 | 2;
  topics: Set<WsTopic>;
  /** `seq` of the last SNAPSHOT/PATCH this client received (`null`: not subscribed to `state`). */
  stateSeq: number | null;
  clientName?: string;
  clientVersion?: string;
  clientKind?: string;
  /** The launcher rendered its first page (`UI_READY`). */
  uiReady?: boolean;
}

export interface CloseWithByeOptions {
  /** Human-readable detail for `BYE.message`. */
  message?: string;
  /** Only these clients (default: all). */
  filter?: (client: WsClientInfo) => boolean;
  /** How long to wait for the close handshakes before the remaining sockets are terminated (default 1000 ms). */
  graceMs?: number;
}

/** WebSocket close code per BYE reason. */
const BYE_CLOSE_CODES: Readonly<Record<ByeReason, number>> = Object.freeze({
  shutdown: 1001,
  update: 1001,
  token_revoked: 1008,
  protocol_mismatch: 1002,
  idle_timeout: 1000,
});

const isKnownTopic = (t: string): t is WsTopic => (WS_TOPICS as readonly string[]).includes(t);

/** Permission per v2 `REQUEST` method (same policy as the corresponding REST routes). */
const REQUEST_METHOD_PERMISSIONS: Readonly<Record<string, ApiPermission>> = Object.freeze({
  "state.get": "state.read",
  "capabilities.get": "state.read",
  "apps.launch": "apps",
  "input.key": "input",
  "input.text": "input",
  "vpn.connect": "vpn",
  "vpn.disconnect": "vpn",
  "ambilight.set": "ambilight",
  "media.transport": "input",
  "activity.set_manual_inhibitor": "activity",
  "ambient.start": "activity",
  "ambient.stop": "activity",
  "system.power": "power",
  "updates.check": "updates",
  "updates.install": "updates",
  "updates.cancel": "updates",
  "jellyfin.set_active_profile": "apps",
  "steam.switch_account": "apps",
  "music.transport": "music",
  "music.volume": "music",
  "music.mode": "music",
  "music.play": "music",
});

/**
 * Install source of a request: decided by the role, never by the body. `device` → `remote`, `ha` → `ha`; a master
 * token (the TV launcher) installs right away (`launcher`) unless it declares `remote` / `ha` itself (header on
 * REST, `HELLO.client_kind` on WebSocket) – it can only ever choose the *more cautious* path.
 */
export function updateSourceFor(role: DeviceRole, declared?: string | null): UpdateTriggerSource {
  if (role === "device") return "remote";
  if (role === "ha") return "ha";
  const d = declared?.trim().toLowerCase();
  return d === "remote" || d === "ha" ? d : "launcher";
}

/** True for an absent / empty body or an empty JSON object `{}` – the only bodies the update routes accept. */
export function isEmptyBody(body: unknown): boolean {
  if (body === undefined || body === "") return true;
  return (
    typeof body === "object" &&
    body !== null &&
    !Array.isArray(body) &&
    Object.getPrototypeOf(body) === Object.prototype &&
    Object.keys(body).length === 0
  );
}

function requireEmptyBody(body: unknown, prefix = "body"): void {
  if (!isEmptyBody(body)) {
    throw new ApiError(400, "validation_error", `${prefix}: this request takes no parameters`);
  }
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

export interface ListenInfo {
  host: string;
  port: number;
  url: string;
}

export const API_WS_PATH = "/ws";
export const HEALTH_PATH = "/health";

/**
 * Server config accepted by the API. `auth_token` is required unless `allow_insecure_no_auth: true` is set
 * explicitly; `cors_origins` / `allowed_hosts` / `max_ws_per_ip` fall back to their secure defaults.
 */
export interface DaemonApiConfig {
  server: ServerConfigInput;
}

export const DEFAULT_MAX_WS_PER_IP = 20;

/** Thrown when the API would start without a token and without the explicit insecure opt-out. */
export class MissingApiTokenError extends Error {
  constructor() {
    super(
      "DaemonApiServer requires server.auth_token (or QOUCHPOTATO_API_TOKEN); " +
        "set server.allow_insecure_no_auth: true to disable authentication explicitly",
    );
    this.name = "MissingApiTokenError";
  }
}

export class DaemonApiServer {
  readonly app: FastifyInstance;
  readonly wss: WebSocketServer;
  private readonly proxies: TrustedProxies;
  private readonly server: ServerConfigInput;
  private readonly deps: DaemonApiDeps & { power: SystemPowerController };
  private readonly unsubscribe: () => void;
  readonly catalog: CatalogService;
  private readonly onCatalogInvalidated = (payload: CatalogInvalidatedPayload): void => {
    this.broadcastCatalogInvalidated(payload);
  };
  private readonly onProfilesUpdated = (profiles: ProfilesState): void => {
    this.broadcast(
      { type: "EVENT", name: PROFILES_UPDATED_EVENT, payload: profiles, ts: new Date().toISOString() },
      (c) =>
        c.protocol === 2 &&
        (c.topics.has("events") || c.topics.has("state")) &&
        roleAllows(c.auth.role, "catalog.read"),
    );
  };
  private offTrailers: (() => void) | undefined;
  private readonly downloads: DownloadRegistry;
  private readonly offDownloads: () => void;
  /** Effective API token ("" = authentication explicitly disabled via `allow_insecure_no_auth`). */
  private readonly authToken: string;
  /** Allowed CORS origins (`null` = any, empty = same-origin only). */
  private readonly corsOrigins: ReadonlySet<string> | null;
  private readonly hosts: HostAllowlist;
  private readonly rateLimits: ApiRateLimits | null;
  private readonly maxWsPerIp: number;
  private readonly wsPerIp = new Map<string, number>();
  private readonly wsAlive = new WeakMap<WebSocket, boolean>();
  private readonly wsClients = new WeakMap<WebSocket, WsClientState>();
  /** Identity established during the HTTP upgrade, handed to the `connection` handler. */
  private readonly upgradeAuth = new WeakMap<IncomingMessage, AuthContext>();
  readonly pairing: PairingService;
  readonly mediaSigner: MediaUrlSigner;
  readonly imageProxy: ImageProxy;
  /** State generation for v2 SNAPSHOT/PATCH; +1 per effective state change. */
  private stateSeq = 0;
  private readonly identity: Required<Omit<ApiIdentity, "features">> & { features: FeatureFlags };
  private readonly heartbeatMs: number;
  private heartbeat: NodeJS.Timeout | null = null;
  private readonly startedAt = Date.now();
  /** Outstanding UI commands waiting for a `UI_ACK` (request id → targeted sockets + resolver). */
  private readonly pendingAcks = new Map<
    string,
    { command: UiCommand; targets: Set<WebSocket>; resolve: (acked: boolean) => void }
  >();
  private closed = false;
  private listening: ListenInfo | null = null;
  /** Last accepted `updates.check` REQUEST (WebSocket counterpart of the REST rate limit). */
  private lastWsUpdateCheckAt = Number.NEGATIVE_INFINITY;
  /** `system.power` REQUESTs per client IP (WebSocket counterpart of the REST rate limit). */
  private readonly wsPowerBudget = new Map<string, { count: number; resetAt: number }>();

  constructor(config: DaemonApiConfig, deps: DaemonApiDeps) {
    this.server = config.server;
    this.authToken = (config.server.auth_token ?? "").trim();
    // Secure by default: an empty token never silently disables authentication.
    if (this.authToken === "" && config.server.allow_insecure_no_auth !== true) throw new MissingApiTokenError();
    this.corsOrigins = normalizeCorsOrigins(config.server.cors_origins);
    this.hosts = new HostAllowlist({ ...deps.hostAllowlist, allowedHosts: config.server.allowed_hosts ?? [] });
    this.proxies = new TrustedProxies(config.server.trusted_proxies);
    this.maxWsPerIp = config.server.max_ws_per_ip ?? DEFAULT_MAX_WS_PER_IP;
    this.rateLimits = deps.rateLimit === false ? null : { ...DEFAULT_RATE_LIMITS, ...deps.rateLimit };
    this.heartbeatMs = deps.wsHeartbeatMs ?? WS_HEARTBEAT_MS;
    this.identity = {
      instanceId: deps.identity?.instanceId ?? randomUUID(),
      version: deps.identity?.version ?? DAEMON_VERSION,
      installMode: deps.identity?.installMode ?? "dev",
      platform: deps.identity?.platform ?? process.platform,
      // Pairing is built into the API (PR 10); `identity.features` can still override flags explicitly.
      features: {
        ...defaultFeatureFlags(),
        pairing: true,
        trailers: deps.trailers !== undefined,
        immich: deps.photos !== undefined,
        ambient: deps.ambient !== undefined,
        ytmusic: deps.music !== undefined,
        twitch: deps.twitch !== undefined,
        ...deps.identity?.features,
      } as FeatureFlags,
    };
    this.deps = { ...deps, power: deps.power ?? new WindowsSystemPowerController() };
    this.pairing = deps.pairing ?? createMemoryPairingService(() => pairingLimitsFromSettings(deps.settings?.get()));
    this.mediaSigner = deps.mediaSigner ?? new MediaUrlSigner(randomBytes(32));
    this.imageProxy = deps.imageProxy ?? new ImageProxy({ cacheDir: null });
    this.catalog = deps.catalog ?? new CatalogService();
    this.downloads = deps.downloads ?? new DownloadRegistry();
    this.app = Fastify({
      logger: deps.logger ?? false,
      routerOptions: { maxParamLength: MAX_ROUTE_PARAM_LENGTH },
      // `req.ip` (rate limits) is the client's address, not the one of a trusted reverse proxy.
      ...(this.proxies.isEmpty ? {} : { trustProxy: (address: string) => this.proxies.isTrusted(address) }),
    });
    this.wss = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_PAYLOAD });

    // onRequest order: security headers → Host allow-list → CORS/preflight → token auth.
    this.registerSecurityHeaders();
    this.registerHostCheck();
    this.registerCors();
    this.registerAuth();
    const ui: ResolvedUi = {
      ...(resolveUiDir(deps.staticUi?.launcherDistDir)
        ? { launcher: resolveUiDir(deps.staticUi?.launcherDistDir) }
        : {}),
      ...(resolveUiDir(deps.staticUi?.remoteDistDir) ? { remote: resolveUiDir(deps.staticUi?.remoteDistDir) } : {}),
    };
    this.registerErrorHandling(ui);
    if (this.rateLimits) {
      // Route-level limits only (`config.rateLimit`): /health and the static UIs are never throttled.
      void this.app.register(fastifyRateLimit, {
        global: false,
        errorResponseBuilder: (_req, ctx) => ({
          statusCode: ctx.statusCode,
          error: "rate_limited",
          message: `Too many requests, retry in ${ctx.after}`,
        }),
      });
    }
    // Routes live in a child plugin so they are added after the rate-limit plugin has hooked `onRoute`.
    void this.app.register(async (instance) => this.registerRoutes(instance));
    this.registerStaticUi(ui);
    this.attachWebSocket();
    this.unsubscribe = deps.state.subscribe((event) => this.broadcastState(event.previous, event.state));
    this.catalog.on("invalidated", this.onCatalogInvalidated);
    deps.jellyfin?.on("profiles_updated", this.onProfilesUpdated);
    this.offTrailers = deps.trailers?.onReady((item_ids) => {
      const payload: TrailerReadyPayload = { item_ids };
      this.broadcastEvent(TRAILER_READY_EVENT, payload, (c) => c.clientKind === "launcher");
    });
    this.offDownloads = this.downloads.onChange((jobs) => {
      const payload: DownloadProgressPayload = { jobs };
      this.broadcastEvent(DOWNLOAD_PROGRESS_EVENT, payload, (c) => roleAllows(c.role, "downloads"));
    });
  }

  /**
   * `GET /api/v1/capabilities` / `HELLO_ACK.capabilities` from the latest capability probe (synchronous: uses the
   * cached probe result; see {@link resolveCapabilities}). Explicit `identity.features` win over probed flags.
   * `localAddress`: our address on the client's connection (Wake-on-LAN must target that interface).
   */
  capabilities(localAddress?: string): CapabilitiesResponse {
    const probed = this.deps.capabilityProbe?.last ?? null;
    return {
      protocol_version: PROTOCOL_VERSION,
      instance_id: this.identity.instanceId,
      version: this.identity.version,
      install_mode: this.identity.installMode,
      platform: this.identity.platform,
      auth_required: this.authEnabled,
      features: { ...this.identity.features, ...probed?.features, ...this.deps.identity?.features } as FeatureFlags,
      ...(probed ? { capabilities: structuredClone(probed.capabilities) } : {}),
      ...(this.deps.integrations ? { integrations: { ...this.deps.integrations } } : {}),
      ...(this.deps.wolMac ? { network: { wol_mac: this.deps.wolMac(localAddress) } } : {}),
    };
  }

  /**
   * Capabilities after (re-)probing if the probe's cache expired – waits at most `maxWaitMs`, then answers with
   * the cached result. Never throws.
   */
  async resolveCapabilities(
    localAddress?: string,
    maxWaitMs = CAPABILITY_PROBE_WAIT_MS,
  ): Promise<CapabilitiesResponse> {
    const probe = this.deps.capabilityProbe;
    if (probe) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        probe.probe().catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, maxWaitMs);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
    }
    return this.capabilities(localAddress);
  }

  /**
   * Sends a UI command that expects an acknowledgement (e.g. `PREVIEW_RELEASE`) to the launcher UIs – v2
   * clients with `client_kind: "launcher"` subscribed to `events` (`EVENT ui_command`) and legacy v1 clients
   * (`UI_COMMAND`), both with `request_id` – and resolves on the first matching `UI_ACK` or after `timeoutMs`.
   * Without a launcher connection it resolves right away (`sent: 0`). Never rejects for runtime conditions.
   */
  requestUiAck(command: UiCommand, options: UiAckRequestOptions = {}): Promise<UiAckResult> {
    if (!(UI_COMMANDS as readonly string[]).includes(command)) {
      return Promise.reject(new TypeError(`Unknown UI command "${String(command)}"`));
    }
    const requestId = options.requestId ?? randomUUID();
    const timeoutMs = options.timeoutMs ?? UI_ACK_TIMEOUT_MS;
    const startedAt = Date.now();
    const { fadeMs } = options;
    const payload = { command, request_id: requestId, ...(fadeMs === undefined ? {} : { fade_ms: fadeMs }) };
    const v1 = JSON.stringify({ type: "UI_COMMAND", payload } satisfies ServerMessage);
    const v2 = JSON.stringify({
      type: "EVENT",
      name: UI_COMMAND_EVENT,
      payload,
      ts: new Date().toISOString(),
    } satisfies ServerMessage);
    const targets = new Set<WebSocket>();
    for (const ws of this.wss.clients) {
      if (ws.readyState !== WebSocket.OPEN || this.closed) continue;
      const c = this.wsClients.get(ws);
      if (!c) continue;
      if (c.protocol === 1) {
        if (this.sendRaw(ws, v1)) targets.add(ws);
      } else if (c.clientKind === "launcher" && c.topics.has("events")) {
        if (this.sendRaw(ws, v2)) targets.add(ws);
      }
    }
    if (targets.size === 0) return Promise.resolve({ requestId, sent: 0, acked: false, elapsedMs: 0 });
    return new Promise<UiAckResult>((resolve) => {
      const finish = (acked: boolean): void => {
        if (this.pendingAcks.get(requestId)?.resolve !== finish) return;
        this.pendingAcks.delete(requestId);
        clearTimeout(timer);
        resolve({ requestId, sent: targets.size, acked, elapsedMs: Date.now() - startedAt });
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      timer.unref?.();
      this.pendingAcks.set(requestId, { command, targets, resolve: finish });
    });
  }

  /** Persistent appliance id reported to clients. */
  get instanceId(): string {
    return this.identity.instanceId;
  }

  /** Protocol info of every open WebSocket client (diagnostics, tests). */
  wsClientInfos(): WsClientInfo[] {
    return [...this.wss.clients].flatMap((ws) => {
      const info = ws.readyState === WebSocket.OPEN ? this.clientInfo(ws) : undefined;
      return info ? [info] : [];
    });
  }

  /** Whether a launcher page is up (it said HELLO). */
  launcherConnected(): boolean {
    return this.wsClientInfos().some((c) => c.clientKind === "launcher");
  }

  /** Whether a connected launcher has rendered its first page (`UI_READY`). */
  launcherUiReady(): boolean {
    return [...this.wss.clients].some((ws) => {
      if (ws.readyState !== WebSocket.OPEN) return false;
      const client = this.wsClients.get(ws);
      return client?.clientKind === "launcher" && client.uiReady === true;
    });
  }

  /**
   * Sends `BYE { reason }` to every v2 client (v1 clients have no BYE message) and closes the matching sockets
   * with a reason-specific close code; sockets that do not finish the close handshake within `graceMs` are
   * terminated. Reused for shutdown, token revocation (PR 10) and self-update (PR 15). Returns the number of
   * clients that were closed.
   */
  async closeWithBye(reason: ByeReason, options: CloseWithByeOptions = {}): Promise<number> {
    const targets = [...this.wss.clients].filter((ws) => {
      if (ws.readyState !== WebSocket.OPEN && ws.readyState !== WebSocket.CONNECTING) return false;
      const info = this.clientInfo(ws);
      return !options.filter || (info !== undefined && options.filter(info));
    });
    return this.closeSockets(targets, reason, options);
  }

  private async closeSockets(
    targets: WebSocket[],
    reason: ByeReason,
    options: Omit<CloseWithByeOptions, "filter"> & { alwaysBye?: boolean },
  ): Promise<number> {
    if (targets.length === 0) return 0;
    const code = BYE_CLOSE_CODES[reason];
    const closed = targets.map(
      (ws) =>
        new Promise<void>((resolve) => {
          if (ws.readyState === WebSocket.CLOSED) return resolve();
          ws.once("close", () => resolve());
          if (options.alwaysBye || this.wsClients.get(ws)?.protocol === 2) {
            this.sendTo(ws, { type: "BYE", reason, ...(options.message ? { message: options.message } : {}) });
          }
          try {
            ws.close(code, reason);
          } catch {
            ws.terminate();
          }
        }),
    );
    let timer: NodeJS.Timeout | undefined;
    const grace = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, options.graceMs ?? 1000);
      timer.unref?.();
    });
    await Promise.race([Promise.all(closed), grace]);
    clearTimeout(timer);
    for (const ws of targets) if (ws.readyState !== WebSocket.CLOSED) ws.terminate();
    return targets.length;
  }

  get address(): ListenInfo | null {
    return this.listening;
  }

  /** Number of currently open WebSocket clients. */
  get clientCount(): number {
    return [...this.wss.clients].filter((c) => c.readyState === WebSocket.OPEN).length;
  }

  /** True if `/api/v1/*` and `/ws` require the API token. */
  get authEnabled(): boolean {
    return this.authToken !== "";
  }

  /**
   * Identity behind a token: the master token → `master`, a paired device token → its role, otherwise `null`.
   * With authentication disabled (`allow_insecure_no_auth`) every caller is master-equivalent.
   */
  authenticate(token: string | undefined | null): AuthContext | null {
    if (!this.authEnabled) return MASTER_AUTH;
    if (tokensEqual(token, this.authToken)) return MASTER_AUTH;
    return this.pairing.authenticate(token);
  }

  /**
   * Revokes a paired device: removes its token hash (persisted before anything else happens) and closes every
   * WebSocket it holds with `BYE { reason: "token_revoked" }` (v2) / close code 1008 (v1). Returns `null` for
   * unknown ids, else the number of closed sockets.
   */
  async revokeDevice(deviceId: string): Promise<number | null> {
    if (!(await this.pairing.revoke(deviceId))) return null;
    const disconnected = await this.closeWithBye("token_revoked", {
      message: "device pairing revoked",
      filter: (c) => c.deviceId === deviceId,
      graceMs: 500,
    });
    this.broadcastEvent(PAIRING_REVOKED_EVENT, { device_id: deviceId }, (c) => c.role === "master");
    return disconnected;
  }

  /**
   * Pushes a UI command (e.g. `toggle_vpn_overlay` for the blue remote key) to every connected UI.
   * Returns the number of clients the command was sent to.
   */
  broadcastUiCommand(command: UiCommand): number {
    if (!(UI_COMMANDS as readonly string[]).includes(command))
      throw new TypeError(`Unknown UI command "${String(command)}"`);
    const v1 = this.broadcast({ type: "UI_COMMAND", payload: { command } }, (c) => c.protocol === 1);
    return v1 + this.broadcastEvent(UI_COMMAND_EVENT, { command });
  }

  /**
   * Sends `EVENT { name, payload, ts }` to every v2 client subscribed to `events` (and matching `filter`, e.g. only
   * master connections). Returns the client count.
   */
  broadcastEvent(name: string, payload: unknown, filter?: (client: WsClientInfo) => boolean): number {
    const event: ServerMessage = { type: "EVENT", name, payload, ts: new Date().toISOString() };
    return this.broadcast(
      event,
      (c) =>
        c.protocol === 2 &&
        c.topics.has("events") &&
        (!filter || filter({ protocol: c.protocol, topics: c.topics, role: c.auth.role, deviceId: c.auth.deviceId })),
    );
  }

  /**
   * Tells every v2 client that may read the catalog (topic `events` or `state`) to re-fetch it. Returns the client
   * count.
   */
  private broadcastCatalogInvalidated(payload: CatalogInvalidatedPayload): number {
    return this.broadcast(
      { type: "EVENT", name: CATALOG_INVALIDATED_EVENT, payload, ts: new Date().toISOString() },
      (c) =>
        c.protocol === 2 &&
        (c.topics.has("events") || c.topics.has("state")) &&
        roleAllows(c.auth.role, "catalog.read"),
    );
  }

  /**
   * One heartbeat tick: terminates clients that did not answer the previous ping with a pong, pings the rest.
   * Runs every `wsHeartbeatMs` while listening. Returns the number of terminated clients.
   */
  checkHeartbeat(): number {
    let terminated = 0;
    for (const client of this.wss.clients) {
      if (this.wsAlive.get(client) === false) {
        client.terminate();
        terminated++;
        continue;
      }
      this.wsAlive.set(client, false);
      try {
        client.ping();
      } catch {
        /* socket already closing */
      }
    }
    return terminated;
  }

  private startHeartbeat(): void {
    if (this.heartbeat || this.heartbeatMs <= 0) return;
    this.heartbeat = setInterval(() => this.checkHeartbeat(), this.heartbeatMs);
    this.heartbeat.unref();
  }

  /** Starts listening (defaults to `config.server`; port 0 picks a free port). */
  async start(options: { host?: string; port?: number } = {}): Promise<ListenInfo> {
    if (this.closed) throw new Error("DaemonApiServer is closed");
    if (this.listening) return this.listening;
    const host = options.host ?? this.server.host;
    const port = options.port ?? this.server.port;
    await this.app.listen({ host, port });
    this.startHeartbeat();
    const addr = this.app.server.address() as AddressInfo;
    const shownHost = addr.address === "0.0.0.0" || addr.address === "::" ? "127.0.0.1" : addr.address;
    this.listening = {
      host: addr.address,
      port: addr.port,
      url: `http://${shownHost}:${addr.port}`,
    };
    return this.listening;
  }

  /** Says `BYE { reason: "shutdown" }` to v2 clients, closes every WebSocket and the HTTP server. Idempotent. */
  async stop(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe();
    this.catalog.off("invalidated", this.onCatalogInvalidated);
    this.deps.jellyfin?.off("profiles_updated", this.onProfilesUpdated);
    this.offTrailers?.();
    this.offDownloads();
    for (const pending of [...this.pendingAcks.values()]) pending.resolve(false);
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    await this.closeWithBye("shutdown", { graceMs: 250 });
    for (const client of this.wss.clients) client.terminate();
    this.wss.close();
    this.listening = null;
    await this.app.close();
  }

  close(): Promise<void> {
    return this.stop();
  }

  // ---- shared actions (REST + WebSocket) -----------------------------------

  private launchApp({ app, params }: z.output<typeof launchBodySchema>, role: DeviceRole): Promise<AppLaunchResult> {
    // Extra command-line arguments reach a process on the appliance: paired devices may not choose them.
    if (params?.extra_args !== undefined && role !== "master") {
      throw new ApiError(403, "forbidden", `Role "${role}" may not pass extra_args`);
    }
    // Without params the call stays exactly `launch(app)`.
    return params ? this.deps.apps.launch(app, params as AppLaunchParams) : this.deps.apps.launch(app);
  }

  private requireAppInstaller(): AppInstaller {
    if (!this.deps.appInstaller) throw new ApiError(503, "installer_unavailable", "Apps are not installed from here");
    return this.deps.appInstaller;
  }

  /**
   * Quitting is left to the TV: afterwards nothing answers the phone or Home Assistant any more. Refused while an
   * updater is at work, which expects the daemon to hand over.
   */
  private quitAction(req: FastifyRequest): void {
    this.requireLauncher(req, "QouchPotato can only be quit from the launcher on the TV");
    if (!this.deps.quit) throw new ApiError(503, "quit_unavailable", "QouchPotato cannot be quit from here");
    const update = this.deps.updates?.status().state;
    if (update && UPDATE_RUNNING_STATES.includes(update)) {
      throw new ApiError(409, "update_in_progress", "Während eines Updates kann QouchPotato nicht beendet werden");
    }
    this.deps.quit();
  }

  /**
   * Installing software is left to the TV: the master token (routes unlisted in the policy), no declared `remote` /
   * `ha` source and a request from this PC itself – the UAC prompt appears here and nobody else could answer it.
   */
  private requireLauncher(
    req: FastifyRequest,
    message = "Apps can only be installed from the launcher on the TV",
  ): void {
    const source = updateSourceFor(req.auth?.role ?? "device", firstHeader(req.headers[UPDATE_SOURCE_HEADER]));
    const plain = (address: string | undefined): string => (address ?? "").replace(/^::ffff:/, "");
    const ip = plain(this.proxies.clientIp(req.raw));
    const local = ip === "::1" || ip.startsWith("127.") || (ip !== "" && ip === plain(req.socket.localAddress));
    if (source !== "launcher" || !local) {
      throw new ApiError(403, "forbidden", message);
    }
  }

  private requireMpv(): Pick<MpvProvider, "status" | "install"> {
    if (!this.deps.mpv) throw new ApiError(503, "mpv_unavailable", "mpv is not managed here");
    return this.deps.mpv;
  }

  private keyAction(key: RemoteKey, target?: KeyTarget): void {
    if (target !== "cec") {
      this.sendKey(key);
      return;
    }
    // The schema only allows `target: "cec"` for volume keys.
    if (this.deps.cec.sendVolumeKey?.(key as VolumeKey) !== true) {
      throw new ApiError(503, "cec_unavailable", "HDMI-CEC is not running");
    }
  }

  /**
   * Player first; if none took the action, the media key every Windows player understands. There is only one
   * play/pause key (a toggle), so it is not pressed if the player is known to be in the requested state already.
   */
  private async transportAction({ action, position_s }: MediaTransportAction): Promise<Record<string, unknown>> {
    if (await this.deps.media?.transport(action, position_s)) return { action, via: "media" };
    const playback = this.deps.state.getState().media.state;
    switch (action) {
      case "seek":
        throw new ApiError(501, "seek_unsupported", "The active player does not support seeking");
      case "play":
      case "pause":
        if (playback === (action === "play" ? "playing" : "paused")) return { action, via: "none" };
        this.sendKey("PLAY_PAUSE");
        break;
      case "toggle":
        this.sendKey("PLAY_PAUSE");
        break;
      case "stop":
        this.sendKey("STOP");
        break;
      case "next":
        this.sendKey("NEXT");
        break;
      case "previous":
        this.sendKey("PREV");
        break;
    }
    return { action, via: "key" };
  }

  private manualInhibitorAction(active: boolean, reason?: string): { manual_inhibitor: boolean } {
    const activity = this.deps.activity;
    if (!activity?.setInhibitor) {
      throw new ApiError(503, "activity_unavailable", "Activity tracking is not available");
    }
    activity.setInhibitor("manual", active, reason);
    this.deps.state.setActivity({ manual_inhibitor: active });
    return { manual_inhibitor: active };
  }

  private async ambientAction(action: "start" | "stop"): Promise<AmbientState | null> {
    const { ambient } = this.deps;
    if (!ambient) throw new ApiError(503, "ambient_unavailable", "The screensaver is not available");
    await (action === "start" ? ambient.begin() : ambient.finish());
    return this.deps.state.getState().ambient ?? null;
  }

  /** Same budget as `POST /api/v1/system/power`, counted per client IP in fixed windows. */
  private consumeWsPowerBudget(ip: string): void {
    const limits = this.rateLimits;
    if (!limits) return;
    const now = Date.now();
    let budget = this.wsPowerBudget.get(ip);
    if (!budget || budget.resetAt <= now) {
      if (this.wsPowerBudget.size >= WS_POWER_BUDGET_MAX_CLIENTS) {
        for (const [key, b] of this.wsPowerBudget) if (b.resetAt <= now) this.wsPowerBudget.delete(key);
      }
      budget = { count: 0, resetAt: now + limits.timeWindowMs };
      this.wsPowerBudget.set(ip, budget);
    }
    if (budget.count >= limits.power) {
      throw new ApiError(429, "rate_limited", "Too many power requests, retry later");
    }
    budget.count++;
  }

  private sendKey(key: RemoteKey): void {
    const input = this.deps.input;
    if (input.routeKey) input.routeKey(key);
    else if (input.sendKey) input.sendKey(key);
    else throw new ApiError(500, "internal_error", "no input handler configured");
  }

  private sendText(text: string, submit = false): void {
    this.deps.input.sendText(text, submit);
  }

  private async vpnAction(action: "connect" | "disconnect", country?: string): Promise<VpnState> {
    if (action === "connect") return this.deps.vpn.connect(country as string);
    return this.deps.vpn.disconnect();
  }

  private async ambilightAction(patch: AmbilightPatch): Promise<void> {
    if (this.deps.ambilight.enabled === false) {
      throw new ApiError(503, "hyperion_disabled", "Hyperion integration is disabled");
    }
    await this.deps.ambilight.applyState(patch);
  }

  private requireBluetooth(): ApiBluetooth {
    const bt = this.deps.bluetooth;
    if (!bt || bt.enabled === false) {
      throw new ApiError(503, "bluetooth_disabled", "Bluetooth service is not available");
    }
    return bt;
  }

  private requireSettings(): ApiSettings {
    if (!this.deps.settings) throw new ApiError(503, "settings_unavailable", "Settings are not available");
    return this.deps.settings;
  }

  private async powerAction(action: SystemPowerAction): Promise<Record<string, unknown>> {
    switch (action) {
      case "suspend":
      case "reboot":
      case "poweroff":
        await this.deps.power[action]();
        return {};
      case "tv_on":
        if (!this.deps.cec.powerOnTv()) throw new ApiError(503, "cec_unavailable", "HDMI-CEC is not running");
        return {
          ambilight_synced: await this.syncAmbilight(() => this.deps.ambilight.handleTvWake()),
        };
      case "tv_standby":
        if (!this.deps.cec.standbyTv()) throw new ApiError(503, "cec_unavailable", "HDMI-CEC is not running");
        return {
          ambilight_synced: await this.syncAmbilight(() => this.deps.ambilight.handleTvStandby()),
        };
    }
  }

  /** Hyperion auto-sync is best effort: a failing Hyperion must not fail the TV power command. */
  private async syncAmbilight(fn: () => Promise<boolean>): Promise<boolean> {
    try {
      return await fn();
    } catch {
      return false;
    }
  }

  // ---- HTTP ----------------------------------------------------------------

  /** nosniff / DENY / no-referrer on every response, the UI CSP on HTML documents. */
  private registerSecurityHeaders(): void {
    this.app.addHook("onRequest", async (_req, reply) => {
      reply.headers(SECURITY_HEADERS);
    });
    this.app.addHook("onSend", async (req, reply, payload) => {
      const type = reply.getHeader("content-type");
      if (typeof type === "string" && type.toLowerCase().startsWith("text/html")) {
        const page = requestPath(req.url);
        const twitch = page === TWITCH_PLAYER_PAGE;
        reply.header(
          "Content-Security-Policy",
          twitch
            ? TWITCH_CONTENT_SECURITY_POLICY
            : page === HTML_OVERLAY_ROUTE
              ? HTML_OVERLAY_CSP
              : UI_CONTENT_SECURITY_POLICY,
        );
        // Twitch checks where it is embedded.
        if (twitch) reply.header("Referrer-Policy", "strict-origin");
      }
      return payload;
    });
  }

  /** DNS-rebinding guard: requests whose `Host` is not on the allow-list are rejected with 400 `invalid_host`. */
  private registerHostCheck(): void {
    this.app.addHook("onRequest", async (req, reply) => {
      if (this.hosts.isAllowed(firstHeader(req.headers.host))) return;
      return reply.code(400).send({
        ok: false,
        error: "invalid_host",
        message: "Host header is not allowed (add it to server.allowed_hosts)",
      });
    });
  }

  /**
   * CORS: same-origin by default (no CORS headers at all). Only origins listed in `server.cors_origins` (or any
   * origin for an explicit `*`) get `Access-Control-*` headers, on preflights and on the actual responses.
   */
  private registerCors(): void {
    this.app.addHook("onRequest", async (req, reply) => {
      const origin = firstHeader(req.headers.origin);
      // Responses differ per Origin unless every origin gets the same `*`: caches must key on it.
      if (this.corsOrigins !== null) reply.header("Vary", "Origin");
      if (origin !== undefined && isOriginAllowed(origin, this.corsOrigins)) {
        reply.header("Access-Control-Allow-Origin", this.corsOrigins === null ? "*" : origin);
        reply.header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
        reply.header("Access-Control-Allow-Headers", "Content-Type, Authorization, X-API-Token");
        reply.header("Access-Control-Max-Age", "600");
      }
      // Preflights never carry credentials, so they are answered before the auth hook.
      if (req.method === "OPTIONS") return reply.code(204).send();
    });
  }

  /** True if a request targets the protected REST API (matched route or any decoded `/api/...` path). */
  private isProtectedApiRequest(routeUrl: string | undefined, url: string): boolean {
    if (routeUrl?.startsWith("/api/")) return true;
    const pathname = requestPath(url);
    // Unparsable URLs are never routed to an API handler, but fail closed anyway.
    return pathname === undefined || pathname === "/api" || pathname.startsWith("/api/");
  }

  /**
   * Token auth + role policy for `/api/v1/*` (auth off only with `allow_insecure_no_auth`, which makes every
   * caller master-equivalent). `/health`, the static UIs, `POST /api/v1/pairing/complete` (the code is the
   * credential), the page of the player overlay (no data in it) and the signed `/img/v1/*` routes are public.
   * Authenticated requests carry `req.auth`; a role without the route's permission gets 403 `forbidden` (unlisted
   * routes are master-only).
   */
  private registerAuth(): void {
    this.app.decorateRequest("auth", null);
    this.app.addHook("onRequest", async (req, reply) => {
      const routeUrl = req.routeOptions.url;
      if (!this.isProtectedApiRequest(routeUrl, req.url)) return;
      if (req.method === "POST" && routeUrl === PAIRING_COMPLETE_PATH) return;
      // A static page like the UIs: a browser cannot send a token when it opens one. Its state and actions need it.
      if ((req.method === "GET" || req.method === "HEAD") && routeUrl === HTML_OVERLAY_ROUTE) return;
      // Handled by the route's own rate-limited onRequest hook (before any body is read).
      if (req.method === "POST" && Object.values<string>(YOUTUBE_BRIDGE_ROUTES).includes(routeUrl ?? "")) return;
      const auth = this.authenticate(extractRequestToken(req.headers));
      if (!auth) {
        return reply
          .code(401)
          .header("WWW-Authenticate", 'Bearer realm="QouchPotato"')
          .send({ ok: false, error: "unauthorized", message: "Missing or invalid API token" });
      }
      req.auth = auth;
      // Unmatched URLs fall through to the 404 handler.
      if (routeUrl === undefined) return;
      if (!roleAllows(auth.role, routePermission(req.method, routeUrl))) {
        return reply
          .code(403)
          .send({ ok: false, error: "forbidden", message: `Role "${auth.role}" may not use this endpoint` });
      }
      // Polling reads (/health, state, diagnostics, …) must not reset the idle timer; control requests do.
      // The launcher talks about trailers on its own as well, that is no sign of a viewer.
      const automatic = AUTOMATIC_ROUTES.has(routeUrl);
      if (!automatic && req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") {
        this.deps.activity?.recordActivity("api");
      }
    });
  }

  /** The request comes from this PC itself, not through a proxy on it. */
  private isLoopback(req: FastifyRequest): boolean {
    const loopback = (address: string | undefined): boolean => {
      const ip = (address ?? "").replace(/^::ffff:/, "");
      return ip === "::1" || ip.startsWith("127.");
    };
    return loopback(req.socket.remoteAddress) && loopback(this.proxies.clientIp(req.raw));
  }

  /** Throws 403 `forbidden` unless the WebSocket's role has `permission`. */
  private requirePermission(client: WsClientState, permission: ApiPermission): void {
    if (!roleAllows(client.auth.role, permission)) {
      throw new ApiError(403, "forbidden", `Role "${client.auth.role}" may not do this`);
    }
  }

  /** Mounts the UI bundles. Real files via @fastify/static, SPA routes via the not-found handler. */
  private registerStaticUi(ui: ResolvedUi): void {
    let first = true;
    const mount = (root: string, prefix: string): void => {
      void this.app.register(fastifyStatic, {
        root,
        prefix,
        wildcard: false,
        index: ["index.html"],
        decorateReply: first,
      });
      first = false;
    };
    if (ui.remote) {
      mount(ui.remote, `${REMOTE_UI_PATH}/`);
      this.app.get(REMOTE_UI_PATH, async (req, reply) => {
        const q = req.url.indexOf("?");
        return reply.redirect(`${REMOTE_UI_PATH}/${q >= 0 ? req.url.slice(q) : ""}`, 301);
      });
    }
    if (ui.launcher) mount(ui.launcher, "/");
  }

  /** SPA fallback root for a request, or `undefined` (API, WebSocket, asset-like paths, unmounted UIs). */
  private spaRootFor(method: string, url: string, ui: ResolvedUi): string | undefined {
    if (method !== "GET" && method !== "HEAD") return undefined;
    const pathname = requestPath(url);
    if (pathname === undefined) return undefined;
    const under = (p: string): boolean => pathname === p || pathname.startsWith(`${p}/`);
    if (under("/api") || under(API_WS_PATH)) return undefined;
    if (path.posix.extname(pathname) !== "") return undefined; // missing asset -> real 404
    return under(REMOTE_UI_PATH) ? ui.remote : ui.launcher;
  }

  private registerErrorHandling(ui: ResolvedUi): void {
    const send = (reply: FastifyReply, m: MappedError): FastifyReply =>
      reply.code(m.status).send({
        ok: false,
        error: m.code,
        message: m.message,
        ...(m.details !== undefined ? { details: m.details } : {}),
      });

    this.app.setErrorHandler((err, _req, reply) => {
      // Fastify errors and the plain `{ statusCode, error, message }` objects thrown by @fastify/rate-limit.
      const { statusCode: status, message } = err as { statusCode?: unknown; message?: unknown };
      if (typeof status === "number" && status >= 400 && status < 500) {
        return send(reply, {
          status,
          code: status === 400 ? "bad_request" : status === 429 ? "rate_limited" : "request_error",
          message: typeof message === "string" ? message : String(err),
        });
      }
      return send(reply, mapError(err));
    });
    this.app.setNotFoundHandler((req, reply) => {
      const root = this.spaRootFor(req.method, req.url, ui);
      if (root) return reply.type("text/html; charset=utf-8").sendFile("index.html", root);
      return send(reply, {
        status: 404,
        code: "not_found",
        message: `Route ${req.method} ${req.url} not found`,
      });
    });
  }

  private registerRoutes(app: FastifyInstance): void {
    // One limiter (= one in-memory store) per group, so e.g. /input/key and /input/text share their budget
    // (`config.rateLimit` would create a separate store per route). As a route-level onRequest hook it runs
    // after the Host/CORS/auth hooks: rejected requests never consume budget.
    const limits = this.rateLimits;
    const limiter = (max: number) => app.rateLimit({ max, timeWindow: limits?.timeWindowMs ?? 60_000 });
    const limiters = limits
      ? {
          power: limiter(limits.power),
          input: limiter(limits.input),
          bluetooth: limiter(limits.bluetooth),
          settings: limiter(limits.settings),
          pairing: limiter(limits.pairing),
          images: limiter(limits.images),
          videos: limiter(limits.videos),
          updatesCheck: limiter(limits.updatesCheck),
        }
      : null;
    const limited = (
      group: "power" | "input" | "bluetooth" | "settings" | "pairing" | "images" | "videos",
    ): RouteShorthandOptions => (limiters ? { onRequest: limiters[group] } : {});
    // Liveness probe (watchdogs, deploy scripts) and identity check of the Home Assistant config flow: always
    // public. Same facts as the mDNS TXT record (instance id, version, protocol), nothing about the appliance state.
    app.get(HEALTH_PATH, async () => ({
      ok: true,
      status: "ok",
      version: this.identity.version,
      instance_id: this.identity.instanceId,
      protocol_version: PROTOCOL_VERSION,
      uptime_sec: Math.floor((Date.now() - this.startedAt) / 1000),
    }));

    app.get("/api/v1/state", async () => this.deps.state.getState());

    // `open` keeps the native splash up until the launcher is there to be seen (master token only, like unlisted
    // routes).
    app.get("/api/v1/apps/launcher", async () => ({
      connected: this.launcherConnected(),
      ui_ready: this.launcherUiReady(),
      window: this.deps.launcherWindow?.() ?? "front",
    }));

    // Authenticated like every /api/v1/* route: install mode, platform and features are not for unpaired devices.
    app.get("/api/v1/capabilities", async (req) => this.resolveCapabilities(req.socket.localAddress));

    app.post("/api/v1/apps/launch", async (req) => {
      const body = parse(launchBodySchema, req.body);
      return { ok: true, result: await this.launchApp(body, req.auth?.role ?? "device") };
    });

    app.get("/api/v1/player/tracks", async () => ({
      ok: true,
      ...(this.deps.player?.getTracks() ?? { active: false, tracks: [] }),
    }));

    app.post("/api/v1/player/tracks", limited("input"), async (req) => {
      const selection = parse(playerTrackBodySchema, req.body);
      if (!this.deps.player) throw new ApiError(409, "not_active", "Nothing is playing");
      await this.deps.player.selectTrack(selection);
      return { ok: true };
    });

    app.get(HTML_OVERLAY_ROUTE, async (_req, reply) => reply.type("text/html; charset=utf-8").send(HTML_OVERLAY_PAGE));

    app.get("/api/v1/player/overlay/state", async () => ({
      ok: true,
      ...(this.deps.player?.getOverlayState?.() ?? { active: false }),
    }));

    app.post("/api/v1/player/overlay/action", limited("input"), async (req) => {
      const action = parse(playerOverlayActionBodySchema, req.body);
      if (!(await this.deps.player?.dispatchOverlayAction?.(action)))
        throw new ApiError(409, "not_active", "Nothing is playing");
      return { ok: true };
    });

    app.get("/api/v1/player/mpv", async () => ({ ok: true, ...this.requireMpv().status() }));

    // Answers at once: the download takes minutes, `GET` tells how far it is.
    app.post("/api/v1/player/mpv/install", limited("input"), async () => {
      const mpv = this.requireMpv();
      if (!mpv.status().available && !mpv.status().installable) {
        throw new ApiError(409, "not_installable", "mpv kann hier nicht automatisch geladen werden");
      }
      void mpv.install();
      return { ok: true, ...mpv.status() };
    });

    app.get("/api/v1/setup/apps", async () => ({ ok: true, apps: await this.requireAppInstaller().status() }));

    // Answers at once as well; the only input is one of the whitelisted IDs.
    app.post("/api/v1/setup/apps/:id/install", limited("input"), async (req) => {
      this.requireLauncher(req);
      const { id } = parse(installAppParamsSchema, req.params);
      requireEmptyBody(req.body);
      try {
        return { ok: true, app: await this.requireAppInstaller().install(id) };
      } catch (e) {
        if (e instanceof AppInstallError) throw new ApiError(409, e.code, e.message);
        throw e;
      }
    });

    app.post("/api/v1/input/key", limited("input"), async (req) => {
      const { key, target } = parse(keyBodySchema, req.body);
      this.keyAction(key, target);
      return { ok: true };
    });

    app.post("/api/v1/media/transport", limited("input"), async (req) => ({
      ok: true,
      ...(await this.transportAction(parse(mediaTransportActionSchema, req.body))),
    }));

    app.post("/api/v1/activity/manual-inhibitor", limited("input"), async (req) => {
      const { active, reason } = parse(manualInhibitorBodySchema, req.body);
      return { ok: true, ...this.manualInhibitorAction(active, reason) };
    });

    app.post("/api/v1/input/text", limited("input"), async (req) => {
      const { text, submit } = parse(textBodySchema, req.body);
      this.sendText(text, submit ?? false);
      return { ok: true };
    });

    app.post("/api/v1/vpn/connect", async (req) => {
      const { country } = parse(vpnConnectBodySchema, req.body);
      return { ok: true, vpn: await this.vpnAction("connect", country) };
    });

    app.post("/api/v1/vpn/disconnect", async () => ({
      ok: true,
      vpn: await this.vpnAction("disconnect"),
    }));

    app.post("/api/v1/ambilight/state", async (req) => {
      await this.ambilightAction(parse(ambilightBodySchema, req.body) as AmbilightPatch);
      return { ok: true, ambilight: this.deps.state.getState().ambilight };
    });

    app.post("/api/v1/system/power", limited("power"), async (req) => {
      const { action } = parse(powerBodySchema, req.body);
      return { ok: true, action, ...(await this.powerAction(action)) };
    });

    app.post("/api/v1/system/app", limited("power"), async (req) => {
      const { action } = parse(systemAppBodySchema, req.body);
      if (action === "desktop") await this.deps.apps.launch("desktop");
      else this.quitAction(req);
      return { ok: true, action };
    });

    app.post("/api/v1/ambient", async (req) => ({
      ok: true,
      ambient: await this.ambientAction(parse(ambientRequestSchema, req.body).action),
    }));

    app.post("/api/v1/ambient/color", async (req) => {
      await this.deps.ambient?.setColor(parse(ambientColorRequestSchema, req.body).color_rgb);
      return { ok: true };
    });

    app.get("/api/v1/settings", async () => ({ ok: true, settings: redactSettings(this.requireSettings().get()) }));

    // HTTP patches are flushed right away: the daemon may be stopped (or the box switched off) soon after.
    app.patch("/api/v1/settings", { ...limited("settings"), bodyLimit: SETTINGS_BODY_LIMIT }, async (req) => {
      // Accounts belong to their own routes: a patch of the redacted list would drop the PINs.
      if ((req.body as { jellyfin?: { accounts?: unknown } } | null)?.jellyfin?.accounts !== undefined) {
        throw new ApiError(400, "validation_error", "jellyfin.accounts is managed via /api/v1/jellyfin/profiles");
      }
      const settings = await this.requireSettings().patch(req.body, { flush: true });
      return { ok: true, settings: redactSettings(settings) };
    });

    // Both exist only for the extension: rate-limited first, then loopback + per-launch token before body parsing.
    const bridgeAuth = async (req: FastifyRequest, reply: FastifyReply) => {
      const token = firstHeader(req.headers[YOUTUBE_BRIDGE_TOKEN_HEADER]);
      if (this.isLoopback(req) && this.deps.youtubeBridge?.authorize(token) === true) return;
      return reply.code(401).send({ ok: false, error: "unauthorized", message: "Only for the YouTube extension" });
    };
    const bridgeOptions: RouteShorthandOptions = {
      onRequest: limiters ? [limiters.input, bridgeAuth] : [bridgeAuth],
      bodyLimit: 256,
    };
    app.post(YOUTUBE_BRIDGE_ROUTES.heartbeat, bridgeOptions, async (req) => {
      const { seq } = parse(youtubeHeartbeatSchema, req.body);
      return { ok: true, ...(await this.deps.youtubeBridge!.heartbeat(seq)) };
    });
    app.post(YOUTUBE_BRIDGE_ROUTES.exit, bridgeOptions, async () => {
      this.deps.activity?.recordActivity("api");
      await this.deps.youtubeBridge!.exit();
      return { ok: true };
    });

    app.get("/api/v1/apps/youtube/user-agent", async (): Promise<YoutubeUserAgentResponse> => {
      const configured = this.deps.youtubeUserAgent;
      if (configured === undefined) throw new ApiError(503, "settings_unavailable", "Settings are not available");
      return { ok: true, configured };
    });

    this.registerJellyfinRoutes(app, limited);
    this.registerSteamRoutes(app, limited);

    app.get("/api/v1/diagnostics", async () => {
      if (!this.deps.diagnostics) {
        throw new ApiError(503, "diagnostics_unavailable", "Diagnostics are not available");
      }
      return { ok: true, diagnostics: await this.deps.diagnostics() };
    });

    app.get("/api/v1/bluetooth/devices", limited("bluetooth"), async () => {
      const bt = this.requireBluetooth();
      return { ok: true, bluetooth: await bt.refresh() };
    });

    app.post("/api/v1/bluetooth/observe", limited("bluetooth"), async (req) => {
      const bt = this.requireBluetooth();
      const { active } = parse(bluetoothObserveBodySchema, req.body);
      bt.setBoostMode?.(active);
      return { ok: true };
    });

    app.post("/api/v1/bluetooth/scan", limited("bluetooth"), async (req) => {
      const bt = this.requireBluetooth();
      const { action, duration_ms } = parse(bluetoothScanBodySchema, req.body);
      const bluetooth = action === "start" ? await bt.startScan(duration_ms) : await bt.stopScan();
      return { ok: true, bluetooth };
    });

    app.post("/api/v1/bluetooth/pair", limited("bluetooth"), async (req) => {
      const bt = this.requireBluetooth();
      const { id } = parse(bluetoothDeviceBodySchema, req.body);
      return { ok: true, bluetooth: await bt.pair(id) };
    });

    app.post("/api/v1/bluetooth/connect", limited("bluetooth"), async (req) => {
      const bt = this.requireBluetooth();
      const { id } = parse(bluetoothDeviceBodySchema, req.body);
      return { ok: true, bluetooth: await bt.connect(id) };
    });

    app.post("/api/v1/bluetooth/disconnect", limited("bluetooth"), async (req) => {
      const bt = this.requireBluetooth();
      const { id } = parse(bluetoothDeviceBodySchema, req.body);
      return { ok: true, bluetooth: await bt.disconnect(id) };
    });

    app.post("/api/v1/bluetooth/remove", limited("bluetooth"), async (req) => {
      const bt = this.requireBluetooth();
      const { id } = parse(bluetoothDeviceBodySchema, req.body);
      return { ok: true, bluetooth: await bt.remove(id) };
    });

    this.registerPairingRoutes(app, limited);
    this.registerImageRoute(app, limited);
    // Artwork that does not load: forget the cached images and hand out new addresses.
    app.post("/api/v1/images/reload", limited("settings"), async (req): Promise<ImageReloadResponse> => {
      requireEmptyBody(req.body);
      const removed = await this.imageProxy.clearCache();
      this.catalog.reloadImages();
      return { ok: true, removed };
    });
    this.registerDownloadRoutes(app, limited);
    this.registerCacheRoutes(app, limited);
    this.registerTrailerRoutes(app, limited);
    this.registerPhotoRoutes(app, limited);
    this.registerMusicRoutes(app, limited);
    this.registerTwitchRoutes(app, limited);
    this.registerUpdateRoutes(app, limiters?.updatesCheck ?? null);
    this.registerCatalogRoutes(app);
  }

  // ---- cache menu ----------------------------------------------------------------

  private registerCacheRoutes(app: FastifyInstance, limited: (group: "settings") => RouteShorthandOptions): void {
    const cache = (): ApiCache => {
      if (!this.deps.cache) throw new ApiError(503, "cache_unavailable", "The cache is not available");
      return this.deps.cache;
    };

    app.get("/api/v1/cache", async (): Promise<CacheOverviewResponse> => {
      return { ok: true, categories: await cache().overview() };
    });

    app.get("/api/v1/cache/:category/items", async (req): Promise<CacheItemsResponse> => {
      const { category } = parse(cacheCategoryParamsSchema, req.params, "params");
      const query = parse(cacheItemsQuerySchema, req.query, "query");
      return { ok: true, ...(await cache().items(category, query)) };
    });

    app.post("/api/v1/cache/:category/items/:key", limited("settings"), async (req): Promise<CacheActionResponse> => {
      const { category, key } = parse(cacheItemParamsSchema, req.params, "params");
      const { action } = parse(cacheActionRequestSchema, req.body);
      return { ok: true, status: await cache().action(category, key, action) };
    });

    app.post("/api/v1/cache/:category/clear", limited("settings"), async (req): Promise<CacheClearResponse> => {
      requireEmptyBody(req.body);
      const { category } = parse(cacheCategoryParamsSchema, req.params, "params");
      return { ok: true, removed: await cache().clear(category) };
    });
  }

  // ---- media catalog (launcher shell v2) ---------------------------------------

  private registerCatalogRoutes(app: FastifyInstance): void {
    app.get("/api/v1/catalog/:section", async (req, reply) => {
      const { section } = parse(catalogSectionParamsSchema, req.params, "params");
      const { profile } = parse(catalogQuerySchema, req.query, "query");
      const { response, etag } = await this.catalog.getSection(section, profile);
      reply.header("ETag", etag).header("Cache-Control", CATALOG_CACHE_CONTROL);
      if (etagMatches(req.headers["if-none-match"], etag)) return reply.code(304).send();
      return response;
    });

    app.get("/api/v1/catalog/item/:id", async (req) => {
      const { id } = parse(catalogItemParamsSchema, req.params, "params");
      const { profile } = parse(catalogQuerySchema, req.query, "query");
      const detail = await this.catalog.getDetail(id, profile);
      if (!detail) throw new ApiError(404, "not_found", "Unknown catalog item");
      return detail;
    });

    app.post("/api/v1/catalog/play", async (req) => this.catalog.play(parse(catalogPlayRequestSchema, req.body)));
  }

  // ---- Jellyfin accounts --------------------------------------------------------

  private requireJellyfin(): ApiJellyfin {
    if (!this.deps.jellyfin) throw new ApiError(503, "jellyfin_unavailable", "Jellyfin is not available");
    return this.deps.jellyfin;
  }

  private registerJellyfinRoutes(
    app: FastifyInstance,
    limited: (group: "settings" | "input") => RouteShorthandOptions,
  ): void {
    const base = "/api/v1/jellyfin/profiles";
    app.get(base, async () => {
      const jellyfin = this.requireJellyfin();
      const { jellyfin_active, jellyfin_accounts } = jellyfin.profiles();
      return {
        ok: true,
        active: jellyfin_active,
        default_account_id: jellyfin.defaultAccountId(),
        accounts: jellyfin_accounts,
      };
    });

    app.post(`${base}/quickconnect`, limited("settings"), async (req) => {
      const options = parse(jellyfinQuickConnectBodySchema, req.body ?? {});
      return { ok: true, ...(await this.requireJellyfin().startQuickConnect(options)) };
    });

    app.get(`${base}/quickconnect/:sessionId`, async (req) => {
      const { sessionId } = parse(jellyfinSessionParamsSchema, req.params, "params");
      return { ok: true, ...this.requireJellyfin().quickConnectStatus(sessionId) };
    });

    app.post(`${base}/login`, limited("settings"), async (req) => {
      const body = parse(jellyfinLoginBodySchema, req.body);
      return { ok: true, account: await this.requireJellyfin().loginWithPassword(body) };
    });

    app.patch(`${base}/:id`, limited("settings"), async (req) => {
      const { id } = parse(jellyfinIdParamsSchema, req.params, "params");
      const patch = parse(jellyfinPatchBodySchema, req.body);
      return { ok: true, account: await this.requireJellyfin().updateAccount(id, patch) };
    });

    app.delete(`${base}/:id`, limited("settings"), async (req) => {
      const { id } = parse(jellyfinIdParamsSchema, req.params, "params");
      await this.requireJellyfin().deleteAccount(id);
      return { ok: true };
    });

    app.post(`${base}/active`, limited("input"), async (req) => {
      const { id, pin } = parse(jellyfinActiveBodySchema, req.body);
      return { ok: true, profiles: await this.requireJellyfin().setActiveProfile(id, pin) };
    });

    app.post("/api/v1/jellyfin/app-launch", limited("input"), async (req) => {
      const { account_id, pin } = parse(jellyfinAppLaunchBodySchema, req.body);
      const jellyfinApp = this.deps.jellyfinApp;
      if (!jellyfinApp) throw new ApiError(503, "jellyfin_unavailable", "Jellyfin is not available");
      return { ok: true, result: await jellyfinApp.launchApp(account_id, pin) };
    });
  }

  // ---- Steam accounts -----------------------------------------------------------

  /** Asking for it is the confirmation. Returns when the switch is under way (`state.steam_switch`). */
  private async switchSteamAccount(body: unknown, where?: string): Promise<void> {
    const { steam_id } = parse(steamSwitchBodySchema, body, where);
    if (!this.deps.steam) throw new ApiError(503, "steam_unavailable", "Steam is not available");
    await this.deps.steam.switchTo(steam_id);
  }

  private registerSteamRoutes(
    app: FastifyInstance,
    limited: (group: "settings" | "input") => RouteShorthandOptions,
  ): void {
    app.post("/api/v1/steam/switch-account", limited("input"), async (req) => {
      await this.switchSteamAccount(req.body);
      return { ok: true };
    });
    app.post("/api/v1/steam/switch-account/cancel", limited("input"), async () => {
      return { ok: true, cancelled: this.deps.steam?.cancel() ?? false };
    });
  }

  // ---- self-update (PR 15) ----------------------------------------------------

  private requireUpdates(): ApiUpdates {
    if (!this.deps.updates) throw new ApiError(503, "updates_unavailable", "Self-update is not available");
    return this.deps.updates;
  }

  /**
   * `GET status` / `POST check|install|cancel`. The POST routes take no parameters at all: anything but an empty
   * body (or `{}`) is a `400`, so neither a version, a URL nor an install source can ever be smuggled in. The
   * install source is derived from the caller's role ({@link updateSourceFor}).
   */
  private registerUpdateRoutes(app: FastifyInstance, checkLimiter: onRequestHookHandler | null): void {
    // Runs before the body is parsed: non-JSON bodies are rejected outright, an empty body with a JSON
    // Content-Type is treated as "no body" (Fastify would otherwise refuse it as invalid JSON).
    const bodyGuard: onRequestHookHandler = async (req) => {
      const length = firstHeader(req.headers["content-length"]);
      const chunked = req.headers["transfer-encoding"] !== undefined;
      if (!chunked && (length === undefined || length === "0")) {
        delete req.headers["content-type"];
        return;
      }
      const type = firstHeader(req.headers["content-type"])?.split(";", 1)[0]?.trim().toLowerCase();
      if (type !== "application/json") {
        throw new ApiError(400, "validation_error", "body: this request takes no parameters");
      }
    };
    // After parsing: only "no body" / `{}` passes. The rate limiter runs last, so rejected requests cost no budget.
    const emptyBody: preValidationHookHandler = async (req) => requireEmptyBody(req.body);
    const post = (limiter: onRequestHookHandler | null): RouteShorthandOptions => ({
      bodyLimit: UPDATES_BODY_LIMIT,
      onRequest: bodyGuard,
      preValidation: emptyBody,
      ...(limiter ? { preHandler: limiter as unknown as preHandlerHookHandler } : {}),
    });

    app.get("/api/v1/updates/status", async () => ({ ok: true, updates: this.requireUpdates().status() }));

    app.post("/api/v1/updates/check", post(checkLimiter), async (req) => {
      requireEmptyBody(req.body);
      return { ok: true, updates: await this.requireUpdates().check() };
    });

    app.post("/api/v1/updates/install", post(null), async (req, reply) => {
      requireEmptyBody(req.body);
      const updates = this.requireUpdates();
      const source = updateSourceFor(req.auth?.role ?? "master", firstHeader(req.headers[UPDATE_SOURCE_HEADER]));
      const { status } = await updates.install(source);
      return reply.code(status === "deferred" ? 202 : 200).send({ ok: true, status, updates: updates.status() });
    });

    app.post("/api/v1/updates/cancel", post(null), async (req) => {
      requireEmptyBody(req.body);
      const updates = this.requireUpdates();
      const { cancelled } = updates.cancel();
      return { ok: true, cancelled, updates: updates.status() };
    });
  }

  // ---- downloads ---------------------------------------------------------------

  private registerDownloadRoutes(app: FastifyInstance, limited: (group: "settings") => RouteShorthandOptions): void {
    app.get("/api/v1/downloads", async (): Promise<DownloadsResponse> => ({ ok: true, jobs: this.downloads.list() }));

    app.post("/api/v1/downloads/:id/retry", limited("settings"), async (req): Promise<DownloadRetryResponse> => {
      const { id } = req.params as { id: string };
      requireEmptyBody(req.body);
      const job = this.downloads.get(id);
      if (job) this.requireDownloadRetry(req, job.kind);
      const source = updateSourceFor(req.auth?.role ?? "device", firstHeader(req.headers[UPDATE_SOURCE_HEADER]));
      try {
        return { ok: true, job: await this.downloads.retry(id, { source }) };
      } catch (e) {
        if (e instanceof DownloadError) throw new ApiError(e.status, e.code, e.message);
        if (e instanceof AppInstallError) throw new ApiError(409, e.code, e.message);
        throw e;
      }
    });
  }

  /** Repeating a download must not allow more than starting it: each kind has the rights of its own route. */
  private requireDownloadRetry(req: FastifyRequest, kind: DownloadKind): void {
    // Installing apps: only at the TV, like `POST /api/v1/setup/apps/:id/install`.
    if (kind === "winget") {
      this.requireLauncher(req);
      return;
    }
    // Tools: like `POST /api/v1/player/mpv/install`, which only the master token may call.
    // Loading images ahead belongs to the cache menu, which needs the right to change settings.
    const permission =
      kind === "tool"
        ? null
        : kind === "app_update"
          ? "updates"
          : kind === "jellyfin_images"
            ? "settings.write"
            : "trailers";
    const role = req.auth?.role ?? "device";
    if (!roleAllows(role, permission)) {
      throw new ApiError(403, "forbidden", `Role "${role}" may not repeat this download`);
    }
  }

  // ---- pairing (master: start/list/revoke; public: complete) ----------------

  private registerPairingRoutes(app: FastifyInstance, limited: (group: "pairing") => RouteShorthandOptions): void {
    // One active code at a time: a new start invalidates the previous code.
    app.post("/api/v1/pairing/start", async () => {
      const urls = this.deps.remoteUrls?.();
      return {
        ok: true,
        ...this.pairing.start(),
        ...(urls ? { remote_url: urls[0] ?? null, remote_urls: urls } : {}),
      };
    });

    const firewall = this.deps.firewall ?? new NoLanFirewall();
    app.get("/api/v1/pairing/firewall", async () => ({ ok: true, ...(await firewall.status()) }));

    // Changes Windows, so like installing apps only from the TV and without any parameters.
    app.post("/api/v1/pairing/firewall", async (req) => {
      requireEmptyBody(req.body);
      this.requireLauncher(req, "The firewall can only be opened from the launcher on the TV");
      try {
        return { ok: true, ...(await firewall.allow()) };
      } catch (e) {
        if (e instanceof LanFirewallError) throw new ApiError(409, e.code, e.message);
        throw e;
      }
    });

    // Public (the 6-digit code is the credential) but rate limited per IP; the role can never be `master`.
    app.post(PAIRING_COMPLETE_PATH, { ...limited("pairing"), bodyLimit: PAIRING_BODY_LIMIT }, async (req, reply) => {
      const body = parse(pairingCompleteBodySchema, req.body);
      const paired = await this.pairing.complete(body);
      this.broadcastEvent(
        PAIRING_COMPLETED_EVENT,
        { device_id: paired.device_id, name: paired.name, role: paired.role, created_at: paired.created_at },
        (c) => c.role === "master",
      );
      return reply
        .code(201)
        .header("Cache-Control", "no-store")
        .send({ ok: true, ...paired });
    });

    app.get("/api/v1/pairing/devices", async () => ({ ok: true, devices: this.pairing.list() }));

    app.delete("/api/v1/pairing/devices/:id", async (req) => {
      const { id } = req.params as { id: string };
      const disconnected = await this.revokeDevice(id);
      if (disconnected === null) throw new ApiError(404, "not_found", "Unknown device");
      return { ok: true, revoked: true, device_id: id, disconnected };
    });
  }

  // ---- signed image proxy ----------------------------------------------------

  private requireTrailers(): ApiTrailers {
    if (!this.deps.trailers)
      throw new ApiError(503, "trailers_unavailable", "Trailer gibt es nur in der Windows-Version.");
    return this.deps.trailers;
  }

  /** `null`: the launcher is gone, whatever it played is over. */
  private reportPreview(report: PreviewReport | null): void {
    const current = this.deps.state.getState().preview;
    const next = report ?? { phase: "idle" as const, item_id: null, muted: true };
    if (!current && next.phase === "idle") return;
    const since = current?.phase === next.phase ? current.since : new Date().toISOString();
    this.deps.state.setPreview({ ...next, since });
    // Trailers put the screensaver off for a while, they do not prevent it.
    this.deps.activity?.setSoftInhibitor?.("preview_playing", next.phase === "playing");
    this.deps.activity?.setSoftInhibitor?.("cinema_mode", next.phase === "cinema");
  }

  private registerTrailerRoutes(
    app: FastifyInstance,
    limited: (group: "videos" | "settings") => RouteShorthandOptions,
  ): void {
    const { trailers } = this.deps;
    app.post("/api/v1/trailers/preview", async (req): Promise<TrailerPreviewResponse> => {
      const { item_id, codecs } = parse(trailerPreviewRequestSchema, req.body);
      if (!trailers) return { ok: true, status: "disabled" };
      const { status, file } = await trailers.preview(item_id, codecs);
      if (!file) return { ok: true, status };
      const { key, duration_s, width, height, has_audio } = file;
      // Expiry aligned to the hour: the URL stays the same for a while and the browser can use its cache.
      const now = this.mediaSigner.nowSec();
      const ttl = TRAILER_URL_TTL_S - (now % TRAILER_URL_BUCKET_S);
      const url = this.mediaSigner.buildSignedPath("video", "trailer", key, ttl);
      return { ok: true, status, trailer: { key, url, duration_s, width, height, has_audio } };
    });

    app.post("/api/v1/trailers/state", async (req) => {
      this.reportPreview(parse(previewReportSchema, req.body));
      return { ok: true };
    });

    app.get("/api/v1/trailers/item/:id", async (req): Promise<TrailerItemResponse> => {
      const { id } = parse(catalogItemParamsSchema, req.params, "params");
      if (!trailers) return { ok: true, status: "disabled", choice: "auto", source: null, video: null };
      return { ok: true, ...(await trailers.item(id)) };
    });

    app.post("/api/v1/trailers/override", limited("settings"), async (req): Promise<TrailerItemResponse> => {
      const { item_id, video } = parse(trailerOverrideRequestSchema, req.body);
      const service = this.requireTrailers();
      const id = typeof video === "string" ? parseYoutubeVideo(video) : video;
      if (id === null && video !== null) throw new ApiError(400, "invalid_video", "Das ist kein YouTube-Link.");
      if (id && !service.youtube) throw new ApiError(409, "youtube_disabled", "YouTube-Trailer sind abgeschaltet.");
      const item = await service.override(item_id, id);
      if (!item) throw new ApiError(404, "not_found", "Für diesen Eintrag gibt es keine Trailer.");
      return { ok: true, ...item };
    });

    app.get("/api/v1/trailers/queue", async (): Promise<TrailerQueueResponse> => {
      if (!trailers) {
        return { ok: true, enabled: false, counts: { running: 0, queued: 0, waiting: 0, failed: 0 }, items: [] };
      }
      return { ok: true, ...trailers.queue() };
    });

    app.post("/api/v1/trailers/sync", limited("settings"), async (req) => {
      const { action } = parse(trailerSyncRequestSchema, req.body);
      await this.requireTrailers().sync(action);
      return { ok: true };
    });

    app.post("/api/v1/trailers/error", async (req) => {
      const { key } = parse(trailerErrorRequestSchema, req.body);
      await trailers?.broken(key);
      return { ok: true };
    });

    app.route({
      method: ["GET", "HEAD"],
      url: TRAILER_ROUTE,
      ...limited("videos"),
      handler: async (req, reply) => {
        const { key } = req.params as { key: string };
        const query = req.query as Record<string, unknown>;
        const exp = typeof query["exp"] === "string" ? query["exp"] : undefined;
        const sig = typeof query["sig"] === "string" ? query["sig"] : undefined;
        if (!this.mediaSigner.verify("video", `trailer:${key}`, exp, sig)) {
          throw new ApiError(403, "invalid_signature", "Missing, invalid or expired media signature");
        }
        // The path comes from the cache, never from the request.
        const file = trailers?.file(key);
        if (!file) throw new ApiError(404, "not_found", "Unknown trailer");
        const maxAge = this.mediaSigner.remainingSec(exp as string);
        const etag = `"${file.sha256.slice(0, 32)}"`;
        return sendFile(req, reply, { ...file, contentType: "video/mp4", etag }, maxAge);
      },
    });
  }

  private requireMusic(): ApiMusic {
    if (!this.deps.music) throw new ApiError(503, "music_unavailable", "Music is not available");
    return this.deps.music;
  }

  private registerMusicRoutes(app: FastifyInstance, limited: (group: "settings") => RouteShorthandOptions): void {
    const answer = (music: MusicState): MusicStateResponse => ({ ok: true, music });

    app.get(
      "/api/v1/music/library",
      async (): Promise<MusicLibraryResponse> => ({ ok: true, ...this.requireMusic().library() }),
    );

    app.put(
      "/api/v1/music/favorites",
      limited("settings"),
      async (req): Promise<MusicLibraryResponse> => ({
        ok: true,
        ...(await this.requireMusic().setFavorites(parse(musicFavoritesRequestSchema, req.body).favorites)),
      }),
    );

    app.get("/api/v1/music/search", async (req): Promise<MusicSearchResponse> => {
      const { q } = parse(musicSearchQuerySchema, req.query, "query");
      return { ok: true, items: await this.requireMusic().search(q) };
    });

    app.get("/api/v1/music/playlists", async (req): Promise<MusicSearchResponse> => {
      const { q } = parse(musicPlaylistsQuerySchema, req.query, "query");
      return { ok: true, items: await this.requireMusic().playlists(q) };
    });

    app.post("/api/v1/music/setup", limited("settings"), async (req) => {
      requireEmptyBody(req.body);
      return answer(await this.requireMusic().setup());
    });

    app.post("/api/v1/music/transport", async (req) =>
      answer(await this.requireMusic().transport(parse(musicTransportRequestSchema, req.body))),
    );

    app.post("/api/v1/music/volume", async (req) =>
      answer(await this.requireMusic().setVolume(parse(musicVolumeRequestSchema, req.body))),
    );

    app.post("/api/v1/music/mode", async (req) =>
      answer(await this.requireMusic().setMode(parse(musicModeRequestSchema, req.body))),
    );

    app.post("/api/v1/music/play", async (req) =>
      answer(await this.requireMusic().play(parse(musicPlayRequestSchema, req.body))),
    );
  }

  private registerTwitchRoutes(app: FastifyInstance, limited: (group: "settings") => RouteShorthandOptions): void {
    const twitch = (): ApiTwitch => {
      if (!this.deps.twitch) throw new ApiError(503, "twitch_unavailable", "Twitch is not available");
      return this.deps.twitch;
    };
    const answer = (status: TwitchStatus): TwitchStatusResponse => {
      const player = this.deps.twitchPlayer?.playerMode;
      return { ok: true, twitch: player ? { ...status, player } : status };
    };

    app.get("/api/v1/twitch/auth", async () => answer(twitch().status()));
    app.delete("/api/v1/twitch/auth", limited("settings"), async () => answer(await twitch().disconnect()));
    app.post("/api/v1/twitch/auth/device", limited("settings"), async (req) =>
      answer(await twitch().beginLogin(parse(twitchLoginRequestSchema, req.body ?? {}))),
    );
    app.delete("/api/v1/twitch/auth/device", limited("settings"), async () => answer(twitch().cancelLogin()));
    app.post("/api/v1/twitch/chat", async (req) => {
      const { enabled } = parse(twitchChatRequestSchema, req.body);
      const status = twitch();
      await this.deps.twitchPlayer?.setChat(enabled);
      return answer(status.status());
    });
    app.post("/api/v1/twitch/player", async (req) => {
      const { mode } = parse(twitchPlayerRequestSchema, req.body);
      const status = twitch();
      await this.deps.twitchPlayer?.setPlayerMode(mode);
      return answer(status.status());
    });
    this.deps.twitchPlayer?.registerRoutes(this.app);
  }

  private registerPhotoRoutes(app: FastifyInstance, limited: (group: "settings") => RouteShorthandOptions): void {
    const photos = (): ApiPhotos => {
      if (!this.deps.photos) throw new ApiError(503, "photos_unavailable", "Photos are not available");
      return this.deps.photos;
    };
    const status = (immich: ImmichStatus): ImmichStatusResponse => ({ ok: true, immich });

    app.get("/api/v1/immich/status", async () => status(photos().status()));

    app.post("/api/v1/immich/connect", limited("settings"), async (req) =>
      status(await photos().connect(parse(immichConnectRequestSchema, req.body))),
    );

    app.delete("/api/v1/immich/connect", limited("settings"), async () => status(await photos().disconnect()));

    app.get(
      "/api/v1/immich/albums",
      async (): Promise<PhotoAlbumsResponse> => ({ ok: true, albums: await photos().albums() }),
    );

    app.post("/api/v1/immich/selection", limited("settings"), async (req) =>
      status(await photos().select(parse(photoSelectionRequestSchema, req.body))),
    );

    // Master only: the answer names a folder of this PC.
    app.get("/api/v1/backgrounds", async (): Promise<BackgroundsResponse> => {
      const list = await this.deps.backgrounds?.list();
      return { ok: true, directory: "", images: [], ...list };
    });

    app.get("/api/v1/photos/playlist", async (req): Promise<PhotoPlaylistResponse> => {
      const query = parse(photoPlaylistQuerySchema, req.query, "query");
      return { ok: true, ...photos().playlist(query) };
    });

    app.get("/api/v1/photos/gallery", async (req): Promise<PhotoGalleryResponse> => {
      const query = parse(photoGalleryQuerySchema, req.query, "query");
      return { ok: true, ...(await photos().gallery(query)) };
    });
  }

  private registerImageRoute(app: FastifyInstance, limited: (group: "images") => RouteShorthandOptions): void {
    app.get(IMAGE_PROXY_ROUTE, limited("images"), async (req, reply) => {
      const { provider, ref } = req.params as { provider: string; ref: string };
      const query = req.query as Record<string, unknown>;
      const exp = typeof query["exp"] === "string" ? query["exp"] : undefined;
      const sig = typeof query["sig"] === "string" ? query["sig"] : undefined;
      // The signature is checked before anything else: unsigned requests learn nothing about providers.
      if (
        !PROVIDER_NAME_PATTERN.test(provider) ||
        ref.length > MAX_IMAGE_REF_LENGTH ||
        !this.mediaSigner.verify("img", `${provider}:${ref}`, exp, sig)
      ) {
        throw new ApiError(403, "invalid_signature", "Missing, invalid or expired media signature");
      }
      // `preview=1` (cache menu): looking at an entry is not using it.
      const image = await this.imageProxy.get(provider, ref, { touch: query["preview"] !== "1" });
      const maxAge = Math.min(IMAGE_MAX_AGE_S, this.mediaSigner.remainingSec(exp as string));
      return reply
        .header("Content-Type", image.contentType)
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", `private, max-age=${maxAge}`)
        .header("Content-Security-Policy", IMAGE_CONTENT_SECURITY_POLICY)
        .send(image.body);
    });
  }

  // ---- WebSocket -----------------------------------------------------------

  private attachWebSocket(): void {
    const reject = (socket: Duplex, status: string, extra = ""): void => {
      socket.write(`HTTP/1.1 ${status}\r\n${extra}Connection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    this.app.server.on("upgrade", (req, socket, head) => {
      let url: URL | null = null;
      try {
        url = new URL(req.url ?? "/", "http://localhost");
      } catch {
        /* invalid URL -> rejected below */
      }
      if (url?.pathname !== API_WS_PATH || this.closed) {
        reject(socket, "404 Not Found");
        return;
      }
      // DNS-rebinding guard (same allow-list as HTTP).
      if (!this.hosts.isAllowed(req.headers.host)) {
        reject(socket, "400 Bad Request");
        return;
      }
      // Cross-site WebSocket hijacking guard: browsers always send Origin; only the daemon's own UIs (same host)
      // and the origins listed in `cors_origins` may connect. Non-browser clients send no Origin.
      const origin = firstHeader(req.headers.origin);
      if (
        origin !== undefined &&
        !isOriginAllowed(origin, this.corsOrigins) &&
        !isSameOrigin(origin, req.headers.host)
      ) {
        reject(socket, "403 Forbidden");
        return;
      }
      // Master token or a paired device token; the identity stays attached to the socket (role checks, revocation).
      const auth = this.authenticate(url.searchParams.get("token") ?? extractRequestToken(req.headers));
      if (!auth) {
        reject(socket, "401 Unauthorized", 'WWW-Authenticate: Bearer realm="QouchPotato"\r\n');
        return;
      }
      this.upgradeAuth.set(req, auth);
      // Connection limit per client IP. Counted from the accepted upgrade until the TCP socket closes, so
      // parallel handshakes and failed upgrades are accounted for as well.
      const ip = this.proxies.clientIp(req);
      const open = this.wsPerIp.get(ip) ?? 0;
      if (open >= this.maxWsPerIp) {
        reject(socket, "429 Too Many Requests", "Retry-After: 10\r\n");
        return;
      }
      this.wsPerIp.set(ip, open + 1);
      socket.once("close", () => {
        const left = (this.wsPerIp.get(ip) ?? 1) - 1;
        if (left > 0) this.wsPerIp.set(ip, left);
        else this.wsPerIp.delete(ip);
      });
      this.wss.handleUpgrade(req, socket, head, (ws) => this.wss.emit("connection", ws, req));
    });

    this.wss.on("connection", (ws, req: IncomingMessage | undefined) => {
      const auth = (req && this.upgradeAuth.get(req)) ?? null;
      // A device revoked while its upgrade was in flight must not slip through.
      if (!auth || (auth.deviceId !== null && !this.pairing.has(auth.deviceId))) {
        ws.close(BYE_CLOSE_CODES.token_revoked, "token_revoked");
        return;
      }
      this.wsAlive.set(ws, true);
      ws.on("pong", () => this.wsAlive.set(ws, true));
      ws.on("error", () => ws.terminate());
      ws.on("message", (data, isBinary) => void this.onMessage(ws, data.toString(), isBinary));
      // Every connection starts in protocol v1: legacy clients expect the full state right away. v2 clients
      // switch with HELLO and then receive SNAPSHOT/PATCH instead of STATE_UPDATED.
      const localAddress = req?.socket.localAddress;
      this.wsClients.set(ws, {
        auth,
        ip: req ? this.proxies.clientIp(req) : "unknown",
        ...(localAddress !== undefined ? { localAddress } : {}),
        protocol: 1,
        topics: new Set(),
        stateSeq: null,
      });
      ws.on("close", () => {
        const others = [...this.wss.clients].some((c) => c !== ws && this.wsClients.get(c)?.clientKind === "launcher");
        if (this.wsClients.get(ws)?.clientKind === "launcher" && !others) this.reportPreview(null);
      });
      this.sendTo(ws, { type: "STATE_UPDATED", payload: this.deps.state.getState() });
    });
  }

  private clientInfo(ws: WebSocket): WsClientInfo | undefined {
    const c = this.wsClients.get(ws);
    if (!c) return undefined;
    return {
      protocol: c.protocol,
      topics: new Set(c.topics),
      role: c.auth.role,
      deviceId: c.auth.deviceId,
      ...(c.clientName !== undefined ? { clientName: c.clientName } : {}),
      ...(c.clientKind !== undefined ? { clientKind: c.clientKind } : {}),
    };
  }

  /**
   * One state change: v1 clients get the full state (`STATE_UPDATED`), v2 clients subscribed to `state` an
   * RFC 6902 `PATCH` from the previous generation. Both payloads are serialised once for all clients.
   */
  private broadcastState(previous: StateSnapshot, state: StateSnapshot): void {
    const baseSeq = this.stateSeq;
    const seq = ++this.stateSeq;
    let v1: string | undefined;
    let patch: string | undefined;
    for (const ws of this.wss.clients) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const c = this.wsClients.get(ws);
      if (!c) continue;
      if (c.protocol === 1) {
        v1 ??= JSON.stringify({ type: "STATE_UPDATED", payload: state });
        this.sendRaw(ws, v1);
      } else if (c.stateSeq !== null) {
        if (c.stateSeq === baseSeq) {
          patch ??= JSON.stringify({
            type: "PATCH",
            seq,
            base_seq: baseSeq,
            ops: diffState(previous, state),
          } satisfies ServerMessage);
          this.sendRaw(ws, patch);
        } else {
          // Defensive: never send a PATCH on top of a generation the client does not have.
          this.sendTo(ws, { type: "SNAPSHOT", seq, state });
        }
        c.stateSeq = seq;
      }
    }
  }

  private async onMessage(ws: WebSocket, raw: string, isBinary: boolean): Promise<void> {
    try {
      if (isBinary) throw new ApiError(400, "invalid_message", "binary messages are not supported");
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch {
        throw new ApiError(400, "invalid_json", "Invalid JSON message");
      }
      const type = typeof json === "object" && json !== null ? (json as { type?: unknown }).type : undefined;
      if (typeof type !== "string") {
        throw new ApiError(400, "invalid_message", "Message must be an object with a string 'type'");
      }
      if ((CLIENT_CONTROL_MESSAGE_TYPES as readonly string[]).includes(type)) {
        await this.onControlMessage(ws, type, json);
        return;
      }
      if (!(COMMAND_MESSAGE_TYPES as readonly string[]).includes(type)) {
        throw new ApiError(400, "unknown_type", `Unknown message type "${type}"`);
      }
      const msg = parse(commandMessageSchema, json, "");
      const client = this.wsClients.get(ws);
      if (!client) return;
      // Permission first: a refused command must not reset the idle timer.
      this.requirePermission(client, COMMAND_PERMISSIONS[msg.type]);
      this.deps.activity?.recordActivity("api");
      switch (msg.type) {
        case "INPUT_KEY":
          this.keyAction(msg.payload.key, msg.payload.target);
          break;
        case "INPUT_TEXT":
          this.sendText(msg.payload.text, msg.payload.submit ?? false);
          break;
        case "LAUNCH_APP":
          await this.launchApp(msg.payload, client.auth.role);
          break;
        case "VPN_ACTION":
          await this.vpnAction(msg.payload.action, msg.payload.country);
          break;
        case "AMBILIGHT_ACTION":
          await this.ambilightAction(msg.payload as AmbilightPatch);
          break;
      }
    } catch (err) {
      // Same shape as the REST error body ({ error: <code>, message }), so UIs can show both alike.
      const mapped = mapError(err);
      this.sendTo(ws, { type: "ERROR", payload: { error: mapped.code, message: mapped.message } });
    }
  }

  // ---- WebSocket v2 control messages ----------------------------------------

  /** HELLO / SUBSCRIBE / REQUEST / PING. Invalid envelopes throw ApiError → `ERROR` reply, socket stays open. */
  private async onControlMessage(ws: WebSocket, type: string, json: unknown): Promise<void> {
    const client = this.wsClients.get(ws);
    if (!client) return;
    switch (type) {
      case "HELLO": {
        const hello = parse(helloMessageSchema, json, "");
        // Negotiate down to what both sides speak; versions below 1 cannot be served at all.
        const negotiated = Math.min(hello.protocol_version, PROTOCOL_VERSION);
        if (negotiated < 1) {
          // The client asked for the HELLO/BYE handshake, so it gets a BYE even though v2 was not negotiated.
          await this.closeSockets([ws], "protocol_mismatch", {
            message: `protocol_version ${hello.protocol_version} is not supported (1-${PROTOCOL_VERSION})`,
            graceMs: 250,
            alwaysBye: true,
          });
          return;
        }
        client.protocol = negotiated === 1 ? 1 : 2;
        if (hello.client_name !== undefined) client.clientName = hello.client_name;
        if (hello.client_version !== undefined) client.clientVersion = hello.client_version;
        if (hello.client_kind !== undefined) client.clientKind = hello.client_kind;
        if (client.protocol === 1) {
          client.topics.clear();
          client.stateSeq = null;
        }
        // Clients wait for HELLO_ACK before SUBSCRIBE, so a short (bounded) re-probe cannot reorder anything.
        const capabilities = await this.resolveCapabilities(client.localAddress);
        this.sendTo(ws, {
          type: "HELLO_ACK",
          protocol_version: negotiated,
          instance_id: this.identity.instanceId,
          server_version: this.identity.version,
          capabilities,
        });
        return;
      }
      case "SUBSCRIBE": {
        this.requireV2(client);
        const { topics } = parse(subscribeMessageSchema, json, "");
        client.topics = new Set((topics ?? DEFAULT_WS_TOPICS).filter(isKnownTopic));
        if (client.topics.has("state")) {
          // Every SUBSCRIBE with `state` (re)starts the stream with a fresh SNAPSHOT: clients use it to resync.
          client.stateSeq = this.stateSeq;
          this.sendTo(ws, { type: "SNAPSHOT", seq: this.stateSeq, state: this.deps.state.getState() });
        } else {
          client.stateSeq = null;
        }
        return;
      }
      case "REQUEST": {
        this.requireV2(client);
        const req = parse(requestMessageSchema, json, "");
        try {
          const result = await this.handleRequest(client, req);
          this.sendTo(ws, { type: "RESPONSE", id: req.id, ok: true, ...(result !== undefined ? { result } : {}) });
        } catch (err) {
          const mapped = mapError(err);
          this.sendTo(ws, {
            type: "RESPONSE",
            id: req.id,
            ok: false,
            error: { code: mapped.code, message: mapped.message },
          });
        }
        return;
      }
      case "UI_ACK": {
        // v1 and v2: legacy launchers receive `UI_COMMAND { request_id }` too. Acks for unknown / expired ids, from
        // sockets the command was not sent to, or for another command are ignored silently.
        const ack = parse(uiAckMessageSchema, json, "");
        const pending = this.pendingAcks.get(ack.request_id);
        if (pending?.targets.has(ws) && (ack.command === undefined || ack.command === pending.command)) {
          pending.resolve(true);
        }
        return;
      }
      case "UI_ACTIVITY": {
        this.requireV2(client);
        parse(uiActivityMessageSchema, json, "");
        this.deps.activity?.recordActivity("ui");
        return;
      }
      case "UI_READY": {
        this.requireV2(client);
        parse(uiReadyMessageSchema, json, "");
        client.uiReady = true;
        return;
      }
      case "PING": {
        const { ts } = parse(pingMessageSchema, json, "");
        this.sendTo(ws, { type: "PONG", ...(ts !== undefined ? { ts } : {}) });
        return;
      }
    }
  }

  private requireV2(client: WsClientState): void {
    if (client.protocol !== 2) {
      throw new ApiError(400, "hello_required", `Send HELLO with protocol_version ${PROTOCOL_VERSION} first`);
    }
  }

  /** v2 RPC: same validation and behaviour as the corresponding REST routes. */
  private async handleRequest(client: WsClientState, req: RequestMessage): Promise<unknown> {
    const p = req.params;
    // Unknown methods are master-only like unlisted routes (they end in `unknown_method` anyway).
    const permission = Object.hasOwn(REQUEST_METHOD_PERMISSIONS, req.method)
      ? (REQUEST_METHOD_PERMISSIONS[req.method] as ApiPermission)
      : null;
    if (!roleAllows(client.auth.role, permission)) {
      throw new ApiError(403, "forbidden", `Role "${client.auth.role}" may not do this`);
    }
    if (!AUTOMATIC_METHODS.has(req.method)) this.deps.activity?.recordActivity("api");
    switch (req.method) {
      case "state.get":
        parse(emptyParamsSchema, p, "params");
        return this.deps.state.getState();
      case "capabilities.get":
        parse(emptyParamsSchema, p, "params");
        return this.resolveCapabilities(client.localAddress);
      case "apps.launch":
        return this.launchApp(parse(launchBodySchema, p, "params"), client.auth.role);
      case "input.key": {
        const { key, target } = parse(keyBodySchema, p, "params");
        this.keyAction(key, target);
        return undefined;
      }
      case "input.text": {
        const { text, submit } = parse(textBodySchema, p, "params");
        this.sendText(text, submit ?? false);
        return undefined;
      }
      case "vpn.connect":
        return this.vpnAction("connect", parse(vpnConnectBodySchema, p, "params").country);
      case "vpn.disconnect":
        parse(emptyParamsSchema, p, "params");
        return this.vpnAction("disconnect");
      case "ambilight.set":
        await this.ambilightAction(parse(ambilightBodySchema, p, "params") as AmbilightPatch);
        return this.deps.state.getState().ambilight;
      case "media.transport":
        return this.transportAction(parse(mediaTransportActionSchema, p, "params"));
      case "activity.set_manual_inhibitor": {
        const { active, reason } = parse(manualInhibitorBodySchema, p, "params");
        return this.manualInhibitorAction(active, reason);
      }
      case "ambient.start":
      case "ambient.stop":
        requireEmptyBody(p, "params");
        return this.ambientAction(req.method === "ambient.start" ? "start" : "stop");
      case "music.transport":
        return this.requireMusic().transport(parse(musicTransportRequestSchema, p, "params"));
      case "music.volume":
        return this.requireMusic().setVolume(parse(musicVolumeRequestSchema, p, "params"));
      case "music.mode":
        return this.requireMusic().setMode(parse(musicModeRequestSchema, p, "params"));
      case "music.play":
        return this.requireMusic().play(parse(musicPlayRequestSchema, p, "params"));
      case "system.power": {
        const { action } = parse(powerBodySchema, p, "params");
        this.consumeWsPowerBudget(client.ip);
        return { action, ...(await this.powerAction(action)) };
      }
      case "updates.check": {
        requireEmptyBody(p, "params");
        const updates = this.requireUpdates();
        const now = Date.now();
        if (this.rateLimits && now - this.lastWsUpdateCheckAt < WS_UPDATE_CHECK_INTERVAL_MS) {
          throw new ApiError(429, "rate_limited", "Too many update checks, retry in a minute");
        }
        this.lastWsUpdateCheckAt = now;
        return updates.check();
      }
      case "updates.install": {
        requireEmptyBody(p, "params");
        const updates = this.requireUpdates();
        const { status } = await updates.install(updateSourceFor(client.auth.role, client.clientKind));
        return { status, updates: updates.status() };
      }
      case "updates.cancel": {
        requireEmptyBody(p, "params");
        const updates = this.requireUpdates();
        return { ...updates.cancel(), updates: updates.status() };
      }
      case "jellyfin.set_active_profile": {
        const { id, pin } = parse(jellyfinActiveBodySchema, p, "params");
        return this.requireJellyfin().setActiveProfile(id, pin);
      }
      case "steam.switch_account":
        return this.switchSteamAccount(p, "params");
      default:
        throw new ApiError(400, "unknown_method", `Unknown method "${req.method}"`);
    }
  }

  private sendTo(ws: WebSocket, message: ServerMessage | Record<string, unknown>): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    this.sendRaw(ws, JSON.stringify(message));
  }

  private sendRaw(ws: WebSocket, data: string): boolean {
    try {
      ws.send(data);
      return true;
    } catch {
      return false; /* client gone */
    }
  }

  /** Sends to every open client matching `filter` (default: all). */
  private broadcast(message: ServerMessage, filter?: (client: WsClientState) => boolean): number {
    const data = JSON.stringify(message);
    let sent = 0;
    for (const ws of this.wss.clients) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const c = this.wsClients.get(ws);
      if (filter && (!c || !filter(c))) continue;
      if (this.sendRaw(ws, data)) sent++;
    }
    return sent;
  }
}

export function createDaemonApiServer(config: DaemonApiConfig, deps: DaemonApiDeps): DaemonApiServer {
  return new DaemonApiServer(config, deps);
}
