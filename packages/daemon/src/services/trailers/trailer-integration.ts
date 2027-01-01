import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { TRAILER_MAX_OVERRIDES, type TrailerCodec } from "@qouchpotato/protocol";
import type { ApiTrailers } from "../../api/server.js";
import type { MetadataConfig, TrailersConfig } from "../../config/schema.js";
import type { SecretKey } from "../../core/secret-store.js";
import type { SettingsStore } from "../../core/settings-store.js";
import { ProcessToolRunner, type ToolName } from "../../platform/tool-runner.js";
import type { WinHelperClient } from "../../platform/win-helper-client.js";
import type { StateStore } from "../../state/state-store.js";
import type { ActivityTracker } from "../activity-tracker.js";
import type { CatalogService } from "../catalog/catalog-service.js";
import type { DownloadRegistry } from "../downloads.js";
import type { JellyfinIntegration } from "../catalog/jellyfin-integration.js";
import { JsonClient } from "../metadata/json-client.js";
import { MetadataService } from "../metadata/metadata-service.js";
import { pickTvDisplay } from "../player-host.js";
import { defaultFreeDiskBytes } from "../update-service.js";
import { ToolInstaller, type ToolStatus } from "./tool-installer.js";
import { TrailerIndex } from "./trailer-index.js";
import { TrailerPipeline } from "./trailer-pipeline.js";
import { TrailerResolver } from "./trailer-resolver.js";
import { TrailerStore } from "./trailer-store.js";
import { type CachedTrailer, TrailerSync } from "./trailer-sync.js";
import { searchYoutube } from "./youtube-search.js";

/** Builds the trailer downloads of the daemon. */

const IDLE_MS = 10 * 60_000;

export interface TrailerIntegrationOptions {
  config: TrailersConfig;
  metadata: MetadataConfig;
  settings: SettingsStore;
  state: StateStore;
  catalog: CatalogService;
  jellyfin: Pick<JellyfinIntegration, "client" | "accounts">;
  activity: ActivityTracker;
  helper: Partial<Pick<WinHelperClient, "getDisplayTopology">> | null;
  dirs: { trailers: string; ytDlp: string; tools: string };
  installDir: string;
  secret: (key: SecretKey) => Promise<string | null>;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  /** Where trailers and tools report their downloads. */
  downloads?: DownloadRegistry;
  log?: { info(message: string): void; warn(message: string): void };
}

export interface TrailerIntegration {
  api: ApiTrailers;
  sync: TrailerSync;
  store: TrailerStore;
  /** The trailers in the cache menu. */
  cache: TrailerCache;
  /** ffmpeg, yt-dlp and deno. */
  tools: ReloadableTools;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Operational summary for the diagnostics report. */
  summary(): Record<string, string | number | boolean | null>;
}

export interface TrailerCache {
  list(): CachedTrailer[];
  /** `false`: the file is in use. */
  remove(key: string): Promise<boolean>;
  reload(titleIds: readonly string[]): void;
  /** These titles get no trailer any more (`trailers.overrides`), so it does not come back. */
  block(titleIds: readonly string[]): Promise<void>;
  /** Returns how many files were deleted. */
  clear(): Promise<number>;
  limits(): { bytes: number; retentionDays: number };
}

export interface ReloadableTools {
  status(): Partial<Record<ToolName, ToolStatus>>;
  /** `false`: nothing is loaded here (not Windows, or `trailers.tools.auto_install` off). */
  reloadable(): boolean;
  /** Runs in the background. */
  reload(tool: ToolName): void;
}

export function createTrailerIntegration(options: TrailerIntegrationOptions): TrailerIntegration {
  const { config, settings, state, dirs, activity, helper, jellyfin } = options;
  const platform = options.platform ?? process.platform;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const logging = options.log ? { log: options.log } : {};
  const accounts = () => settings.get().jellyfin.accounts;

  const jobHost = path.join(options.installDir, "bin", "qp-winhelper.exe");
  const tools = new ProcessToolRunner({
    toolsDir: dirs.tools,
    platform,
    jobHost: platform === "win32" && existsSync(jobHost) ? jobHost : null,
    ...(options.env ? { env: options.env } : {}),
  });
  const metadata = new MetadataService({
    config: options.metadata,
    fetch: fetchImpl,
    secret: options.secret,
    languages: () => config.languages,
    kinocheck: () => settings.get().trailers.kinocheck,
    ...logging,
  });
  const steam = new JsonClient({
    name: "Steam store",
    fetch: fetchImpl,
    gapMs: 1500,
    limitPauseMs: 15 * 60_000,
    ...logging,
  });

  const idle = (): boolean =>
    activity.isIdleFor(IDLE_MS) || activity.getSnapshot().hard_inhibitors.some((h) => h.kind === "tv_standby");
  let displayHeight: number | null = null;
  let decoders: readonly TrailerCodec[] | null = null;
  const stopped = new AbortController();
  const store = new TrailerStore({
    dir: dirs.trailers,
    inspect: (file, lane) => pipeline.inspect(file, lane, dirs.trailers, stopped.signal),
    ...logging,
  });
  const pipeline: TrailerPipeline = new TrailerPipeline({
    config,
    tools,
    store,
    ytDlpCacheDir: dirs.ytDlp,
    decoders: () => decoders,
    displayHeight: () => displayHeight,
    heightLimit: () => settings.get().trailers.max_height,
    allowSoftwareEncoder: idle,
    fetch: fetchImpl,
  });
  const installer =
    platform === "win32" && config.tools.auto_install
      ? new ToolInstaller({
          dir: dirs.tools,
          fetch: fetchImpl,
          updateYtDlp: config.tools.update_yt_dlp,
          onYtDlpUpdated: () => sync.ytDlpUpdated(),
          ...(options.downloads ? { downloads: options.downloads, retry: () => sync.retryTools() } : {}),
          ...logging,
        })
      : null;
  const { tmdb, kinocheck, cinemeta, igdb } = options.metadata;
  const services = [tmdb.enabled, kinocheck.enabled, cinemeta.enabled, igdb.enabled];
  const sources = [config.languages, config.youtube.enabled, config.youtube.search, ...services];
  const resolver = new TrailerResolver({
    jellyfin,
    metadata,
    steam,
    youtube: config.youtube.enabled,
    language: () => settings.get().ui.language,
    maxHeight: () => pipeline.maxHeight(),
  });

  const sync: TrailerSync = new TrailerSync({
    config,
    settings: () => settings.get().trailers,
    accounts: () => ({
      ids: accounts()
        .filter((a) => a.trailers_enabled)
        .map((a) => a.id),
      all: settings.get().jellyfin.dashboard_mode === "all",
    }),
    catalog: options.catalog,
    state,
    resolver,
    search:
      config.youtube.enabled && config.youtube.search
        ? async (title, job) => {
            const query = await resolver.query(title);
            if (!query) return [];
            const search = { tools, cacheDir: dirs.ytDlp, languages: config.languages };
            return store.withTempDir((dir) => searchYoutube(query, { ...job, dir }, search));
          }
        : null,
    pipeline,
    store,
    ...(options.downloads ? { downloads: options.downloads } : {}),
    slowDown: () => settings.patch({ trailers: { pace: "gentle" } }, { flush: true }),
    index: new TrailerIndex({
      file: path.join(dirs.trailers, "titles.json"),
      sources: createHash("sha256").update(JSON.stringify(sources)).digest("hex").slice(0, 16),
      ...logging,
    }),
    tools: installer ? (signal) => installer.ensure(signal) : null,
    toolError: () =>
      Object.values(installer?.status() ?? {})
        .map(({ error }) => error)
        .find((e) => e !== null) ?? null,
    prepare: async () => {
      const topology = await helper?.getDisplayTopology?.().catch(() => null);
      // A TV that is off keeps the last known mode.
      displayHeight = (topology ? pickTvDisplay(topology)?.height : null) ?? displayHeight;
    },
    idle,
    freeBytes: () => defaultFreeDiskBytes(dirs.trailers),
    ...logging,
  });

  /** Replaces the choice made by hand for these titles; the oldest choices make room. */
  const choose = async (titles: readonly string[], video: string | null | undefined): Promise<void> => {
    const others = settings.get().trailers.overrides.filter((o) => !titles.includes(o.title));
    const chosen = video === undefined ? [] : titles.map((title) => ({ title, video }));
    const overrides = [...others, ...chosen].slice(-TRAILER_MAX_OVERRIDES);
    await settings.patch({ trailers: { overrides } }, { flush: true });
  };
  const reinstalling = new Set<ToolName>();

  let unsubscribe: (() => void) | null = null;
  return {
    cache: {
      list: () => sync.cached(),
      remove: (key) => sync.remove(key),
      reload: (ids) => sync.reload(ids),
      block: async (ids) => {
        await choose(ids, null);
        sync.dropped(ids);
      },
      clear: async () => {
        const before = store.entries().size;
        await sync.clear();
        return before - store.entries().size;
      },
      limits: () => {
        const { max_cache_gb, retention_days } = settings.get().trailers;
        return { bytes: Math.round(max_cache_gb * 1024 ** 3), retentionDays: retention_days };
      },
    },
    tools: {
      status: () => installer?.status() ?? {},
      reloadable: () => installer !== null,
      reload: (tool) => {
        if (!installer || reinstalling.has(tool)) return;
        reinstalling.add(tool);
        void installer
          .reinstall(tool, stopped.signal)
          .then((ok) => {
            if (ok && tool === "yt-dlp") sync.ytDlpUpdated();
          })
          .catch((e: unknown) => options.log?.warn(`[tools] reloading ${tool} failed: ${String(e)}`))
          .finally(() => reinstalling.delete(tool));
      },
    },
    api: {
      preview: async (itemId, codecs) => {
        if (codecs) decoders = codecs;
        const { status, key } = await sync.preview(itemId);
        const file = key ? store.get(key) : undefined;
        return key && file ? { status, file: { key, ...file } } : { status };
      },
      file: (key) => {
        const file = store.get(key);
        const filePath = store.pathOf(key);
        if (!file || !filePath) return null;
        store.touch(key);
        return { path: filePath, bytes: file.bytes, sha256: file.sha256 };
      },
      broken: (key) => sync.broken(key),
      item: async (itemId) => {
        const { title: _title, ...info } = await sync.describe(itemId);
        return info;
      },
      override: async (itemId, video) => {
        const { title } = await sync.describe(itemId);
        if (title === null) return null;
        await choose([title], video);
        sync.chosen(title, itemId);
        const { title: _title, ...info } = await sync.describe(itemId);
        return info;
      },
      sync: async (action) => {
        if (action === "refresh") sync.refresh();
        else if (action === "clear") await sync.clear();
        else sync.pause(action === "pause");
      },
      queue: () => sync.queue(),
      youtube: config.youtube.enabled,
      onReady: (listener) => {
        sync.on("ready", listener);
        return () => sync.off("ready", listener);
      },
    },
    sync,
    store,
    async start() {
      unsubscribe = settings.subscribe((now, before) => {
        const relevant = (s: typeof now) =>
          JSON.stringify([s.trailers, s.jellyfin.dashboard_mode, s.jellyfin.accounts.map((a) => a.trailers_enabled)]);
        if (relevant(now) !== relevant(before)) sync.refresh();
      });
      await sync.start();
    },
    async stop() {
      unsubscribe?.();
      stopped.abort();
      metadata.stop();
      steam.stop();
      await sync.stop();
    },
    summary() {
      const s = sync.status();
      const versions = Object.entries(installer?.status() ?? {});
      return {
        phase: s.phase,
        paused_by: s.paused_reasons.join(",") || null,
        ready: s.ready,
        queued: s.queued,
        failed: s.failed,
        youtube: s.youtube_breaker.state,
        youtube_reason: s.youtube_breaker.reason,
        youtube_pace: settings.get().trailers.pace,
        youtube_bot_checks: s.youtube_stats?.bot_checks ?? 0,
        youtube_rate_limits: s.youtube_stats?.rate_limits ?? 0,
        youtube_unsuitable: s.youtube_stats?.unsuitable ?? 0,
        disk_used_mb: s.disk_used_mb,
        tools: versions.map(([name, { version }]) => `${name} ${version ?? "-"}`).join(", ") || null,
        tool_error: versions.map(([, { error }]) => error).find((e) => e !== null) ?? null,
      };
    },
  };
}
