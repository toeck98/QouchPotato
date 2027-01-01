import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { REMOTE_KEY_EVENT, resolveYoutubeUserAgent } from "@qouchpotato/protocol";
import {
  DaemonApiServer,
  UI_ACK_TIMEOUT_MS,
  WindowsSystemPowerController,
  type DaemonApiDeps,
  type ListenInfo,
  type StaticUiOptions,
  type SystemPowerAction,
  type SystemPowerController,
} from "./api/server.js";
import {
  applyConfigDefaults,
  loadConfig,
  type QouchPotatoConfig,
  type QouchPotatoConfigInput,
  uiSettingsDefaults,
} from "./config/index.js";
import {
  applySecretsToConfig,
  LEGACY_YAML_SECRET_FIELDS,
  LEGACY_YAML_SECRET_KEYS,
  readLegacyYamlSecret,
} from "./core/config-secrets.js";
import { CapabilityProbe, type CapabilityProbeOptions } from "./core/capability-probe.js";
import { collectDiagnostics, DAEMON_VERSION, type DiagnosticsReport, type ServiceSummary } from "./core/diagnostics.js";
import {
  ensureDataDirs,
  resolveConfigPath,
  resolveInstallContext,
  type InstallContext,
  type InstallMode,
} from "./core/install-context.js";
import { instanceIdPath, loadOrCreateInstanceId, readInstanceIdSync } from "./core/instance-id.js";
import {
  createLogger,
  hasRecentErrors,
  hasRedaction,
  LOG_FILE_ENV,
  parseBooleanEnv,
  type StructuredLogger,
} from "./core/logger.js";
import {
  createDefaultSecretStore,
  FileSecretStore,
  migrateLegacyApiToken,
  moveSecrets,
  resolveSecret,
  type DpapiAdapter,
  type SecretBackend,
  type SecretKey,
  type SecretStore,
} from "./core/secret-store.js";
import { SETTINGS_FILE_NAME, SettingsStore } from "./core/settings-store.js";
import type { LauncherScreen, WindowPresence } from "./core/splash-signal.js";
import { UpdateScreen, updateScreenDir } from "./core/update-screen.js";
import { lanRemoteUrls } from "./core/lan-url.js";
import { resolveWolMac } from "./core/wol-mac.js";
import {
  ACTION_LAUNCH_JELLYFIN,
  ACTION_LAUNCH_TWITCH,
  ACTION_LAUNCH_YOUTUBE,
  ACTION_SWITCH_TO_LAUNCHER,
  ACTION_TOGGLE_AMBILIGHT,
  ACTION_TOGGLE_VPN_OVERLAY,
  GlobalHotkeyListener,
  InputRouter,
  SimulatedInputInjector,
  Win32GlobalHotkeyAdapter,
  Win32InputInjector,
  createKoffiWin32HotkeyApi,
  type GlobalAction,
  type InputInjector,
  type RemoteKey,
  type Win32HotkeyApi,
} from "./platform/win32-input.js";
import {
  BROKER_PIPE_PATH,
  NamedPipeBrokerClient,
  SimulatedBrokerClient,
  type BrokerClient,
} from "./platform/broker-client.js";
import { ProcessWinHelperClient, type WinHelperClient } from "./platform/win-helper-client.js";
import {
  FocusGuard,
  SimulatedWindowController,
  Win32WindowController,
  type WindowController,
} from "./platform/win32-window.js";
import { ActivityTracker, type ActivityTrackerOptions, type IdleSource } from "./services/activity-tracker.js";
import { AmbientService, type AmbientServiceOptions } from "./services/ambient-service.js";
import {
  AppManager,
  browserProfilesRootFor,
  SimulatedProcessRunner,
  type AppLaunchParams,
  type AppLaunchResult,
  type AppManagerOptions,
  type AudioArbiterHook,
  type ProcessRunner,
} from "./services/app-manager.js";
import { YoutubeBridge } from "./services/youtube-bridge.js";
import {
  BluetoothService,
  SimulatedBluetoothAdapter,
  WindowsBluetoothAdapter,
  type BluetoothAdapter,
} from "./services/bluetooth.js";
import { CatalogService } from "./services/catalog/catalog-service.js";
import type { JellyfinSocketConstructor } from "./services/catalog/jellyfin-account-manager.js";
import { createJellyfinIntegration } from "./services/catalog/jellyfin-integration.js";
import type { JellyfinPlayerRouterOptions } from "./services/catalog/jellyfin-player-router.js";
import { CEC_KEY_PREFIX, CecSimplinkService, type CecProcessRunner } from "./services/cec-simplink.js";
import { HomeAssistantMqttService, type MqttClientFactory } from "./services/ha-mqtt.js";
import { createWindowsSteamControl, type SteamControl } from "./services/catalog/steam-account-switcher.js";
import { createSteamIntegration, type SteamIntegration } from "./services/catalog/steam-integration.js";
import { createWindowsSteamRegistry, type SteamRegistry } from "./services/catalog/steam-local.js";
import { HyperionAmbilightService, type HyperionTransport } from "./services/hyperion-ambilight.js";
import {
  JellyfinMediaAdapter,
  MediaBridgeService,
  SimulatedMediaAdapter,
  WindowsSmtcAdapter,
  type MediaTelemetryAdapter,
} from "./services/media-bridge.js";
import { TlsListener } from "./services/tls-listener.js";
import {
  CiaoMdnsAdvertiser,
  isLoopbackBind,
  NoopMdnsAdvertiser,
  type MdnsAdvertiser,
} from "./services/mdns-advertiser.js";
import { createTrailerIntegration, type TrailerIntegration } from "./services/trailers/trailer-integration.js";
import { UPDATE_FILES, UpdateService, type UpdateServiceOptions } from "./services/update-service.js";
import { ProcessToolRunner, type ToolRunner } from "./platform/tool-runner.js";
import { connectIpcSocket, pickTvDisplay, PlayerHost, type PlayerHostOptions } from "./services/player-host.js";
import { sweepTrickplay } from "./services/player/trickplay.js";
import { WingetAppInstaller } from "./services/app-installer.js";
import { BrokerLanFirewall, ElevatedLanFirewall, type LanFirewall, NoLanFirewall } from "./services/lan-firewall.js";
import { DownloadRegistry } from "./services/downloads.js";
import { trackUpdateDownload } from "./services/update-download.js";
import { MpvProvider } from "./services/mpv-provider.js";
import { createSimulatedMpv } from "./services/simulated-mpv.js";
import { createSimulatedWinget } from "./services/simulated-winget.js";
import { NordVpnService, type CommandResult, type CommandRunner, type FetchLike } from "./services/vpn-nordvpn.js";
import {
  API_TOKEN_ENV,
  API_TOKEN_FILE_NAME,
  loadOrCreateApiToken,
  resolveEffectiveApiToken,
  type ApiTokenFs,
  type ApiTokenSource,
  type EffectiveApiToken,
} from "./security/api-token.js";
import { generateMediaSigningKey, loadOrCreateMediaSigningKey, MediaUrlSigner } from "./security/media-signer.js";
import { DEVICES_FILE_NAME, DeviceStore, PairingService, pairingLimitsFromSettings } from "./security/pairing.js";
import { DiskImageCache, ImageProxy, type ImageProxyOptions } from "./services/image-proxy.js";
import { CacheService } from "./services/cache/cache-service.js";
import {
  IMAGE_PREFETCH_IDLE_MS,
  jellyfinImageCacheBytes,
  JellyfinImagePrefetcher,
} from "./services/cache/jellyfin-image-prefetch.js";
import { AudioArbiter, type MediaKey, usesOutputExclusively } from "./services/audio-arbiter.js";
import { TvAudioOutput } from "./services/tv-audio-output.js";
import { MusicService } from "./services/music/music-service.js";
import { WindowsPearApp } from "./services/music/pear-app.js";
import { PearBackend } from "./services/music/pear-backend.js";
import { SimulatedMusicBackend } from "./services/music/simulated-music.js";
import { TwitchProvider } from "./services/catalog/twitch-provider.js";
import { TwitchPlayer } from "./services/twitch/twitch-player.js";
import { createYtDlpStreamResolver, simulatedTwitchStreamResolver } from "./services/twitch/twitch-stream-resolver.js";
import { TwitchService } from "./services/twitch/twitch-service.js";
import { BackgroundLibrary } from "./services/backgrounds.js";
import { PhotoLibrary } from "./services/photos/photo-library.js";
import { StateStore } from "./state/state-store.js";
import type { AppId } from "./state/types.js";

/**
 * Daemon runtime: creates the platform adapters and wires every service together.
 *
 * - `bootstrapDaemon()` (async, used by the CLI): install context → data dirs → logger → secret store (incl. the
 *   PR 03 token migration and env > SecretStore > YAML resolution) → `createDaemon()`.
 * - `createDaemon()` (sync, injectable, used by most tests): has no side effects until `start()` is called –
 *   except loading (on first run: creating) the API token file, because the API server and the kiosk launcher
 *   URL need the token up front. Without `resolvedApiToken` it keeps the PR 03 precedence
 *   (`QOUCHPOTATO_API_TOKEN` > `server.auth_token` > `<dataDir>/secrets/api-token`).
 */

/** Yellow colour button as reported by cec-client (and used in `keymaps.global_intercept_keys`). */
const CEC_YELLOW_KEY = `${CEC_KEY_PREFIX}F4_YELLOW`;

export interface DaemonLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface CreateDaemonOptions {
  /**
   * Config override file (CLI `--config`). Default: env `QOUCHPOTATO_CONFIG`, else `<dataDir>/config/config.yaml`
   * if it exists, else only `config/default.yaml`.
   */
  configPath?: string;
  /** Data directory (CLI `--data-dir`); default: env `QOUCHPOTATO_DATA_DIR` / `install.json` / mode default. */
  dataDir?: string;
  /** Install mode (CLI `--install-mode`); default: env / `install.json` / `user` on Windows, `dev` elsewhere. */
  installMode?: InstallMode;
  /** Pre-resolved install context (wins over `dataDir` / `installMode`). */
  installContext?: InstallContext;
  /**
   * Secret store. Default: memory for an explicit simulate run (`simulate: true` / `QOUCHPOTATO_SIMULATE`),
   * otherwise DPAPI on Windows (with koffi) or plaintext files in `<dataDir>/secrets`.
   */
  secretStore?: SecretStore;
  /** Force the default secret store's backend. */
  secretBackend?: SecretBackend;
  /** DPAPI adapter for the default secret store (tests; `null` = DPAPI unavailable). */
  dpapiAdapter?: DpapiAdapter | null;
  /** Runtime settings (default: `<dataDir>/state/settings.json`). */
  settingsStore?: SettingsStore;
  /** Debounce of internal settings writes (default 500 ms). */
  settingsDebounceMs?: number;
  /** Log file directory (default `<dataDir>/logs`); only used for the logger created by the daemon. */
  logDir?: string;
  /** Daily log files on/off (default: env `QOUCHPOTATO_LOG_FILE`, else off in simulate mode without `logDir`). */
  fileLogging?: boolean;
  /** Log level (env `QOUCHPOTATO_LOG_LEVEL` wins; default `info`). */
  logLevel?: string;
  /** Close `logger` on `stop()` (default: only a logger created by the daemon itself). */
  closeLoggerOnStop?: boolean;
  /**
   * Persistent appliance id (`bootstrapDaemon()` loads/creates `<dataDir>/state/instance-id`). Default: the
   * stored id if one exists, otherwise a new UUID that `start()` persists – except with a memory-only secret
   * store (simulate runs), where the id stays ephemeral and nothing is written.
   */
  instanceId?: string;
  /** Pre-resolved API token (from `bootstrapDaemon()`); skips the synchronous PR 03 resolution. */
  resolvedApiToken?: EffectiveApiToken;
  /** Resolved secret values (env > SecretStore > YAML), applied to the legacy config fields. */
  secretValues?: Partial<Record<SecretKey, string | null>>;
  /** Already loaded config; skips `loadConfig` (mainly for tests). Missing defaulted fields are filled in. */
  config?: QouchPotatoConfig | QouchPotatoConfigInput;
  /** Force simulated platform adapters (default: env `QOUCHPOTATO_SIMULATE=1` or any non-Windows OS). */
  simulate?: boolean;
  /** Static UI directories. Default: `packages/ui-launcher/dist` and `packages/ui-remote/dist` (if present). */
  staticUi?: StaticUiOptions;
  logger?: DaemonLogger;
  /** `false` suppresses `apps.launcher.auto_launch` (default: follow the config). */
  autoLaunch?: boolean;
  /** Environment for `QOUCHPOTATO_API_TOKEN`, `XDG_CONFIG_HOME` / `LOCALAPPDATA` (default: `process.env`). */
  env?: NodeJS.ProcessEnv;
  /**
   * Location of the generated API token file (default: `defaultApiTokenPath()`, i.e.
   * `%LOCALAPPDATA%\QouchPotato\secrets\api-token` or `$XDG_CONFIG_HOME/qouchpotato/secrets/api-token`).
   */
  apiTokenFile?: string;
  /** File system for the token file (tests). */
  apiTokenFs?: ApiTokenFs;
  /** API server overrides (rate limits, WebSocket heartbeat, Host allow-list sources), mainly for tests. */
  apiOptions?: Pick<DaemonApiDeps, "rateLimit" | "wsHeartbeatMs" | "hostAllowlist">;
  /**
   * Backend for the native global hotkeys (Bluetooth remote → RegisterHotKey). Default: koffi on native
   * Windows, none otherwise. `null` disables the hotkey adapter explicitly.
   */
  hotkeyApi?: Win32HotkeyApi | (() => Win32HotkeyApi) | null;
  /** Extra AppManager options (timeouts, window matchers, …). */
  appOptions?: AppManagerOptions;
  /** Daemon side of the YouTube extension; injecting one also wires it up in simulate runs (tests). */
  youtubeBridge?: YoutubeBridge;
  /** Adapter / transport overrides, mainly for tests. */
  windows?: WindowController;
  injector?: InputInjector;
  power?: SystemPowerController;
  appRunner?: ProcessRunner;
  cecRunner?: CecProcessRunner;
  /** Subprocess runner for the VPN service (WireGuard / `sc query`). Simulate mode: a simulated runner. */
  vpnRunner?: CommandRunner;
  /** Fetch used for the NordVPN IP insights. Simulate mode: always unreachable. */
  vpnFetch?: FetchLike;
  /** Hyperion transport override (default: WebSocket, or HTTP when `hyperionFetch` is given). */
  hyperionTransport?: HyperionTransport;
  hyperionFetch?: NonNullable<ConstructorParameters<typeof HyperionAmbilightService>[1]["fetch"]>;
  bluetoothAdapter?: BluetoothAdapter;
  /**
   * Media telemetry adapters. Default: Jellyfin (if configured) + Windows SMTC in native mode, a simulated
   * (idle) adapter otherwise.
   */
  mediaAdapters?: MediaTelemetryAdapter[];
  mqttClientFactory?: MqttClientFactory;
  /**
   * mDNS advertisement (`_qouchpotato._tcp.local.`, Home Assistant discovery). Default: `@homebridge/ciao` on native
   * Windows, a no-op advertiser in simulate mode.
   */
  mdns?: MdnsAdvertiser;
  /**
   * `media.url_signing_key` (`bootstrapDaemon()` loads/creates it in the SecretStore). Default: an ephemeral random
   * key, i.e. signed media URLs do not survive a restart.
   */
  mediaSigningKey?: string;
  /**
   * Windows helper (anything with `getIdleMs()`) for OS input idle polling. A full `WinHelperClient` also feeds
   * the capability probe and the player's GPU / audio selection. Default: `bin\\qp-winhelper.exe` of the install on
   * native Windows (if present), else none. `null` disables it. An injected helper is not stopped by `stop()`.
   */
  winHelper?: DaemonWinHelper | null;
  /** Steam's registry values. Default: the Windows registry in native mode, else none. */
  steamRegistry?: SteamRegistry | null;
  /** Quits and starts Steam for an account switch. Default: Windows in native mode, else none. */
  steamControl?: SteamControl | null;
  /** Built-in player overrides (process, IPC socket, platform, timers), mainly for tests. */
  playerOptions?: Partial<
    Pick<
      PlayerHostOptions,
      | "processSpawner"
      | "socketConnector"
      | "ipcFiles"
      | "platform"
      | "now"
      | "setTimeout"
      | "clearTimeout"
      | "quitGraceMs"
    >
  >;
  /**
   * Privileged QouchPotatoBroker client. Default: `SimulatedBrokerClient` in simulate mode, the named pipe client
   * (`install.json` `broker_pipe` or `\\.\pipe\QouchPotato.Broker`) for native `system` installs, none otherwise.
   * `null` disables the broker explicitly. An injected client is not closed by `stop()`.
   */
  broker?: BrokerClient | null;
  /** M4 AudioArbiter hook (called before every app launch and after every app exit). */
  audioArbiter?: AudioArbiterHook;
  /** Capability probe overrides (timeouts, cache TTL, clock), mainly for tests. */
  capabilityProbeOptions?: Pick<CapabilityProbeOptions, "timeoutMs" | "cacheTtlMs" | "now" | "platform">;
  /** Activity tracker overrides (clock, poll interval, soft defer limits), mainly for tests. */
  activityOptions?: Omit<ActivityTrackerOptions, "idleSource" | "hardSources">;
  /** Image proxy overrides (upstream fetch, DNS lookup, limits), mainly for tests. */
  imageProxyOptions?: Partial<Omit<ImageProxyOptions, "cacheDir">>;
  /** Steam Web API, store and SteamGridDB. Simulate mode contacts none of them unless a fetch is injected. */
  steamFetch?: typeof fetch;
  /** Jellyfin REST / WebSocket transports (tests). Simulate mode contacts no server unless a fetch is injected. */
  jellyfinFetch?: typeof fetch;
  jellyfinWebSocket?: JellyfinSocketConstructor | null;
  /** Timers of the screensaver (tests). */
  ambientOptions?: Pick<AmbientServiceOptions, "now" | "setInterval" | "clearInterval">;
  /** HTTP client for Immich. Default: none in simulate mode, else the global `fetch`. */
  immichFetch?: typeof fetch;
  /** HTTP client for Twitch. Default: none in simulate mode, else the global `fetch`. */
  twitchFetch?: typeof fetch;
  /** Runs ffmpeg for the seek preview of the built-in player. Default: the installed tools in native mode, else none. */
  playerTools?: ToolRunner;
  /** Jellyfin Media Player remote play: profile argument, polling clock (tests). */
  jellyfinJmp?: Pick<JellyfinPlayerRouterOptions, "profileArgs" | "setTimeout" | "now">;
  /**
   * Self-update overrides (release fetch, clock, disk probe, …), mainly for tests. `simulate: false` lets a
   * simulated daemon exercise the real update flow against injected fakes.
   */
  updateOptions?: Partial<
    Pick<
      UpdateServiceOptions,
      | "fetch"
      | "now"
      | "random"
      | "getFreeDiskBytes"
      | "fs"
      | "pid"
      | "timing"
      | "simulate"
      | "currentVersion"
      | "newId"
    >
  >;
  /**
   * Called after the daemon handed an install over to the updater and stopped itself (`BYE { reason: "update" }`
   * sent, stores flushed). The CLI exits the process here; default: nothing.
   */
  onUpdateShutdown?: () => void;
  /**
   * Called after the viewer quit QouchPotato from the launcher and the daemon stopped itself. The CLI exits the
   * process with code 0 here, so the scheduled task does not restart it; default: nothing.
   */
  onQuit?: () => void;
}

export type DaemonWinHelper = IdleSource &
  Partial<
    Pick<
      WinHelperClient,
      | "getCapabilities"
      | "launchBreakaway"
      | "setExecutionState"
      | "getDisplayTopology"
      | "getAudioEndpoints"
      | "selectAudioEndpoint"
      | "getSteamRunningAppId"
      | "stop"
    >
  >;

/**
 * The install's native helper (`<installDir>\\bin\\qp-winhelper.exe`) on native Windows, else `null`. The process is
 * only spawned on first use; a missing or broken helper just turns its features off.
 */
export function createDefaultWinHelper(options: {
  installDir: string;
  platform: NodeJS.Platform;
  simulate: boolean;
  log: Pick<DaemonLogger, "warn">;
  exists?: (file: string) => boolean;
  create?: (command: string) => DaemonWinHelper;
}): DaemonWinHelper | null {
  if (options.platform !== "win32" || options.simulate) return null;
  const command = path.win32.join(options.installDir, "bin", "qp-winhelper.exe");
  try {
    if (!(options.exists ?? existsSync)(command)) {
      options.log.warn(`[winhelper] ${command} not found: GPU/audio detection and idle polling are off`);
      return null;
    }
    const create =
      options.create ??
      ((file: string) =>
        new ProcessWinHelperClient({
          command: file,
          onDiagnostic: (m) => options.log.warn(`[winhelper] ${m}`),
        }));
    return create(command);
  } catch (e) {
    options.log.warn(`[winhelper] cannot be used: ${errMsg(e)}`);
    return null;
  }
}

export interface QouchPotatoDaemon {
  /** Built-in mpv player (tracks, OLED pause guard); idle unless Jellyfin plays through it. */
  readonly player: PlayerHost;
  readonly config: QouchPotatoConfig;
  readonly simulate: boolean;
  readonly state: StateStore;
  readonly appManager: AppManager;
  readonly inputRouter: InputRouter;
  readonly inputInjector: InputInjector;
  readonly hotkeyListener: GlobalHotkeyListener;
  /** Native RegisterHotKey adapter; `null` in simulate mode / on non-Windows without an injected backend. */
  readonly hotkeyAdapter: Win32GlobalHotkeyAdapter | null;
  readonly cec: CecSimplinkService;
  readonly vpn: NordVpnService;
  readonly hyperion: HyperionAmbilightService;
  readonly bluetooth: BluetoothService;
  readonly media: MediaBridgeService;
  readonly mqtt: HomeAssistantMqttService;
  readonly mdns: MdnsAdvertiser;
  readonly api: DaemonApiServer;
  /** Where the effective API token came from (the token itself is deliberately not exposed). */
  readonly apiToken: { readonly source: ApiTokenSource; readonly path?: string; readonly created?: boolean };
  readonly installContext: InstallContext;
  /** Persistent appliance id (`GET /api/v1/capabilities`, `HELLO_ACK`, diagnostics). */
  readonly instanceId: string;
  /** Effective config file (override or `config/default.yaml`; `(inline config)` for injected configs). */
  readonly configPath: string;
  readonly secrets: SecretStore;
  readonly settings: SettingsStore;
  /** Paired devices (`<dataDir>/state/devices.json`; memory only for memory-backed simulate runs). */
  readonly pairing: PairingService;
  /** Signs `/img/v1/*` (and future `/video/v1/*`) URLs. */
  readonly mediaSigner: MediaUrlSigner;
  /** Image provider registry + disk cache (`<dataDir>/cache/images`). */
  readonly imageProxy: ImageProxy;
  /** Media catalog behind `/api/v1/catalog/*`; media integrations register their providers here. */
  readonly catalog: CatalogService;
  /** Loads Jellyfin images ahead (opt-in); `null` in memory-only runs. */
  readonly imagePrefetcher: JellyfinImagePrefetcher | null;
  /** Local Steam library and game detection; idle without a Steam installation. */
  readonly steam: SteamIntegration;
  /** Idle time + inhibitors (single source of truth for auto-update / ambient gating). */
  readonly activity: ActivityTracker;
  /** Privileged broker client (`null`: none for this install mode / platform). */
  readonly broker: BrokerClient | null;
  /** Runtime capabilities (`GET /api/v1/capabilities`, `HELLO_ACK`, diagnostics, „System → Funktionen“). */
  readonly capabilities: CapabilityProbe;
  /** Self-update: release checks, IdleGate, handoff to `qp-updater` (`/api/v1/updates/*`, `state.updates`). */
  readonly updates: UpdateService;
  readonly logger: DaemonLogger;
  /** What the native launch and update screens wait for. */
  readonly launcherScreen: LauncherScreen;
  /** Snapshot for `GET /api/v1/diagnostics` (secret names only). */
  diagnostics(): Promise<DiagnosticsReport>;
  /**
   * Starts CEC, Hyperion, MQTT, the API server and the native hotkeys, then (if enabled) launches the
   * 10-foot launcher in the background. Resolves with the API's listen info.
   */
  start(): Promise<ListenInfo>;
  /** Stops and disposes everything in reverse order. Idempotent. */
  stop(): Promise<void>;
}

/**
 * Command runner for simulate mode: no real processes. `sc query` reports "service does not exist" (no tunnel
 * running), every other command succeeds silently – so VPN startup reconciliation is deterministic.
 */
export class SimulatedVpnCommandRunner implements CommandRunner {
  readonly calls: { command: string; args: string[] }[] = [];

  async run(command: string, args: readonly string[]): Promise<CommandResult> {
    this.calls.push({ command, args: [...args] });
    if (command === "sc") return { exitCode: 1060, stdout: "", stderr: "The specified service does not exist" };
    return { exitCode: 0, stdout: "", stderr: "" };
  }
}

/** IP-insights fetch for simulate mode: always "unreachable" (never touches the network). */
const simulatedVpnFetch: FetchLike = () => Promise.reject(new Error("IP insights unavailable (simulate mode)"));

type SimulatedPowerAction = Exclude<SystemPowerAction, "tv_on" | "tv_standby">;

/** Power controller for simulate mode: logs instead of shutting the host down. */
export class SimulatedSystemPowerController implements SystemPowerController {
  readonly calls: SimulatedPowerAction[] = [];

  constructor(private readonly logger?: Pick<DaemonLogger, "info">) {}

  async suspend(): Promise<void> {
    this.record("suspend");
  }
  async reboot(): Promise<void> {
    this.record("reboot");
  }
  async poweroff(): Promise<void> {
    this.record("poweroff");
  }

  private record(action: SimulatedPowerAction): void {
    this.calls.push(action);
    this.logger?.info(`[power] simulated "${action}" (host untouched)`);
  }
}

/** Lets the answer to `quit` leave before the API closes. */
const QUIT_DELAY_MS = 200;

const PACKAGES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** Default UI bundle locations (ui-launcher/dist and ui-remote/dist in `packages/`), only those that exist. */
export function defaultStaticUi(): StaticUiOptions {
  const launcherDistDir = path.join(PACKAGES_DIR, "ui-launcher", "dist");
  const remoteDistDir = path.join(PACKAGES_DIR, "ui-remote", "dist");
  return {
    ...(existsSync(launcherDistDir) ? { launcherDistDir } : {}),
    ...(existsSync(remoteDistDir) ? { remoteDistDir } : {}),
  };
}

export function isSimulateEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env["QOUCHPOTATO_SIMULATE"];
  return v === "1" || v?.toLowerCase() === "true";
}

/**
 * Default media telemetry adapters. Native Windows: Jellyfin first (only if enabled and a `server_url` is
 * configured), then SMTC (if enabled). Simulate mode: one idle in-memory adapter (no PowerShell, no network).
 */
export function defaultMediaAdapters(
  config: Pick<QouchPotatoConfig, "media">,
  native: boolean,
): MediaTelemetryAdapter[] {
  if (!native) return [new SimulatedMediaAdapter()];
  const { jellyfin, smtc } = config.media;
  return [
    ...(jellyfin.enabled && jellyfin.server_url
      ? [
          new JellyfinMediaAdapter({
            server_url: jellyfin.server_url,
            api_key: jellyfin.api_key,
            device_name: jellyfin.device_name,
          }),
        ]
      : []),
    ...(smtc.enabled ? [new WindowsSmtcAdapter()] : []),
  ];
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Appends `?token=<token>` to a URL (no-op for an empty token). */
export function withTokenQuery(url: string, token: string): string {
  if (!token) return url;
  const u = new URL(url);
  u.searchParams.set("token", token);
  return u.toString();
}

const resolveSimulate = (options: Pick<CreateDaemonOptions, "simulate">): boolean =>
  options.simulate ?? (isSimulateEnv() || process.platform !== "win32");

function contextFor(options: CreateDaemonOptions, env: NodeJS.ProcessEnv): InstallContext {
  return (
    options.installContext ??
    resolveInstallContext({
      env,
      ...(options.dataDir ? { dataDir: options.dataDir } : {}),
      ...(options.installMode ? { mode: options.installMode } : {}),
    })
  );
}

function defaultLogger(
  options: CreateDaemonOptions,
  ctx: InstallContext,
  simulate: boolean,
  env: NodeJS.ProcessEnv,
): StructuredLogger {
  return createLogger({
    env,
    logDir: options.logDir ?? ctx.dirs.logs,
    // Dev runs / tests in simulate mode do not litter log files unless asked to.
    fileLogging:
      options.fileLogging ?? parseBooleanEnv(env[LOG_FILE_ENV]) ?? (!simulate || options.logDir !== undefined),
    ...(options.logLevel ? { level: options.logLevel } : {}),
  });
}

function defaultSecretStore(options: CreateDaemonOptions, ctx: InstallContext, log: DaemonLogger): SecretStore {
  const explicitSimulate = options.simulate === true || (options.simulate === undefined && isSimulateEnv());
  return createDefaultSecretStore({
    secretsDir: ctx.dirs.secrets,
    mode: ctx.mode,
    platform: ctx.platform,
    ...(options.secretBackend ? { backend: options.secretBackend } : explicitSimulate ? { backend: "memory" } : {}),
    ...(options.dpapiAdapter !== undefined ? { dpapiAdapter: options.dpapiAdapter } : {}),
    onWarning: (m) => log.warn(`[secrets] ${m}`),
  });
}

export function createDaemon(options: CreateDaemonOptions = {}): QouchPotatoDaemon {
  const startedAt = Date.now();
  const env = options.env ?? process.env;
  const simulate = resolveSimulate(options);
  const native = !simulate && process.platform === "win32";
  const installContext = contextFor(options, env);
  const ownsLogger = options.logger === undefined;
  const log: DaemonLogger = options.logger ?? defaultLogger(options, installContext, simulate, env);
  const closeLogger = options.closeLoggerOnStop ?? ownsLogger;

  const configInfo = resolveConfigPath({ cliPath: options.configPath, env, dataDir: installContext.dirs });
  const configPath = options.config ? (options.configPath ?? "(inline config)") : configInfo.path;
  const baseConfig: QouchPotatoConfig = options.config
    ? applyConfigDefaults(options.config)
    : loadConfig({ ...(configInfo.override ? { path: configInfo.override } : {}), warn: (m) => log.warn(m) });
  const loadedConfig = options.secretValues ? applySecretsToConfig(baseConfig, options.secretValues) : baseConfig;
  // QOUCHPOTATO_JELLYFIN_API_KEY overrides media.jellyfin.api_key (copy: the caller's config stays untouched).
  const jellyfinKeyEnv = env["QOUCHPOTATO_JELLYFIN_API_KEY"]?.trim();
  const config: QouchPotatoConfig = jellyfinKeyEnv
    ? {
        ...loadedConfig,
        media: {
          ...loadedConfig.media,
          jellyfin: { ...loadedConfig.media.jellyfin, api_key: jellyfinKeyEnv },
        },
      }
    : loadedConfig;

  const secrets = options.secretStore ?? defaultSecretStore(options, installContext, log);

  // ---- instance id: injected > stored > new (persisted by start(), never for memory-only runs) ----
  const memoryOnly = secrets.backend === "memory";
  const instanceIdFile = instanceIdPath(installContext.dirs.state);
  const storedInstanceId = options.instanceId ?? (memoryOnly ? null : readInstanceIdSync(instanceIdFile));
  const instanceId = storedInstanceId ?? randomUUID();
  const persistInstanceId = storedInstanceId === null && !memoryOnly;

  const settings =
    options.settingsStore ??
    new SettingsStore({
      file: path.join(installContext.dirs.state, SETTINGS_FILE_NAME),
      defaults: {
        ui: uiSettingsDefaults(config.ui),
        jellyfin: {
          enabled: config.jellyfin.enabled,
          server_url: config.jellyfin.server_url,
          dashboard_mode: config.jellyfin.dashboard.mode,
        },
      },
      ...(options.settingsDebounceMs !== undefined ? { debounceMs: options.settingsDebounceMs } : {}),
      onError: (e) => log.warn(`[settings] saving failed: ${errMsg(e)}`),
    });

  // ---- pairing + signed media (memory-only runs never write devices or cached images) ----
  const pairing = new PairingService({
    store: new DeviceStore({ file: memoryOnly ? null : path.join(installContext.dirs.state, DEVICES_FILE_NAME) }),
    limits: () => pairingLimitsFromSettings(settings.get()),
    onError: (e) => log.warn(`[pairing] saving devices failed: ${errMsg(e)}`),
  });
  const mediaSigningKey = options.mediaSigningKey ?? generateMediaSigningKey();
  const mediaSigner = new MediaUrlSigner(mediaSigningKey);
  const imageProxy = new ImageProxy({
    ...options.imageProxyOptions,
    cacheDir: memoryOnly ? null : installContext.dirs.cacheImages,
  });
  const catalog = new CatalogService({ log });

  const state = new StateStore({
    // `countries` drives the UIs' country pickers (no hardcoded copies that drift from the config).
    vpn: { mode: config.vpn.mode, countries: [...config.vpn.countries] },
    ambilight: { brightness: config.hyperion.default_brightness },
  });

  // ---- platform adapters ------------------------------------------------------
  const windows: WindowController =
    options.windows ?? (native ? new Win32WindowController() : new SimulatedWindowController());
  const inputInjector: InputInjector =
    options.injector ?? (native ? new Win32InputInjector() : new SimulatedInputInjector());
  const power: SystemPowerController =
    options.power ?? (native ? new WindowsSystemPowerController() : new SimulatedSystemPowerController(log));

  // Simulate mode never spawns real processes (no Edge/Jellyfin on a dev box or CI runner).
  const appRunner: ProcessRunner | undefined =
    options.appRunner ??
    (native
      ? undefined
      : new SimulatedProcessRunner(windows instanceof SimulatedWindowController ? windows : undefined));

  // ---- API token: QOUCHPOTATO_API_TOKEN > server.auth_token > token file (generated on first start) ----
  // (bootstrapDaemon() resolves it asynchronously incl. the SecretStore and passes `resolvedApiToken`.)
  const tokenInfo: EffectiveApiToken =
    options.resolvedApiToken ??
    resolveEffectiveApiToken({
      configToken: config.server.auth_token,
      allowInsecureNoAuth: config.server.allow_insecure_no_auth,
      env,
      tokenPath: options.apiTokenFile ?? path.join(installContext.dirs.secrets, API_TOKEN_FILE_NAME),
      ...(options.apiTokenFs ? { fs: options.apiTokenFs } : {}),
    });
  const apiToken = tokenInfo.token;
  // Defence in depth: these values are scrubbed from every log line, even from free-text messages.
  if (hasRedaction(log)) {
    log.addRedactedValues([
      apiToken,
      mediaSigningKey,
      config.media.jellyfin.api_key,
      config.hyperion.token,
      config.mqtt.password,
      ...Object.values(options.secretValues ?? {}),
    ]);
  }

  // ---- native Windows helper ----------------------------------------------------------
  const ownsWinHelper = options.winHelper === undefined;
  const winHelper =
    options.winHelper !== undefined
      ? options.winHelper
      : createDefaultWinHelper({
          installDir: installContext.installDir,
          platform: installContext.platform,
          simulate,
          log,
        });

  // ---- activity tracker (idle time + inhibitors) ------------------------------------
  let lastActivityWarning = "";
  let ambientRef: AmbientService | null = null;
  const activity = new ActivityTracker({
    // A helper that stays broken fails every poll: say it once.
    onWarning: (m) => {
      if (m === lastActivityWarning) return;
      lastActivityWarning = m;
      log.warn(m);
    },
    // The launcher sees its own input; whatever comes from elsewhere brings its menu back.
    onActivity: (source) => {
      if (source !== "ui" && state.getState().preview?.phase === "cinema") apiRef?.broadcastUiCommand("UI_REVEAL");
      ambientRef?.onActivity();
    },
    ...options.activityOptions,
    idleSource: winHelper,
    hardSources: {
      pairing: () => pairing.hasActiveSession,
      active_app_not_launcher: () => state.getState().active_app !== "launcher",
      gaming: () => {
        const app = state.getState().active_app;
        return app === "steam" || app === "steam_game" || app === "emulationstation";
      },
      foreground_media: () => state.getState().media.state === "playing",
    },
  });

  // ---- privileged broker (system installs) ------------------------------------------
  const ownsBroker = options.broker === undefined;
  const broker: BrokerClient | null =
    options.broker !== undefined
      ? options.broker
      : !native
        ? new SimulatedBrokerClient()
        : installContext.mode === "system"
          ? new NamedPipeBrokerClient({
              path: installContext.install?.broker_pipe ?? BROKER_PIPE_PATH,
              onDiagnostic: (m) => log.warn(`[broker] ${m}`),
            })
          : null;

  // ---- services ---------------------------------------------------------------
  // The API server is created further down; the PREVIEW_RELEASE hook only runs on launches, i.e. after start().
  let apiRef: DaemonApiServer | null = null;
  let arbiterRef: AudioArbiter | null = null;
  const onMediaKey = (key: MediaKey): boolean => twitchPlayer.handleKey(key) || (arbiterRef?.handleKey(key) ?? false);
  const onAppKey = (key: RemoteKey): boolean => twitchPlayer.handleRemoteKey(key);
  const focusGuard = new FocusGuard(windows);
  const youtubeBridge =
    options.youtubeBridge ??
    new YoutubeBridge({
      port: () => api.address?.port ?? config.server.port,
      onError: (e) => log.warn(`[youtube] extension not available: ${e.message}`),
    });
  const appManager = new AppManager({
    config,
    state,
    windows,
    focusGuard,
    ...(appRunner ? { runner: appRunner } : {}),
    options: {
      // Persistent browser profiles instead of a temp dir; simulate runs never create them.
      profilesRoot: browserProfilesRootFor(installContext, env),
      ...(native ? {} : { ensureDir: () => {} }),
      youtubeUserAgent: () => resolveYoutubeUserAgent(settings.get().experimental, config.apps.youtube.user_agent),
      youtubeExtensionEnabled: () => settings.get().experimental.youtube_extension_enabled,
      youtubeExtensionFeatures: () => {
        const exp = settings.get().experimental;
        return {
          backExit: exp.youtube_extension_back_exit,
          pauseOnHome: exp.youtube_extension_pause_on_home,
          kioskCss: exp.youtube_extension_kiosk_css,
        };
      },
      // Simulate runs write no files and have no browser that could load it (tests inject their own bridge).
      ...(native || options.youtubeBridge ? { youtubeBridge } : {}),
      ...options.appOptions,
      // The kiosk launcher needs the token for its REST/WebSocket calls (the UI then keeps it in localStorage).
      launcherUrl: options.appOptions?.launcherUrl ?? withTokenQuery(config.apps.launcher.url, apiToken),
    },
    hooks: {
      onPreviewRelease: async ({ requestId, timeoutMs }) =>
        apiRef ? (await apiRef.requestUiAck("PREVIEW_RELEASE", { requestId, timeoutMs })).acked : false,
      audioArbiter: {
        beforeLaunch: (app, type) => (options.audioArbiter ?? arbiterRef)?.beforeLaunch(app, type),
        afterExit: (app, type) => options.audioArbiter?.afterExit?.(app, type),
      },
    },
  });

  const hotkeyListener = new GlobalHotkeyListener(config.keymaps.global_intercept_keys);
  const inputRouter = new InputRouter({ injector: inputInjector, hotkeys: hotkeyListener, onMediaKey, onAppKey });

  // Native global hotkeys for physical Bluetooth remotes (VK_BROWSER_HOME, …). Lazy: koffi is only loaded in
  // start(), so a missing koffi merely disables the hotkeys with a warning.
  const hotkeyApi =
    options.hotkeyApi !== undefined ? options.hotkeyApi : native ? () => createKoffiWin32HotkeyApi() : null;
  const hotkeyAdapter = hotkeyApi ? new Win32GlobalHotkeyAdapter(hotkeyListener, { api: hotkeyApi }) : null;

  const cec = new CecSimplinkService(config, {
    state,
    injector: inputInjector,
    onMediaKey,
    onAppKey,
    ...(options.cecRunner ? { runner: options.cecRunner } : {}),
  });

  const vpn = new NordVpnService(config, {
    state,
    onRestoreFocus: () => appManager.restoreFocus(),
    ...(options.vpnRunner ? { runner: options.vpnRunner } : !native ? { runner: new SimulatedVpnCommandRunner() } : {}),
    ...(options.vpnFetch ? { fetch: options.vpnFetch } : !native ? { fetch: simulatedVpnFetch } : {}),
    // system + broker: elevated tunnel via the broker; user: non-elevated NordVPN CLI; dev: the configured mode.
    installMode: installContext.mode,
    broker,
    // Simulate runs execute the CLI through the simulated runner (no NordVPN installation needed).
    ...(native ? {} : { cliAvailable: () => true }),
  });

  // ---- runtime capabilities ----------------------------------------------------------
  const helperForProbe =
    winHelper && typeof winHelper.getCapabilities === "function"
      ? (winHelper as Pick<WinHelperClient, "getCapabilities">)
      : null;
  const capabilities = new CapabilityProbe({
    installMode: installContext.mode,
    simulate,
    helper: helperForProbe,
    broker,
    vpn,
    updatesPolicy: config.updates.policy,
    ...options.capabilityProbeOptions,
  });

  // ---- self-update (checks GitHub releases; installs through the broker / helper + qp-updater) ----
  // The shutdown hook is bound further down (it needs the API server and stop()).
  let shutdownForUpdate: () => Promise<void> = async () => {};
  const helperForUpdates =
    winHelper && typeof winHelper.launchBreakaway === "function"
      ? (winHelper as Pick<WinHelperClient, "launchBreakaway">)
      : null;
  const splashExe = path.join(installContext.installDir, "bin", "qp-splash.exe");
  const updateScreen =
    native && helperForUpdates && existsSync(splashExe)
      ? new UpdateScreen({
          dir: updateScreenDir(env),
          splashExe,
          statusFile: path.join(installContext.dirs.updates, UPDATE_FILES.status),
          helper: helperForUpdates,
          log: { warn: (m) => log.warn(m) },
        })
      : null;
  const downloads = new DownloadRegistry();
  // Bound to the service below: its first status only comes with `start()`.
  const updateDownload = trackUpdateDownload(downloads, (source) => updates.install(source));
  const updates: UpdateService = new UpdateService({
    screen: updateScreen,
    currentVersion: DAEMON_VERSION,
    installMode: installContext.mode,
    simulate,
    policy: config.updates.policy,
    repo: config.updates.repo,
    updatesDir: installContext.dirs.updates,
    installDir: installContext.installDir,
    settings,
    activity,
    broker,
    winHelper: helperForUpdates,
    startedAt,
    // Simulated runs never touch the network (they report `unsupported` anyway).
    ...(simulate ? { fetch: () => Promise.reject(new Error("release checks are disabled in simulate mode")) } : {}),
    onStatus: (status) => {
      state.setUpdates(status);
      updateDownload(status);
    },
    requestShutdown: () => shutdownForUpdate(),
    log: { info: (m) => log.info(m), warn: (m) => log.warn(m) },
    ...options.updateOptions,
  });
  // A deferred remote / HA install starts as soon as playback, the app or the game ended.
  state.subscribe((event) => {
    const d = event.diff;
    if (d.active_app !== undefined || d.media?.state !== undefined) void updates.reevaluate();
  });

  const hyperion = new HyperionAmbilightService(config, {
    state,
    ...(options.hyperionTransport ? { hyperionTransport: options.hyperionTransport } : {}),
    ...(options.hyperionFetch ? { fetch: options.hyperionFetch } : {}),
  });
  hyperion.attachCec(cec);
  hyperion.attachStateStore();

  const bluetoothAdapter: BluetoothAdapter =
    options.bluetoothAdapter ?? (native ? new WindowsBluetoothAdapter() : new SimulatedBluetoothAdapter());
  const bluetooth = new BluetoothService(config, { state, adapter: bluetoothAdapter });

  // ---- built-in player -----------------------------------------------------------------
  // Simulate mode talks to an in-memory mpv; an injected spawner / connector replaces it (tests).
  const simulatedMpv = simulate && !options.playerOptions?.processSpawner ? createSimulatedMpv() : null;
  const mpv = new MpvProvider({
    config: config.player.mpv,
    dir: path.join(installContext.dirs.tools, "mpv"),
    env,
    download: native,
    downloads,
    log,
  });
  const player = new PlayerHost({
    config: config.player.mpv,
    audioPassthrough: () => settings.get().player.audio_passthrough,
    stateDir: installContext.dirs.state,
    winHelper,
    activity,
    log,
    ...(native ? { mpv } : {}),
    ...(simulatedMpv ?? { socketConnector: connectIpcSocket }),
    ...options.playerOptions,
  });

  const twitchFetch = options.twitchFetch ?? (simulate ? null : globalThis.fetch);
  const twitch = new TwitchService({
    settings,
    secrets,
    fetch: twitchFetch,
    env,
    watching: () => state.getState().active_app === "launcher" && state.getState().ambient?.active !== true,
    ...(hasRedaction(log) ? { onKey: (key: string) => log.addRedactedValues([key]) } : {}),
    log,
  });
  // The yt-dlp of the trailer downloads (`<dataDir>/tools`), or one on the PATH.
  const jobHost = path.join(installContext.installDir, "bin", "qp-winhelper.exe");
  const twitchResolver = simulate
    ? simulatedTwitchStreamResolver
    : createYtDlpStreamResolver({
        tools: new ProcessToolRunner({
          toolsDir: installContext.dirs.tools,
          jobHost: native && existsSync(jobHost) ? jobHost : null,
          env,
        }),
        dir: installContext.dirs.cacheYtDlp,
        install: () => {
          if (!trailers?.tools.reloadable()) return false;
          trailers.tools.reload("yt-dlp");
          return true;
        },
        log,
      });
  const twitchPlayer = new TwitchPlayer({
    twitch,
    apps: appManager,
    player,
    resolver: twitchResolver,
    settings,
    port: () => api.address?.port ?? config.server.port,
    onChanged: () => void media.pollNow(),
    log,
  });

  const mediaAdapters: MediaTelemetryAdapter[] = [
    player,
    twitchPlayer,
    ...(options.mediaAdapters ?? defaultMediaAdapters(config, native)),
  ];
  const media = new MediaBridgeService(config, { state, adapters: mediaAdapters });
  player.on("changed", () => void media.pollNow());

  /**
   * A request to open an app (remote key, API, MQTT). Jellyfin with several accounts and none chosen: the launcher
   * asks „Wer schaut?“ first and then starts it through `POST /api/v1/jellyfin/app-launch`, which does not come
   * through here. Without a launcher to ask, or with JMP already on screen, the app is opened right away.
   */
  const openApp = async (app: AppId, params?: AppLaunchParams): Promise<AppLaunchResult> => {
    if (app === "twitch") return twitchPlayer.open();
    const ask =
      app === "jellyfin" &&
      !params?.extra_args &&
      !params?.url &&
      !params?.deep_link &&
      jellyfin.router?.shouldPickProfile() === true &&
      !(state.getState().active_app === "jellyfin" && appManager.isRunning("jellyfin")) &&
      api.wsClientInfos().some((c) => c.protocol === 2 && c.clientKind === "launcher" && c.topics.has("events"));
    if (!ask) return params ? appManager.launch(app, params) : appManager.launch(app);
    // The picker lives in the launcher: bring it to the front. An already open one can show it even if that fails.
    await appManager.launch("launcher").catch((e) => log.error(`[action] launching launcher failed: ${errMsg(e)}`));
    api.broadcastUiCommand("open_jellyfin_profile_picker");
    return { app, started: false, focused: false, pid: undefined };
  };

  /**
   * Same behaviour as POST /api/v1/system/power { action: "tv_standby" }: put the TV to standby and switch the LEDs
   * off right away (the CEC STANDBY echo that follows is a no-op for the saved lighting).
   */
  const tvStandby = async (): Promise<boolean> => {
    const ok = cec.standbyTv();
    if (ok) {
      try {
        await hyperion.handleTvStandby();
      } catch (e) {
        log.warn(`[hyperion] standby sync failed: ${errMsg(e)}`);
      }
    }
    return ok;
  };

  const mqtt = new HomeAssistantMqttService(config, {
    state,
    handlers: {
      launchApp: (app) => (activity.recordActivity("mqtt"), openApp(app)),
      connectVpn: (country) => (activity.recordActivity("mqtt"), vpn.connect(country)),
      disconnectVpn: () => (activity.recordActivity("mqtt"), vpn.disconnect()),
      applyAmbilight: (patch) => (activity.recordActivity("mqtt"), hyperion.applyState(patch)),
      sendKey: (key) => (activity.recordActivity("mqtt"), inputRouter.routeKey(key)),
      tvStandby: () => (activity.recordActivity("mqtt"), tvStandby()),
      mediaTransport: (command) => (activity.recordActivity("mqtt"), media.sendTransport(command)),
    },
    ...(options.mqttClientFactory ? { clientFactory: options.mqttClientFactory } : {}),
  });

  const mdns: MdnsAdvertiser = options.mdns ?? (native ? new CiaoMdnsAdvertiser({ log }) : new NoopMdnsAdvertiser());

  // Opt-in cache of the Jellyfin images; used and filled only while the setting is on.
  const jellyfinImages = memoryOnly
    ? null
    : new DiskImageCache(installContext.dirs.cacheJellyfinImages, {
        category: "jellyfin_images",
        maxBytes: jellyfinImageCacheBytes(settings.get()),
      });
  if (jellyfinImages) imageProxy.clearAlso(jellyfinImages);

  // ffmpeg for the seek preview: what the trailer downloads installed, or one on the PATH.
  const playerTools =
    options.playerTools ??
    (native
      ? new ProcessToolRunner({
          toolsDir: installContext.dirs.tools,
          jobHost: existsSync(jobHost) ? jobHost : null,
          env,
        })
      : null);
  // Its own directory, emptied at every start.
  const trickplayDir = path.join(installContext.dataDir, "cache", "trickplay");
  const trickplay = playerTools ? { tools: playerTools, dir: trickplayDir } : null;

  const jellyfin = createJellyfinIntegration({
    imageCache: () => (settings.get().cache.jellyfin_image_cache_enabled ? jellyfinImages : null),
    config: config.jellyfin,
    settings,
    secrets,
    state,
    catalog,
    imageProxy,
    signer: mediaSigner,
    instanceId,
    version: DAEMON_VERSION,
    simulate,
    player: {
      host: player,
      apps: appManager,
      dataDir: installContext.dataDir,
      trickplay,
      ...(options.jellyfinJmp ? { jmp: options.jellyfinJmp } : {}),
      ...(options.playerOptions?.setTimeout ? { setTimeout: options.playerOptions.setTimeout } : {}),
      ...(options.playerOptions?.clearTimeout ? { clearTimeout: options.playerOptions.clearTimeout } : {}),
    },
    ...(options.jellyfinFetch ? { fetch: options.jellyfinFetch } : {}),
    ...(options.jellyfinWebSocket !== undefined ? { webSocket: options.jellyfinWebSocket } : {}),
    onSessions: () => void media.pollNow(),
    ...(hasRedaction(log) ? { onToken: (token: string) => log.addRedactedValues([token]) } : {}),
    log,
  });

  const onlineSecret = async (key: SecretKey): Promise<string | null> => {
    const { value } = await resolveSecret(key, { env, store: secrets, warn: (m) => log.warn(m) });
    if (value && hasRedaction(log)) log.addRedactedValues([value]);
    return value;
  };

  const steam = createSteamIntegration({
    config: config.apps.steam,
    state,
    catalog,
    imageProxy,
    signer: mediaSigner,
    apps: appManager,
    focusGuard,
    activity,
    language: () => settings.get().ui.language,
    helper: winHelper,
    registry:
      options.steamRegistry !== undefined ? options.steamRegistry : native ? createWindowsSteamRegistry() : null,
    control: options.steamControl !== undefined ? options.steamControl : native ? createWindowsSteamControl() : null,
    online: {
      fetch: options.steamFetch ?? (simulate ? null : globalThis.fetch),
      cacheDir: memoryOnly ? null : installContext.dirs.cacheSteam,
      secret: onlineSecret,
    },
    log,
  });

  const ambient = new AmbientService({
    settings,
    state,
    activity,
    hyperion,
    helper: winHelper,
    showLauncher: () => appManager.launch("launcher"),
    tvStandby,
    releasePreviews: async (fadeMs) => {
      await apiRef?.requestUiAck("PREVIEW_RELEASE", { fadeMs, timeoutMs: fadeMs + UI_ACK_TIMEOUT_MS });
    },
    ...options.ambientOptions,
    log,
  });
  ambientRef = ambient;

  const immichFetch = options.immichFetch ?? (simulate ? null : globalThis.fetch);
  const photos = new PhotoLibrary({
    settings,
    secrets,
    imageProxy,
    signer: mediaSigner,
    fetch: immichFetch,
    cacheDir: memoryOnly ? null : installContext.dirs.cacheImmich,
    env,
    ...(hasRedaction(log) ? { onKey: (key: string) => log.addRedactedValues([key]) } : {}),
    log,
  });

  const backgrounds = new BackgroundLibrary({
    dir: installContext.dirs.backgrounds,
    imageProxy,
    signer: mediaSigner,
  });

  const twitchProvider = new TwitchProvider({
    twitch,
    imageProxy,
    signer: mediaSigner,
    language: () => settings.get().ui.language,
    play: (login) => twitchPlayer.play(login),
  });
  twitch.onConnection = (connected) => {
    if (connected) catalog.registerProvider(twitchProvider);
    else catalog.unregisterProvider("twitch");
  };
  twitch.onLiveChanged = () => catalog.invalidate({ provider: "twitch" });

  const music = new MusicService({
    backend: native
      ? new PearBackend({
          app: new WindowsPearApp({ env, helper: winHelper }),
          secrets,
          env,
          ...(hasRedaction(log) ? { onKey: (key: string) => log.addRedactedValues([key]) } : {}),
          log,
        })
      : new SimulatedMusicBackend(),
    settings,
    state,
    imageProxy,
    signer: mediaSigner,
    recentFile: memoryOnly ? null : path.join(installContext.dirs.state, "music-recent.json"),
    outputTaken: () => usesOutputExclusively(state.getState().active_app),
    log,
  });
  const tvOutput =
    native && winHelper?.getAudioEndpoints && winHelper.selectAudioEndpoint
      ? new TvAudioOutput({
          config: config.audio,
          helper: winHelper as Pick<WinHelperClient, "getAudioEndpoints" | "selectAudioEndpoint">,
          tvDisplay: async () =>
            winHelper.getDisplayTopology ? pickTvDisplay(await winHelper.getDisplayTopology()) : null,
          log,
        })
      : null;
  const arbiter = new AudioArbiter({
    music,
    settings,
    state,
    ...(tvOutput ? { pinOutput: () => tvOutput.pin() } : {}),
    mutePreview: () => void apiRef?.broadcastUiCommand("PREVIEW_MUTE"),
    log,
  });
  arbiterRef = arbiter;
  appManager.on("launch-error", () => arbiter.launchFailed());

  // Simulate mode neither loads tools nor trailers.
  const trailers: TrailerIntegration | null = native
    ? createTrailerIntegration({
        config: config.trailers,
        metadata: config.metadata,
        settings,
        state,
        catalog,
        jellyfin,
        activity,
        helper: winHelper,
        dirs: {
          trailers: installContext.dirs.cacheTrailers,
          ytDlp: installContext.dirs.cacheYtDlp,
          tools: installContext.dirs.tools,
        },
        installDir: installContext.installDir,
        secret: onlineSecret,
        env,
        downloads,
        log,
      })
    : null;

  // Without real windows (simulate, not Windows) there is nothing to check.
  const launcherWindow = (): WindowPresence =>
    native || options.windows ? appManager.windowPresence("launcher") : "front";

  const imagePrefetcher = jellyfinImages
    ? new JellyfinImagePrefetcher({
        cache: jellyfinImages,
        imageProxy,
        settings,
        catalog,
        successors: () => jellyfin.provider.successors(),
        idle: () => {
          const hard = activity.getSnapshot().hard_inhibitors.map((h) => h.kind);
          if (hard.includes("tv_standby")) return true;
          const busy = (["gaming", "foreground_media", "active_app_not_launcher"] as const).some((kind) =>
            hard.includes(kind),
          );
          return !busy && activity.isIdleFor(IMAGE_PREFETCH_IDLE_MS);
        },
        downloads,
        log,
      })
    : null;

  const cacheMenu = new CacheService({
    jellyfinCache: jellyfinImages,
    imageProxy,
    photoCache: photos.imageCache,
    signer: mediaSigner,
    settings,
    trailers: trailers?.cache ?? null,
    toolsDir: memoryOnly ? null : installContext.dirs.tools,
    trailerTools: trailers?.tools ?? null,
    mpv,
  });

  // The kiosk launcher URL's host (e.g. a custom host name) must pass the API's Host allow-list.
  const launcherHost = hostOf(config.apps.launcher.url);
  const tlsConfig = config.server.tls;
  const httpPort = (): number => api.address?.port ?? config.server.port;
  const firewallOptions = {
    ports: () => ({ port: httpPort(), ...(tlsConfig.enabled ? { tlsPort: tlsConfig.port } : {}) }),
    log,
  };
  const firewall: LanFirewall = isLoopbackBind(config.server.host)
    ? new NoLanFirewall()
    : broker
      ? new BrokerLanFirewall(broker, firewallOptions)
      : native
        ? new ElevatedLanFirewall(firewallOptions)
        : new NoLanFirewall();
  const api: DaemonApiServer = new DaemonApiServer(
    {
      server: {
        ...config.server,
        auth_token: apiToken,
        allowed_hosts: [
          ...config.server.allowed_hosts,
          ...(launcherHost ? [launcherHost] : []),
          ...(tlsConfig.enabled ? tlsConfig.hostnames : []),
        ],
      },
    },
    {
      ...options.apiOptions,
      state,
      apps: { launch: openApp },
      launcherWindow,
      ...(jellyfin.router ? { jellyfinApp: jellyfin.router } : {}),
      steam: steam.switcher,
      input: inputRouter,
      vpn,
      ambilight: hyperion,
      cec,
      bluetooth,
      media,
      player,
      mpv,
      appInstaller: new WingetAppInstaller({ env, log, downloads, ...(native ? {} : createSimulatedWinget()) }),
      downloads,
      power,
      quit: () => requestQuit(),
      settings,
      youtubeUserAgent: config.apps.youtube.user_agent,
      youtubeBridge: {
        authorize: (token) => youtubeBridge.authorize(token),
        heartbeat: (seq) => youtubeBridge.heartbeat(seq),
        exit: () => appManager.exit("youtube"),
      },
      diagnostics: () => diagnostics(),
      activity,
      staticUi: options.staticUi ?? defaultStaticUi(),
      identity: { instanceId, installMode: installContext.mode },
      pairing,
      mediaSigner,
      imageProxy,
      catalog,
      jellyfin: jellyfin.accounts,
      capabilityProbe: capabilities,
      updates,
      // Discovery is published whenever the MQTT client is enabled (there is no separate switch).
      ...(trailers ? { trailers: trailers.api } : {}),
      ...(immichFetch ? { photos } : {}),
      backgrounds,
      cache: cacheMenu,
      music,
      ...(twitchFetch ? { twitch, twitchPlayer } : {}),
      ambient,
      integrations: { mqtt_discovery: config.mqtt.enabled },
      wolMac: (localAddress) => resolveWolMac({ configured: config.network.wol_mac, localAddress }),
      remoteUrls: () => {
        const https = tls?.status();
        return lanRemoteUrls({
          host: config.server.host,
          port: httpPort(),
          tls: https?.listening ? { port: https.port, hostnames: tlsConfig.hostnames } : null,
        });
      },
      firewall,
    },
  );
  apiRef = api;
  const tls = tlsConfig.enabled
    ? new TlsListener({ config: tlsConfig, host: config.server.host, target: api.app.server, log })
    : null;

  // ---- diagnostics (operational summary only: no tokens, IPs or URLs) ------------
  const activitySummary = (): Record<string, string | number | boolean | null> => {
    const a = activity.getSnapshot();
    return {
      idle_ms: a.idle_ms,
      last_activity_at: new Date(a.last_activity_at).toISOString(),
      last_source: a.last_source,
      hard_inhibitors: a.hard_inhibitors.map((h) => h.kind).join(",") || null,
      soft_inhibitors: a.effective_soft_inhibitors.join(",") || null,
      can_auto_update_idle: a.can_auto_update_idle,
      can_start_ambient: a.can_start_ambient,
    };
  };
  const serviceSummary = (): ServiceSummary => {
    const s = state.getState();
    return {
      api: { auth_enabled: api.authEnabled, ws_clients: api.clientCount },
      apps: { active: s.active_app },
      cec: { status: cec.status, tv_connected: s.tv_cec_connected },
      hyperion: { enabled: hyperion.enabled, reachable: s.ambilight.reachable },
      bluetooth: { enabled: bluetooth.enabled, available: s.bluetooth.available, powered: s.bluetooth.powered },
      media: { enabled: media.enabled, source: media.activeSource, state: s.media.state },
      mqtt: { enabled: mqtt.enabled, status: mqtt.status },
      vpn: { mode: config.vpn.mode, connected: s.vpn.connected, backend: vpn.activeBackend },
      hotkeys: { native: hotkeyAdapter !== null },
      ...(tls ? { tls: { ...tls.status() } } : {}),
      activity: activitySummary(),
      ...(trailers ? { trailers: trailers.summary() } : {}),
      broker: {
        configured: broker !== null,
        reachable: capabilities.last?.broker.reachable ?? null,
        version: capabilities.last?.broker.version ?? null,
      },
      win_helper: {
        configured: helperForProbe !== null,
        reachable: capabilities.last?.helper.reachable ?? null,
        version: capabilities.last?.helper.version ?? null,
      },
      updates: (() => {
        const u = updates.status();
        return {
          policy: config.updates.policy,
          state: u.state,
          latest_version: u.latest_version,
          last_check_at: u.last_check_at,
          last_result: u.last_result?.result ?? null,
          blocked_versions: u.blocked_versions.length,
        };
      })(),
    };
  };
  const ring = hasRecentErrors(log) ? log : null;
  const diagnostics = (): Promise<DiagnosticsReport> =>
    collectDiagnostics({
      instanceId,
      installMode: installContext.mode,
      dataDir: installContext.dataDir,
      configPath,
      simulate,
      secrets,
      startedAt,
      services: serviceSummary,
      ...(ring ? { recentErrors: () => ring.recentErrors() } : {}),
      capabilities: async () => (await capabilities.probe()).capabilities,
    });

  // ---- global actions (Bluetooth remote / HID hotkeys / mobile remote / CEC) -----
  const launch = (app: AppId): void => {
    openApp(app).catch((e) => log.error(`[action] launching ${app} failed: ${errMsg(e)}`));
  };
  /** Blue key: bring the launcher forward, then tell it to toggle its VPN overlay (it lives in the launcher UI). */
  const toggleVpnOverlay = (): void => {
    const broadcast = (): void => {
      try {
        api.broadcastUiCommand("toggle_vpn_overlay");
      } catch (e) {
        log.warn(`[action] VPN overlay broadcast failed: ${errMsg(e)}`);
      }
    };
    appManager.launch("launcher").then(broadcast, (e) => {
      log.error(`[action] launching launcher failed: ${errMsg(e)}`);
      broadcast(); // an already open launcher can still show the overlay
    });
  };
  const onAction = (action: GlobalAction): void => {
    switch (action) {
      case ACTION_SWITCH_TO_LAUNCHER:
        launch("launcher");
        break;
      case ACTION_TOGGLE_VPN_OVERLAY:
        toggleVpnOverlay();
        break;
      case ACTION_LAUNCH_YOUTUBE:
        launch("youtube");
        break;
      case ACTION_LAUNCH_JELLYFIN:
        launch("jellyfin");
        break;
      case ACTION_LAUNCH_TWITCH:
        launch("twitch");
        break;
      case ACTION_TOGGLE_AMBILIGHT:
        hyperion.toggle().catch((e) => log.warn(`[action] ambilight toggle failed: ${errMsg(e)}`));
        break;
    }
  };
  inputRouter.on("action", onAction);
  /**
   * While the launcher is on screen, the yellow key of the TV remote opens its quick settings: the UI reacts to the
   * `remote_key` event below, so the key must not toggle the Ambilight as well. Other sources of that action
   * (hotkey, phone, a remapped key) are not affected.
   */
  const launcherHandlesKey = (action: GlobalAction, token: string): boolean =>
    action === ACTION_TOGGLE_AMBILIGHT &&
    token === CEC_YELLOW_KEY &&
    state.getState().active_app === "launcher" &&
    api.wsClientInfos().some((c) => c.protocol === 2 && c.clientKind === "launcher" && c.topics.has("events"));
  cec.on("action", (action, token, held) => {
    // A held BACK leaves YouTube for good; HOME only puts it into the background.
    if (held && state.getState().active_app === "youtube") {
      appManager.exit("youtube").catch((e) => log.error(`[action] closing youtube failed: ${errMsg(e)}`));
    } else if (!launcherHandlesKey(action, token)) onAction(action);
  });
  // Physical activity: CEC remote keys and native global hotkeys (API / MQTT / UI are recorded at their entry).
  cec.on("action", () => activity.recordActivity("cec"));
  // Physical TV remote → automations (Home Assistant event entity). Phones have no use for it.
  cec.on("remote_key", (key) =>
    api.broadcastEvent(REMOTE_KEY_EVENT, { key, source: "cec" }, (c) => c.role !== "device"),
  );
  hotkeyListener.on("action", () => activity.recordActivity("hotkey"));
  // TV standby is a hard inhibitor until the TV wakes up again.
  cec.on("tv_standby", () => activity.setInhibitor("tv_standby", true, "TV in standby"));
  cec.on("tv_wake", () => {
    activity.setInhibitor("tv_standby", false);
    activity.recordActivity("cec");
  });

  // ---- error logging ------------------------------------------------------------
  appManager.on("focus-restored", () => log.info("[focus] restored"));
  cec.on("cec_error", (e) => log.warn(`[cec] ${e.message}`));
  vpn.on("vpn_error", (e) => log.warn(`[vpn] ${e.message}`));
  hyperion.on("hyperion_error", (e) => log.warn(`[hyperion] ${e.message}`));
  bluetooth.on("bluetooth_error", (e) => log.warn(`[bluetooth] ${e.message}`));
  media.on("media_error", (e) => log.warn(`[media] ${e.message}`));
  mqtt.on("mqtt_error", (e) => log.warn(`[mqtt] ${e.message}`));
  hotkeyAdapter?.on("hotkey_error", (e) => log.warn(`[hotkeys] ${e.message}`));

  // ---- lifecycle ----------------------------------------------------------------
  let quitting = false;
  /** Quit from the launcher: the regular stop (which also closes every app this daemon started). */
  const requestQuit = (): void => {
    if (quitting) return;
    quitting = true;
    log.info("[daemon] quit requested from the launcher, shutting down");
    setTimeout(() => void stop().then(() => options.onQuit?.()), QUIT_DELAY_MS);
  };

  let started: Promise<ListenInfo> | null = null;
  let stopping: Promise<void> | null = null;

  let offMpvSettings: (() => void) | null = null;
  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      const step = async (name: string, fn: () => unknown): Promise<void> => {
        try {
          await fn();
        } catch (e) {
          log.warn(`[shutdown] ${name}: ${errMsg(e)}`);
        }
      };
      await step("updates", () => updates.stop());
      await step("downloads", () => downloads.dispose());
      // Gives the light behind the TV back while Hyperion is still connected.
      await step("ambient", () => ambient.dispose());
      await step("activity", () => activity.stop());
      await step("hotkeys", () => hotkeyAdapter?.stop());
      await step("mdns", () => mdns.stop());
      // Its open connection would keep the server from closing.
      await step("twitch-player", () => twitchPlayer.stop());
      // Answers its held request, which would keep the server from closing.
      await step("youtube-bridge", () => youtubeBridge.revoke());
      await step("api", () => api.stop());
      await step("tls", () => tls?.stop());
      await step("pairing", () => pairing.close());
      await step("mqtt", () => mqtt.dispose());
      await step("mpv-download", () => {
        offMpvSettings?.();
        mpv.dispose();
      });
      // Reports the end of a running playback while the Jellyfin accounts are still there.
      await step("playback", () => jellyfin.player?.dispose());
      await step("trailers", () => trailers?.stop());
      await step("image-prefetch", () => imagePrefetcher?.stop());
      await step("photos", () => photos.stop());
      await step("image-index", () =>
        Promise.all([imageProxy.cache?.flush(), photos.imageCache?.flush(), jellyfinImages?.flush()]),
      );
      await step("twitch", () => twitch.stop());
      await step("music", () => {
        arbiter.stop();
        return music.stop();
      });
      await step("jellyfin", () => jellyfin.stop());
      await step("steam", () => steam.stop());
      await step("media", () => media.dispose());
      await step("bluetooth", () => bluetooth.dispose());
      await step("hyperion", () => hyperion.dispose());
      await step("vpn", () => vpn.dispose());
      await step("cec", () => cec.dispose());
      await step("input", () => {
        inputRouter.dispose();
        hotkeyListener.removeAllListeners();
      });
      await step("apps", () => appManager.dispose());
      if (ownsBroker) await step("broker", () => broker?.close());
      if (ownsWinHelper) await step("winhelper", () => winHelper?.stop?.());
      // Pending (debounced) settings changes must reach the disk before the process exits.
      await step("settings", () => settings.close());
      if (closeLogger) await step("logger", () => (log as Partial<StructuredLogger>).close?.());
    })();
    return stopping;
  };

  /**
   * After a successful handoff to `qp-updater`: `BYE { reason: "update" }` to every v2 client, then the regular
   * stop (flushes settings + paired devices, closes the broker client and the logger). The updater waits for this
   * process to exit before it installs anything.
   */
  shutdownForUpdate = async () => {
    log.info("[updates] handing over to qp-updater: closing client connections and stopping the daemon");
    try {
      await api.closeWithBye("update", { message: "QouchPotato wird aktualisiert", graceMs: 1000 });
    } catch (e) {
      log.warn(`[updates] BYE before update failed: ${errMsg(e)}`);
    }
    await stop();
    options.onUpdateShutdown?.();
  };

  /** Data dirs, install warnings and settings; problems are logged, never fatal for the start. */
  const prepareData = async (): Promise<void> => {
    for (const w of installContext.warnings) log.warn(`[install] ${w}`);
    try {
      for (const w of ensureDataDirs(installContext).warnings) log.warn(`[data] ${w}`);
    } catch (e) {
      log.warn(`[data] cannot create the data directories under ${installContext.dataDir}: ${errMsg(e)}`);
    }
    if (persistInstanceId) {
      const r = await loadOrCreateInstanceId(instanceIdFile, { generate: () => instanceId });
      for (const w of r.warnings) log.warn(`[install] ${w}`);
      if (r.id !== instanceId)
        log.warn(`[install] ${instanceIdFile} appeared during startup; using it after a restart`);
    }
    try {
      for (const w of await settings.load()) log.warn(`[settings] ${w}`);
    } catch (e) {
      log.warn(`[settings] loading failed, using defaults: ${errMsg(e)}`);
    }
    try {
      for (const w of await pairing.load()) log.warn(`[pairing] ${w}`);
    } catch (e) {
      log.warn(`[pairing] loading paired devices failed: ${errMsg(e)}`);
    }
  };

  const start = (): Promise<ListenInfo> => {
    if (stopping) return Promise.reject(new Error("Daemon is stopped"));
    started ??= (async () => {
      try {
        await prepareData();
        activity.recordActivity("startup");
        activity.start();
        cec.start();
        // Align state.vpn with reality (tunnel still running after a daemon restart); never fails the start.
        await vpn.reconcile().catch((e) => log.warn(`[vpn] startup reconciliation failed: ${errMsg(e)}`));
        await hyperion.start().catch((e) => log.warn(`[hyperion] start failed: ${errMsg(e)}`));
        await bluetooth.start().catch((e) => log.warn(`[bluetooth] start failed: ${errMsg(e)}`));
        await media.start().catch((e) => log.warn(`[media] start failed: ${errMsg(e)}`));
        mqtt.start();
        // Before anything can play: what a crash left of earlier seek previews.
        if (trickplay) {
          await sweepTrickplay(trickplay.dir).catch((e) => log.warn(`[trickplay] cleanup failed: ${errMsg(e)}`));
        }
        // After the settings were loaded: accounts, catalog provider and sockets.
        jellyfin.start();
        // Whoever has a Jellyfin account needs mpv: load it before the first „Abspielen“, without blocking the start.
        const prepareMpv = (accounts: number): void => {
          if (native && accounts > 0) void mpv.install();
        };
        prepareMpv(settings.get().jellyfin.accounts.length);
        offMpvSettings = settings.subscribe((now, before) => {
          if (before.jellyfin.accounts.length === 0) prepareMpv(now.jellyfin.accounts.length);
        });
        await steam.start();
        photos.start();
        await twitch.start();
        await music.start();
        arbiter.start();
        ambient.start();
        const info = await api.start();
        await tls?.start();
        logApiToken();
        // Background: probing the service name takes about a second and must neither delay nor fail the start.
        mdns
          .start({ instanceId, version: DAEMON_VERSION, host: info.host, port: info.port })
          .catch((e) => log.warn(`[mdns] advertising failed: ${errMsg(e)}`));
        startHotkeys();
        // Background: reading a large cache takes a moment, the first comparison follows 20 s later.
        trailers?.start().catch((e) => log.warn(`[trailers] start failed: ${errMsg(e)}`));
        imagePrefetcher?.start();
        // Reads the updater's result files and schedules the first release check (~2 min); never fails start.
        await updates.start().catch((e) => log.warn(`[updates] start failed: ${errMsg(e)}`));
        // Warm the capability cache in the background (HELLO_ACK / capabilities answer from it); never fails start.
        capabilities.probe().then(
          (r) =>
            !stopping &&
            log.info(
              `[capabilities] mode ${r.install_mode}: broker ${r.broker.reachable ? "reachable" : "unavailable"}, ` +
                `helper ${r.helper.reachable ? "reachable" : "unavailable"}, ` +
                `available: ${
                  Object.entries(r.capabilities)
                    .filter(([, c]) => c?.available)
                    .map(([k]) => k)
                    .join(", ") || "-"
                }`,
            ),
          (e: unknown) => !stopping && log.warn(`[capabilities] probe failed: ${errMsg(e)}`),
        );
        if (config.apps.launcher.auto_launch && options.autoLaunch !== false) {
          // Background: waiting for the kiosk window can take seconds and must neither delay nor fail the start.
          appManager.launch("launcher").catch((e) => log.error(`[launcher] auto-launch failed: ${errMsg(e)}`));
        }
        return info;
      } catch (e) {
        await stop();
        throw e;
      }
    })();
    return started;
  };

  /** Logs where the token comes from – only ever the source / file path, never the token itself. */
  const logApiToken = (): void => {
    for (const w of tokenInfo.warnings) log.warn(`[api] ${w}`);
    switch (tokenInfo.source) {
      case "env":
        log.info("[api] token authentication enabled for /api/v1/* and /ws (token from QOUCHPOTATO_API_TOKEN)");
        break;
      case "config":
        log.info("[api] token authentication enabled for /api/v1/* and /ws (token from server.auth_token)");
        break;
      case "secret_store":
        log.info(
          `[api] token authentication enabled for /api/v1/* and /ws (token from the ${secrets.backend} secret store)`,
        );
        break;
      case "file":
        log.info(
          tokenInfo.created
            ? `[api] generated a new API token, stored at ${tokenInfo.path}`
            : `[api] using the API token stored at ${tokenInfo.path}`,
        );
        log.info("[api] token authentication enabled for /api/v1/* and /ws");
        break;
      case "disabled":
        log.warn(
          "[api] AUTHENTICATION DISABLED (server.allow_insecure_no_auth: true) – anyone on the network can control this machine",
        );
        break;
    }
  };

  const startHotkeys = (): void => {
    if (!hotkeyAdapter) return;
    try {
      const { registered, failed } = hotkeyAdapter.start();
      if (registered.length > 0) log.info(`[hotkeys] registered ${registered.map((r) => r.name).join(", ")}`);
      if (failed.length > 0) {
        log.warn(`[hotkeys] could not register ${failed.map((f) => f.name).join(", ")} (in use or reserved)`);
      }
    } catch (e) {
      log.warn(`[hotkeys] native hotkeys disabled: ${errMsg(e)}`);
    }
  };

  return {
    config,
    simulate,
    state,
    appManager,
    inputRouter,
    inputInjector,
    hotkeyListener,
    hotkeyAdapter,
    cec,
    vpn,
    hyperion,
    bluetooth,
    media,
    player,
    mqtt,
    mdns,
    api,
    launcherScreen: { uiReady: () => api.launcherUiReady(), window: launcherWindow },
    apiToken: {
      source: tokenInfo.source,
      ...(tokenInfo.path !== undefined ? { path: tokenInfo.path } : {}),
      ...(tokenInfo.created !== undefined ? { created: tokenInfo.created } : {}),
    },
    installContext,
    instanceId,
    configPath,
    secrets,
    settings,
    pairing,
    mediaSigner,
    imageProxy,
    catalog,
    imagePrefetcher,
    steam,
    activity,
    broker,
    capabilities,
    updates,
    logger: log,
    diagnostics,
    start,
    stop,
  };
}

// ---------------------------------------------------------------------------
// bootstrapDaemon: async production wiring
// ---------------------------------------------------------------------------

export type BootstrapDaemonOptions = CreateDaemonOptions;

/**
 * Production entry point (used by the CLI): resolves the install context, creates the data directories (fatal
 * if impossible), the logger and the secret store, migrates the PR 03 token file into `api.master_token`,
 * resolves secrets with env > SecretStore > legacy YAML precedence and then creates the daemon.
 */
export async function bootstrapDaemon(options: BootstrapDaemonOptions = {}): Promise<QouchPotatoDaemon> {
  const env = options.env ?? process.env;
  const simulate = resolveSimulate(options);
  const ctx = contextFor(options, env);
  const dataDirs = ensureDataDirs(ctx);
  const ownsLogger = options.logger === undefined;
  const log: DaemonLogger = options.logger ?? defaultLogger(options, ctx, simulate, env);
  try {
    for (const w of dataDirs.warnings) log.warn(`[data] ${w}`);
    log.info(`[install] mode ${ctx.mode} (${ctx.modeSource}), data dir ${ctx.dataDir} (${ctx.dataDirSource})`);

    const configInfo = resolveConfigPath({ cliPath: options.configPath, env, dataDir: ctx.dirs });
    const config = options.config
      ? applyConfigDefaults(options.config)
      : loadConfig({ ...(configInfo.override ? { path: configInfo.override } : {}), warn: (m) => log.warn(m) });

    const secrets = options.secretStore ?? defaultSecretStore(options, ctx, log);
    if (secrets.backend === "dpapi") {
      // Plaintext files from a run without koffi are encrypted now and removed.
      try {
        const moved = await moveSecrets(new FileSecretStore(ctx.dirs.secrets, { platform: ctx.platform }), secrets);
        if (moved.length > 0) log.info(`[secrets] encrypted ${moved.join(", ")} with DPAPI (plaintext files removed)`);
      } catch (e) {
        log.warn(`[secrets] moving plaintext secrets into DPAPI failed: ${errMsg(e)}`);
      }
    }

    const resolvedApiToken = await resolveMasterToken({
      env,
      config,
      secrets,
      legacyFile: options.apiTokenFile ?? path.join(ctx.dirs.secrets, API_TOKEN_FILE_NAME),
      log,
      ...(options.apiTokenFs ? { fs: options.apiTokenFs } : {}),
    });

    // Stable appliance id: created once in <dataDir>/state/instance-id (memory-only simulate runs: ephemeral).
    let instanceId = options.instanceId;
    if (instanceId === undefined) {
      if (secrets.backend === "memory") {
        instanceId = randomUUID();
      } else {
        const r = await loadOrCreateInstanceId(instanceIdPath(ctx.dirs.state));
        for (const w of r.warnings) log.warn(`[install] ${w}`);
        if (r.source === "generated") log.info(`[install] generated instance id ${r.id}`);
        instanceId = r.id;
      }
    }

    // Signed media URLs: a persistent 256-bit key (generated once, never logged).
    let mediaSigningKey = options.mediaSigningKey;
    if (mediaSigningKey === undefined) {
      const media = await loadOrCreateMediaSigningKey(secrets, { env, warn: (m) => log.warn(m) });
      mediaSigningKey = media.key;
      if (media.source === "generated") {
        log.info(`[media] generated media.url_signing_key in the ${secrets.backend} secret store`);
      } else if (media.source === "ephemeral") {
        log.warn("[media] using an ephemeral media URL signing key (signed URLs stop working after a restart)");
      }
    }

    const secretValues: Partial<Record<SecretKey, string>> = {};
    for (const key of LEGACY_YAML_SECRET_KEYS) {
      if (key === "api.master_token") continue;
      const r = await resolveSecret(key, {
        env,
        store: secrets,
        legacyValue: readLegacyYamlSecret(config, key),
        legacyField: LEGACY_YAML_SECRET_FIELDS[key],
        warn: (m) => log.warn(m),
      });
      if (r.value) secretValues[key] = r.value;
    }

    return createDaemon({
      ...options,
      installContext: ctx,
      config,
      configPath: options.config ? (options.configPath ?? "(inline config)") : configInfo.path,
      logger: log,
      closeLoggerOnStop: options.closeLoggerOnStop ?? ownsLogger,
      secretStore: secrets,
      instanceId,
      resolvedApiToken,
      secretValues,
      mediaSigningKey,
    });
  } catch (e) {
    if (ownsLogger) await (log as StructuredLogger).close();
    throw e;
  }
}

interface ResolveMasterTokenOptions {
  env: NodeJS.ProcessEnv;
  config: QouchPotatoConfig;
  secrets: SecretStore;
  /** PR 03 token file (`<dataDir>/secrets/api-token`). */
  legacyFile: string;
  log: DaemonLogger;
  fs?: ApiTokenFs;
}

/**
 * Master token: `QOUCHPOTATO_API_TOKEN` > SecretStore `api.master_token` > legacy YAML `server.auth_token`
 * (warning) > generated token file (mirrored into the store). The PR 03 token file is migrated only when it was
 * the effective source under PR 03 rules (no YAML token, auth not disabled), so existing setups keep their token.
 */
async function resolveMasterToken(o: ResolveMasterTokenOptions): Promise<EffectiveApiToken> {
  const configToken = o.config.server.auth_token.trim();
  const allowInsecure = o.config.server.allow_insecure_no_auth;
  const store = o.secrets;
  if (!configToken && !allowInsecure) {
    try {
      const m = await migrateLegacyApiToken(store, o.legacyFile);
      if (m.status === "migrated") {
        o.log.info(`[secrets] migrated the API token from ${m.path} to api.master_token (legacy file kept)`);
      }
    } catch (e) {
      o.log.warn(`[secrets] migrating the API token file ${o.legacyFile} failed: ${errMsg(e)}`);
    }
  }

  const fromEnv = o.env[API_TOKEN_ENV]?.trim();
  if (fromEnv) return { token: fromEnv, source: "env", warnings: [] };

  let stored: string | null = null;
  try {
    stored = (await store.get("api.master_token"))?.trim() || null;
  } catch (e) {
    o.log.warn(`[secrets] reading api.master_token from the ${store.backend} store failed: ${errMsg(e)}`);
  }
  if (stored) {
    if (configToken && configToken !== stored) {
      o.log.warn("[secrets] server.auth_token in the config is ignored: api.master_token in the secret store wins");
    }
    return { token: stored, source: "secret_store", warnings: [] };
  }
  if (configToken) {
    o.log.warn(
      `[secrets] api.master_token is read from the plaintext YAML config (server.auth_token); ` +
        `move it to the secret store or set ${API_TOKEN_ENV}`,
    );
    return { token: configToken, source: "config", warnings: [] };
  }
  if (allowInsecure) return { token: "", source: "disabled", warnings: [] };

  // First start: generate the PR 03 token file (documented location for HA/scripts) and mirror it into the store.
  const file = loadOrCreateApiToken(o.legacyFile, o.fs ? { fs: o.fs } : {});
  try {
    await store.set("api.master_token", file.token);
  } catch (e) {
    o.log.warn(`[secrets] storing api.master_token in the ${store.backend} store failed: ${errMsg(e)}`);
  }
  return { token: file.token, source: "file", path: file.path, created: file.created, warnings: file.warnings };
}

/** Host name of a URL, or `undefined` for unparsable URLs. */
function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname || undefined;
  } catch {
    return undefined;
  }
}
