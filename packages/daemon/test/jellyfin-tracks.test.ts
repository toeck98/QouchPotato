import { describe, expect, it } from "vitest";
import type { JellyfinItem } from "../src/services/catalog/jellyfin-client.js";
import { defaultTracks, mpvTracks, resolveTracks } from "../src/services/catalog/jellyfin-tracks.js";

/** Stream indices run through the whole file; two subtitle files lie next to it. */
const item: JellyfinItem = {
  Id: "e1",
  MediaSources: [{ Id: "src1", DefaultAudioStreamIndex: 3, DefaultSubtitleStreamIndex: 5 }],
  MediaStreams: [
    { Type: "Subtitle", Index: 0, IsExternal: true, Codec: "subrip", Language: "ger", Title: "Deutsch" },
    { Type: "Video", Index: 1 },
    { Type: "Audio", Index: 2, Language: "eng", IsDefault: true },
    { Type: "Audio", Index: 3, Language: "ger" },
    { Type: "Subtitle", Index: 4, Language: "eng" },
    { Type: "Subtitle", Index: 5, Language: "ger" },
    { Type: "Subtitle", Index: 6, IsExternal: true, Codec: "PGSSUB" },
    { Type: "Audio", Index: 7, IsExternal: true },
  ],
};

const map = (choice: Parameters<typeof mpvTracks>[3], source = item) => mpvTracks("http://jf", source, "src1", choice);

describe("Jellyfin streams → mpv tracks", () => {
  it("starts with the account's defaults, counted per type from 1", () => {
    expect(defaultTracks(item)).toEqual({ audioIndex: 3, subtitleIndex: 5 });
    expect(map({}).tracks).toEqual({ audio: 2, subtitle: 2 });
  });

  it("maps a choice and switches subtitles off", () => {
    expect(map({ audioIndex: 2, subtitleIndex: 4 }).tracks).toEqual({ audio: 1, subtitle: 1 });
    expect(map({ subtitleIndex: -1 }).tracks).toEqual({ audio: 2, subtitle: "no" });
  });

  it("loads readable subtitle files and selects the chosen one after loading", () => {
    const url = "http://jf/Videos/e1/src1/Subtitles/0/Stream.srt";
    expect(map({}).externalSubtitles).toEqual([{ url, title: "Deutsch", lang: "ger" }]);
    const chosen = map({ subtitleIndex: 0 });
    expect(chosen.tracks.subtitle).toBe("no");
    expect(chosen.externalSubtitles).toEqual([{ url, title: "Deutsch", lang: "ger", select: true }]);
  });

  it("ignores indices that cannot be chosen", () => {
    for (const choice of [{ audioIndex: 7 }, { audioIndex: 4 }, { subtitleIndex: 6 }, { subtitleIndex: 99 }]) {
      expect(resolveTracks(item, choice)).toEqual(defaultTracks(item));
    }
  });

  it("shows no subtitles if the server names no default, and decides nothing without a media source", () => {
    const none = { ...item, MediaSources: [{ Id: "src1" }] };
    expect(map({}, none).tracks).toEqual({ audio: 1, subtitle: "no" });
    const { MediaSources: _, ...unknown } = item;
    expect(map({}, unknown).tracks).toEqual({});
  });
});
