/** Video, audio and subtitle tracks of what the built-in player plays. */

export const PLAYER_TRACK_KINDS = ["video", "audio", "sub"] as const;
export type PlayerTrackKind = (typeof PLAYER_TRACK_KINDS)[number];

export interface PlayerTrack {
  /** Number within its kind (mpv `vid` / `aid` / `sid`). */
  id: number;
  kind: PlayerTrackKind;
  title: string | null;
  lang: string | null;
  codec: string | null;
  channels: number | null;
  selected: boolean;
  default: boolean;
  forced: boolean;
  external: boolean;
}

export interface TrackSelection {
  kind: PlayerTrackKind;
  /** `"no"`: off (subtitles and audio; the picture cannot be switched off). */
  id: number | "no";
}

/** Nothing to choose with a single audio track, a single picture and no subtitles. */
export function hasTrackChoice(tracks: readonly PlayerTrack[]): boolean {
  const count = (kind: PlayerTrackKind): number => tracks.filter((t) => t.kind === kind).length;
  return count("audio") > 1 || count("sub") > 0 || count("video") > 1;
}

const CHANNELS: Record<number, string> = { 1: "Mono", 2: "Stereo", 6: "5.1", 8: "7.1" };

function languageName(lang: string | null): string | null {
  if (!lang || lang === "und") return null;
  try {
    return new Intl.DisplayNames(["de"], { type: "language" }).of(lang) ?? lang;
  } catch {
    return lang;
  }
}

/** German one-line name of a track, e.g. „Deutsch · 5.1 · AC3“. */
export function trackLabel(track: PlayerTrack): string {
  const language = languageName(track.lang);
  const title = track.title && track.title !== language ? track.title : null;
  const parts = [language, title].filter((p): p is string => p !== null);
  if (parts.length === 0) parts.push(`Spur ${track.id}`);
  if (track.kind === "audio" && track.channels) parts.push(CHANNELS[track.channels] ?? `${track.channels} Kanäle`);
  if (track.kind !== "sub" && track.codec) parts.push(track.codec.toUpperCase());
  if (track.forced) parts.push("erzwungen");
  if (track.external) parts.push("extern");
  return parts.join(" · ");
}
