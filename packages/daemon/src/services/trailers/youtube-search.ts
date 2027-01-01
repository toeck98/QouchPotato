import { z } from "zod";
import type { ToolRunner } from "../../platform/tool-runner.js";
import { isYoutubeId, looksLikeTrailer, normalizeName } from "../metadata/trailer-candidates.js";
import { type MediaJob, runTool } from "./trailer-media.js";
import { TrailerError } from "./trailer-types.js";
import { classifyYoutubeError } from "./youtube-fetcher.js";

/**
 * Last resort for films and shows without a known trailer: searches YouTube by name with yt-dlp, without key, account
 * or cookies. Anybody can upload anything there, so a video only counts if its title names exactly this title.
 */

const TIMEOUT_MS = 60_000;
const RESULTS = 10;
const MAX_FOUND = 3;
const MIN_TRAILER_S = 25;
/** Longer videos called "trailer" are compilations or whole films. */
const MAX_TRAILER_S = 300;

export interface TrailerQuery {
  kind: "movie" | "tv";
  /** Name in the library, then the original one. */
  names: readonly string[];
  /** First release. */
  year: number | null;
  season?: number;
}

export interface YoutubeSearchOptions {
  tools: ToolRunner;
  /** `--cache-dir` of yt-dlp. */
  cacheDir: string;
  /** Preferred first, ISO 639-1. */
  languages: readonly string[];
}

const entrySchema = z.object({
  id: z.string().refine(isYoutubeId),
  title: z.string(),
  duration: z.number(),
  live_status: z.string().nullish().catch(null),
});
export type YoutubeSearchEntry = z.output<typeof entrySchema>;
const resultSchema = z.object({ entries: z.array(z.unknown()) });

const TRAILER = /\b(?:trailer|teaser)\b/;
const NOT_OFFICIAL =
  /\b(?:fan ?made|fan ?trailer|concept|parody|parodie|honest|recut|re cut|explained|breakdown|analysis|analyse|erklart|kritik|soundtrack|ost|music|musik|gameplay|ai|ki)\b/;
const LANGUAGES: Readonly<Record<string, RegExp>> = {
  de: /\b(?:german|deutsch|deutscher|offizieller)\b/,
  es: /\b(?:espanol|spanish|castellano|latino|subtitulado)\b/,
  fr: /\b(?:french|francais|vf|vostfr|bande annonce)\b/,
  hi: /\b(?:hindi|tamil|telugu|malayalam)\b/,
  it: /\b(?:italian|italiano|ita)\b/,
  pl: /\b(?:polish|polski|zwiastun)\b/,
  pt: /\b(?:portugues|dublado|legendado)\b/,
  ru: /\brussian\b/,
  tr: /\b(?:turkce|turkish|fragman)\b/,
};
const SEASON = /\b(?:season|staffel|series|serie) 0*(\d{1,2})\b|\bs0*(\d{1,2})\b|\b(\d{1,2}) staffel\b/;
const SHOW = /\b(?:season|staffel|series|serie|tv show)\b/;
const YEAR = /\b(?:19|20)\d\d\b/g;

const set = (list: string): ReadonlySet<string> => new Set(list.split(" "));
/** Words that can stand before the name without making it another title. */
const LEAD = set(
  "the der die das official offizieller exclusive exklusiv trailer teaser netflix hbo amazon prime video disney hulu " +
    "paramount warner bros pictures universal sony studiocanal constantin concorde leonine a24 kinocheck",
);
/** The same between the name and "trailer". Anything else does: "Alien" is not "Alien: Romulus". */
const TAIL = set(
  "official offizieller offizielle exclusive exklusiv new neuer first erster main full original theatrical kino " +
    "international teaser trailer movie film kinofilm tv show series serie season staffel german deutsch deutscher " +
    "english englisch ov omu hd uhd 4k 1080p 720p 2160p remastered restored us uk netflix hbo max prime video amazon " +
    "disney plus apple hulu sky wow paramount amc bbc arte zdf ard warner bros pictures universal sony studiocanal a24",
);

const words = (text: string): string[] =>
  text.split(" ").filter((word) => word !== "" && word !== "and" && word !== "und");

/** What a video title says besides the name; `null`: it is about something else. */
function besides(title: readonly string[], name: readonly string[]): string | null {
  const at = title.findIndex((_, i) => name.every((word, n) => title[i + n] === word));
  if (at === -1 || name.length === 0) return null;
  const isYear = (word: string): boolean => /^(?:19|20)\d\d$/.test(word);
  const before = title.slice(0, at);
  const after = title.slice(at + name.length);
  if (!before.every((word) => LEAD.has(word) || isYear(word))) return null;
  // "Dark | Trailer | Netflix" or "Official Trailer: Dark": after "trailer" comes advertising.
  const trailer = before.some((word) => TRAILER.test(word)) ? -1 : after.findIndex((word) => TRAILER.test(word));
  const part = (trailer === -1 ? after : after.slice(0, trailer)).join(" ").replace(SEASON, " ");
  if (!words(part).every((word) => TAIL.has(word) || isYear(word))) return null;
  return [...before, ...after].join(" ");
}

/**
 * Ids of the videos that are a trailer of exactly this title, best first. A film needs its year in the video title,
 * a show a year or a word such as "season": the trailer of a remake or a namesake is worse than none.
 */
export function matchTrailers(
  entries: readonly YoutubeSearchEntry[],
  query: TrailerQuery,
  languages: readonly string[],
): string[] {
  const names = query.names.map((name) => words(normalizeName(name)));
  const wanted = query.season ?? 1;
  const { year, kind } = query;
  const matches = entries.flatMap(({ id, title, duration, live_status }, order) => {
    if (live_status === "is_live" || live_status === "is_upcoming") return [];
    if (duration < MIN_TRAILER_S || duration > MAX_TRAILER_S) return [];
    const all = words(normalizeName(title));
    // The name itself must not count: "The Italian Job" is not in Italian.
    const rest = names.map((name) => besides(all, name)).find((text) => text !== null);
    if (rest === undefined || rest === null) return [];
    if (!TRAILER.test(rest) || !looksLikeTrailer(rest) || NOT_OFFICIAL.test(rest)) return [];
    const language = Object.keys(LANGUAGES).find((l) => LANGUAGES[l]?.test(rest)) ?? null;
    if (language !== null && !languages.includes(language)) return [];

    const number = SEASON.exec(rest)
      ?.slice(1)
      .find((n) => n !== undefined);
    const years = (rest.match(YEAR) ?? []).map(Number);
    if (kind === "movie") {
      if (SHOW.test(rest) || year === null || !years.some((y) => Math.abs(y - year) <= 1)) return [];
    } else {
      if (number !== undefined && Number(number) !== wanted) return [];
      // Trailers of later seasons have a later year.
      if (year !== null && years.some((y) => y < year - 1)) return [];
      if (years.length === 0 && number === undefined && !SHOW.test(rest)) return [];
    }
    const rank = language === null ? languages.length : languages.indexOf(language);
    return [{ id, order, rank, season: kind === "tv" && number === undefined ? 1 : 0 }];
  });
  matches.sort((a, b) => a.season - b.season || a.rank - b.rank || a.order - b.order);
  return [...new Set(matches.map(({ id }) => id))].slice(0, MAX_FOUND);
}

/** What to type into the search, best first. */
export function searchTexts({ kind, names, year, season }: TrailerQuery, languages: readonly string[]): string[] {
  const [name, original = name] = names;
  if (!name || !original) return [];
  const german = languages[0] === "de";
  const text = (title: string, de: boolean): string => {
    const part = kind === "tv" ? `${de ? "Staffel" : "Season"} ${season ?? 1}` : "";
    const clean = title.replace(/[\p{Cc}\s]+/gu, " ").trim();
    return [clean.slice(0, 120), part, kind === "movie" ? year : "", de ? "Trailer German Deutsch" : "Official Trailer"]
      .filter((value) => value !== "" && value !== null)
      .join(" ");
  };
  return german ? [text(name, true), text(original, false)] : [text(original, false)];
}

export function youtubeSearchArgs(text: string, { tools, cacheDir }: YoutubeSearchOptions): string[] {
  const deno = tools.locate("deno");
  return [
    "--ignore-config",
    "--no-plugin-dirs",
    "--no-cookies",
    "--no-cookies-from-browser",
    ...["--cache-dir", cacheDir],
    ...(deno ? ["--js-runtimes", `deno:${deno}`] : []),
    // Only the list of results: no video is opened.
    ...["--flat-playlist", "--dump-single-json"],
    ...["--socket-timeout", "20", "--retries", "1"],
    "--",
    // The prefix makes sure that a name is never taken for an address or an option.
    `ytsearch${RESULTS}:${text}`,
  ];
}

/** Rejects with a {@link TrailerError}; an empty list means that YouTube was asked and has nothing that fits. */
export async function searchYoutube(
  query: TrailerQuery,
  job: MediaJob,
  options: YoutubeSearchOptions,
): Promise<string[]> {
  // Without a year a film cannot be told from its remakes.
  if (query.kind === "movie" && query.year === null) return [];
  for (const text of searchTexts(query, options.languages)) {
    if (job.signal.aborted) throw new TrailerError("ABORTED", "aborted");
    if (!options.tools.locate("yt-dlp")) throw new TrailerError("TOOL_MISSING", "yt-dlp is missing");
    job.onContact?.();
    const { code, stdout, stderr } = await runTool(
      options.tools,
      "yt-dlp",
      youtubeSearchArgs(text, options),
      TIMEOUT_MS,
      job,
    );
    if (code !== 0) {
      // Not the message itself: it can contain the name that was searched for.
      throw new TrailerError(classifyYoutubeError(stderr), `the search ended with code ${code}`);
    }
    const found = matchTrailers(parseResults(stdout), query, options.languages);
    if (found.length > 0) return found;
  }
  return [];
}

function parseResults(stdout: string): YoutubeSearchEntry[] {
  let body: unknown;
  try {
    body = JSON.parse(stdout);
  } catch {
    throw new TrailerError("FAILED", "the search result cannot be read");
  }
  const entries = resultSchema.safeParse(body).data?.entries ?? [];
  return entries.flatMap((entry) => entrySchema.safeParse(entry).data ?? []);
}
