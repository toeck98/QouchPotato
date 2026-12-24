import type { QouchPotatoConfig } from "../../config/schema.js";
import type { WinHelperClient } from "../../platform/win-helper-client.js";
import type { FocusGuard } from "../../platform/win32-window.js";
import type { MediaUrlSigner } from "../../security/media-signer.js";
import type { StateStore } from "../../state/state-store.js";
import type { ActivityTracker } from "../activity-tracker.js";
import type { AppManager } from "../app-manager.js";
import type { ImageProxy } from "../image-proxy.js";
import { SteamGameWatcher, type SteamWatcherTimers } from "../steam-game-watcher.js";
import type { CatalogService } from "./catalog-service.js";
import { SteamAccountSwitcher, type SteamControl } from "./steam-account-switcher.js";
import { SteamLibrary, type SteamRegistry } from "./steam-local.js";
import { SteamOnline, type SteamOnlineOptions } from "./steam-online.js";
import { SteamProvider } from "./steam-provider.js";

/**
 * Wires the Steam library: catalog provider, artwork, online metadata, account list and the game watcher. Without
 * a Steam installation (Linux, simulate mode) nothing is registered; it is looked for again every few minutes.
 */

export const STEAM_SYNC_INTERVAL_MS = 5 * 60_000;

export interface SteamIntegrationOptions {
  config: QouchPotatoConfig["apps"]["steam"];
  state: StateStore;
  catalog: CatalogService;
  imageProxy: ImageProxy;
  signer: MediaUrlSigner;
  apps: Pick<AppManager, "launch" | "launchUri">;
  focusGuard: Pick<FocusGuard, "suspend" | "resume">;
  activity: Pick<ActivityTracker, "setInhibitor">;
  language: () => "de" | "en";
  /** Native helper; without `getSteamRunningAppId` no games are detected. */
  helper: Partial<Pick<WinHelperClient, "getSteamRunningAppId">> | null;
  registry?: SteamRegistry | null;
  /** Quits and starts the Steam client; `null`: no account switching. */
  control?: SteamControl | null;
  /** Access to the Steam Web API, the store and SteamGridDB. */
  online: Pick<SteamOnlineOptions, "fetch" | "secret" | "cacheDir" | "gapMs">;
  timers?: SteamWatcherTimers;
  now?: () => number;
  log?: { warn(message: string): void };
}

export interface SteamIntegration {
  library: SteamLibrary;
  provider: SteamProvider;
  online: SteamOnline;
  switcher: SteamAccountSwitcher;
  /** `null` while there is no Steam installation or no helper. */
  readonly watcher: SteamGameWatcher | null;
  start(): Promise<void>;
  /** Looks for the installation again and republishes the accounts. */
  sync(): Promise<void>;
  stop(): void;
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function createSteamIntegration(options: SteamIntegrationOptions): SteamIntegration {
  const { config, state, catalog, log } = options;
  const library = new SteamLibrary({
    config: config.library,
    registry: options.registry ?? null,
    ...(options.now ? { now: options.now } : {}),
    ...(log ? { log } : {}),
  });
  const returnTo = config.library.return_to;
  const online = new SteamOnline({
    ...options.online,
    config: config.library,
    language: options.language,
    onChanged: () => catalog.invalidate({ provider: "steam" }),
    ...(options.now ? { now: options.now } : {}),
    ...(log ? { log } : {}),
  });
  const registry = options.registry ?? null;
  const switcher = new SteamAccountSwitcher({
    mode: config.library.enabled ? config.library.account_switch : "off",
    library,
    registry: registry ?? { activeUser: async () => null },
    control: registry ? (options.control ?? null) : null,
    language: options.language,
    publish: (value) => state.setSteamSwitch(value),
    showProgress: async () => {
      if (state.getState().active_app === "steam") await options.apps.launch("launcher");
    },
    showSteam: () => options.apps.launchUri("steam", "steam://open/main"),
    hideSteam: async () => {
      if (state.getState().active_app === "steam") await options.apps.launch("launcher");
    },
    onSwitched: async () => {
      await sync();
      catalog.invalidate({ provider: "steam" });
    },
    ...(options.now ? { now: options.now } : {}),
    ...(log ? { log } : {}),
  });
  const provider = new SteamProvider({
    library,
    online,
    switcher,
    signer: options.signer,
    imageProxy: options.imageProxy,
    language: options.language,
    launch: (uri) => options.apps.launchUri("steam", uri),
  });

  let watcher: SteamGameWatcher | null = null;
  let registered = false;
  let stopped = false;
  let timer: unknown = null;
  const timers: SteamWatcherTimers = options.timers ?? {
    setTimeout: (fn, ms) => {
      const handle = setTimeout(fn, ms);
      handle.unref?.();
      return handle;
    },
    clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
  };

  const startWatcher = (): void => {
    const { helper } = options;
    if (watcher || typeof helper?.getSteamRunningAppId !== "function") return;
    watcher = new SteamGameWatcher({
      helper: {
        getSteamRunningAppId: () =>
          (helper.getSteamRunningAppId as NonNullable<typeof helper.getSteamRunningAppId>).call(helper),
      },
      state,
      focusGuard: options.focusGuard,
      activity: options.activity,
      describeGame: (appid) => provider.describeRunningGame(appid),
      returnTo,
      returnToApp: (target) =>
        target === "bigpicture"
          ? options.apps.launchUri("steam", config.bigpicture_uri)
          : options.apps.launch("launcher"),
      onGameExit: () => {
        library.invalidate();
        catalog.invalidate({ provider: "steam" });
      },
      timers,
      ...(options.now ? { now: options.now } : {}),
      ...(log ? { log } : {}),
    });
    watcher.start();
  };

  const sync = async (): Promise<void> => {
    library.invalidate();
    const { root, users } = await library.snapshot();
    if (stopped || !root) return;
    await online.load();
    provider.registerImages(root);
    if (!registered) {
      registered = true;
      catalog.registerProvider(provider);
    }
    const accounts = await provider.getAccountSummaries();
    if (stopped) return;
    state.setSteamAccounts(accounts);
    startWatcher();
    // In the background: the local library never waits for the network.
    void online.refresh(
      users.map((user) => user.steamId),
      () => provider.onlineTargets(),
    );
  };

  const safeSync = (): Promise<void> =>
    sync().catch((e) => log?.warn(`[steam] reading the library failed: ${errMsg(e)}`));

  const schedule = (): void => {
    timer = timers.setTimeout(() => {
      void safeSync().then(() => {
        if (!stopped) schedule();
      });
    }, STEAM_SYNC_INTERVAL_MS);
  };

  return {
    library,
    provider,
    online,
    switcher,
    get watcher() {
      return watcher;
    },
    async start() {
      if (!config.library.enabled || stopped) return;
      await safeSync();
      if (!stopped && timer === null) schedule();
    },
    sync,
    stop() {
      stopped = true;
      online.stop();
      switcher.stop();
      if (timer !== null) timers.clearTimeout(timer);
      timer = null;
      watcher?.stop();
      watcher = null;
    },
  };
}
