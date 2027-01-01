/** YouTube videos that could be the trailer of a title, and how to pick the best one. */

export type YoutubeCandidateSource = "tmdb" | "kinocheck" | "jellyfin_remote" | "igdb" | "cinemeta";

export interface YoutubeCandidate {
  source: YoutubeCandidateSource;
  /** Checked against {@link isYoutubeId}: safe as a command line argument and in a URL. */
  video_id: string;
  name: string;
  /** ISO 639-1, `null` = unknown. */
  language: string | null;
  official: boolean;
  type: "Trailer" | "Teaser";
  /** Height in pixels, 0 = unknown. */
  size: number;
  /** ISO timestamp, empty = unknown. */
  published_at: string;
}

const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;
export const isYoutubeId = (value: unknown): value is string => typeof value === "string" && YOUTUBE_ID.test(value);

/** Video id of a `youtube.com/watch?v=` or `youtu.be/` link (Jellyfin `RemoteTrailers`). */
export function youtubeIdFromUrl(value: string): string | null {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.replace(/^(?:www|m)\./, "");
  const id =
    host === "youtu.be"
      ? url.pathname.slice(1)
      : host === "youtube.com" && url.pathname === "/watch"
        ? url.searchParams.get("v")
        : null;
  return isYoutubeId(id) ? id : null;
}

/** Link or bare id, as typed by a person. */
export const parseYoutubeVideo = (value: string): string | null =>
  isYoutubeId(value) ? value : youtubeIdFromUrl(value);

const NOT_A_TRAILER = /\b(?:reactions?|reviews?|clips?|featurettes?|behind the scenes)\b/i;
export const looksLikeTrailer = (name: string): boolean => !NOT_A_TRAILER.test(name);

const OFFICIAL_NAME = /\b(?:offizieller|official) trailer\b/i;
const SOURCE_ORDER: Readonly<Record<YoutubeCandidateSource, number>> = {
  tmdb: 0,
  igdb: 0,
  kinocheck: 1,
  jellyfin_remote: 2,
  cinemeta: 3,
};

/** For comparing names: lower case, without accents and punctuation, words separated by one space. */
export function normalizeName(name: string): string {
  return (
    name
      // Before normalising: that would turn ™ into the letters "TM".
      .replace(/[™®©]/g, "")
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim()
  );
}

/** Best first, each video once: language, source, official, trailer before teaser, name, resolution, newest. */
export function rankTrailers(
  candidates: readonly YoutubeCandidate[],
  languages: readonly string[],
): YoutubeCandidate[] {
  const language = ({ language: l }: YoutubeCandidate): number => {
    const index = l === null ? -1 : languages.indexOf(l);
    return index === -1 ? languages.length : index;
  };
  const score = (c: YoutubeCandidate): number[] => [
    language(c),
    SOURCE_ORDER[c.source],
    c.official ? 0 : 1,
    c.type === "Trailer" ? 0 : 1,
    OFFICIAL_NAME.test(c.name) ? 0 : 1,
    -c.size,
    -(Date.parse(c.published_at) || 0),
  ];
  const ranked = candidates
    .filter((c) => looksLikeTrailer(c.name) && (c.language === null || languages.includes(c.language)))
    .map((candidate) => ({ candidate, key: score(candidate) }))
    .sort((a, b) => {
      const at = a.key.findIndex((value, i) => value !== b.key[i]);
      return at === -1 ? 0 : (a.key[at] as number) - (b.key[at] as number);
    });
  const seen = new Set<string>();
  return ranked.flatMap(({ candidate }) => {
    if (seen.has(candidate.video_id)) return [];
    seen.add(candidate.video_id);
    return [candidate];
  });
}
