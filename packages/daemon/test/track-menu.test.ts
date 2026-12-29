import { type PlayerTrack, trackLabel } from "@qouchpotato/protocol";
import { describe, expect, it } from "vitest";
import { TrackMenu } from "../src/services/track-menu.js";

const track = (kind: PlayerTrack["kind"], id: number, more: Partial<PlayerTrack> = {}): PlayerTrack => ({
  id,
  kind,
  title: null,
  lang: null,
  codec: null,
  channels: null,
  selected: false,
  default: false,
  forced: false,
  external: false,
  ...more,
});

describe("trackLabel", () => {
  it("names language, layout and codec in German", () => {
    expect(trackLabel(track("audio", 1, { lang: "ger", channels: 6, codec: "ac3" }))).toBe("Deutsch · 5.1 · AC3");
    expect(trackLabel(track("sub", 2, { lang: "eng", title: "SDH", forced: true, external: true }))).toBe(
      "Englisch · SDH · erzwungen · extern",
    );
    expect(trackLabel(track("sub", 3, { lang: "und" }))).toBe("Spur 3");
    expect(trackLabel(track("audio", 4, { lang: "not a code" }))).toBe("not a code");
  });
});

describe("TrackMenu", () => {
  it("stays closed without a choice", () => {
    expect(new TrackMenu().open([track("video", 1), track("audio", 1)])).toBe(false);
  });

  it("scrolls long lists and keeps the cursor on its track", () => {
    const menu = new TrackMenu();
    const subs = Array.from({ length: 30 }, (_, i) => track("sub", i + 1, { title: `Nr ${i + 1} $path` }));
    expect(menu.open(subs)).toBe(true);
    menu.move(-1);
    expect(menu.selection()).toEqual({ kind: "sub", id: 30 });
    const text = menu.render();
    expect(text).toContain("▲");
    expect(text).not.toContain("▼");
    expect(text).not.toContain("$");
    expect(text.split("\n").length).toBeLessThanOrEqual(15);
    menu.update(subs.slice(1));
    expect(menu.selection()).toEqual({ kind: "sub", id: 30 });
  });
});
