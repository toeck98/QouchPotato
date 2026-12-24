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
import { SteamLibrary, type SteamRegistry } from "./steam-local.js";
import { SteamProvider } from "./steam-provider.js";

/**
 * Wires the local Steam library: catalog provider, artwork, account list in the state and the game watcher. Without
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
  timers?: SteamWatcherTimers;
  now?: () => number;
  log?: { warn(message: string): void };
}

export interface SteamIntegration {
  library: SteamLibrary;
  provider: SteamProvider;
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
  const provider = new SteamProvider({
    library,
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
    const { root } = await library.snapshot();
    if (stopped || !root) return;
    provider.registerImages(root);
    if (!registered) {
      registered = true;
      catalog.registerProvider(provider);
    }
    const accounts = await provider.getAccountSummaries();
    if (stopped) return;
    state.setSteamAccounts(accounts);
    startWatcher();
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
      if (timer !== null) timers.clearTimeout(timer);
      timer = null;
      watcher?.stop();
      watcher = null;
    },
  };
}
