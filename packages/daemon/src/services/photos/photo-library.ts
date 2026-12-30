import { createHash, randomBytes } from "node:crypto";
import type {
  GalleryPhoto,
  ImmichConnectRequest,
  ImmichStatus,
  PhotoAlbum,
  PhotoGalleryQuery,
  PhotoGalleryResponse,
  PhotoOrder,
  PhotoPlaylistResponse,
  PhotoSelectionRequest,
  PhotoSlide,
} from "@qouchpotato/protocol";
import { type SecretStore, resolveSecret } from "../../core/secret-store.js";
import type { SettingsStore } from "../../core/settings-store.js";
import type { MediaUrlSigner } from "../../security/media-signer.js";
import { DiskImageCache, type ImageProvider, type ImageProxy } from "../image-proxy.js";
import { ImmichClient, type ImmichConnection, ImmichError, type ImmichPhoto, parseImmichUrl } from "./immich-client.js";

/**
 * The photos of the slideshow: those of the chosen Immich albums and today's memories, read again every half hour.
 * Clients never see the Immich server. The image proxy only serves photos of this list, those of the albums that were
 * opened in the gallery a moment ago, and covers of the albums, so nobody can walk through the whole library with it.
 */

export const IMMICH_IMAGE_PROVIDER = "immich";
export const MAX_PHOTOS = 20_000;
const REFRESH_MS = 30 * 60_000;
const RETRY_MS = 2 * 60_000;
const MAX_CACHE_BYTES = 1024 * 1024 * 1024;
const URL_TTL_S = 12 * 3600;
const URL_BUCKET_S = 3600;
/** Albums of the gallery kept in memory, and how long their list counts as fresh. */
const MAX_BROWSED = 3;
const BROWSED_TTL_MS = 10 * 60_000;
/** `<asset id>` = the photo, `<asset id>.s` = small, for album covers and the gallery grid. */
const IMAGE_REF = /^([0-9a-f-]{36})(\.s)?$/;

interface Photo extends ImmichPhoto {
  album: string | null;
  memoryYear: number | null;
}

/** An album opened in the gallery. */
interface Browsed {
  at: number;
  photos: Photo[];
  ids: Set<string>;
}

export interface PhotoLibraryOptions {
  settings: SettingsStore;
  secrets: SecretStore;
  imageProxy: ImageProxy;
  signer: MediaUrlSigner;
  /** `null`: no network, never connected (simulate mode). */
  fetch: typeof fetch | null;
  /** `null` = no disk cache. */
  cacheDir: string | null;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => NodeJS.Timeout;
  clearTimeout?: (handle: NodeJS.Timeout) => void;
  onKey?: (key: string) => void;
  log?: { warn(message: string): void };
}

const digest = (seed: string, id: string): string => createHash("sha1").update(`${seed}:${id}`).digest("hex");

const newestFirst = (photos: Iterable<Photo>): Photo[] =>
  [...photos].sort((a, b) => (b.takenAt ?? "").localeCompare(a.takenAt ?? "") || a.id.localeCompare(b.id));

export class PhotoLibrary {
  private readonly client: ImmichClient;
  private readonly cache: DiskImageCache | null;
  private readonly now: () => number;
  private photos = new Map<string, Photo>();
  private covers = new Set<string>();
  /** By album id, least recently used first. */
  private browsed = new Map<string, Browsed>();
  private readonly browsing = new Map<string, Promise<Browsed>>();
  /** Gallery order of all photos, valid for one revision. */
  private gallerySorted: { revision: number; photos: Photo[] } | null = null;
  /** Counts the lists: a sorted copy belongs to one of them. */
  private revision = 0;
  private sorted: { key: string; photos: Photo[] } | null = null;
  private connection: ImmichConnection | null = null;
  private version: string | null = null;
  private error: ImmichError | null = null;
  /** The photos match the settings. */
  private loaded = false;
  /** The key was seen to load an image. */
  private imagesChecked = false;
  private timer: NodeJS.Timeout | null = null;
  private unsubscribe: (() => void) | null = null;
  /** A newer load makes the results of older ones void. */
  private run = 0;

  constructor(private readonly options: PhotoLibraryOptions) {
    this.client = new ImmichClient(options.fetch ?? (() => Promise.reject(new Error("offline"))));
    this.cache = options.cacheDir
      ? new DiskImageCache(options.cacheDir, { maxBytes: MAX_CACHE_BYTES, category: "immich_photos" })
      : null;
    this.now = options.now ?? Date.now;
  }

  /** The disk cache of the photos, `null` without one. */
  get imageCache(): DiskImageCache | null {
    return this.cache;
  }

  /** After the settings were loaded. */
  start(): void {
    if (this.unsubscribe) return;
    this.options.imageProxy.registerProvider(IMMICH_IMAGE_PROVIDER, this.imageProvider());
    this.unsubscribe = this.options.settings.subscribe(({ immich }, { immich: before }) => {
      const moved = immich.server_url !== before.server_url || immich.enabled !== before.enabled;
      if (moved) this.forget();
      if (
        moved ||
        immich.memories_enabled !== before.memories_enabled ||
        immich.album_ids.join() !== before.album_ids.join()
      ) {
        this.loaded = false;
        void this.refresh();
      }
    });
    void this.refresh();
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.run++;
    this.schedule(null);
    this.options.imageProxy.unregisterProvider(IMMICH_IMAGE_PROVIDER);
  }

  status(): ImmichStatus {
    const { enabled, server_url } = this.options.settings.get().immich;
    const { error } = this;
    return {
      state: !enabled || !this.options.fetch ? "off" : error ? "error" : this.loaded ? "ready" : "loading",
      server_url,
      version: this.version,
      photos: this.photos.size,
      error: enabled && error ? { code: error.code, message: error.message } : null,
    };
  }

  /** Nothing is stored unless the server is an Immich and accepts the key. */
  async connect({ server_url, api_key }: ImmichConnectRequest): Promise<ImmichStatus> {
    if (!this.options.fetch) throw new ImmichError("not_configured");
    const baseUrl = parseImmichUrl(server_url);
    this.options.onKey?.(api_key);
    const { major } = await this.client.version(baseUrl);
    await this.client.albums({ baseUrl, apiKey: api_key }, major);
    // Album ids of another server mean nothing here.
    const same = this.options.settings.get().immich.server_url === baseUrl;
    await this.options.secrets.set("immich.api_key", `${new URL(baseUrl).origin} ${api_key}`);
    this.forget();
    const patch = { enabled: true, server_url: baseUrl, ...(same ? {} : { album_ids: [] }) };
    await this.options.settings.patch({ immich: patch }, { flush: true });
    // Reading a large library takes a while; the settings may have started it already.
    void this.refresh();
    return this.status();
  }

  async disconnect(): Promise<ImmichStatus> {
    this.forget();
    await this.options.secrets.delete("immich.api_key");
    const patch = { enabled: false, server_url: "", album_ids: [] };
    await this.options.settings.patch({ immich: patch }, { flush: true });
    await this.cache?.clear().catch(() => {});
    return this.status();
  }

  async albums(): Promise<PhotoAlbum[]> {
    const connection = await this.requireConnection();
    const { major } = await this.client.version(connection.baseUrl);
    const albums = await this.client.albums(connection, major);
    if (this.connection !== connection) throw new ImmichError("not_configured");
    this.covers = new Set(albums.flatMap((a) => a.coverId ?? []));
    const selected = this.options.settings.get().immich.album_ids;
    return albums.map(({ id, name, count, coverId }) => ({
      id,
      name,
      count,
      selected: selected.includes(id),
      cover_url: coverId ? this.sign(`${coverId}.s`) : null,
    }));
  }

  async select({ album_ids, memories }: PhotoSelectionRequest): Promise<ImmichStatus> {
    const patch = {
      ...(album_ids ? { album_ids: [...new Set(album_ids)] } : {}),
      ...(memories === undefined ? {} : { memories_enabled: memories }),
    };
    await this.options.settings.patch({ immich: patch }, { flush: true });
    return this.status();
  }

  playlist(query: { cursor?: string | undefined; n: number; order: PhotoOrder }): Omit<PhotoPlaylistResponse, "ok"> {
    const total = this.photos.size;
    if (total === 0) return { slides: [], cursor: null, total };
    let [seed, offset] = [randomBytes(4).toString("hex"), 0];
    if (query.cursor) {
      const [before, position] = query.cursor.split(".") as [string, string];
      // The list may have become shorter in the meantime: then the next round starts early.
      if (Number(position) < total) [seed, offset] = [before, Number(position)];
    }
    const slides = this.order(seed, query.order).slice(offset, offset + query.n);
    return { slides: slides.map((p) => this.slide(p)), cursor: `${seed}.${offset + slides.length}`, total };
  }

  /** One page of the gallery, newest first: an album, or without one every photo of the slideshow. */
  async gallery({ album, offset, n }: PhotoGalleryQuery): Promise<Omit<PhotoGalleryResponse, "ok">> {
    let photos: Photo[];
    if (album) {
      photos = (await this.browse(album)).photos;
    } else {
      if (this.gallerySorted?.revision !== this.revision) {
        this.gallerySorted = { revision: this.revision, photos: newestFirst(this.photos.values()) };
      }
      photos = this.gallerySorted.photos;
    }
    const page = photos
      .slice(offset, offset + n)
      .map((p): GalleryPhoto => ({ ...this.slide(p), thumb_url: this.sign(`${p.id}.s`) }));
    return { photos: page, offset, total: photos.length };
  }

  // ---- internals ---------------------------------------------------------------

  /** The photos of one album, read once for all of its pages. */
  private async browse(id: string): Promise<Browsed> {
    const known = this.browsed.get(id);
    if (known && this.now() - known.at < BROWSED_TTL_MS) {
      this.browsed.delete(id);
      this.browsed.set(id, known);
      return known;
    }
    let pending = this.browsing.get(id);
    if (!pending) {
      pending = this.readAlbum(id).finally(() => {
        if (this.browsing.get(id) === pending) this.browsing.delete(id);
      });
      this.browsing.set(id, pending);
    }
    return pending;
  }

  private async readAlbum(id: string): Promise<Browsed> {
    const connection = await this.requireConnection();
    const { major } = await this.client.version(connection.baseUrl);
    const album = (await this.client.albums(connection, major)).find((a) => a.id === id);
    if (!album) throw new ImmichError("not_found");
    const found = await this.client.albumPhotos(connection, major, id, MAX_PHOTOS);
    // Disconnected or moved to another server in the meantime.
    if (this.connection !== connection) throw new ImmichError("not_configured");
    const photos = newestFirst(found.map((photo) => ({ ...photo, album: album.name, memoryYear: null })));
    const browsed = { at: this.now(), photos, ids: new Set(photos.map((p) => p.id)) };
    this.browsed.delete(id);
    this.browsed.set(id, browsed);
    for (const oldest of this.browsed.keys()) {
      if (this.browsed.size <= MAX_BROWSED) break;
      this.browsed.delete(oldest);
    }
    return browsed;
  }

  /** Sorted by a hash of seed and id, so photos that come or go do not move the others. */
  private order(seed: string, order: PhotoOrder): Photo[] {
    const key = `${this.revision}:${seed}:${order}`;
    if (this.sorted?.key === key) return this.sorted.photos;
    const rank = (p: Photo): string => {
      if (order === "chronological") return `${p.takenAt ?? "9"}:${p.id}`;
      return (order === "memories_first" && p.memoryYear === null ? "1" : "0") + digest(seed, p.id);
    };
    const photos = [...this.photos.values()]
      .map((photo) => ({ photo, rank: rank(photo) }))
      .sort((a, b) => (a.rank < b.rank ? -1 : 1))
      .map(({ photo }) => photo);
    this.sorted = { key, photos };
    return photos;
  }

  private slide(p: Photo): PhotoSlide {
    const { id, width, height, thumbhash, city, country, latitude, longitude, album } = p;
    const more = { latitude, longitude, taken_at: p.takenAt, memory_year: p.memoryYear };
    return { id, url: this.sign(id), width, height, thumbhash, city, country, album, ...more };
  }

  /** Expiry aligned to the hour: the URL stays the same for a while and the browser can use its cache. */
  private sign(ref: string): string {
    const { signer } = this.options;
    return signer.buildSignedPath("img", IMMICH_IMAGE_PROVIDER, ref, URL_TTL_S - (signer.nowSec() % URL_BUCKET_S));
  }

  private forget(): void {
    this.run++;
    this.photos = new Map();
    this.covers = new Set();
    this.browsed = new Map();
    this.browsing.clear();
    this.revision++;
    this.connection = null;
    this.version = null;
    this.error = null;
    this.loaded = false;
    this.imagesChecked = false;
  }

  /** The configured server with its key. The key is stored with its server and never sent to another one. */
  private async requireConnection(): Promise<ImmichConnection> {
    if (this.connection) return this.connection;
    const { immich } = this.options.settings.get();
    if (!this.options.fetch || !immich.enabled || !immich.server_url) throw new ImmichError("not_configured");
    const baseUrl = parseImmichUrl(immich.server_url);
    const { run } = this;
    const { value, source } = await resolveSecret("immich.api_key", {
      store: this.options.secrets,
      ...(this.options.env ? { env: this.options.env } : {}),
      ...(this.options.log ? { warn: (m: string) => this.options.log?.warn(m) } : {}),
    });
    const [origin, stored] = value?.split(" ") ?? [];
    const apiKey = source === "env" ? value : origin === new URL(baseUrl).origin ? stored : null;
    if (!apiKey) throw new ImmichError("not_configured");
    this.options.onKey?.(apiKey);
    const connection = { baseUrl, apiKey };
    // The settings changed while the key was read.
    if (run !== this.run) throw new ImmichError("not_configured");
    this.connection = connection;
    return connection;
  }

  /** Reads everything again. Never rejects; after an error the photos known so far stay. */
  async refresh(): Promise<void> {
    const run = ++this.run;
    this.schedule(null);
    if (!this.options.fetch || !this.options.settings.get().immich.enabled) return;
    let error: ImmichError | null = null;
    try {
      const photos = await this.load(run);
      if (run !== this.run || !photos) return;
      this.photos = photos;
      this.revision++;
      this.loaded = true;
    } catch (e) {
      if (run !== this.run) return;
      error = e instanceof ImmichError ? e : new ImmichError("upstream_error");
      if (error.code !== this.error?.code) this.options.log?.warn(`[immich] reading the photos failed: ${error.code}`);
    }
    this.error = error;
    this.schedule(error ? RETRY_MS : REFRESH_MS);
  }

  private async load(run: number): Promise<Map<string, Photo> | null> {
    const connection = await this.requireConnection();
    const { major, text } = await this.client.version(connection.baseUrl);
    if (run !== this.run) return null;
    this.version = text;
    const { album_ids, memories_enabled } = this.options.settings.get().immich;
    const photos = new Map<string, Photo>();
    const none = (e: unknown): [] => {
      if (e instanceof ImmichError && e.code === "not_found") return [];
      throw e;
    };
    const today = new Date(this.now());
    const memories = memories_enabled ? await this.client.memories(connection, major, today).catch(none) : [];
    for (const { year, photos: found } of memories) {
      for (const photo of found) photos.set(photo.id, { ...photo, album: null, memoryYear: year });
    }
    const names = new Map(
      album_ids.length > 0 ? (await this.client.albums(connection, major)).map((a) => [a.id, a.name]) : [],
    );
    for (const id of album_ids) {
      // Deleted or no longer shared.
      const name = names.get(id);
      if (name === undefined) continue;
      if (run !== this.run) return null;
      const found = await this.client.albumPhotos(connection, major, id, MAX_PHOTOS - photos.size).catch(none);
      for (const photo of found) {
        photos.set(photo.id, { ...photo, album: name, memoryYear: photos.get(photo.id)?.memoryYear ?? null });
      }
      if (photos.size >= MAX_PHOTOS) break;
    }
    const [first] = photos.keys();
    // Lists work without the right to load images; say so now instead of showing a black screen later.
    if (first && !this.imagesChecked) {
      await this.client.checkImage(connection, first).catch((e) => {
        if (e instanceof ImmichError && e.code === "missing_permission") throw e;
      });
      this.imagesChecked = run === this.run;
    }
    return photos;
  }

  private schedule(ms: number | null): void {
    if (this.timer) (this.options.clearTimeout ?? clearTimeout)(this.timer);
    this.timer = ms === null ? null : (this.options.setTimeout ?? setTimeout)(() => void this.refresh(), ms);
    this.timer?.unref?.();
  }

  private imageProvider(): ImageProvider {
    const allowed = (ref: string): RegExpExecArray | null => {
      const match = IMAGE_REF.exec(ref);
      const id = match?.[1] ?? "";
      const listed = this.photos.has(id) || [...this.browsed.values()].some(({ ids }) => ids.has(id));
      return listed || (match?.[2] && this.covers.has(id)) ? match : null;
    };
    return {
      allowPrivateNetwork: true,
      allowedHosts: () => (this.connection ? [new URL(this.connection.baseUrl).hostname.replace(/^\[|\]$/g, "")] : []),
      cache: this.cache ?? false,
      accepts: (ref) => allowed(ref) !== null,
      describe: (ref) => {
        const id = IMAGE_REF.exec(ref)?.[1] ?? "";
        let photo = this.photos.get(id);
        for (const { photos, ids } of this.browsed.values()) {
          if (!photo && ids.has(id)) photo = photos.find((p) => p.id === id);
        }
        const parts = [photo?.album, photo?.city, photo?.takenAt?.slice(0, 10)].filter(Boolean);
        return parts.length > 0 ? { title: parts.join(" · ") } : null;
      },
      resolve: (ref) => {
        const match = allowed(ref);
        if (!match || !this.connection) return null;
        const { baseUrl, apiKey } = this.connection;
        const url = this.client.imageUrl(baseUrl, match[1] as string, match[2] ? "thumbnail" : "preview");
        return { url, headers: { "x-api-key": apiKey } };
      },
    };
  }
}
