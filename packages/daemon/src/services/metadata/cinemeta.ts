import { z } from "zod";
import type { JsonClient } from "./json-client.js";
import { isYoutubeId, type YoutubeCandidate } from "./trailer-candidates.js";

/**
 * Trailers from Cinemeta (https://v3-cinemeta.strem.io), the public catalog of Stremio. Needs no key and also knows old
 * films and shows, which KinoCheck does not. It only takes IMDb ids and does not say which language a video has.
 */

const API = "https://v3-cinemeta.strem.io/meta";

const IMDB_ID = /^tt\d{5,12}$/;
export const isImdbId = (value: unknown): value is string => typeof value === "string" && IMDB_ID.test(value);

const metaSchema = z.object({
  meta: z.object({
    id: z.string(),
    trailers: z.array(z.unknown()).catch([]),
  }),
});
/** `type` can also be a clip or a featurette. */
const trailerSchema = z.object({ source: z.string(), type: z.enum(["Trailer", "Teaser"]) });

export class CinemetaClient {
  /** `http` has to take redirects as "not found": that is how Cinemeta answers for an unknown id. */
  constructor(private readonly http: JsonClient) {}

  async trailers(type: "movie" | "tv", imdb: string): Promise<YoutubeCandidate[]> {
    if (!isImdbId(imdb)) return [];
    const body = await this.http.request(`${API}/${type === "movie" ? "movie" : "series"}/${imdb}.json`);
    const meta = metaSchema.safeParse(body).data?.meta;
    if (meta?.id !== imdb) return [];
    return meta.trailers.flatMap((entry): YoutubeCandidate[] => {
      const video = trailerSchema.safeParse(entry).data;
      if (!video || !isYoutubeId(video.source)) return [];
      return [
        {
          source: "cinemeta",
          video_id: video.source,
          name: "",
          language: null,
          official: false,
          type: video.type,
          size: 0,
          published_at: "",
        },
      ];
    });
  }
}
