/**
 * Preloads and decodes large images (backdrops) before they are shown, so a crossfade never stutters or reveals a
 * half-loaded picture. At most {@link MAX_CONCURRENT_IMAGES} requests run at once; the most recent decoded images are
 * kept alive so going back to them is instant.
 */

export const MAX_CONCURRENT_IMAGES = 6;
export const DECODED_CACHE_SIZE = 40;
/** A request that hangs must not occupy one of the slots forever. */
export const IMAGE_TIMEOUT_MS = 20_000;

export class ImageLoadError extends Error {
  constructor(url: string, reason: string) {
    super(`image ${url}: ${reason}`);
    this.name = "ImageLoadError";
  }
}

interface Job {
  url: string;
  promise: Promise<void>;
  start: () => void;
  /** Callers that still want the image; a queued job nobody wants is dropped. */
  waiting: number;
}

export interface ImageLoaderOptions {
  maxConcurrent?: number;
  cacheSize?: number;
  timeoutMs?: number;
  createImage?: () => HTMLImageElement;
}

export class ImageLoader {
  private readonly maxConcurrent: number;
  private readonly cacheSize: number;
  private readonly timeoutMs: number;
  private readonly createImage: () => HTMLImageElement;
  /** Decoded images, least recently used first. */
  private readonly decoded = new Map<string, HTMLImageElement>();
  private readonly jobs = new Map<string, Job>();
  private queue: Job[] = [];
  private running = 0;

  constructor(options: ImageLoaderOptions = {}) {
    this.maxConcurrent = options.maxConcurrent ?? MAX_CONCURRENT_IMAGES;
    this.cacheSize = options.cacheSize ?? DECODED_CACHE_SIZE;
    this.timeoutMs = options.timeoutMs ?? IMAGE_TIMEOUT_MS;
    this.createImage = options.createImage ?? (() => new Image());
  }

  get activeCount(): number {
    return this.running;
  }

  get cachedCount(): number {
    return this.decoded.size;
  }

  /** Forgets every decoded picture, so that each one is requested again (also those that failed before). */
  reset(): void {
    this.decoded.clear();
  }

  /** True if the image is decoded already (and marks it as recently used). */
  has(url: string): boolean {
    const image = this.decoded.get(url);
    if (!image) return false;
    this.decoded.delete(url);
    this.decoded.set(url, image);
    return true;
  }

  /**
   * Resolves once the image can be painted; rejects if it cannot be loaded. Aborting only gives up this caller's
   * interest: a request that is running already is finished for the cache.
   */
  load(url: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(new ImageLoadError(url, "aborted"));
    if (this.has(url)) return Promise.resolve();
    const job = this.jobs.get(url) ?? this.enqueue(url);
    job.waiting++;
    if (!signal) return job.promise;
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        job.waiting--;
        this.dropIfUnwanted(job);
        reject(new ImageLoadError(url, "aborted"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      job.promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
  }

  private enqueue(url: string): Job {
    let start: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const job: Job = {
      url,
      start,
      waiting: 0,
      promise: started
        .then(() => this.fetchAndDecode(url))
        .then((image) => this.remember(url, image))
        .finally(() => {
          this.jobs.delete(url);
          this.running--;
          this.pump();
        }),
    };
    job.promise.catch(() => undefined); // every caller may have aborted
    this.jobs.set(url, job);
    this.queue.push(job);
    this.pump();
    return job;
  }

  private pump(): void {
    while (this.running < this.maxConcurrent) {
      // Latest first: the user has moved on from the older ones.
      const job = this.queue.pop();
      if (!job) return;
      this.running++;
      job.start();
    }
  }

  private dropIfUnwanted(job: Job): void {
    if (job.waiting > 0 || !this.queue.includes(job)) return;
    this.queue = this.queue.filter((j) => j !== job);
    this.jobs.delete(job.url);
  }

  private remember(url: string, image: HTMLImageElement): void {
    this.decoded.set(url, image);
    for (const oldest of this.decoded.keys()) {
      if (this.decoded.size <= this.cacheSize) break;
      this.decoded.delete(oldest);
    }
  }

  private async fetchAndDecode(url: string): Promise<HTMLImageElement> {
    const image = this.createImage();
    let timer: number | undefined;
    const loaded = new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new ImageLoadError(url, "could not be loaded"));
      timer = window.setTimeout(() => reject(new ImageLoadError(url, "timed out")), this.timeoutMs);
    });
    loaded.catch(() => undefined); // decode() may have failed first
    image.src = url;
    try {
      if (typeof image.decode === "function") {
        // decode() also rejects for pictures that can be painted fine (e.g. under memory pressure): then the plain
        // load event decides.
        await Promise.race([image.decode().catch(() => loaded), loaded.then(() => new Promise<never>(() => {}))]);
      } else {
        await loaded;
      }
      return image;
    } finally {
      window.clearTimeout(timer);
    }
  }
}

/** Shared by all backdrop stages, so the details page shows the picture its row has loaded before. */
export const backdropLoader = new ImageLoader();
