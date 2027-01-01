import type { MetadataConfig } from "../../config/schema.js";
import type { SecretKey } from "../../core/secret-store.js";
import { CinemetaClient, isImdbId } from "./cinemeta.js";
import { IgdbClient } from "./igdb.js";
import { JsonClient, ServiceUnavailableError } from "./json-client.js";
import { KinoCheckClient } from "./kinocheck.js";
import { TmdbClient, type TmdbRef } from "./tmdb.js";
import { rankTrailers, type YoutubeCandidate, youtubeIdFromUrl } from "./trailer-candidates.js";

/**
 * Finds YouTube trailers for films, shows and games. Only ids leave the house (for games without a Steam page the
 * name), and only to services that are switched on. Nothing is cached here: the trailer store remembers the result.
 */

const HOUR_MS = 3_600_000;

export interface VideoTitle {
  kind: "movie" | "tv";
  /** `ProviderIds` of Jellyfin; for a season or an episode those of the show. */
  tmdb?: number;
  imdb?: string;
  tvdb?: string;
  /** Prefer the trailer of this season (the first one is covered by the show). */
  season?: number;
  /** Links from Jellyfin `RemoteTrailers`; they work without any key. */
  remote_trailers?: readonly { url: string; name?: string }[];
}

export type GameTitle = { steam_appid: number } | { name: string };

export interface TrailerSearch {
  /** Best first. */
  candidates: YoutubeCandidate[];
  /** `false`: a service could not be asked, so "nothing found" is not final. */
  complete: boolean;
}

export interface MetadataServiceOptions {
  config: MetadataConfig;
  /** `null`: no network access (simulate mode). */
  fetch: typeof fetch | null;
  secret: (key: SecretKey) => Promise<string | null>;
  /** Preferred first, ISO 639-1. */
  languages: () => readonly string[];
  /** Switch of the settings; `config.kinocheck.enabled: false` wins. */
  kinocheck?: () => boolean;
  now?: () => number;
  /** Minimum distance of two requests to one service, for tests. */
  gapMs?: number;
  log?: { warn(message: string): void };
}

export class MetadataService {
  private readonly clients: JsonClient[] = [];
  private readonly tmdb: TmdbClient | null = null;
  private readonly kinocheck: KinoCheckClient | null = null;
  private readonly cinemeta: CinemetaClient | null = null;
  private readonly igdb: IgdbClient | null = null;

  constructor(private readonly options: MetadataServiceOptions) {
    const { config, fetch: f, secret } = options;
    if (!f) return;
    const client = (
      name: string,
      gapMs: number,
      limitPauseMs: number,
      redirects: "error" | "missing" = "error",
    ): JsonClient => {
      const http = new JsonClient({
        name,
        fetch: f,
        gapMs: options.gapMs ?? gapMs,
        limitPauseMs,
        redirects,
        ...(options.now ? { now: options.now } : {}),
        ...(options.log ? { log: options.log } : {}),
      });
      this.clients.push(http);
      return http;
    };
    if (config.tmdb.enabled) {
      this.tmdb = new TmdbClient(client("TMDB", 50, 60_000), () => secret("tmdb.read_access_token"));
    }
    if (config.kinocheck.enabled) {
      this.kinocheck = new KinoCheckClient(client("KinoCheck", 1000, 24 * HOUR_MS), () => secret("kinocheck.api_key"));
    }
    if (config.cinemeta.enabled) {
      this.cinemeta = new CinemetaClient(client("Cinemeta", 500, HOUR_MS, "missing"));
    }
    if (config.igdb.enabled) {
      // Limit: 4 requests per second.
      this.igdb = new IgdbClient(client("IGDB", 300, 60_000), {
        clientId: config.igdb.client_id,
        clientSecret: () => secret("igdb.client_secret"),
        ...(options.now ? { now: options.now } : {}),
      });
    }
  }

  async videoTrailers(title: VideoTitle): Promise<TrailerSearch> {
    const { tmdb, kinocheck, cinemeta } = this;
    const languages = this.options.languages();
    const search = new Search();
    const id =
      title.tmdb ??
      (tmdb && title.imdb ? await search.ask(() => tmdb.find(title.kind, "imdb", title.imdb ?? "")) : null) ??
      (tmdb && title.tvdb && title.kind === "tv"
        ? await search.ask(() => tmdb.find("tv", "tvdb", title.tvdb ?? ""))
        : null);

    const season: YoutubeCandidate[] = [];
    if (id) {
      const ref: TmdbRef = { type: title.kind, id };
      const number = title.kind === "tv" ? (title.season ?? 0) : 0;
      if (tmdb) {
        if (number > 1) {
          season.push(...((await search.ask(() => tmdb.trailers({ ...ref, season: number }, languages))) ?? []));
        }
        search.add(await search.ask(() => tmdb.trailers(ref, languages)));
      }
    }
    const [preferred] = languages;
    const imdb = isImdbId(title.imdb) ? title.imdb : null;
    /** The others are only asked for what is not there in the preferred language: fewer requests, small quota. */
    const known = (): boolean =>
      [...season, ...search.candidates].some((c) => c.language === preferred && c.type === "Trailer");
    const anyId = id ?? imdb;
    if (kinocheck && anyId && preferred && !known() && this.options.kinocheck?.() !== false) {
      search.add(await search.ask(() => kinocheck.trailers({ type: title.kind, id: anyId }, preferred)));
    }
    if (cinemeta && imdb && !known()) {
      search.add(await search.ask(() => cinemeta.trailers(title.kind, imdb)));
    }
    for (const { url, name } of title.remote_trailers ?? []) {
      const video_id = youtubeIdFromUrl(url);
      if (!video_id) continue;
      search.add([
        {
          source: "jellyfin_remote",
          video_id,
          name: name ?? "",
          language: null,
          official: false,
          type: "Trailer",
          size: 0,
          published_at: "",
        },
      ]);
    }
    // Only a season trailer in the preferred language beats the one of the show.
    const best = rankTrailers(season, languages.slice(0, 1)).filter((c) => c.language !== null);
    const rest = rankTrailers([...season, ...search.candidates], languages);
    const ids = new Set(best.map((c) => c.video_id));
    return { candidates: [...best, ...rest.filter((c) => !ids.has(c.video_id))], complete: search.complete };
  }

  async gameTrailers(title: GameTitle): Promise<TrailerSearch> {
    const { igdb } = this;
    const search = new Search();
    if (igdb) {
      search.add(
        await search.ask(() =>
          "steam_appid" in title ? igdb.trailersForSteamApp(title.steam_appid) : igdb.trailersForName(title.name),
        ),
      );
    }
    return { candidates: search.candidates, complete: search.complete };
  }

  stop(): void {
    for (const client of this.clients) client.stop();
  }
}

/** Collects candidates and remembers whether every service could be asked. */
class Search {
  readonly candidates: YoutubeCandidate[] = [];
  complete = true;

  add(candidates: readonly YoutubeCandidate[] | null): void {
    this.candidates.push(...(candidates ?? []));
  }

  async ask<T>(request: () => Promise<T>): Promise<T | null> {
    try {
      return await request();
    } catch (e) {
      if (!(e instanceof ServiceUnavailableError)) throw e;
      this.complete = false;
      return null;
    }
  }
}
