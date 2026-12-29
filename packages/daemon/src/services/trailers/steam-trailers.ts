import path from "node:path";
import { z } from "zod";
import type { ToolRunner } from "../../platform/tool-runner.js";
import type { JsonClient } from "../metadata/json-client.js";
import { looksLikeTrailer } from "../metadata/trailer-candidates.js";
import { errorLine, type MediaJob, runTool } from "./trailer-media.js";
import { type TrailerCandidate, TrailerError } from "./trailer-types.js";
import { MAX_TRAILER_BYTES } from "./youtube-fetcher.js";

/** Trailers from the Steam store page of a game: official, up to 1080p, no key. */

const TIMEOUT_MS = 5 * 60_000;

const movieSchema = z.object({
  id: z.number().int().positive(),
  name: z.string().catch(""),
  hls_h264: z.string(),
  highlight: z.boolean().catch(false),
});

/** The address comes from the internet and is opened by ffmpeg: only the video servers of Steam. */
export function isSteamVideoUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const { protocol, hostname, username, port } = new URL(value);
  return protocol === "https:" && hostname.endsWith(".steamstatic.com") && username === "" && port === "";
}

/** In the order of the store page, highlighted videos first. */
export async function findSteamTrailers(
  http: JsonClient,
  appid: number,
  language: "de" | "en",
): Promise<TrailerCandidate[]> {
  const query = new URLSearchParams({
    appids: String(appid),
    filters: "movies",
    l: language === "de" ? "german" : "english",
  });
  const body = await http.request(`https://store.steampowered.com/api/appdetails?${query}`);
  const entry = z
    .record(
      z.string(),
      z.object({
        data: z
          .object({ movies: z.array(z.unknown()) })
          .optional()
          .catch(undefined),
      }),
    )
    .safeParse(body).data?.[String(appid)];
  return (entry?.data?.movies ?? [])
    .flatMap((movie) => movieSchema.safeParse(movie).data ?? [])
    .filter((movie) => isSteamVideoUrl(movie.hls_h264) && looksLikeTrailer(movie.name))
    .sort((a, b) => Number(b.highlight) - Number(a.highlight))
    .map((movie) => ({ lane: "steam", ref: String(movie.id), url: movie.hls_h264 }));
}

/** ffmpeg picks the best variant of the stream and copies it. */
export async function fetchSteamTrailer(url: string, job: MediaJob, tools: ToolRunner): Promise<string> {
  if (!isSteamVideoUrl(url)) throw new TrailerError("FAILED", "not a Steam video");
  const file = path.join(job.dir, "source.mkv");
  const args = ["-hide_banner", "-nostdin", "-nostats", "-y", "-v", "error"];
  // The playlist must not lead to local files.
  args.push("-protocol_whitelist", "https,tls,tcp,crypto", "-format_whitelist", "hls,mov,mpegts");
  args.push("-rw_timeout", "20000000", "-i", url);
  args.push("-map", "0:V:0", "-map", "0:a:0?", "-c", "copy", "-fs", String(MAX_TRAILER_BYTES), file);
  const { code, stderr } = await runTool(tools, "ffmpeg", args, TIMEOUT_MS, job);
  if (code === 0) return file;
  throw new TrailerError(
    /404|403|410/.test(stderr) ? "GONE" : "NETWORK",
    `ffmpeg ended with code ${code}: ${errorLine(stderr)}`,
  );
}
