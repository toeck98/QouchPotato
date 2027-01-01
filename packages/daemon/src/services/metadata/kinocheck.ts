import { z } from "zod";
import type { JsonClient } from "./json-client.js";
import { CredentialsRejectedError } from "./json-client.js";
import { isYoutubeId, type YoutubeCandidate } from "./trailer-candidates.js";

/** German and English trailers from KinoCheck (https://api.kinocheck.com). Works without a key, with a small quota. */

const API = "https://api.kinocheck.com";

const videoSchema = z.object({
  youtube_video_id: z.string(),
  title: z.string().catch(""),
  language: z.string().nullish().catch(null),
  categories: z.array(z.string()),
  published: z.string().catch(""),
});
/** An unknown title is answered with HTTP 200, `error` and no trailer. */
const titleSchema = z.object({
  trailer: z.unknown().optional(),
  videos: z.array(z.unknown()).nullish().catch(null),
});

export interface KinoCheckRef {
  type: "movie" | "tv";
  /** TMDB id (number) or IMDb id (`tt…`). */
  id: number | string;
}

export class KinoCheckClient {
  constructor(
    private readonly http: JsonClient,
    private readonly key: () => Promise<string | null>,
  ) {}

  /** KinoCheck only knows whole shows, no seasons. */
  async trailers(ref: KinoCheckRef, language: string): Promise<YoutubeCandidate[]> {
    const query = new URLSearchParams({
      [typeof ref.id === "number" ? "tmdb_id" : "imdb_id"]: String(ref.id),
      language,
    });
    const key = await this.key();
    const url = `${API}/${ref.type === "movie" ? "movies" : "shows"}?${query}`;
    let body: unknown;
    try {
      body = await this.http.request(url, key ? { headers: { "X-Api-Key": key } } : {});
    } catch (e) {
      if (e instanceof CredentialsRejectedError) this.http.rejectCredentials();
      throw e;
    }
    const title = titleSchema.safeParse(body).data;
    // `videos` also has news and talks; the category tells them apart.
    return [title?.trailer, ...(title?.videos ?? [])].flatMap((entry): YoutubeCandidate[] => {
      const video = videoSchema.safeParse(entry).data;
      if (!video?.categories.includes("Trailer") || !isYoutubeId(video.youtube_video_id)) return [];
      return [
        {
          source: "kinocheck",
          video_id: video.youtube_video_id,
          name: video.title,
          language: video.language || null,
          official: false,
          type: "Trailer",
          size: 0,
          published_at: video.published,
        },
      ];
    });
  }
}
