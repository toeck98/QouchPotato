import type { JellyfinItem, JellyfinMediaStream } from "./jellyfin-client.js";

/**
 * Audio and subtitle streams of a Jellyfin item. Jellyfin numbers all streams of a file through (`Index`), mpv
 * counts audio and subtitle tracks separately from 1, and subtitle files next to the video only exist in mpv once
 * they are added. This module is the only place that translates between the two.
 */

/** Subtitle formats mpv reads as a file of their own. */
const SUBTITLE_FORMATS: Record<string, string> = { srt: "srt", subrip: "srt", ass: "ass", ssa: "ssa", vtt: "vtt" };

/** `Index` of a subtitle choice that shows none. */
export const SUBTITLES_OFF = -1;

/** Stream indices to play (absent: not decided). */
export interface TrackChoice {
  audioIndex?: number;
  subtitleIndex?: number;
}

export interface ExternalSubtitle {
  url: string;
  title: string | null;
  lang: string | null;
  /** Show it as soon as it is loaded. */
  select?: boolean;
}

/** mpv track ids to set before the file is loaded. */
export interface MpvTracks {
  audio?: number;
  subtitle?: number | "no";
}

type StreamType = "Audio" | "Subtitle";

const externalFormat = (s: JellyfinMediaStream): string | undefined => SUBTITLE_FORMATS[s.Codec?.toLowerCase() ?? ""];

/** Can this stream be chosen? Of the files next to the video only subtitles mpv can read are loaded. */
export function isSelectable(s: JellyfinMediaStream): s is JellyfinMediaStream & { Index: number } {
  if (!Number.isInteger(s.Index) || (s.Index as number) < 0) return false;
  if (s.Type === "Audio") return !s.IsExternal;
  return s.Type === "Subtitle" && (!s.IsExternal || externalFormat(s) !== undefined);
}

const ofType = (item: JellyfinItem, type: StreamType) =>
  (item.MediaStreams ?? []).filter(isSelectable).filter((s) => s.Type === type);

/**
 * What plays without a choice. Jellyfin already applied the account's language preferences to the media source; no
 * default subtitle there means none. Without a media source nothing is known and the player decides.
 */
export function defaultTracks(item: JellyfinItem): TrackChoice {
  const source = item.MediaSources?.[0];
  if (!source) return {};
  const audio = ofType(item, "Audio");
  const preferred =
    audio.find((s) => s.Index === source.DefaultAudioStreamIndex) ?? audio.find((s) => s.IsDefault) ?? audio[0];
  const subtitle = ofType(item, "Subtitle").find((s) => s.Index === source.DefaultSubtitleStreamIndex);
  return {
    ...(preferred ? { audioIndex: preferred.Index } : {}),
    subtitleIndex: subtitle?.Index ?? SUBTITLES_OFF,
  };
}

/** The viewer's choice on top of the defaults; an index the item does not have is ignored. */
export function resolveTracks(item: JellyfinItem, choice: TrackChoice): TrackChoice {
  const has = (type: StreamType, index: number): boolean => ofType(item, type).some((s) => s.Index === index);
  const out = defaultTracks(item);
  const { audioIndex, subtitleIndex } = choice;
  if (audioIndex !== undefined && has("Audio", audioIndex)) out.audioIndex = audioIndex;
  if (subtitleIndex !== undefined && (subtitleIndex === SUBTITLES_OFF || has("Subtitle", subtitleIndex))) {
    out.subtitleIndex = subtitleIndex;
  }
  return out;
}

/** 1-based position among the streams of its type inside the file, which is mpv's track id. */
function mpvId(item: JellyfinItem, type: StreamType, index: number): number | undefined {
  const embedded = (item.MediaStreams ?? [])
    .filter((s) => s.Type === type && !s.IsExternal && Number.isInteger(s.Index))
    .map((s) => s.Index as number)
    .sort((a, b) => a - b);
  const position = embedded.indexOf(index);
  return position < 0 ? undefined : position + 1;
}

/** How mpv has to be set up: the track ids to select and the subtitle files to add after loading. */
export function mpvTracks(
  base: string,
  item: JellyfinItem,
  mediaSourceId: string,
  choice: TrackChoice,
): { tracks: MpvTracks; externalSubtitles: ExternalSubtitle[] } {
  const { audioIndex, subtitleIndex } = resolveTracks(item, choice);
  const tracks: MpvTracks = {};
  const audio = audioIndex === undefined ? undefined : mpvId(item, "Audio", audioIndex);
  if (audio !== undefined) tracks.audio = audio;
  // An external file does not exist yet: show nothing until it is added and selected.
  if (subtitleIndex !== undefined) tracks.subtitle = mpvId(item, "Subtitle", subtitleIndex) ?? "no";

  const externalSubtitles = ofType(item, "Subtitle")
    .filter((s) => s.IsExternal)
    .map((s): ExternalSubtitle => {
      const path = `${encodeURIComponent(item.Id)}/${encodeURIComponent(mediaSourceId)}/Subtitles/${s.Index}`;
      return {
        url: `${base}/Videos/${path}/Stream.${externalFormat(s)}`,
        title: s.Title ?? null,
        lang: s.Language ?? null,
        ...(s.Index === subtitleIndex ? { select: true } : {}),
      };
    });
  return { tracks, externalSubtitles };
}
