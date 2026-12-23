import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DaemonApiServer,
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
} from "./config/index.js";
import {
  ACTION_LAUNCH_JELLYFIN,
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
  type Win32HotkeyApi,
} from "./platform/win32-input.js";
import {
  FocusGuard,
  SimulatedWindowController,
  Win32WindowController,
  type WindowController,
} from "./platform/win32-window.js";
import {
  AppManager,
  SimulatedProcessRunner,
  type AppManagerOptions,
  type ProcessRunner,
} from "./services/app-manager.js";
import {
  BluetoothService,
  SimulatedBluetoothAdapter,
  WindowsBluetoothAdapter,
  type BluetoothAdapter,
} from "./services/bluetooth.js";
import { CecSimplinkService, type CecProcessRunner } from "./services/cec-simplink.js";
import { HomeAssistantMqttService, type MqttClientFactory } from "./services/ha-mqtt.js";
import { HyperionAmbilightService, type HyperionTransport } from "./services/hyperion-ambilight.js";
import {
  JellyfinMediaAdapter,
  MediaBridgeService,
  SimulatedMediaAdapter,
  WindowsSmtcAdapter,
  type MediaTelemetryAdapter,
} from "./services/media-bridge.js";
import { NordVpnService, type CommandResult, type CommandRunner, type FetchLike } from "./services/vpn-nordvpn.js";
import { resolveEffectiveApiToken, type ApiTokenFs, type ApiTokenSource } from "./security/api-token.js";
import { StateStore } from "./state/state-store.js";
import type { AppId } from "./state/types.js";

/**
 * Daemon runtime: creates the platform adapters and wires every service together.
 * `createDaemon()` has no side effects until `start()` is called – except loading (on first run: creating) the
 * API token file, because the API server and the kiosk launcher URL need the token up front.
 */

export interface DaemonLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface CreateDaemonOptions {
  /** Config override file (default: env `QOUCHPOTATO_CONFIG`, else only `config/default.yaml`). */
  configPath?: string;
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
}

export interface QouchPotatoDaemon {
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
  readonly api: DaemonApiServer;
  /** Where the effective API token came from (the token itself is deliberately not exposed). */
  readonly apiToken: { readonly source: ApiTokenSource; readonly path?: string; readonly created?: boolean };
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

export function createDaemon(options: CreateDaemonOptions = {}): QouchPotatoDaemon {
  const log: DaemonLogger = options.logger ?? {
    info: (m) => console.log(m),
    warn: (m) => console.warn(m),
    error: (m) => console.error(m),
  };
  const configPath = options.configPath ?? process.env["QOUCHPOTATO_CONFIG"];
  const loadedConfig: QouchPotatoConfig = options.config
    ? applyConfigDefaults(options.config)
    : loadConfig(configPath ? { path: configPath } : {});
  // QOUCHPOTATO_JELLYFIN_API_KEY overrides media.jellyfin.api_key (copy: the caller's config stays untouched).
  const jellyfinKeyEnv = (options.env ?? process.env)["QOUCHPOTATO_JELLYFIN_API_KEY"]?.trim();
  const config: QouchPotatoConfig = jellyfinKeyEnv
    ? {
        ...loadedConfig,
        media: {
          ...loadedConfig.media,
          jellyfin: { ...loadedConfig.media.jellyfin, api_key: jellyfinKeyEnv },
        },
      }
    : loadedConfig;
  const simulate = options.simulate ?? (isSimulateEnv() || process.platform !== "win32");
  const native = !simulate && process.platform === "win32";

  const state = new StateStore({
    vpn: { mode: config.vpn.mode },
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
  const tokenInfo = resolveEffectiveApiToken({
    configToken: config.server.auth_token,
    allowInsecureNoAuth: config.server.allow_insecure_no_auth,
    env: options.env ?? process.env,
    ...(options.apiTokenFile ? { tokenPath: options.apiTokenFile } : {}),
    ...(options.apiTokenFs ? { fs: options.apiTokenFs } : {}),
  });
  const apiToken = tokenInfo.token;

  // ---- services ---------------------------------------------------------------
  const focusGuard = new FocusGuard(windows);
  const appManager = new AppManager({
    config,
    state,
    windows,
    focusGuard,
    ...(appRunner ? { runner: appRunner } : {}),
    options: {
      ...options.appOptions,
      // The kiosk launcher needs the token for its REST/WebSocket calls (the UI then keeps it in localStorage).
      launcherUrl: options.appOptions?.launcherUrl ?? withTokenQuery(config.apps.launcher.url, apiToken),
    },
  });

  const hotkeyListener = new GlobalHotkeyListener(config.keymaps.global_intercept_keys);
  const inputRouter = new InputRouter({ injector: inputInjector, hotkeys: hotkeyListener });

  // Native global hotkeys for physical Bluetooth remotes (VK_BROWSER_HOME, …). Lazy: koffi is only loaded in
  // start(), so a missing koffi merely disables the hotkeys with a warning.
  const hotkeyApi =
    options.hotkeyApi !== undefined ? options.hotkeyApi : native ? () => createKoffiWin32HotkeyApi() : null;
  const hotkeyAdapter = hotkeyApi ? new Win32GlobalHotkeyAdapter(hotkeyListener, { api: hotkeyApi }) : null;

  const cec = new CecSimplinkService(config, {
    state,
    injector: inputInjector,
    ...(options.cecRunner ? { runner: options.cecRunner } : {}),
  });

  const vpn = new NordVpnService(config, {
    state,
    onRestoreFocus: () => appManager.restoreFocus(),
    ...(options.vpnRunner ? { runner: options.vpnRunner } : !native ? { runner: new SimulatedVpnCommandRunner() } : {}),
    ...(options.vpnFetch ? { fetch: options.vpnFetch } : !native ? { fetch: simulatedVpnFetch } : {}),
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

  const mediaAdapters: MediaTelemetryAdapter[] = options.mediaAdapters ?? defaultMediaAdapters(config, native);
  const media = new MediaBridgeService(config, { state, adapters: mediaAdapters });

  const mqtt = new HomeAssistantMqttService(config, {
    state,
    handlers: {
      launchApp: (app) => appManager.launch(app),
      connectVpn: (country) => vpn.connect(country),
      disconnectVpn: () => vpn.disconnect(),
      applyAmbilight: (patch) => hyperion.applyState(patch),
      sendKey: (key) => inputRouter.routeKey(key),
      // Same behaviour as POST /api/v1/system/power { action: "tv_standby" }: put the TV to standby and switch
      // the LEDs off right away (the CEC STANDBY echo that follows is a no-op for the saved lighting).
      tvStandby: async () => {
        const ok = cec.standbyTv();
        if (ok) {
          try {
            await hyperion.handleTvStandby();
          } catch (e) {
            log.warn(`[hyperion] standby sync failed: ${errMsg(e)}`);
          }
        }
        return ok;
      },
      mediaTransport: (command) => media.sendTransport(command),
    },
    ...(options.mqttClientFactory ? { clientFactory: options.mqttClientFactory } : {}),
  });

  // The kiosk launcher URL's host (e.g. a custom host name) must pass the API's Host allow-list.
  const launcherHost = hostOf(config.apps.launcher.url);
  const api = new DaemonApiServer(
    {
      server: {
        ...config.server,
        auth_token: apiToken,
        allowed_hosts: [...config.server.allowed_hosts, ...(launcherHost ? [launcherHost] : [])],
      },
    },
    {
      ...options.apiOptions,
      state,
      apps: appManager,
      input: inputRouter,
      vpn,
      ambilight: hyperion,
      cec,
      bluetooth,
      power,
      staticUi: options.staticUi ?? defaultStaticUi(),
    },
  );

  // ---- global actions (Bluetooth remote / HID hotkeys / mobile remote / CEC) -----
  const launch = (app: AppId): void => {
    appManager.launch(app).catch((e) => log.error(`[action] launching ${app} failed: ${errMsg(e)}`));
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
      case ACTION_TOGGLE_AMBILIGHT:
        hyperion.toggle().catch((e) => log.warn(`[action] ambilight toggle failed: ${errMsg(e)}`));
        break;
    }
  };
  inputRouter.on("action", onAction);
  cec.on("action", onAction);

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
  let started: Promise<ListenInfo> | null = null;
  let stopping: Promise<void> | null = null;

  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      const step = async (name: string, fn: () => unknown): Promise<void> => {
        try {
          await fn();
        } catch (e) {
          log.warn(`[shutdown] ${name}: ${errMsg(e)}`);
        }
      };
      await step("hotkeys", () => hotkeyAdapter?.stop());
      await step("api", () => api.stop());
      await step("mqtt", () => mqtt.dispose());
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
    })();
    return stopping;
  };

  const start = (): Promise<ListenInfo> => {
    if (stopping) return Promise.reject(new Error("Daemon is stopped"));
    started ??= (async () => {
      try {
        cec.start();
        // Align state.vpn with reality (tunnel still running after a daemon restart); never fails the start.
        await vpn.reconcile().catch((e) => log.warn(`[vpn] startup reconciliation failed: ${errMsg(e)}`));
        await hyperion.start().catch((e) => log.warn(`[hyperion] start failed: ${errMsg(e)}`));
        await bluetooth.start().catch((e) => log.warn(`[bluetooth] start failed: ${errMsg(e)}`));
        await media.start().catch((e) => log.warn(`[media] start failed: ${errMsg(e)}`));
        mqtt.start();
        const info = await api.start();
        logApiToken();
        startHotkeys();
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
    mqtt,
    api,
    apiToken: {
      source: tokenInfo.source,
      ...(tokenInfo.path !== undefined ? { path: tokenInfo.path } : {}),
      ...(tokenInfo.created !== undefined ? { created: tokenInfo.created } : {}),
    },
    start,
    stop,
  };
}

/** Host name of a URL, or `undefined` for unparsable URLs. */
function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname || undefined;
  } catch {
    return undefined;
  }
}
