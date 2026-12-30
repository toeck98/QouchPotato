import { stat } from "node:fs/promises";
import path from "node:path";
import {
  CACHE_IMAGE_CATEGORIES,
  type CacheAction,
  type CacheActionResponse,
  type CacheCategory,
  type CacheCategorySummary,
  type CacheImageCategory,
  type CacheItem,
  type CacheItemsQuery,
  type CacheItemsResponse,
  type Settings,
} from "@qouchpotato/protocol";
import type { MediaUrlSigner } from "../../security/media-signer.js";
import type { CachedImage, DiskImageCache, ImageProxy } from "../image-proxy.js";
import type { MpvProvider } from "../mpv-provider.js";
import type { ReloadableTools, TrailerCache } from "../trailers/trailer-integration.js";
import type { CachedTrailer } from "../trailers/trailer-sync.js";

/**
 * What the daemon keeps on disk, for the cache menu: trailers, images and the loaded tools. Titles and previews of
 * what only PIN protected accounts have are left out unless `cache.show_protected_in_cache` is set.
 */

const PREVIEW_TTL_S = 3600;

export type CacheErrorCode = "not_found" | "unsupported_action" | "in_use" | "not_refreshable" | "not_reloadable";

export class CacheError extends Error {
  readonly status: number;
  constructor(
    readonly code: CacheErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CacheError";
    this.status = code === "not_found" ? 404 : code === "unsupported_action" ? 400 : 409;
  }
}

export interface CacheServiceOptions {
  imageProxy: ImageProxy;
  /** The Immich photos have a disk cache of their own; `null` = none. */
  photoCache: DiskImageCache | null;
  /**
   * The opt-in cache of the Jellyfin images. Read even while it is off: what it holds stays on disk until it is
   * deleted here.
   */
  jellyfinCache?: DiskImageCache | null;
  signer: MediaUrlSigner;
  settings: { get(): Settings };
  /** `null`: no trailers here. */
  trailers: TrailerCache | null;
  /** `<dataDir>/tools`, `null` = memory only. */
  toolsDir: string | null;
  /** ffmpeg, yt-dlp and deno; `null`: not loaded here. */
  trailerTools: ReloadableTools | null;
  mpv: Pick<MpvProvider, "reload" | "reloadable" | "status"> | null;
}

/** An item and what can be done with it. */
interface Entry {
  item: CacheItem;
  run(action: CacheAction): Promise<CacheActionResponse["status"]>;
}

/** An image with every cache that has a copy: switching the Jellyfin cache on or off can leave two. */
interface StoredImage {
  image: CachedImage;
  caches: DiskImageCache[];
}

const TOOLS = [
  { key: "ffmpeg", files: ["ffmpeg.exe", "ffprobe.exe"] },
  { key: "yt-dlp", files: ["yt-dlp.exe"] },
  { key: "deno", files: ["deno.exe"] },
  { key: "mpv", files: [path.join("mpv", "mpv.exe")] },
] as const;

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

const isImageCategory = (category: CacheCategory): category is CacheImageCategory =>
  (CACHE_IMAGE_CATEGORIES as readonly string[]).includes(category);

export class CacheService {
  constructor(private readonly options: CacheServiceOptions) {}

  async overview(): Promise<CacheCategorySummary[]> {
    const { imageProxy, photoCache, trailers } = this.options;
    const jellyfin = this.activeJellyfinCache();
    const images = await this.images();
    const summarize = (
      category: CacheCategory,
      entries: readonly { bytes: number; error: string | null }[],
      limits: Partial<CacheCategorySummary> = {},
    ): CacheCategorySummary => ({
      category,
      count: entries.filter((e) => e.error === null).length,
      bytes: entries.reduce((sum, e) => sum + e.bytes, 0),
      failed: entries.filter((e) => e.error !== null).length,
      limit_bytes: null,
      shared_limit: false,
      retention_days: null,
      ...limits,
    });
    const image = (category: CacheImageCategory): CacheCategorySummary => {
      const own = category === "immich_photos" ? photoCache : category === "jellyfin_images" ? jellyfin : null;
      return summarize(
        category,
        images
          .filter((i) => i.image.category === category)
          .map(({ image: { bytes, record } }) => ({ bytes, error: record?.error ?? null })),
        { limit_bytes: (own ?? imageProxy.cache)?.maxBytes ?? null, shared_limit: !own },
      );
    };
    const limits = trailers?.limits();
    const tools = (await this.tools()).filter(({ item }) => item.bytes > 0);
    return [
      summarize("trailers", trailers?.list() ?? [], {
        limit_bytes: limits?.bytes ?? null,
        retention_days: limits?.retentionDays ?? null,
      }),
      ...CACHE_IMAGE_CATEGORIES.map(image),
      summarize(
        "tools",
        tools.map(({ item }) => ({ bytes: item.bytes, error: null })),
      ),
    ];
  }

  async items(category: CacheCategory, query: CacheItemsQuery): Promise<Omit<CacheItemsResponse, "ok">> {
    const { offset, limit, search, sort, filter } = query;
    const all = await this.entries(category);
    const visible = all.filter(({ item }) => this.visible(item));
    const needle = search.toLocaleLowerCase("de");
    const value = (item: CacheItem): number => {
      if (sort === "size") return item.bytes;
      const at = sort === "date" ? item.created_at : (item.last_accessed_at ?? item.created_at);
      return at ? Date.parse(at) : 0;
    };
    const matching = visible
      .map(({ item }) => item)
      .filter((item) => filter === "all" || item.error !== null)
      .filter(
        (item) =>
          !needle ||
          [item.title, item.source, item.source_url, item.key].some((v) => v?.toLocaleLowerCase("de").includes(needle)),
      )
      .sort((a, b) => value(b) - value(a) || a.key.localeCompare(b.key));
    return {
      category,
      total: matching.length,
      offset,
      limit,
      hidden: all.length - visible.length,
      items: matching.slice(offset, offset + limit),
    };
  }

  async action(category: CacheCategory, key: string, action: CacheAction): Promise<CacheActionResponse["status"]> {
    const entry = (await this.entries(category)).find(({ item }) => item.key === key);
    // What is hidden cannot be probed either.
    if (!entry || !this.visible(entry.item)) throw new CacheError("not_found", "Unknown cache entry");
    if (!entry.item.actions.includes(action)) {
      if (category === "tools" && action === "refresh") {
        throw new CacheError("not_reloadable", "This tool is not loaded by QouchPotato");
      }
      throw new CacheError("unsupported_action", `"${action}" is not possible for this entry`);
    }
    return entry.run(action);
  }

  /** Empties a category, hidden entries included. Returns how many files were deleted. */
  async clear(category: CacheCategory): Promise<number> {
    if (category === "tools") throw new CacheError("unsupported_action", "Tools can only be loaded again");
    if (category === "trailers") return (await this.options.trailers?.clear()) ?? 0;
    let removed = 0;
    for (const { caches, image } of await this.images()) {
      if (image.category !== category) continue;
      if ((await this.removeImage(caches, image.key)) && !image.record?.error) removed += 1;
    }
    return removed;
  }

  // ---- internals ---------------------------------------------------------------

  private visible(item: CacheItem): boolean {
    return !item.protected || this.options.settings.get().cache.show_protected_in_cache;
  }

  /** `true` if no account without a PIN is known to have it. Without any PIN nothing is protected. */
  private protectedFor(profileIds: readonly string[] | null): boolean {
    const { accounts } = this.options.settings.get().jellyfin;
    if (!accounts.some((a) => a.pin_hash !== null)) return false;
    return !accounts.some((a) => a.pin_hash === null && profileIds?.includes(a.id));
  }

  private entries(category: CacheCategory): Promise<Entry[]> {
    if (category === "tools") return this.tools();
    if (isImageCategory(category)) return this.imageEntries(category);
    return Promise.resolve((this.options.trailers?.list() ?? []).map((t) => this.trailerEntry(t)));
  }

  /** `null` while the opt-in cache is off (or there is none). */
  private activeJellyfinCache(): DiskImageCache | null {
    if (!this.options.settings.get().cache.jellyfin_image_cache_enabled) return null;
    return this.options.jellyfinCache ?? null;
  }

  /** One entry per image; the cache in use comes first and names it. */
  private async images(): Promise<StoredImage[]> {
    const { imageProxy, photoCache, jellyfinCache } = this.options;
    const caches = new Set([this.activeJellyfinCache(), imageProxy.cache, jellyfinCache ?? null, photoCache]);
    const lists = await Promise.all(
      [...caches].filter((c) => c !== null).map(async (cache) => ({ cache, list: await cache.list() })),
    );
    const images = new Map<string, StoredImage>();
    for (const { cache, list } of lists) {
      for (const image of list) {
        const known = images.get(image.key);
        if (!known) {
          images.set(image.key, { image, caches: [cache] });
          continue;
        }
        known.caches.push(cache);
        // A file says more than a failed download elsewhere; the sizes of the copies add up.
        const best = known.image.record?.error && !image.record?.error ? image : known.image;
        known.image = { ...best, bytes: known.image.bytes + image.bytes };
      }
    }
    return [...images.values()];
  }

  /** `false`: a copy is in use and stays. */
  private async removeImage(caches: readonly DiskImageCache[], key: string): Promise<boolean> {
    const removed = await Promise.all(caches.map((cache) => cache.remove(key)));
    return removed.every(Boolean);
  }

  private async imageEntries(category: CacheImageCategory): Promise<Entry[]> {
    const { imageProxy, signer } = this.options;
    const images = (await this.images()).filter(({ image }) => image.category === category);
    return images.map(({ caches, image }): Entry => {
      const { key, record, bytes } = image;
      const provider = record?.provider ?? null;
      const ref = record?.ref ?? null;
      // What the provider knows now counts: somebody else may have got it meanwhile.
      const now = provider && ref ? imageProxy.describe(provider, ref) : null;
      const profileIds = now?.profileIds ?? record?.profile_ids ?? null;
      // Jellyfin images and files nobody knows the origin of may belong to an account.
      const personal = category !== "immich_photos" && (provider === null || provider === "jf");
      const reachable = provider !== null && ref !== null && imageProxy.hasProvider(provider);
      const failed = record?.error ?? null;
      return {
        item: {
          key,
          category,
          title: now?.title ?? record?.title ?? null,
          source: provider,
          source_url: record?.source_url ?? null,
          bytes,
          created_at: iso(image.createdAt),
          last_accessed_at: iso(image.lastAccessedAt),
          mime_type: image.mimeType,
          preview_url:
            reachable && !failed ? `${signer.buildSignedPath("img", provider, ref, PREVIEW_TTL_S)}&preview=1` : null,
          profile_ids: [...(profileIds ?? [])],
          protected: personal && this.protectedFor(profileIds),
          error: failed,
          actions: reachable ? ["delete", "refresh"] : ["delete"],
        },
        run: async (action) => {
          if (action === "delete") {
            if (!(await this.removeImage(caches, key))) throw new CacheError("in_use", "The file is in use");
            return "deleted";
          }
          if (!provider || !ref) throw new CacheError("not_refreshable", "Where the file came from is not known");
          await imageProxy.refresh(provider, ref);
          // A copy elsewhere would keep the old picture.
          const target = imageProxy.cacheFor(provider);
          const others = caches.filter((c) => c !== target);
          if (target) await this.removeImage(others, key);
          return "refreshed";
        },
      };
    });
  }

  private trailerEntry(trailer: CachedTrailer): Entry {
    const { key, titles, lane, error } = trailer;
    const ids = titles.map((t) => t.id);
    // Games have nothing to do with accounts. One protected title hides a file that several share: its name is in it.
    const hidden =
      titles.length > 0
        ? titles.some((t) => t.provider === "jellyfin" && this.protectedFor(t.profileIds))
        : lane !== "steam" && this.protectedFor(null);
    const profileIds = [...new Set(titles.flatMap((t) => t.profileIds ?? []))].sort();
    const remove = async (): Promise<void> => {
      if (!error && !(await this.options.trailers?.remove(key))) throw new CacheError("in_use", "The file is in use");
    };
    return {
      item: {
        key,
        category: "trailers",
        title: titles.flatMap((t) => t.name ?? []).join(", ") || null,
        source: lane,
        source_url: null,
        bytes: trailer.bytes,
        created_at: iso(trailer.createdAt),
        last_accessed_at: iso(trailer.servedAt),
        mime_type: error ? null : "video/mp4",
        preview_url: null,
        profile_ids: profileIds,
        protected: hidden,
        error,
        // A failed title has no file to delete; without a title nothing says what not to load again.
        actions: [
          ...(error ? [] : (["delete"] as const)),
          ...(titles.some((t) => t.wanted) ? (["refresh"] as const) : []),
          ...(titles.length > 0 ? (["block"] as const) : []),
        ],
      },
      run: async (action) => {
        if (action === "delete") {
          await remove();
          return "deleted";
        }
        if (action === "block") {
          // The choice first: nothing may load it again in between. A file in use goes with the next clean up.
          await this.options.trailers?.block(ids);
          if (!error) await this.options.trailers?.remove(key);
          return "blocked";
        }
        await remove();
        this.options.trailers?.reload(ids);
        return "refreshing";
      },
    };
  }

  private async tools(): Promise<Entry[]> {
    const { toolsDir, trailerTools, mpv } = this.options;
    if (!toolsDir) return [];
    const status = trailerTools?.status() ?? {};
    return Promise.all(
      TOOLS.map(async ({ key, files }): Promise<Entry> => {
        const stats = await Promise.all(files.map((file) => stat(path.join(toolsDir, file)).catch(() => null)));
        const bytes = stats.reduce((sum, s) => sum + (s?.size ?? 0), 0);
        const reloadable = key === "mpv" ? (mpv?.reloadable ?? false) : (trailerTools?.reloadable() ?? false);
        const error = (key === "mpv" ? mpv?.status().error : status[key]?.error) ?? null;
        const created = stats.find((s) => s !== null)?.mtimeMs ?? null;
        return {
          item: {
            key,
            category: "tools",
            title: key,
            source: (key === "mpv" ? null : status[key]?.version) ?? null,
            source_url: null,
            bytes,
            created_at: iso(created),
            last_accessed_at: null,
            mime_type: null,
            preview_url: null,
            profile_ids: [],
            protected: false,
            error,
            actions: reloadable ? ["refresh"] : [],
          },
          run: async () => {
            if (key !== "mpv") trailerTools?.reload(key);
            else if (!mpv?.reload()) throw new CacheError("not_reloadable", "mpv cannot be loaded again");
            return "refreshing";
          },
        };
      }),
    );
  }
}
