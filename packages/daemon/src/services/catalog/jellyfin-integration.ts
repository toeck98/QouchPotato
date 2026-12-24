import type { JellyfinConfig } from "../../config/schema.js";
import type { SecretStore } from "../../core/secret-store.js";
import type { SettingsStore } from "../../core/settings-store.js";
import type { MediaUrlSigner } from "../../security/media-signer.js";
import type { StateStore } from "../../state/state-store.js";
import type { ImageProxy } from "../image-proxy.js";
import type { CatalogService } from "./catalog-service.js";
import {
  JellyfinAccountManager,
  type JellyfinSocketConstructor,
  type JellyfinTimers,
} from "./jellyfin-account-manager.js";
import { JellyfinClient, parseServerUrl } from "./jellyfin-client.js";
import { JELLYFIN_IMAGE_PROVIDER, JellyfinProvider, type JellyfinPlayHandler } from "./jellyfin-provider.js";
import { QpJellyfinPlayer, type QpJellyfinPlayerOptions } from "./qp-jellyfin-player.js";

/** Wires client, accounts and catalog provider, and follows changes of the settings. */

export const JMP_PENDING_MESSAGE = "Jellyfin Media Player remote play arrives in a later update";

export interface JellyfinIntegrationOptions {
  config: JellyfinConfig;
  settings: SettingsStore;
  secrets: SecretStore;
  state: StateStore;
  catalog: CatalogService;
  imageProxy: ImageProxy;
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
  /** Enables the built-in mpv player (`player: auto | qp_mpv`). */
  player?: Pick<QpJellyfinPlayerOptions, "host" | "apps" | "nextEpisode" | "setTimeout" | "clearTimeout">;
  onSessions?: () => void;
  onToken?: (token: string) => void;
  log?: { warn(message: string): void };
}

export interface JellyfinIntegration {
  accounts: JellyfinAccountManager;
  provider: JellyfinProvider;
  /** `null` without {@link JellyfinIntegrationOptions.player}. */
  player: QpJellyfinPlayer | null;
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
    catalog,
    defaultAccount: config.default_account,
    ...(webSocket !== undefined ? { webSocket } : {}),
    ...(options.timers ? { timers: options.timers } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.onSessions ? { onSessions: options.onSessions } : {}),
    ...(options.onToken ? { onToken: options.onToken } : {}),
    ...(log ? { log } : {}),
  });
  const player = options.player
    ? new QpJellyfinPlayer({
        ...options.player,
        accounts,
        client,
        signer: options.signer,
        catalog,
        onLeave: config.on_leave,
        ...(log ? { log } : {}),
      })
    : null;
  /** The launcher's choice wins over the YAML one; `auto` uses the built-in player. */
  const useBuiltInPlayer = (): boolean => {
    const mode = settings.get().jellyfin.player_mode;
    return mode === "mpv" || (mode === "auto" && config.player !== "jmp_remote");
  };
  const playHandler: JellyfinPlayHandler | undefined =
    options.playHandler ??
    (player
      ? async (request) =>
          useBuiltInPlayer() ? player.play(request) : { ok: true, started: false, message: JMP_PENDING_MESSAGE }
      : undefined);
  const provider = new JellyfinProvider({
    accounts,
    client,
    signer: options.signer,
    config,
    dashboardMode: () => settings.get().jellyfin.dashboard_mode,
    language: () => settings.get().ui.language,
    ...(playHandler ? { playHandler } : {}),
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
    accounts,
    provider,
    player,
    start() {
      accounts.start();
      unsubscribe ??= settings.subscribe(sync);
      sync();
    },
    stop() {
      unsubscribe?.();
      unsubscribe = null;
      accounts.stop();
    },
  };
}
