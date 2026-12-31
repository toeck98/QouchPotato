import type { JellyfinConfig } from "../../config/schema.js";
import type { SecretStore } from "../../core/secret-store.js";
import type { SettingsStore } from "../../core/settings-store.js";
import type { MediaUrlSigner } from "../../security/media-signer.js";
import type { StateStore } from "../../state/state-store.js";
import type { DiskImageCache, ImageProxy } from "../image-proxy.js";
import type { CatalogService } from "./catalog-service.js";
import {
  JellyfinAccountManager,
  type JellyfinSocketConstructor,
  type JellyfinTimers,
} from "./jellyfin-account-manager.js";
import { JellyfinClient, parseServerUrl } from "./jellyfin-client.js";
import { type JellyfinPlayerRouterOptions, JellyfinPlayerRouter, type JmpApps } from "./jellyfin-player-router.js";
import { JELLYFIN_IMAGE_PROVIDER, JellyfinProvider, type JellyfinPlayHandler } from "./jellyfin-provider.js";
import { QpJellyfinPlayer, type QpJellyfinPlayerOptions } from "./qp-jellyfin-player.js";

/** Wires client, accounts, catalog provider and players, and follows changes of the settings. */

export interface JellyfinIntegrationOptions {
  config: JellyfinConfig;
  settings: SettingsStore;
  secrets: SecretStore;
  state: StateStore;
  catalog: CatalogService;
  imageProxy: ImageProxy;
  /** The opt-in cache of the Jellyfin images, `null` while it is off. Asked for every image. */
  imageCache?: () => DiskImageCache | null;
  signer: MediaUrlSigner;
  instanceId: string;
  version: string;
  /** No network at all unless a `fetch` is injected: no requests, no WebSockets, no providers. */
  simulate?: boolean;
  fetch?: typeof fetch;
  webSocket?: JellyfinSocketConstructor | null;
  timers?: JellyfinTimers;
  now?: () => number;
  /** Replaces the built-in player routing (tests). */
  playHandler?: JellyfinPlayHandler;
  /** Enables playback: the built-in mpv player and Jellyfin Media Player. */
  player?: Pick<QpJellyfinPlayerOptions, "host" | "nextEpisode" | "setTimeout" | "clearTimeout" | "trickplay"> & {
    apps: JmpApps;
    /** Holds the per-account JMP profile directories. */
    dataDir: string;
    jmp?: Pick<JellyfinPlayerRouterOptions, "profileArgs" | "setTimeout" | "now">;
  };
  onSessions?: () => void;
  onToken?: (token: string) => void;
  log?: { warn(message: string): void };
}

export interface JellyfinIntegration {
  client: JellyfinClient;
  accounts: JellyfinAccountManager;
  provider: JellyfinProvider;
  /** `null` without {@link JellyfinIntegrationOptions.player}. */
  player: QpJellyfinPlayer | null;
  /** E7 routing and app start; `null` without {@link JellyfinIntegrationOptions.player}. */
  router: JellyfinPlayerRouter | null;
  start(): void;
  stop(): void;
}

export function createJellyfinIntegration(options: JellyfinIntegrationOptions): JellyfinIntegration {
  const { config, settings, catalog, imageProxy, log } = options;
  const offline = options.simulate === true && !options.fetch;
  const fetchImpl: typeof fetch | undefined = offline
    ? () => Promise.reject(new Error("Jellyfin is not contacted in simulate mode"))
    : options.fetch;
  // The launcher's settings win; an empty URL means "use the YAML config".
  const serverUrl = (): string => settings.get().jellyfin.server_url || config.server_url;

  const client = new JellyfinClient({
    serverUrl,
    deviceName: config.device_name,
    version: options.version,
    instanceId: options.instanceId,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });
  const webSocket = options.simulate && !options.webSocket ? null : options.webSocket;
  const accounts = new JellyfinAccountManager({
    settings,
    secrets: options.secrets,
    state: options.state,
    client,
    serverUrl,
    signer: options.signer,
    catalog,
    defaultAccount: config.default_account,
    ...(webSocket !== undefined ? { webSocket } : {}),
    ...(options.timers ? { timers: options.timers } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.onSessions ? { onSessions: options.onSessions } : {}),
    ...(options.onToken ? { onToken: options.onToken } : {}),
    ...(log ? { log } : {}),
  });
  const defaultNextEpisode = async (finished: { itemId: string; seriesId: string | null; accountId: string }) => {
    if (!finished.seriesId) return null;
    const owner = (await accounts.credentials()).find((c) => c.account.id === finished.accountId);
    if (!owner) return null;
    const episodes = await client.getEpisodesFrom(
      owner.account.user_id,
      owner.token,
      owner.deviceId,
      finished.seriesId,
      finished.itemId,
      2,
    );
    const next = episodes.find((e) => e.Id !== finished.itemId);
    if (!next) return null;
    return {
      accountId: finished.accountId,
      deviceId: owner.deviceId,
      itemId: next.Id,
      resume: false,
      positionTicks: 0,
    };
  };

  const player = options.player
    ? new QpJellyfinPlayer({
        ...options.player,
        nextEpisode: options.player.nextEpisode ?? defaultNextEpisode,
        accounts,
        client,
        signer: options.signer,
        catalog,
        onLeave: config.on_leave,
        ...(log ? { log } : {}),
      })
    : null;
  const router =
    options.player && player
      ? new JellyfinPlayerRouter({
          ...options.player.jmp,
          accounts,
          client,
          qp: player,
          apps: options.player.apps,
          dataDir: options.player.dataDir,
          config,
          // The launcher's choice wins over the YAML one.
          preference: () => {
            const mode = settings.get().jellyfin.player_mode;
            if (mode === "mpv") return "qp_mpv";
            return mode === "jmp" ? "jmp_remote" : config.player;
          },
          language: () => settings.get().ui.language,
          ...(log ? { log } : {}),
        })
      : null;
  const playHandler: JellyfinPlayHandler | undefined =
    options.playHandler ?? (router ? (request) => router.play(request) : undefined);
  const provider = new JellyfinProvider({
    accounts,
    client,
    signer: options.signer,
    config,
    dashboardMode: () => settings.get().jellyfin.dashboard_mode,
    language: () => settings.get().ui.language,
    ...(playHandler ? { playHandler } : {}),
    ...(options.imageCache ? { imageCache: options.imageCache } : {}),
    ...(log ? { log } : {}),
  });

  let registered = false;
  let images = false;
  let unsubscribe: (() => void) | null = null;

  const configured = (): boolean => {
    try {
      parseServerUrl(serverUrl());
      return !offline;
    } catch {
      return false;
    }
  };

  const sync = (): void => {
    const hasServer = configured();
    const enabled = hasServer && (settings.get().jellyfin.enabled || config.enabled);
    if (hasServer !== images) {
      images = hasServer;
      if (hasServer) imageProxy.registerProvider(JELLYFIN_IMAGE_PROVIDER, provider.imageProvider());
      else imageProxy.unregisterProvider(JELLYFIN_IMAGE_PROVIDER);
    }
    if (enabled !== registered) {
      registered = enabled;
      if (enabled) catalog.registerProvider(provider);
      else catalog.unregisterProvider(provider.id);
    }
  };

  return {
    client,
    accounts,
    provider,
    player,
    router,
    start() {
      accounts.start();
      unsubscribe ??= settings.subscribe(sync);
      sync();
    },
    stop() {
      unsubscribe?.();
      unsubscribe = null;
      router?.dispose();
      accounts.stop();
    },
  };
}
