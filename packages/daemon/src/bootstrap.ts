import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DaemonApiServer,
  WindowsSystemPowerController,
  type ListenInfo,
  type StaticUiOptions,
  type SystemPowerAction,
  type SystemPowerController,
} from "./api/server.js";
import { loadConfig, type QouchPotatoConfig } from "./config/index.js";
import {
  ACTION_LAUNCH_JELLYFIN,
  ACTION_LAUNCH_YOUTUBE,
  ACTION_SWITCH_TO_LAUNCHER,
  ACTION_TOGGLE_AMBILIGHT,
  ACTION_TOGGLE_VPN_OVERLAY,
  GlobalHotkeyListener,
  InputRouter,
  SimulatedInputInjector,
  Win32InputInjector,
  type GlobalAction,
  type InputInjector,
} from "./platform/win32-input.js";
import {
  FocusGuard,
  SimulatedWindowController,
  Win32WindowController,
  type WindowController,
} from "./platform/win32-window.js";
import { AppManager, type ProcessRunner } from "./services/app-manager.js";
import { CecSimplinkService, type CecProcessRunner } from "./services/cec-simplink.js";
import { HomeAssistantMqttService, type MqttClientFactory } from "./services/ha-mqtt.js";
import { HyperionAmbilightService } from "./services/hyperion-ambilight.js";
import { NordVpnService } from "./services/vpn-nordvpn.js";
import { StateStore } from "./state/state-store.js";

/**
 * Daemon runtime: creates the platform adapters and wires every service together.
 * `createDaemon()` has no side effects until `start()` is called.
 */

export interface DaemonLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface CreateDaemonOptions {
  /** Config override file (default: env `QOUCHPOTATO_CONFIG`, else only `config/default.yaml`). */
  configPath?: string;
  /** Already loaded config; skips `loadConfig` (mainly for tests). */
  config?: QouchPotatoConfig;
  /** Force simulated platform adapters (default: env `QOUCHPOTATO_SIMULATE=1` or any non-Windows OS). */
  simulate?: boolean;
  /** Static UI directories. Default: `packages/ui-launcher/dist` and `packages/ui-remote/dist` (if present). */
  staticUi?: StaticUiOptions;
  logger?: DaemonLogger;
  /** Adapter / transport overrides, mainly for tests. */
  windows?: WindowController;
  injector?: InputInjector;
  power?: SystemPowerController;
  appRunner?: ProcessRunner;
  cecRunner?: CecProcessRunner;
  hyperionFetch?: NonNullable<ConstructorParameters<typeof HyperionAmbilightService>[1]["fetch"]>;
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
  readonly cec: CecSimplinkService;
  readonly vpn: NordVpnService;
  readonly hyperion: HyperionAmbilightService;
  readonly mqtt: HomeAssistantMqttService;
  readonly api: DaemonApiServer;
  /** Starts CEC, Hyperion, MQTT and the API server. Resolves with the API's listen info. */
  start(): Promise<ListenInfo>;
  /** Stops and disposes everything in reverse order. Idempotent. */
  stop(): Promise<void>;
}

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

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function createDaemon(options: CreateDaemonOptions = {}): QouchPotatoDaemon {
  const log: DaemonLogger = options.logger ?? {
    info: (m) => console.log(m),
    warn: (m) => console.warn(m),
    error: (m) => console.error(m),
  };
  const configPath = options.configPath ?? process.env["QOUCHPOTATO_CONFIG"];
  const config = options.config ?? loadConfig(configPath ? { path: configPath } : {});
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

  // ---- services ---------------------------------------------------------------
  const focusGuard = new FocusGuard(windows);
  const appManager = new AppManager({
    config,
    state,
    windows,
    focusGuard,
    ...(options.appRunner ? { runner: options.appRunner } : {}),
  });

  const hotkeyListener = new GlobalHotkeyListener(config.keymaps.global_intercept_keys);
  const inputRouter = new InputRouter({ injector: inputInjector, hotkeys: hotkeyListener });

  const cec = new CecSimplinkService(config, {
    state,
    injector: inputInjector,
    ...(options.cecRunner ? { runner: options.cecRunner } : {}),
  });

  const vpn = new NordVpnService(config, { state, onRestoreFocus: () => appManager.restoreFocus() });

  const hyperion = new HyperionAmbilightService(config, {
    state,
    ...(options.hyperionFetch ? { fetch: options.hyperionFetch } : {}),
  });
  hyperion.attachCec(cec);
  hyperion.attachStateStore();

  const mqtt = new HomeAssistantMqttService(config, {
    state,
    handlers: {
      launchApp: (app) => appManager.launch(app),
      connectVpn: (country) => vpn.connect(country),
      disconnectVpn: () => vpn.disconnect(),
      applyAmbilight: (patch) => hyperion.applyState(patch),
      sendKey: (key) => inputRouter.routeKey(key),
      tvStandby: () => cec.standbyTv(),
    },
    ...(options.mqttClientFactory ? { clientFactory: options.mqttClientFactory } : {}),
  });

  const api = new DaemonApiServer(config, {
    state,
    apps: appManager,
    input: inputRouter,
    vpn,
    ambilight: hyperion,
    cec,
    power,
    staticUi: options.staticUi ?? defaultStaticUi(),
  });

  // ---- global actions (Bluetooth remote / HID hotkeys / mobile remote / CEC) -----
  const launch = (app: "launcher" | "youtube" | "jellyfin"): void => {
    appManager.launch(app).catch((e) => log.error(`[action] launching ${app} failed: ${errMsg(e)}`));
  };
  const onAction = (action: GlobalAction): void => {
    switch (action) {
      case ACTION_SWITCH_TO_LAUNCHER:
      case ACTION_TOGGLE_VPN_OVERLAY: // the VPN overlay lives in the launcher UI
        launch("launcher");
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
  mqtt.on("mqtt_error", (e) => log.warn(`[mqtt] ${e.message}`));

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
      await step("api", () => api.stop());
      await step("mqtt", () => mqtt.dispose());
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
        await hyperion.start().catch((e) => log.warn(`[hyperion] start failed: ${errMsg(e)}`));
        mqtt.start();
        return await api.start();
      } catch (e) {
        await stop();
        throw e;
      }
    })();
    return started;
  };

  return {
    config,
    simulate,
    state,
    appManager,
    inputRouter,
    inputInjector,
    hotkeyListener,
    cec,
    vpn,
    hyperion,
    mqtt,
    api,
    start,
    stop,
  };
}
