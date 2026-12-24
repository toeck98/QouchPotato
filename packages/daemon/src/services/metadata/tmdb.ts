import { z } from "zod";
import type { JsonClient } from "./json-client.js";
import { CredentialsRejectedError, ServiceUnavailableError } from "./json-client.js";
import { isYoutubeId, type YoutubeCandidate } from "./trailer-candidates.js";

/** Trailers from TMDB (https://developer.themoviedb.org). Needs an own "API Read Access Token". */

const API = "https://api.themoviedb.org/3";

export interface TmdbRef {
  type: "movie" | "tv";
  id: number;
  /** Trailers of this season instead of the show. */
  season?: number;
}

const videoSchema = z.object({
  key: z.string(),
  site: z.string(),
  type: z.string(),
  name: z.string().catch(""),
  iso_639_1: z.string().nullish().catch(null),
  official: z.boolean().catch(false),
  size: z.number().catch(0),
  published_at: z.string().catch(""),
});
const detailsSchema = z.object({ videos: z.object({ results: z.array(z.unknown()) }) });
const found = z.array(z.object({ id: z.number().int().positive() })).catch([]);
const findSchema = z.object({ movie_results: found, tv_results: found });

export class TmdbClient {
  constructor(
    private readonly http: JsonClient,
    private readonly token: () => Promise<string | null>,
  ) {}

  async trailers(ref: TmdbRef, languages: readonly string[]): Promise<YoutubeCandidate[]> {
    const season = ref.type === "tv" && ref.season !== undefined ? `/season/${ref.season}` : "";
    const query = new URLSearchParams({
      append_to_response: "videos",
      include_video_language: [...languages, "null"].join(","),
    });
    const body = await this.get(`${ref.type}/${ref.id}${season}?${query}`);
    return (detailsSchema.safeParse(body).data?.videos.results ?? []).flatMap((entry): YoutubeCandidate[] => {
      const video = videoSchema.safeParse(entry).data;
      if (video?.site !== "YouTube" || !isYoutubeId(video.key)) return [];
      if (video.type !== "Trailer" && video.type !== "Teaser") return [];
      return [
        {
          source: "tmdb",
          video_id: video.key,
          name: video.name,
          language: video.iso_639_1 || null,
          official: video.official,
          type: video.type,
          size: video.size,
          published_at: video.published_at,
        },
      ];
    });
  }

  /** TMDB id for an IMDb (`tt…`) or TheTVDB (number) id; `null` without an unambiguous match. */
  async find(type: TmdbRef["type"], source: "imdb" | "tvdb", id: string): Promise<number | null> {
    if (!(source === "imdb" ? /^tt\d{5,12}$/ : /^\d{1,10}$/).test(id)) return null;
    const body = await this.get(`find/${id}?external_source=${source}_id`);
    const results = findSchema.safeParse(body).data?.[type === "movie" ? "movie_results" : "tv_results"] ?? [];
    return results.length === 1 && results[0] ? results[0].id : null;
  }

  private async get(path: string): Promise<unknown> {
    const token = await this.token();
    if (!token) throw new ServiceUnavailableError("no TMDB token");
    try {
      return await this.http.request(`${API}/${path}`, { headers: { Authorization: `Bearer ${token}` } });
    } catch (e) {
      if (e instanceof CredentialsRejectedError) this.http.rejectCredentials();
      throw e;
    }
  }
}
