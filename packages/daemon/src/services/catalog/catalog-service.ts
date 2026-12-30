import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  CATALOG_PROVIDERS,
  type CatalogInvalidatedPayload,
  type CatalogItemDetail,
  type CatalogPlayRequest,
  type CatalogPlayResult,
  type CatalogProviderId,
  type CatalogResponse,
  type CatalogSection,
  type DashboardRow,
} from "@qouchpotato/protocol";

/**
 * Media catalog of the launcher shell v2: aggregates the dashboard rows of all registered providers (Jellyfin,
 * Steam, … register themselves in later PRs) behind `GET /api/v1/catalog/*` and `POST /api/v1/catalog/play`.
 *
 * - Providers are queried concurrently and isolated from each other: one that throws or hangs only loses its own
 *   rows. Such an incomplete result is cached for {@link CATALOG_PARTIAL_TTL_MS} only.
 * - Results are cached in memory per section and profile. `invalidate()` drops matching entries and emits
 *   `invalidated`, which the API server forwards to the UIs as `EVENT catalog_invalidated`.
 * - The ETag covers the content only (not `generated_at`): refreshed but unchanged content keeps its ETag.
 */

export interface CatalogProviderContext {
  profileId?: string;
  section: CatalogSection;
}

export interface CatalogPlayOptions {
  resume?: boolean;
  profileId?: string;
  confirm?: boolean;
  /** Stream indices the viewer picked (`subtitleIndex` -1: none) and the item they were picked for. */
  audioIndex?: number;
  subtitleIndex?: number;
  mediaItemId?: string;
}

export interface CatalogProvider {
  readonly id: CatalogProviderId;
  /** Sections this provider contributes to (absent: it is asked for every section). */
  readonly sections?: readonly CatalogSection[];
  rows(ctx: CatalogProviderContext): Promise<DashboardRow[]>;
  detail(itemId: string, ctx: { profileId?: string }): Promise<CatalogItemDetail | null>;
  play(itemId: string, opts: CatalogPlayOptions): Promise<CatalogPlayResult>;
  /** Forgets remembered artwork and changes the image addresses, so that clients load them again. */
  resetImages?(): void;
}

/** Item id prefix → owning provider. */
export const CATALOG_ID_PREFIXES: Readonly<Record<string, CatalogProviderId>> = Object.freeze({
  jf: "jellyfin",
  steam: "steam",
  tw: "twitch",
  ytm: "ytmusic",
});

export const CATALOG_ERROR_STATUS = Object.freeze({
  invalid_request: 400,
  not_found: 404,
  conflict: 409,
  provider_unavailable: 503,
});
export type CatalogErrorCode = keyof typeof CATALOG_ERROR_STATUS;

export class CatalogError extends Error {
  readonly status: number;

  constructor(
    readonly code: CatalogErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CatalogError";
    this.status = CATALOG_ERROR_STATUS[code];
  }
}

export const DEFAULT_CATALOG_TTL_MS = 60_000;
/** Cache time of a result that misses the rows of a failed provider. */
export const CATALOG_PARTIAL_TTL_MS = 10_000;
/** A provider that has not answered by then is treated as failed. */
export const CATALOG_PROVIDER_TIMEOUT_MS = 8_000;
/** Upper bound of cached section/profile combinations (`profile` is client input). */
export const CATALOG_MAX_CACHE_ENTRIES = 100;

export interface CatalogServiceEvents {
  invalidated: [payload: CatalogInvalidatedPayload];
}

export interface CatalogServiceOptions {
  /** Cache lifetime (default {@link DEFAULT_CATALOG_TTL_MS}). */
  ttlMs?: number;
  /** Clock in ms (tests). */
  now?: () => number;
  providerTimeoutMs?: number;
  log?: { warn(message: string): void };
}

export interface CatalogSectionResult {
  response: CatalogResponse;
  /** Strong entity tag including the quotes. */
  etag: string;
}

interface CacheScope {
  profileId: string | undefined;
  /** Providers asked for this entry (failed ones included). */
  providers: ReadonlySet<CatalogProviderId>;
}

interface CacheEntry extends CacheScope {
  result: CatalogSectionResult;
  expiresAt: number;
}

interface PendingEntry extends CacheScope {
  promise: Promise<CatalogSectionResult>;
}

/** Provider that owns an item id (`jf:…`, `steam:…`, `tw:…`, `ytm:…`), `null` for foreign ids. */
export function catalogProviderOf(itemId: string): CatalogProviderId | null {
  const colon = itemId.indexOf(":");
  if (colon <= 0 || colon === itemId.length - 1) return null;
  const prefix = itemId.slice(0, colon);
  return Object.hasOwn(CATALOG_ID_PREFIXES, prefix) ? (CATALOG_ID_PREFIXES[prefix] as CatalogProviderId) : null;
}

function etagOf(content: Omit<CatalogResponse, "generated_at">): string {
  const hash = createHash("sha256").update(JSON.stringify(content)).digest("base64url");
  return `"${hash}"`;
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class CatalogService extends EventEmitter<CatalogServiceEvents> {
  private readonly providers = new Map<CatalogProviderId, CatalogProvider>();
  private readonly cache = new Map<string, CacheEntry>();
  private readonly pending = new Map<string, PendingEntry>();
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly providerTimeoutMs: number;
  private readonly log: CatalogServiceOptions["log"];

  constructor(options: CatalogServiceOptions = {}) {
    super();
    this.ttlMs = options.ttlMs ?? DEFAULT_CATALOG_TTL_MS;
    this.now = options.now ?? Date.now;
    this.providerTimeoutMs = options.providerTimeoutMs ?? CATALOG_PROVIDER_TIMEOUT_MS;
    this.log = options.log;
  }

  /** Adds (or replaces) a provider and tells the UIs to re-fetch. */
  registerProvider(provider: CatalogProvider): void {
    if (!(CATALOG_PROVIDERS as readonly string[]).includes(provider.id)) {
      throw new TypeError(`unknown catalog provider "${String(provider.id)}"`);
    }
    this.providers.set(provider.id, provider);
    this.reset(provider.id);
  }

  unregisterProvider(id: CatalogProviderId): boolean {
    if (!this.providers.delete(id)) return false;
    this.reset(id);
    return true;
  }

  get providerIds(): CatalogProviderId[] {
    return CATALOG_PROVIDERS.filter((id) => this.providers.has(id));
  }

  /** Rows of a section (cached). Never rejects because of a provider. */
  getSection(section: CatalogSection, profileId?: string): Promise<CatalogSectionResult> {
    const key = `${section}:${profileId ?? "all"}`;
    const cached = this.cache.get(key);
    if (cached && this.now() < cached.expiresAt) return Promise.resolve(cached.result);
    const running = this.pending.get(key);
    if (running) return running.promise;

    const providers = this.providerIds
      .map((id) => this.providers.get(id) as CatalogProvider)
      .filter((p) => !p.sections || p.sections.includes(section));
    const scope: CacheScope = { profileId, providers: new Set(providers.map((p) => p.id)) };
    const promise = this.load(section, profileId, providers).then(({ content, complete }) => {
      const etag = etagOf(content);
      // Unchanged content keeps the previous document, so `generated_at` says when it really changed.
      const previous = this.cache.get(key)?.result;
      const result: CatalogSectionResult =
        previous?.etag === etag
          ? previous
          : { response: { ...content, generated_at: new Date(this.now()).toISOString() }, etag };
      // Invalidated while loading: the result may already be outdated, so it is returned but not cached.
      if (this.pending.get(key) === entry) {
        this.pending.delete(key);
        const ttl = complete ? this.ttlMs : Math.min(this.ttlMs, CATALOG_PARTIAL_TTL_MS);
        this.store(key, { ...scope, result, expiresAt: this.now() + ttl });
      }
      return result;
    });
    const entry: PendingEntry = { ...scope, promise };
    this.pending.set(key, entry);
    return promise;
  }

  /** Details of an item, `null` if the id is foreign, its provider is not connected or does not know it. */
  async getDetail(itemId: string, profileId?: string): Promise<CatalogItemDetail | null> {
    const id = catalogProviderOf(itemId);
    const provider = id ? this.providers.get(id) : undefined;
    if (!provider) return null;
    return provider.detail(itemId, profileId !== undefined ? { profileId } : {});
  }

  /** Starts playback through the owning provider. Throws {@link CatalogError}. */
  async play(req: CatalogPlayRequest): Promise<CatalogPlayResult> {
    const id = catalogProviderOf(req.id);
    if (!id) throw new CatalogError("not_found", "Unknown catalog item");
    const provider = this.providers.get(id);
    if (!provider) throw new CatalogError("provider_unavailable", `Catalog provider "${id}" is not connected`);
    return provider.play(req.id, {
      ...(req.resume !== undefined ? { resume: req.resume } : {}),
      ...(req.profile !== undefined ? { profileId: req.profile } : {}),
      ...(req.confirm !== undefined ? { confirm: req.confirm } : {}),
      ...(req.audio_track_index !== undefined ? { audioIndex: req.audio_track_index } : {}),
      ...(req.subtitle_track_index !== undefined ? { subtitleIndex: req.subtitle_track_index } : {}),
      ...(req.media_item_id !== undefined ? { mediaItemId: req.media_item_id } : {}),
    });
  }

  /**
   * Drops cached sections and emits `invalidated`. `provider` limits it to sections that provider contributes to,
   * `profile` to that profile (plus the profile-independent view, which may contain the same items).
   */
  invalidate(opts: CatalogInvalidatedPayload = {}): void {
    const { provider, profile } = opts;
    const matches = (scope: CacheScope): boolean =>
      (provider === undefined || scope.providers.has(provider)) &&
      (profile === undefined || scope.profileId === undefined || scope.profileId === profile);
    for (const map of [this.cache, this.pending] as Map<string, CacheScope>[]) {
      for (const [key, scope] of map) if (matches(scope)) map.delete(key);
    }
    this.emitInvalidated({
      ...(provider !== undefined ? { provider } : {}),
      ...(profile !== undefined ? { profile } : {}),
    });
  }

  /** Fetches everything again, with new image addresses where a provider supports that. */
  reloadImages(): void {
    for (const provider of this.providers.values()) provider.resetImages?.();
    this.invalidate();
  }

  /** The set of providers changed: no cached entry knows the new one, so everything goes. */
  private reset(provider: CatalogProviderId): void {
    this.cache.clear();
    this.pending.clear();
    this.emitInvalidated({ provider });
  }

  private emitInvalidated(payload: CatalogInvalidatedPayload): void {
    this.emit("invalidated", payload);
  }

  private store(key: string, entry: CacheEntry): void {
    this.cache.delete(key); // re-insert: the map's order is the eviction order
    this.cache.set(key, entry);
    for (const oldest of this.cache.keys()) {
      if (this.cache.size <= CATALOG_MAX_CACHE_ENTRIES) break;
      this.cache.delete(oldest);
    }
  }

  private async load(
    section: CatalogSection,
    profileId: string | undefined,
    providers: readonly CatalogProvider[],
  ): Promise<{ content: Omit<CatalogResponse, "generated_at">; complete: boolean }> {
    let complete = true;
    const rows = await Promise.all(
      providers.map(async (provider) => {
        try {
          const ctx: CatalogProviderContext = { section, ...(profileId !== undefined ? { profileId } : {}) };
          return await this.withTimeout(provider.rows(ctx));
        } catch (e) {
          complete = false;
          this.log?.warn(`[catalog] ${provider.id} failed for section "${section}": ${errMsg(e)}`);
          return [];
        }
      }),
    );
    return { content: { section, profile: profileId ?? null, rows: rows.flat() }, complete };
  }

  private async withTimeout<T>(work: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`no answer within ${this.providerTimeoutMs} ms`)),
        this.providerTimeoutMs,
      );
      timer.unref?.();
    });
    try {
      return await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }
}
