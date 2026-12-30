import type {
  CatalogAccountBadge,
  CatalogImage,
  CatalogItem,
  CatalogItemDetail,
  CatalogPlayResult,
  CatalogSection,
  DashboardRow,
} from "@qouchpotato/protocol";
import type { JellyfinConfig, JellyfinRowId } from "../../config/schema.js";
import type { MediaUrlSigner } from "../../security/media-signer.js";
import type { DiskImageCache, ImageProvider, ImageProviderTarget } from "../image-proxy.js";
import { resolveAccount } from "./account-resolver.js";
import {
  CatalogError,
  type CatalogPlayOptions,
  type CatalogProvider,
  type CatalogProviderContext,
} from "./catalog-service.js";
import type { JellyfinAccountManager, JellyfinCredentials } from "./jellyfin-account-manager.js";
import type { JellyfinClient, JellyfinItem } from "./jellyfin-client.js";
import { JELLYFIN_IMAGE_PROVIDER, USER_IMAGE_REF } from "./jellyfin-images.js";
import { defaultTracks, isSelectable } from "./jellyfin-tracks.js";

/**
 * Jellyfin rows for all connected accounts (E9). "Continue watching", "next up" and favourites are personal: one
 * card per (item, account). The shared rows (latest, recommendations) show an item once with the avatar stack of
 * every account that can see it. A profile filter (or dashboard mode `active`) reduces everything to one account.
 */

export { JELLYFIN_IMAGE_PROVIDER };
const ID_PREFIX = "jf:";
const ITEM_ID = /^[A-Za-z0-9-]{1,64}$/;
const IMAGE_REF = /^([A-Za-z0-9-]{1,64})~(Primary|Backdrop|Logo|Thumb)~([A-Za-z0-9]{1,64})$/;
const IMAGE_URL_BUCKET_S = 3600;
const USER_IMAGE_WIDTH = 300;
const RECOMMENDATION_TTL_MS = 30 * 60_000;
const MAX_DESCRIBED_IMAGES = 20_000;
/** Episodes after the one that is being watched or up next, for {@link JellyfinProvider.successors}. */
export const SUCCESSOR_EPISODES = 2;
/** Films watched last whose successor is of interest. */
const SUCCESSOR_WATCHED_MOVIES = 10;
const MAX_COLLECTIONS = 200;
const COLLECTIONS_TTL_MS = 6 * 3600_000;
export const PLAY_PENDING_MESSAGE = "Player integration arrives in next update";

type ImageType = "Primary" | "Backdrop" | "Logo" | "Thumb";

const SECTION_ROWS: Partial<Record<CatalogSection, readonly JellyfinRowId[]>> = {
  home: ["continue_watching", "next_up", "latest", "recommended_movies", "recommended_series", "favorites"],
  movies: ["continue_watching", "latest", "recommended_movies", "favorites"],
  series: ["continue_watching", "next_up", "latest", "recommended_series", "favorites"],
};

const ROW_TITLES: Record<"de" | "en", Record<JellyfinRowId, string>> = {
  de: {
    continue_watching: "Weiterschauen",
    next_up: "Als Nächstes",
    latest: "Neu hinzugefügt",
    recommended_movies: "Filmempfehlungen",
    recommended_series: "Serienempfehlungen",
    favorites: "Favoriten",
  },
  en: {
    continue_watching: "Continue watching",
    next_up: "Next up",
    latest: "Recently added",
    recommended_movies: "Recommended movies",
    recommended_series: "Recommended series",
    favorites: "Favorites",
  },
};

const SHARED_ROWS: ReadonlySet<JellyfinRowId> = new Set(["latest", "recommended_movies", "recommended_series"]);
const KINDS = { Movie: "movie", Series: "series", Episode: "episode" } as const;

export interface JellyfinPlayRequest {
  itemId: string;
  accountId: string;
  deviceId: string;
  resume: boolean;
  positionTicks: number;
  /** Stream indices the viewer picked (`subtitleIndex` -1: none), valid for `mediaItemId` if that is set. */
  audioIndex?: number;
  subtitleIndex?: number;
  mediaItemId?: string;
}

export type JellyfinPlayHandler = (request: JellyfinPlayRequest) => Promise<CatalogPlayResult>;

export interface JellyfinProviderOptions {
  accounts: JellyfinAccountManager;
  client: JellyfinClient;
  signer: MediaUrlSigner;
  config: JellyfinConfig;
  dashboardMode: () => "all" | "active";
  language: () => "de" | "en";
  playHandler?: JellyfinPlayHandler;
  /** A cache of its own for the images, `null`: they go into the shared one. Asked for every image. */
  imageCache?: () => DiskImageCache | null;
  now?: () => number;
  log?: { warn(message: string): void };
}

interface Owned {
  item: JellyfinItem;
  owner: JellyfinCredentials;
}

interface Card {
  item: JellyfinItem;
  owners: JellyfinCredentials[];
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const truncate = (value: string, max: number): string => (value.length > max ? value.slice(0, max) : value);
const lastPlayed = (item: JellyfinItem): number => Date.parse(item.UserData?.LastPlayedDate ?? "") || 0;
const unique = <T>(values: readonly T[]): T[] => [...new Set(values)];

/** First of each list, then the second of each, …: no account pushes the others out of a capped row. */
function interleave<T>(lists: readonly (readonly T[])[]): T[] {
  const out: T[] = [];
  const longest = Math.max(0, ...lists.map((l) => l.length));
  for (let i = 0; i < longest; i++) {
    for (const list of lists) {
      const value = list[i];
      if (value !== undefined) out.push(value);
    }
  }
  return out;
}

function inSection(item: JellyfinItem, section: CatalogSection): boolean {
  if (!Object.hasOwn(KINDS, item.Type ?? "")) return false;
  if (section === "movies") return item.Type === "Movie";
  return section !== "series" || item.Type !== "Movie";
}

export function mediaBadges(item: JellyfinItem): string[] {
  const badges = new Set<string>();
  for (const s of item.MediaStreams ?? []) {
    if (s.Type === "Video") {
      if ((s.Width ?? 0) >= 3800) badges.add("4K");
      const range = s.VideoRangeType ?? "";
      if (/HDR10/i.test(range)) badges.add("HDR10");
      if (/DOVI|DolbyVision/i.test(range)) badges.add("DV");
    } else if (s.Type === "Audio") {
      if (/atmos/i.test(`${s.AudioSpatialFormat ?? ""} ${s.Profile ?? ""} ${s.DisplayTitle ?? ""}`)) {
        badges.add("ATMOS");
      }
      if (s.Codec?.toLowerCase() === "truehd") badges.add("TRUEHD");
    }
  }
  return ["4K", "DV", "HDR10", "ATMOS", "TRUEHD"].filter((b) => badges.has(b));
}

export class JellyfinProvider implements CatalogProvider {
  readonly id = "jellyfin";
  readonly sections: readonly CatalogSection[] = ["home", "movies", "series"];
  /** Random recommendations are kept for a while, so a refresh does not reshuffle the dashboard. */
  private readonly recommendations = new Map<string, { items: JellyfinItem[]; expiresAt: number }>();
  private readonly now: () => number;
  /** Account → films of each collection; reading them takes one request per collection. */
  private readonly collections = new Map<string, { movies: JellyfinItem[][]; expiresAt: number }>();
  /** Part of every image address after a reload: the browser must not answer from its own cache. */
  private imageVersion: string | null = null;
  /** Image ref → title and the accounts that have it, for the cache menu. */
  private readonly described = new Map<string, { title: string; owners: Set<string> }>();

  constructor(private readonly options: JellyfinProviderOptions) {
    this.now = options.now ?? Date.now;
    options.accounts.on("content_changed", (_accountId, kind) => {
      if (kind === "user_data") return;
      this.recommendations.clear();
      this.collections.clear();
    });
  }

  resetImages(): void {
    // Kept recommendations still carry the old image tags.
    this.recommendations.clear();
    this.imageVersion = this.now().toString(36);
  }

  async rows({ section, profileId }: CatalogProviderContext): Promise<DashboardRow[]> {
    const { config, language } = this.options;
    const selected = await this.shownAccounts(profileId);
    if (selected.length === 0) return [];

    const failures: unknown[] = [];
    let successes = 0;
    const rows = await Promise.all(
      config.rows
        .filter((rowId) => SECTION_ROWS[section]?.includes(rowId))
        .map(async (rowId): Promise<DashboardRow | null> => {
          const lists = await Promise.all(
            selected.map(async (owner): Promise<Owned[]> => {
              try {
                const items = await this.fetchRow(rowId, owner, section);
                successes++;
                return items.filter((item) => inSection(item, section)).map((item) => ({ item, owner }));
              } catch (e) {
                failures.push(e);
                return [];
              }
            }),
          );
          const cards = await this.toCards(rowId, lists, selected);
          if (cards.length === 0) return null;
          return {
            id: `jf_${rowId}`,
            title: ROW_TITLES[language()][rowId],
            layout: rowId === "continue_watching" || rowId === "next_up" ? "landscape" : "poster",
            provider: "jellyfin",
            items: cards.map((card) => this.toItem(card.item, card.owners)),
          };
        }),
    );
    // Nothing answered: let the catalog mark the result as incomplete instead of caching an empty dashboard.
    if (successes === 0 && failures.length > 0) throw failures[0];
    if (failures.length > 0) {
      this.options.log?.warn(`[jellyfin] ${failures.length} request(s) failed: ${errMsg(failures[0])}`);
    }
    return rows.filter((row) => row !== null);
  }

  /**
   * What is likely watched next: the episodes following those in "continue watching" and "next up", and the film
   * after a started or watched one in its collection. An account that cannot be asked is left out.
   */
  async successors(): Promise<CatalogItem[]> {
    const lists = await Promise.all(
      (await this.shownAccounts()).map(async (owner) => {
        try {
          return (await this.successorsOf(owner)).map((item) => this.toItem(item, [owner]));
        } catch (e) {
          this.options.log?.warn(`[jellyfin] no successors: ${errMsg(e)}`);
          return [];
        }
      }),
    );
    return interleave(lists);
  }

  async detail(itemId: string, ctx: { profileId?: string }): Promise<CatalogItemDetail | null> {
    const id = this.parseId(itemId);
    if (!id) return null;
    const visible = await this.visibleTo(id, await this.options.accounts.credentials());
    const chosen = await this.choose(visible, ctx.profileId);
    if (!chosen) return null;
    // The account that would play comes first: clients preselect it.
    const owners = [chosen.owner, ...visible.filter((v) => v !== chosen).map((v) => v.owner)];
    const item = chosen.item;
    // A series has no streams of its own: show those of the episode that would play.
    const media = item.Type === "Series" ? await this.seriesEpisode(item.Id, chosen.owner) : item;
    const defaults = media ? defaultTracks(media) : {};
    const people = (type: string): string[] =>
      (item.People ?? []).flatMap((p) => (p.Type === type && p.Name ? [truncate(p.Name, 512)] : [])).slice(0, 50);
    return {
      ...this.toItem(item, owners),
      genres: (item.Genres ?? []).slice(0, 100).map((g) => truncate(g, 512)),
      directors: people("Director"),
      cast: people("Actor"),
      ...(media && media !== item ? { media_item_id: `${ID_PREFIX}${media.Id}` } : {}),
      media_streams: (media?.MediaStreams ?? []).slice(0, 200).map((s) => ({
        type: truncate(s.Type ?? "Unknown", 64),
        ...(isSelectable(s) ? { index: s.Index } : {}),
        ...(isSelectable(s) && (s.Index === defaults.audioIndex || s.Index === defaults.subtitleIndex)
          ? { is_default: true }
          : {}),
        ...(s.Codec ? { codec: truncate(s.Codec, 64) } : {}),
        ...(s.Language ? { language: truncate(s.Language, 64) } : {}),
        ...(s.DisplayTitle ? { title: truncate(s.DisplayTitle, 512) } : {}),
        ...(s.Channels !== undefined ? { channels: s.Channels } : {}),
      })),
    };
  }

  async play(itemId: string, opts: CatalogPlayOptions): Promise<CatalogPlayResult> {
    const id = this.parseId(itemId);
    if (!id) throw new CatalogError("not_found", "Unknown catalog item");
    const { profileId } = opts;
    if (profileId !== undefined && !this.options.accounts.accounts().some((a) => a.id === profileId)) {
      throw new CatalogError("invalid_request", "Unknown profile");
    }
    const all = await this.options.accounts.credentials();
    if (all.length === 0) throw new CatalogError("provider_unavailable", "No Jellyfin account is connected");
    const visible = await this.visibleTo(id, all);
    // Never fall back to somebody else's account when one was chosen explicitly.
    if (profileId !== undefined && visible.length > 0 && !visible.some((v) => v.owner.account.id === profileId)) {
      throw new CatalogError("conflict", "This account cannot access the item");
    }
    const chosen = await this.choose(visible, profileId);
    if (!chosen) throw new CatalogError("not_found", "Unknown catalog item");
    const resume = opts.resume ?? true;
    const request: JellyfinPlayRequest = {
      itemId: id,
      accountId: chosen.owner.account.id,
      deviceId: chosen.owner.deviceId,
      resume,
      positionTicks: resume ? (chosen.item.UserData?.PlaybackPositionTicks ?? 0) : 0,
      ...(opts.audioIndex !== undefined ? { audioIndex: opts.audioIndex } : {}),
      ...(opts.subtitleIndex !== undefined ? { subtitleIndex: opts.subtitleIndex } : {}),
      // An id of another provider matches nothing, so the choice is dropped.
      ...(opts.mediaItemId !== undefined ? { mediaItemId: this.parseId(opts.mediaItemId) ?? "" } : {}),
    };
    return this.options.playHandler?.(request) ?? { ok: true, started: false, message: PLAY_PENDING_MESSAGE };
  }

  /** `"jf"` provider of the image proxy: the token is added server side, the cache entry is shared by all accounts. */
  imageProvider(): ImageProvider {
    const { client, accounts, config } = this.options;
    const ownCache = this.options.imageCache;
    return {
      allowPrivateNetwork: true,
      get cache() {
        return ownCache?.() ?? true;
      },
      allowedHosts: () => {
        try {
          return [new URL(client.baseUrl()).hostname.replace(/^\[|\]$/g, "")];
        } catch {
          return [];
        }
      },
      describe: (ref) => this.describeImage(ref),
      resolve: async (ref) => {
        const user = USER_IMAGE_REF.exec(ref);
        if (user) return this.userImageTarget(user[1] as string, user[2] as string);
        const match = IMAGE_REF.exec(ref);
        const [credential] = await accounts.credentials();
        if (!match || !credential) return null;
        const [, id, type, tag] = match as unknown as [string, string, ImageType, string];
        const url = new URL(`${client.baseUrl()}/Items/${id}/Images/${type}${type === "Backdrop" ? "/0" : ""}`);
        const widths = { Backdrop: config.images.backdrop_max_width, Primary: 600, Thumb: 960, Logo: 800 };
        url.searchParams.set("tag", tag);
        url.searchParams.set("maxWidth", String(widths[type]));
        url.searchParams.set("quality", String(config.images.quality));
        url.searchParams.set("format", config.images.format);
        // The server URL may have changed since the credential was read.
        if (url.origin !== accounts.accountOrigin(credential.account.id)) return null;
        return {
          url: url.toString(),
          headers: { Authorization: client.authorization(credential.deviceId, credential.token) },
        };
      },
    };
  }

  // ---- internals -------------------------------------------------------------

  /** The accounts whose content the dashboard shows. */
  private async shownAccounts(profileId?: string): Promise<JellyfinCredentials[]> {
    const { accounts } = this.options;
    const all = await accounts.credentials();
    const only = profileId ?? (this.options.dashboardMode() === "active" ? accounts.activeAccountId() : null);
    return only ? all.filter((c) => c.account.id === only) : all;
  }

  private async successorsOf(owner: JellyfinCredentials): Promise<JellyfinItem[]> {
    const { client, config } = this.options;
    const { account, token, deviceId } = owner;
    const user = account.user_id;
    const [resume, nextUp, watched] = await Promise.all([
      client.getResume(user, token, deviceId, config.row_limit),
      client.getNextUp(user, token, deviceId, config.row_limit),
      client.getRecentlyPlayedMovies(user, token, deviceId, SUCCESSOR_WATCHED_MOVIES),
    ]);
    const started = [...resume, ...nextUp];
    // One episode per series: what is being watched comes before what is up next.
    const episodes = new Map<string, string>();
    for (const item of started) {
      if (item.Type === "Episode" && item.SeriesId && !episodes.has(item.SeriesId)) {
        episodes.set(item.SeriesId, item.Id);
      }
    }
    const following: JellyfinItem[] = [];
    for (const [seriesId, episodeId] of episodes) {
      try {
        const limit = SUCCESSOR_EPISODES + 1;
        const list = await client.getEpisodesFrom(user, token, deviceId, seriesId, episodeId, limit);
        following.push(...list.filter((e) => e.Id !== episodeId).slice(0, SUCCESSOR_EPISODES));
      } catch (e) {
        this.options.log?.warn(`[jellyfin] no following episodes: ${errMsg(e)}`);
      }
    }
    const movies = unique([...started, ...watched].filter((i) => i.Type === "Movie").map((i) => i.Id));
    if (movies.length === 0) return following;
    const collections = await this.collectionsOf(owner).catch((e: unknown) => {
      this.options.log?.warn(`[jellyfin] no collections: ${errMsg(e)}`);
      return [];
    });
    const sequels = new Map<string, JellyfinItem>();
    for (const id of movies) {
      for (const films of collections) {
        const at = films.findIndex((f) => f.Id === id);
        const next = at < 0 ? undefined : films[at + 1];
        if (next) sequels.set(next.Id, next);
      }
    }
    return [...following, ...sequels.values()];
  }

  private async collectionsOf({ account, token, deviceId }: JellyfinCredentials): Promise<JellyfinItem[][]> {
    const cached = this.collections.get(account.id);
    if (cached && this.now() < cached.expiresAt) return cached.movies;
    const { client } = this.options;
    const sets = await client.getCollections(account.user_id, token, deviceId, MAX_COLLECTIONS);
    const movies: JellyfinItem[][] = [];
    for (const set of sets) {
      movies.push(await client.getCollectionMovies(account.user_id, token, deviceId, set.Id));
    }
    this.collections.set(account.id, { movies, expiresAt: this.now() + COLLECTIONS_TTL_MS });
    return movies;
  }

  private describeImage(ref: string): { title: string; profileIds: string[] } | null {
    const userId = USER_IMAGE_REF.exec(ref)?.[1];
    if (userId) {
      const account = this.options.accounts.accounts().find((a) => a.user_id === userId);
      return account ? { title: account.name, profileIds: [account.id] } : null;
    }
    const known = this.described.get(ref);
    return known ? { title: known.title, profileIds: [...known.owners] } : null;
  }

  private noteImage(ref: string, item: JellyfinItem, owners: readonly JellyfinCredentials[]): void {
    const title = (item.Type === "Episode" ? item.SeriesName : undefined) ?? item.Name ?? "";
    const known = this.described.get(ref) ?? { title, owners: new Set<string>() };
    for (const { account } of owners) known.owners.add(account.id);
    this.described.delete(ref);
    this.described.set(ref, known);
    for (const oldest of this.described.keys()) {
      if (this.described.size <= MAX_DESCRIBED_IMAGES) break;
      this.described.delete(oldest);
    }
  }

  /** `/UserImage` (Jellyfin 10.9+), else the older `/Users/{id}/Images/Primary`; only for connected users. */
  private async userImageTarget(userId: string, tag: string): Promise<ImageProviderTarget | null> {
    const { client, accounts, config } = this.options;
    const credential = (await accounts.credentials()).find((c) => c.account.user_id === userId);
    if (!credential) return null;
    const url = new URL(`${client.baseUrl()}/UserImage`);
    url.searchParams.set("userId", userId);
    const fallback = new URL(`${client.baseUrl()}/Users/${userId}/Images/Primary`);
    for (const target of [url, fallback]) {
      target.searchParams.set("tag", tag);
      target.searchParams.set("maxWidth", String(USER_IMAGE_WIDTH));
      target.searchParams.set("quality", String(config.images.quality));
      target.searchParams.set("format", config.images.format);
    }
    // The server URL may have changed since the credential was read.
    if (url.origin !== accounts.accountOrigin(credential.account.id)) return null;
    return {
      url: url.toString(),
      fallbackUrl: fallback.toString(),
      headers: { Authorization: client.authorization(credential.deviceId, credential.token) },
    };
  }

  /** `null` if the server has no episode or cannot be asked: the page then shows no streams. */
  private async seriesEpisode(seriesId: string, owner: JellyfinCredentials): Promise<JellyfinItem | null> {
    const { client } = this.options;
    const { account, token, deviceId } = owner;
    try {
      const next = await client.getSeriesEpisode(account.user_id, token, deviceId, seriesId);
      return next ? await client.getItemDetail(next.Id, account.user_id, token, deviceId) : null;
    } catch (e) {
      this.options.log?.warn(`[jellyfin] no episode for the series: ${errMsg(e)}`);
      return null;
    }
  }

  private parseId(itemId: string): string | null {
    const id = itemId.startsWith(ID_PREFIX) ? itemId.slice(ID_PREFIX.length) : "";
    return ITEM_ID.test(id) ? id : null;
  }

  private async fetchRow(
    rowId: JellyfinRowId,
    { account, token, deviceId }: JellyfinCredentials,
    section: CatalogSection,
  ): Promise<JellyfinItem[]> {
    const { client, config } = this.options;
    const user = account.user_id;
    const limit = config.row_limit;
    switch (rowId) {
      case "continue_watching":
        return client.getResume(user, token, deviceId, limit);
      case "next_up":
        return client.getNextUp(user, token, deviceId, limit);
      case "favorites":
        return client.getFavorites(user, token, deviceId, limit);
      case "latest": {
        const types = section === "movies" ? ["movies"] : section === "series" ? ["tvshows"] : ["movies", "tvshows"];
        const views = (await client.getUserViews(user, token, deviceId)).filter((v) =>
          types.includes(v.CollectionType ?? ""),
        );
        const lists = await Promise.all(views.map((v) => client.getLatest(user, token, deviceId, v.Id, limit)));
        return interleave(lists);
      }
      case "recommended_movies":
      case "recommended_series": {
        const key = `${rowId}:${account.id}`;
        const cached = this.recommendations.get(key);
        if (cached && this.now() < cached.expiresAt) return cached.items;
        const items =
          rowId === "recommended_movies"
            ? await client.getMovieRecommendations(user, token, deviceId)
            : await client.getSeriesRecommendations(
                user,
                token,
                deviceId,
                await this.favouriteGenres(user, token, deviceId),
                limit,
              );
        this.recommendations.set(key, { items, expiresAt: this.now() + RECOMMENDATION_TTL_MS });
        return items;
      }
    }
  }

  /** The three most frequent genres of what the account likes and watches. */
  private async favouriteGenres(userId: string, token: string, deviceId: string): Promise<string[]> {
    const { client, config } = this.options;
    const [favorites, resume] = await Promise.all([
      client.getFavorites(userId, token, deviceId, config.row_limit),
      client.getResume(userId, token, deviceId, config.row_limit),
    ]);
    const counts = new Map<string, number>();
    for (const genre of [...favorites, ...resume].flatMap((i) => i.Genres ?? [])) {
      counts.set(genre, (counts.get(genre) ?? 0) + 1);
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([genre]) => genre);
  }

  private async toCards(
    rowId: JellyfinRowId,
    lists: readonly Owned[][],
    selected: readonly JellyfinCredentials[],
  ): Promise<Card[]> {
    const { config } = this.options;
    const ordered =
      rowId === "continue_watching"
        ? lists.flat().sort((a, b) => lastPlayed(b.item) - lastPlayed(a.item))
        : interleave(lists);
    const shared = SHARED_ROWS.has(rowId) && config.dashboard.dedupe_shared;
    const cards = new Map<string, Card>();
    for (const { item, owner } of ordered) {
      const key = shared ? item.Id : `${item.Id}\n${owner.account.id}`;
      const card = cards.get(key);
      if (!card) cards.set(key, { item, owners: [owner] });
      else if (!card.owners.includes(owner)) card.owners.push(owner);
    }
    const capped = [...cards.values()].slice(0, config.row_limit);
    if (shared) await this.addViewers(capped, selected);
    return capped;
  }

  /** A list only names who had the item in it; ask the other accounts whether they can see it too. */
  private async addViewers(cards: Card[], selected: readonly JellyfinCredentials[]): Promise<void> {
    const { client } = this.options;
    await Promise.all(
      selected.map(async (credential) => {
        const missing = cards.filter((c) => !c.owners.includes(credential));
        if (missing.length === 0) return;
        const { account, token, deviceId } = credential;
        try {
          const ids = missing.map((c) => c.item.Id);
          const seen = await client.getItemsByIds(account.user_id, token, deviceId, ids);
          const visible = new Set(seen.map((i) => i.Id));
          for (const card of missing) if (visible.has(card.item.Id)) card.owners.push(credential);
        } catch (e) {
          this.options.log?.warn(`[jellyfin] visibility check failed: ${errMsg(e)}`);
        }
      }),
    );
    for (const card of cards) card.owners = selected.filter((c) => card.owners.includes(c));
  }

  private async visibleTo(itemId: string, credentials: readonly JellyfinCredentials[]): Promise<Owned[]> {
    const { client } = this.options;
    const results = await Promise.allSettled(
      credentials.map(async (owner) => ({
        owner,
        item: await client.getItemDetail(itemId, owner.account.user_id, owner.token, owner.deviceId),
      })),
    );
    const found: Owned[] = [];
    for (const r of results) {
      if (r.status === "fulfilled" && r.value.item) found.push({ owner: r.value.owner, item: r.value.item });
    }
    const failed = results.find((r) => r.status === "rejected");
    if (found.length === 0 && failed) {
      this.options.log?.warn(`[jellyfin] item lookup failed: ${errMsg(failed.reason)}`);
      throw new CatalogError("provider_unavailable", "Jellyfin cannot be reached");
    }
    return found;
  }

  private async choose(visible: readonly Owned[], profileId: string | undefined): Promise<Owned | null> {
    const { accounts } = this.options;
    const ids = visible.map((v) => v.owner.account.id);
    const chip = profileId ?? (this.options.dashboardMode() === "active" ? accounts.activeAccountId() : null);
    const itemProgress = visible
      .filter((v) => (v.item.UserData?.PlaybackPositionTicks ?? 0) > 0)
      .map((v) => ({ accountId: v.owner.account.id, lastPlayedDate: v.item.UserData?.LastPlayedDate }));
    const first = visible[0]?.item;
    const seriesId = first?.Type === "Series" ? first.Id : first?.SeriesId;
    const undecided = ids.length > 1 && !(chip && ids.includes(chip)) && itemProgress.length === 0;
    const id = resolveAccount({
      accounts: ids,
      cardAccountIds: unique(ids),
      activeChipAccountId: chip,
      itemProgress,
      seriesActivity: undecided && seriesId ? await this.seriesActivity(seriesId, visible) : [],
      defaultAccountId: accounts.defaultAccountId(),
    });
    return visible.find((v) => v.owner.account.id === id) ?? null;
  }

  private async seriesActivity(seriesId: string, visible: readonly Owned[]) {
    const { client } = this.options;
    const results = await Promise.all(
      visible.map(async ({ owner }) => {
        const { account, token, deviceId } = owner;
        const last = await client.getLastPlayedInSeries(account.user_id, token, deviceId, seriesId).catch(() => null);
        const lastPlayedDate = last?.UserData?.LastPlayedDate;
        return lastPlayedDate ? { accountId: account.id, lastPlayedDate } : null;
      }),
    );
    return results.filter((r) => r !== null);
  }

  private image(
    itemId: string,
    type: ImageType,
    tag: string | undefined,
    hashes: JellyfinItem,
    owners: readonly JellyfinCredentials[],
  ): CatalogImage | null {
    const ref = `${itemId}~${type}~${tag ?? ""}`;
    if (!tag || !IMAGE_REF.test(ref)) return null;
    this.noteImage(ref, hashes, owners);
    const { signer } = this.options;
    // Expiry aligned to a bucket: unchanged content keeps its URL (and the catalog its ETag).
    const now = signer.nowSec();
    const ttl = (Math.floor(now / IMAGE_URL_BUCKET_S) + 2) * IMAGE_URL_BUCKET_S - now;
    const blurhash = hashes.ImageBlurHashes?.[type]?.[tag];
    const version = this.imageVersion ? `&v=${this.imageVersion}` : "";
    return {
      url: `${signer.buildSignedPath("img", JELLYFIN_IMAGE_PROVIDER, ref, ttl)}${version}`,
      ...(blurhash && blurhash.length <= 256 ? { blurhash } : {}),
    };
  }

  private badgeOf({ account }: JellyfinCredentials): CatalogAccountBadge {
    const avatar = this.options.accounts.avatarUrl(account);
    return {
      id: account.id,
      name: account.name,
      color: account.color,
      ...(avatar ? { avatar_url: avatar } : {}),
    };
  }

  /** Episodes borrow backdrop, logo and poster from their series. */
  private images(item: JellyfinItem, owners: readonly JellyfinCredentials[]): CatalogItem["images"] {
    const id = item.Id;
    const image = (itemId: string, type: ImageType, tag: string | undefined): CatalogImage | null =>
      this.image(itemId, type, tag, item, owners);
    const backdrop =
      image(id, "Backdrop", item.BackdropImageTags?.[0]) ??
      image(item.ParentBackdropItemId ?? "", "Backdrop", item.ParentBackdropImageTags?.[0]);
    const logo =
      image(id, "Logo", item.ImageTags?.["Logo"]) ??
      image(item.ParentLogoItemId ?? "", "Logo", item.ParentLogoImageTag);
    const primary = image(id, "Primary", item.ImageTags?.["Primary"]);
    const episode = item.Type === "Episode";
    const poster = (episode ? image(item.SeriesId ?? "", "Primary", item.SeriesPrimaryImageTag) : null) ?? primary;
    const thumb = (episode ? primary : image(id, "Thumb", item.ImageTags?.["Thumb"])) ?? backdrop;
    return {
      ...(backdrop ? { backdrop } : {}),
      ...(logo ? { logo } : {}),
      ...(poster ? { poster } : {}),
      ...(thumb ? { thumb } : {}),
    };
  }

  private toItem(item: JellyfinItem, owners: readonly JellyfinCredentials[]): CatalogItem {
    const kind = KINDS[item.Type as keyof typeof KINDS] ?? "movie";
    const episode = kind === "episode";
    const name = item.Name ?? "";
    const season = item.ParentIndexNumber;
    const number = item.IndexNumber;
    const numbered = episode && season !== undefined && season >= 0 && number !== undefined && number >= 0;
    const ticks = item.UserData?.PlaybackPositionTicks ?? 0;
    const percentage = item.UserData?.PlayedPercentage ?? (item.RunTimeTicks ? (ticks / item.RunTimeTicks) * 100 : 0);
    const progress = ticks > 0 ? Math.min(100, Math.max(0, percentage)) : 0;
    const rating = {
      ...(item.CommunityRating !== undefined ? { community: item.CommunityRating } : {}),
      ...(item.OfficialRating ? { official: truncate(item.OfficialRating, 64) } : {}),
    };
    return {
      id: `${ID_PREFIX}${item.Id}`,
      provider: "jellyfin",
      kind,
      title: truncate((episode ? item.SeriesName : undefined) ?? name, 512),
      ...(episode ? { subtitle: truncate(numbered ? `S${season} · E${number} – ${name}` : name, 512) } : {}),
      ...(item.ProductionYear !== undefined ? { year: item.ProductionYear } : {}),
      ...(item.RunTimeTicks ? { runtime_min: Math.round(item.RunTimeTicks / 600_000_000) } : {}),
      ...(Object.keys(rating).length > 0 ? { rating } : {}),
      ...(numbered ? { episode: { series: truncate(item.SeriesName ?? name, 512), season, episode: number } } : {}),
      ...(progress > 0 ? { progress_pct: progress } : {}),
      badges: mediaBadges(item),
      ...(item.Overview ? { overview: truncate(item.Overview, 20_000) } : {}),
      images: this.images(item, owners),
      actions: progress > 0 ? ["resume", "restart", "details"] : ["play", "details"],
      accounts: owners.map((owner) => this.badgeOf(owner)),
      // E36: no trailers only if every account of the card turned them off.
      meta: {
        trailers_enabled: String(owners.some((o) => o.account.trailers_enabled)),
        ...(episode && item.SeriesId ? { series_id: item.SeriesId } : {}),
      },
    };
  }
}
