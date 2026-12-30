import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { SteamLibraryConfig } from "../../config/schema.js";
import { atomicWriteFile } from "../../core/atomic-write.js";
import type { ImageProvider } from "../image-proxy.js";
import { readLimited } from "../metadata/json-client.js";
import { ARTWORK_KINDS, type ArtworkKind } from "./steam-local.js";

/**
 * Optional online data for the Steam library. Everything here only adds to the local library: without network, keys
 * or a public profile the dashboard shows what {@link SteamLibrary} finds on disk.
 *
 * - Web API (own key): the games an account owns. Needs a public "game details" privacy setting.
 * - Store (no key): description, controller support, release year and the artwork paths, 50 games per request.
 * - SteamGridDB (own key): artwork that neither the disk nor the store has, also for non-Steam games.
 *
 * Results are cached on disk. API keys are sent as headers only, so they cannot end up in a logged URL.
 */

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
export const OWNED_TTL_MS = 6 * HOUR_MS;
export const STORE_TTL_MS = 14 * DAY_MS;
export const GRID_TTL_MS = 30 * DAY_MS;
/** Pause of a service after a failure, after HTTP 429 and after a rejected key. */
const PAUSE_FAILURE_MS = 10 * 60_000;
const PAUSE_LIMIT_MS = HOUR_MS;
const PAUSE_REJECTED_MS = 6 * HOUR_MS;

const STORE_BATCH = 50;
/** SteamGridDB needs one request per image: the rest follows with the next refresh. */
const GRID_GAMES_PER_PASS = 100;
const REQUEST_GAP_MS = 750;
const REQUEST_TIMEOUT_MS = 10_000;
/** The details page waits for this one. */
const GENRES_TIMEOUT_MS = 2_500;
const MAX_JSON_BYTES = 16 * 1024 * 1024;
const MAX_OWNED_GAMES = 20_000;

const API = "https://api.steampowered.com";
const STORE = "https://store.steampowered.com";
const GRID = "https://www.steamgriddb.com/api/v2";
const ASSETS = "https://shared.steamstatic.com/store_item_assets/";
export const STEAM_ONLINE_IMAGE_HOSTS = ["shared.steamstatic.com", "*.steamgriddb.com"] as const;

const artworkSchema = z.object({
  hero: z.string().optional(),
  logo: z.string().optional(),
  poster: z.string().optional(),
  header: z.string().optional(),
});
type ArtworkUrls = z.infer<typeof artworkSchema>;

const ownedGameSchema = z.object({
  appid: z.number().int().positive().max(0xffffffff),
  name: z.string().min(1),
  playtime_forever: z.number().nonnegative().catch(0),
  playtime_2weeks: z.number().nonnegative().catch(0),
  /** Only sent for the account the key belongs to. */
  rtime_last_played: z.number().nonnegative().catch(0),
});
export type SteamOwnedGame = z.infer<typeof ownedGameSchema>;

const storeInfoSchema = z.object({
  at: z.number(),
  language: z.string(),
  description: z.string().optional(),
  controller: z.enum(["full", "partial"]).optional(),
  year: z.number().int().optional(),
  images: artworkSchema,
  genres: z.array(z.string()).optional(),
});
export type SteamStoreInfo = z.infer<typeof storeInfoSchema>;

const cacheSchema = z.object({
  version: z.literal(1),
  owned: z.record(z.string(), z.object({ at: z.number(), games: z.array(ownedGameSchema) })),
  store: z.record(z.string(), storeInfoSchema),
  grid: z.record(z.string(), z.object({ at: z.number(), images: artworkSchema })),
});

const ids = z.array(z.number()).catch([]);
const optionalText = z.string().optional().catch(undefined);
const storeItemSchema = z.object({
  appid: z.number().int().positive(),
  success: z.number(),
  basic_info: z.object({ short_description: optionalText }).optional().catch(undefined),
  categories: z.object({ controller_categoryids: ids }).optional().catch(undefined),
  release: z
    .object({ steam_release_date: z.number().optional(), original_release_date: z.number().optional() })
    .optional()
    .catch(undefined),
  assets: z
    .object({
      asset_url_format: z.string(),
      header: optionalText,
      library_capsule: optionalText,
      library_hero: optionalText,
      library_hero_2x: optionalText,
      raw_page_background: optionalText,
    })
    .optional()
    .catch(undefined),
});

export interface SteamOnlineTarget {
  appid: number;
  name: string;
  shortcut: boolean;
  /** Artwork that is not on disk. */
  missing: readonly ArtworkKind[];
}

type Service = "web_api" | "store" | "steamgriddb";
type KeyName = "steam.web_api_key" | "steamgriddb.api_key";

export interface SteamOnlineOptions {
  config: Pick<SteamLibraryConfig, "web_api" | "store" | "steamgriddb">;
  /** `null`: no network access (simulate mode). */
  fetch: typeof fetch | null;
  /** The configured API key, `null` without one. */
  secret: (key: KeyName) => Promise<string | null>;
  language: () => "de" | "en";
  /** Directory of the metadata cache; `null` = memory only. */
  cacheDir: string | null;
  /** New data arrived. */
  onChanged?: () => void;
  now?: () => number;
  /** Minimum distance of two requests to a service. */
  gapMs?: number;
  log?: { warn(message: string): void };
}

/** The service is paused, not configured or answered with an error; already logged. */
class ServiceUnavailable extends Error {}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const refOf = (url: string): string => createHash("sha256").update(url).digest("base64url").slice(0, 32);
const steamLanguage = (language: "de" | "en"): string => (language === "de" ? "german" : "english");

function storeImages(assets: z.infer<typeof storeItemSchema>["assets"]): ArtworkUrls {
  if (!assets || !/^steam\/apps\/\d+\/\$\{FILENAME\}(\?t=\d+)?$/.test(assets.asset_url_format)) return {};
  const url = (...files: (string | undefined)[]): string | undefined => {
    const file = files.find((f) => f && /^(?:[\w-]+\/)*[\w-]+\.(?:jpg|png|webp)$/.test(f));
    return file ? ASSETS + assets.asset_url_format.replace("${FILENAME}", () => file) : undefined;
  };
  const images: ArtworkUrls = {
    // The 2x hero is 3840 px wide: the backdrop of a 4K TV.
    hero: url(assets.library_hero_2x, assets.library_hero, assets.raw_page_background),
    poster: url(assets.library_capsule),
    header: url(assets.header),
  };
  return Object.fromEntries(Object.entries(images).filter(([, value]) => value));
}

const GRID_QUERIES: Readonly<Record<ArtworkKind, { path: string; dimensions?: string }>> = {
  hero: { path: "heroes" },
  logo: { path: "logos" },
  poster: { path: "grids", dimensions: "600x900" },
  header: { path: "grids", dimensions: "460x215,920x430" },
};

function isGridImage(value: unknown): value is string {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const { protocol, hostname } = new URL(value);
  return protocol === "https:" && hostname.endsWith(".steamgriddb.com");
}

export class SteamOnline {
  private readonly owned = new Map<string, { at: number; games: SteamOwnedGame[] }>();
  private readonly store = new Map<number, SteamStoreInfo>();
  private readonly grid = new Map<number, { at: number; images: ArtworkUrls }>();
  /** Image reference → URL: only URLs found by this class can be requested through the proxy. */
  private refs = new Map<string, string>();
  private readonly pausedUntil = new Map<Service, number>();
  private readonly nextRequest = new Map<Service, number>();
  private readonly abort = new AbortController();
  private readonly now: () => number;
  private loading: Promise<void> | null = null;
  private running: Promise<void> | null = null;

  constructor(private readonly options: SteamOnlineOptions) {
    this.now = options.now ?? Date.now;
  }

  ownedGames(steamId: string): readonly SteamOwnedGame[] {
    return this.owned.get(steamId)?.games ?? [];
  }

  storeInfo(appid: number): SteamStoreInfo | undefined {
    return this.store.get(appid);
  }

  /** Image reference for {@link imageProvider}. */
  artwork(appid: number, kind: ArtworkKind): string | undefined {
    const url = this.store.get(appid)?.images[kind] ?? this.grid.get(appid)?.images[kind];
    return url ? refOf(url) : undefined;
  }

  imageProvider(): ImageProvider {
    return {
      allowedHosts: STEAM_ONLINE_IMAGE_HOSTS,
      describe: (ref) => {
        const title = this.gameName(ref);
        return title ? { title } : null;
      },
      resolve: async (ref) => {
        await this.load();
        const url = this.refs.get(ref);
        return url && this.options.fetch ? { url } : null;
      },
    };
  }

  /** Reads the disk cache (once). */
  load(): Promise<void> {
    this.loading ??= this.readCache();
    return this.loading;
  }

  /**
   * Fetches whatever is missing or outdated; concurrent calls share one pass. `targets` is asked again after the
   * owned games are known. Never rejects.
   */
  refresh(steamIds: readonly string[], targets: () => Promise<readonly SteamOnlineTarget[]>): Promise<void> {
    if (!this.options.fetch || this.abort.signal.aborted) return Promise.resolve();
    this.running ??= this.runRefresh(steamIds, targets)
      .catch((e) => {
        if (!this.abort.signal.aborted) this.options.log?.warn(`[steam] refreshing online data failed: ${errMsg(e)}`);
      })
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  /** Genres for the details page; the store only has them one game at a time. */
  async genres(appid: number): Promise<string[]> {
    const info = this.store.get(appid);
    const language = this.options.language();
    if (info?.genres && info.language === language) return info.genres;
    if (!this.options.config.store.enabled) return [];
    try {
      const query = new URLSearchParams({ appids: String(appid), filters: "genres", l: steamLanguage(language) });
      const body = await this.request("store", `${STORE}/api/appdetails?${query}`, {}, GENRES_TIMEOUT_MS);
      const parsed = z
        .record(
          z.string(),
          z.object({
            data: z
              .object({ genres: z.array(z.object({ description: z.string() })) })
              .optional()
              .catch(undefined),
          }),
        )
        .safeParse(body);
      const genres = (parsed.data?.[String(appid)]?.data?.genres ?? []).map((g) => g.description).slice(0, 16);
      const current = this.store.get(appid);
      if (current?.language === language) current.genres = genres;
      return genres;
    } catch {
      return [];
    }
  }

  stop(): void {
    this.abort.abort();
  }

  // ---- refresh ---------------------------------------------------------------

  private async runRefresh(
    steamIds: readonly string[],
    targets: () => Promise<readonly SteamOnlineTarget[]>,
  ): Promise<void> {
    await this.load();
    const { config } = this.options;
    const step = async (enabled: boolean, work: () => Promise<boolean>): Promise<void> => {
      if (!enabled || this.abort.signal.aborted || !(await work()) || this.abort.signal.aborted) return;
      this.index();
      await this.writeCache();
      this.options.onChanged?.();
    };
    await step(config.web_api.enabled, () => this.refreshOwned(steamIds));
    await step(config.store.enabled, async () => this.refreshStore(await targets()));
    await step(config.steamgriddb.enabled, async () => this.refreshGrid(await targets()));
  }

  private async refreshOwned(steamIds: readonly string[]): Promise<boolean> {
    const only = this.options.config.web_api.steam_id;
    let changed = false;
    for (const known of [...this.owned.keys()]) {
      if (!steamIds.includes(known) || (only && known !== only)) changed = this.owned.delete(known) || changed;
    }
    for (const steamId of steamIds) {
      if ((only && steamId !== only) || this.isFresh(this.owned.get(steamId)?.at, OWNED_TTL_MS)) continue;
      const query = new URLSearchParams({
        steamid: steamId,
        include_appinfo: "true",
        include_played_free_games: "true",
      });
      const body = await this.tryRequest("web_api", `${API}/IPlayerService/GetOwnedGames/v1/?${query}`);
      if (body === undefined) break;
      const list = z.object({ response: z.object({ games: z.array(z.unknown()) }) }).safeParse(body).data?.response;
      if (!list) this.options.log?.warn("[steam] the game list of an account is empty or not public");
      const games = (list?.games ?? [])
        .slice(0, MAX_OWNED_GAMES)
        .flatMap((g) => ownedGameSchema.safeParse(g).data ?? []);
      this.owned.set(steamId, { at: this.now(), games });
      changed = true;
    }
    return changed;
  }

  private async refreshStore(targets: readonly SteamOnlineTarget[]): Promise<boolean> {
    const language = this.options.language();
    const wanted = new Set(targets.filter((t) => !t.shortcut).map((t) => t.appid));
    let changed = false;
    for (const known of [...this.store.keys()]) {
      if (!wanted.has(known)) changed = this.store.delete(known) || changed;
    }
    const stale = [...wanted].filter((appid) => {
      const info = this.store.get(appid);
      return info?.language !== language || !this.isFresh(info.at, STORE_TTL_MS);
    });
    for (let i = 0; i < stale.length; i += STORE_BATCH) {
      const batch = stale.slice(i, i + STORE_BATCH);
      const input = {
        ids: batch.map((appid) => ({ appid })),
        context: { language: steamLanguage(language), country_code: language === "de" ? "DE" : "US" },
        data_request: {
          include_assets: true,
          include_basic_info: true,
          include_categories: true,
          include_release: true,
        },
      };
      const query = new URLSearchParams({ input_json: JSON.stringify(input) });
      const body = await this.tryRequest("store", `${API}/IStoreBrowseService/GetItems/v1/?${query}`);
      if (body === undefined) break;
      const parsed = z.object({ response: z.object({ store_items: z.array(z.unknown()) }) }).safeParse(body);
      if (!parsed.success) {
        this.pause("store", PAUSE_LIMIT_MS, "unexpected answer");
        break;
      }
      const items = parsed.data.response.store_items.flatMap((item) => storeItemSchema.safeParse(item).data ?? []);
      for (const appid of batch) {
        const item = items.find((entry) => entry.appid === appid && entry.success === 1);
        const controller = item?.categories?.controller_categoryids ?? [];
        const released = item?.release?.original_release_date ?? item?.release?.steam_release_date;
        const description = item?.basic_info?.short_description?.trim().slice(0, 4000);
        // Games the store does not know are remembered too, so they are not asked for again and again.
        this.store.set(appid, {
          at: this.now(),
          language,
          images: storeImages(item?.assets),
          ...(description ? { description } : {}),
          ...(controller.includes(28)
            ? { controller: "full" as const }
            : controller.includes(18)
              ? { controller: "partial" as const }
              : {}),
          ...(released ? { year: new Date(released * 1000).getUTCFullYear() } : {}),
        });
      }
      changed = true;
    }
    return changed;
  }

  private async refreshGrid(targets: readonly SteamOnlineTarget[]): Promise<boolean> {
    const known = new Set(targets.map((t) => t.appid));
    let changed = false;
    for (const appid of [...this.grid.keys()]) {
      if (!known.has(appid)) changed = this.grid.delete(appid) || changed;
    }
    const wanted = targets
      .map((t) => ({ ...t, missing: t.missing.filter((kind) => !this.store.get(t.appid)?.images[kind]) }))
      .filter((t) => t.missing.length > 0 && !this.isFresh(this.grid.get(t.appid)?.at, GRID_TTL_MS))
      .slice(0, GRID_GAMES_PER_PASS);
    for (const target of wanted) {
      const images = await this.gridImages(target);
      if (!images) break;
      this.grid.set(target.appid, { at: this.now(), images });
      changed = true;
    }
    return changed;
  }

  /** `null`: the service is not available. */
  private async gridImages(target: SteamOnlineTarget): Promise<ArtworkUrls | null> {
    const listSchema = z.object({
      data: z.array(z.object({ id: z.number().optional(), url: z.unknown().optional() })),
    });
    const list = async (url: string) => {
      const body = await this.tryRequest("steamgriddb", url);
      return body === undefined ? null : (listSchema.safeParse(body).data?.data ?? []);
    };
    let game = `steam/${target.appid}`;
    if (target.shortcut) {
      const found = await list(`${GRID}/search/autocomplete/${encodeURIComponent(target.name.slice(0, 100))}`);
      if (!found) return null;
      const id = found[0]?.id;
      if (id === undefined) return {};
      game = `game/${id}`;
    }
    const images: ArtworkUrls = {};
    for (const kind of target.missing) {
      const { path: endpoint, dimensions } = GRID_QUERIES[kind];
      const query = new URLSearchParams({ types: "static", nsfw: "false", ...(dimensions ? { dimensions } : {}) });
      const found = await list(`${GRID}/${endpoint}/${game}?${query}`);
      if (!found) return null;
      const url = found.map((entry) => entry.url).find(isGridImage);
      if (url) images[kind] = url;
    }
    return images;
  }

  private isFresh(at: number | undefined, ttl: number): boolean {
    return at !== undefined && this.now() - at < ttl;
  }

  // ---- HTTP ------------------------------------------------------------------

  /** Request of a refresh pass, with the key of the service; `undefined` if the service is not available. */
  private async tryRequest(service: Service, url: string): Promise<unknown> {
    try {
      const headers: Record<string, string> = {};
      if (service !== "store") {
        const key = await this.options.secret(service === "web_api" ? "steam.web_api_key" : "steamgriddb.api_key");
        if (!key) return undefined;
        if (service === "web_api") headers["x-webapi-key"] = key;
        else headers["Authorization"] = `Bearer ${key}`;
      }
      await this.gap(service);
      return await this.request(service, url, headers, REQUEST_TIMEOUT_MS);
    } catch (e) {
      if (e instanceof ServiceUnavailable || this.abort.signal.aborted) return undefined;
      throw e;
    }
  }

  /** JSON body, `null` for 404. Failures pause the service. */
  private async request(
    service: Service,
    url: string,
    headers: Record<string, string>,
    timeoutMs: number,
  ): Promise<unknown> {
    const { fetch: f } = this.options;
    if (!f || this.now() < (this.pausedUntil.get(service) ?? 0)) throw new ServiceUnavailable();
    let failure: { ms: number; reason: string };
    try {
      const response = await f(url, {
        headers: { Accept: "application/json", ...headers },
        // A redirect must not carry the key to another host.
        redirect: "error",
        signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(timeoutMs)]),
      });
      if (response.ok) return JSON.parse(await readLimited(response, MAX_JSON_BYTES));
      await response.body?.cancel().catch(() => {});
      const { status } = response;
      if (status === 404) return null;
      if (status === 429) failure = { ms: PAUSE_LIMIT_MS, reason: "rate limit reached" };
      else if (service !== "store" && (status === 401 || status === 403)) {
        failure = { ms: PAUSE_REJECTED_MS, reason: "the API key was rejected" };
      } else failure = { ms: PAUSE_FAILURE_MS, reason: `HTTP ${status}` };
    } catch (e) {
      failure = { ms: PAUSE_FAILURE_MS, reason: e instanceof SyntaxError ? "invalid JSON" : "request failed" };
    }
    if (!this.abort.signal.aborted) this.pause(service, failure.ms, failure.reason);
    throw new ServiceUnavailable();
  }

  private pause(service: Service, ms: number, reason: string): void {
    this.pausedUntil.set(service, this.now() + ms);
    this.options.log?.warn(`[steam] ${service}: ${reason}, next attempt in ${Math.round(ms / 60_000)} min`);
  }

  /** Keeps the requests of a pass to one service apart. */
  private gap(service: Service): Promise<void> {
    const start = Math.max(this.now(), this.nextRequest.get(service) ?? 0);
    this.nextRequest.set(service, start + (this.options.gapMs ?? REQUEST_GAP_MS));
    const ms = start - this.now();
    const { signal } = this.abort;
    if (ms <= 0 || signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done);
    });
  }

  // ---- cache -----------------------------------------------------------------

  /** Name of the owned game an image belongs to. */
  private gameName(ref: string): string | null {
    const url = this.refs.get(ref);
    if (!url) return null;
    for (const [appid, { images }] of [...this.store, ...this.grid]) {
      if (!Object.values(images).includes(url)) continue;
      for (const { games } of this.owned.values()) {
        const game = games.find((g) => g.appid === appid);
        if (game) return game.name;
      }
    }
    return null;
  }

  private index(): void {
    const refs = new Map<string, string>();
    for (const { images } of [...this.store.values(), ...this.grid.values()]) {
      for (const kind of ARTWORK_KINDS) {
        const url = images[kind];
        if (url) refs.set(refOf(url), url);
      }
    }
    this.refs = refs;
  }

  private cacheFile(): string | null {
    return this.options.cacheDir ? path.join(this.options.cacheDir, "metadata.json") : null;
  }

  private async readCache(): Promise<void> {
    const file = this.cacheFile();
    if (!file) return;
    try {
      const cache = cacheSchema.parse(JSON.parse(await fs.readFile(file, "utf8")));
      for (const [id, entry] of Object.entries(cache.owned)) this.owned.set(id, entry);
      for (const [id, entry] of Object.entries(cache.store)) this.store.set(Number(id), entry);
      for (const [id, entry] of Object.entries(cache.grid)) this.grid.set(Number(id), entry);
      this.index();
    } catch {
      // Missing or damaged: everything is fetched again.
    }
  }

  private async writeCache(): Promise<void> {
    const file = this.cacheFile();
    if (!file) return;
    const cache: z.infer<typeof cacheSchema> = {
      version: 1,
      owned: Object.fromEntries(this.owned),
      store: Object.fromEntries(this.store),
      grid: Object.fromEntries(this.grid),
    };
    try {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await atomicWriteFile(file, JSON.stringify(cache), { mode: 0o600 });
    } catch (e) {
      this.options.log?.warn(`[steam] saving the metadata cache failed: ${errMsg(e)}`);
    }
  }
}
