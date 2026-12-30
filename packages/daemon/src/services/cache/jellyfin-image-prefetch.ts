import { CATALOG_SECTIONS, type CatalogItem, type CatalogSection, type Settings } from "@qouchpotato/protocol";
import type { CatalogService } from "../catalog/catalog-service.js";
import { JELLYFIN_IMAGE_PROVIDER } from "../catalog/jellyfin-images.js";
import { DownloadError, type DownloadRef, type DownloadRegistry } from "../downloads.js";
import type { DiskImageCache, ImageProxy } from "../image-proxy.js";

/**
 * Fills the opt-in cache of the Jellyfin images (`cache.jellyfin_image_cache_enabled`): the pictures of the start page
 * and the sections, with `jellyfin_image_cache_smart_next` also those of the following episodes and films. It works
 * only while nobody uses the computer and reports itself as a download job.
 */

const MINUTE_MS = 60_000;

/** Time without any input until images are loaded ahead. */
export const IMAGE_PREFETCH_IDLE_MS = 2 * MINUTE_MS;

export const IMAGE_PREFETCH_TIMINGS = {
  startDelayMs: 30_000,
  pollMs: 30_000,
  /** Watching something changes the catalog all the time: do not compare after every change. */
  minDistanceMs: 5 * MINUTE_MS,
  resyncMs: 6 * 60 * MINUTE_MS,
};

/** Failed images in a row after which a run gives up: the server is probably gone. */
const MAX_FAILURES_IN_A_ROW = 5;
/**
 * Share of the limit one run fills at most, so that it does not evict what it has just loaded: what stays free is
 * larger than any single image.
 */
const FILL_SHARE = 0.9;
const GB = 1024 ** 3;
const IMAGE_PATH = `/img/v1/${JELLYFIN_IMAGE_PROVIDER}/`;
const JOB_ID = "jellyfin-images";

export const jellyfinImageCacheBytes = (settings: Settings): number =>
  Math.round(settings.cache.jellyfin_image_cache_max_gb * GB);

/** Reference of the image behind a signed address of the proxy, `null` for other addresses. */
function refOf(url: string | undefined): string | null {
  if (!url?.startsWith(IMAGE_PATH)) return null;
  const [path = ""] = url.slice(IMAGE_PATH.length).split("?");
  try {
    return decodeURIComponent(path) || null;
  } catch {
    return null;
  }
}

function refsOf({ images, accounts }: CatalogItem): string[] {
  const urls = [
    images.poster?.url,
    images.thumb?.url,
    images.backdrop?.url,
    images.logo?.url,
    ...(accounts ?? []).map((a) => a.avatar_url),
  ];
  return urls.map(refOf).filter((ref) => ref !== null);
}

export interface JellyfinImagePrefetcherOptions {
  cache: DiskImageCache;
  imageProxy: Pick<ImageProxy, "get" | "keep" | "hasProvider">;
  settings: { get(): Settings; subscribe(listener: () => void): () => void };
  catalog: Pick<CatalogService, "getSection" | "on" | "off">;
  /** What comes after what is being watched. */
  successors: () => Promise<readonly CatalogItem[]>;
  /** Nobody is there and nothing needs the computer. */
  idle: () => boolean;
  downloads?: DownloadRegistry;
  timings?: Partial<typeof IMAGE_PREFETCH_TIMINGS>;
  now?: () => number;
  log?: { warn(message: string): void };
}

export class JellyfinImagePrefetcher {
  private readonly timings: typeof IMAGE_PREFETCH_TIMINGS;
  private readonly now: () => number;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private stopped = false;
  /** Something changed since the last run. */
  private dirty = true;
  private lastRunAt = Number.NEGATIVE_INFINITY;
  /** The settings of the last look, to notice a change. */
  private applied = "";
  private unsubscribe: (() => void) | null = null;

  constructor(private readonly options: JellyfinImagePrefetcherOptions) {
    this.timings = { ...IMAGE_PREFETCH_TIMINGS, ...options.timings };
    this.now = options.now ?? Date.now;
  }

  start(): void {
    if (this.unsubscribe || this.stopped) return;
    this.options.catalog.on("invalidated", this.onInvalidated);
    this.unsubscribe = this.options.settings.subscribe(() => this.apply());
    this.apply();
    this.schedule(this.timings.startDelayMs);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.options.catalog.off("invalidated", this.onInvalidated);
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.running;
  }

  /** Runs if there is something to do and it is a good time. */
  tick(): Promise<void> {
    const since = this.now() - this.lastRunAt;
    const due = since >= this.timings.resyncMs || (this.dirty && since >= this.timings.minDistanceMs);
    return due && this.options.idle() ? this.run() : Promise.resolve();
  }

  /** Loads what is missing; `force`: somebody asked for it, so it does not wait for the computer to be idle. */
  run({ force = false }: { force?: boolean } = {}): Promise<void> {
    if (this.running) return this.running;
    if (this.stopped || !this.enabled) return Promise.resolve();
    this.running = this.load(force)
      .catch((e: unknown) => {
        const message = e instanceof Error ? e.message : String(e);
        this.options.log?.warn(`[jellyfin] loading images ahead failed: ${message}`);
        this.options.downloads?.set(this.ref(), { status: "failed", error: "Vorabladen fehlgeschlagen." }, this.retry);
      })
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  private get enabled(): boolean {
    return (
      this.options.settings.get().cache.jellyfin_image_cache_enabled &&
      this.options.imageProxy.hasProvider(JELLYFIN_IMAGE_PROVIDER)
    );
  }

  private readonly onInvalidated = (): void => {
    this.dirty = true;
  };

  private readonly retry = (): void => {
    // A throw keeps the job as it was; otherwise it would wait for a run that never comes.
    if (!this.enabled) throw new DownloadError("not_retryable", "Der Jellyfin-Bildcache ist gerade nicht aktiv.");
    void this.run({ force: true });
  };

  private apply(): void {
    const settings = this.options.settings.get();
    const { jellyfin_image_cache_enabled: enabled, jellyfin_image_cache_smart_next: smart } = settings.cache;
    const bytes = jellyfinImageCacheBytes(settings);
    const next = `${enabled} ${smart} ${bytes}`;
    if (next === this.applied) return;
    this.applied = next;
    void this.options.cache.setMaxBytes(bytes).catch(() => {});
    // Chosen just now: no reason to wait for the usual distance.
    this.dirty = true;
    this.lastRunAt = Number.NEGATIVE_INFINITY;
    // Nothing is left to report or to repeat.
    if (!enabled) this.options.downloads?.remove(JOB_ID);
  }

  private schedule(delayMs: number): void {
    this.timer = setTimeout(() => {
      void this.tick().finally(() => {
        if (!this.stopped) this.schedule(this.timings.pollMs);
      });
    }, delayMs);
    this.timer.unref?.();
  }

  private ref(done?: number, total?: number): DownloadRef {
    const count = total === undefined ? "" : `: ${done} von ${total}`;
    return { id: JOB_ID, kind: "jellyfin_images", title: `Jellyfin-Bilder vorab laden${count}` };
  }

  /** Every image that should be there, the most important first. */
  private async wanted(): Promise<string[]> {
    const { catalog, settings, successors } = this.options;
    const refs = new Set<string>();
    const add = (items: readonly CatalogItem[]): void => {
      for (const item of items) for (const ref of refsOf(item)) refs.add(ref);
    };
    // "home" is the first section: the start page comes first.
    const sections: readonly CatalogSection[] = CATALOG_SECTIONS;
    for (const section of sections) {
      const { response } = await catalog.getSection(section);
      add(response.rows.filter((row) => row.provider === "jellyfin").flatMap((row) => row.items));
    }
    if (settings.get().cache.jellyfin_image_cache_smart_next) add(await successors());
    return [...refs];
  }

  private async load(force: boolean): Promise<void> {
    const { cache, imageProxy, downloads, idle } = this.options;
    this.dirty = false;
    this.lastRunAt = this.now();
    const budget = cache.maxBytes * FILL_SHARE;
    let used = 0;
    const missing: string[] = [];
    const wanted = await this.wanted();
    if (wanted.length === 0) {
      // Most likely the server does not answer: look again soon, and do not call an earlier failure solved.
      this.dirty = true;
      if (downloads?.get(JOB_ID)) {
        const error = "Jellyfin liefert gerade keine Bilder.";
        downloads.set(this.ref(), { status: "failed", error }, this.retry);
      }
      return;
    }
    for (const ref of wanted) {
      // Keeping only what fits: the less important ones give way.
      if (used >= budget) break;
      const bytes = await imageProxy.keep(JELLYFIN_IMAGE_PROVIDER, ref);
      if (bytes === null) missing.push(ref);
      else used += bytes;
    }

    const total = missing.length;
    let done = 0;
    let failed = 0;
    let inARow = 0;
    let loaded = 0;
    const report = (status: "downloading" | "queued" | "completed" | "failed", error?: string): void => {
      downloads?.set(
        this.ref(done, total),
        {
          status,
          progressPct: total === 0 ? 100 : ((done + failed) / total) * 100,
          bytesDownloaded: loaded,
          bytesTotal: null,
          error: error ?? null,
        },
        this.retry,
      );
    };
    if (total === 0) {
      // A failure of an earlier run is over.
      if (downloads?.get(JOB_ID)?.status !== undefined) report("completed");
      return;
    }

    report("downloading");
    for (const ref of missing) {
      if (this.stopped || !this.enabled) {
        downloads?.remove(JOB_ID);
        return;
      }
      if (!force && !idle()) {
        // Goes on with what is still missing once the computer is free again.
        this.dirty = true;
        this.lastRunAt = Number.NEGATIVE_INFINITY;
        report("queued");
        return;
      }
      if (used >= budget) break;
      try {
        const { body } = await imageProxy.get(JELLYFIN_IMAGE_PROVIDER, ref, { touch: false });
        used += body.length;
        loaded += body.length;
        done++;
        inARow = 0;
      } catch {
        failed++;
        if (++inARow >= MAX_FAILURES_IN_A_ROW) break;
      }
      report("downloading");
    }
    // Switched off while the last image was loading.
    if (!this.enabled) downloads?.remove(JOB_ID);
    else if (failed === 0) report("completed");
    else report("failed", `${failed} von ${total} Bildern konnten nicht geladen werden.`);
  }
}
