import { describe, expect, it } from "vitest";
import {
  carouselLayout,
  formatHudTime,
  HUD_CONTROLS,
  PlayerHud,
  trickplayFanLayout,
  type HudSnapshot,
} from "../src/services/player/player-hud.js";

function snapshot(overrides: Partial<HudSnapshot> = {}): HudSnapshot {
  return {
    title: "Der Weg des Wassers",
    seriesTitle: "Severance",
    episodeBadge: "S02 E04",
    positionSec: 100,
    durationSec: 2970,
    bufferSec: 400,
    paused: false,
    speed: 1,
    subtitleDelayMs: 0,
    aspect: "original",
    accent: "jellyfin",
    statsVisible: false,
    qualityId: "direct",
    tracks: [
      {
        id: 1,
        kind: "audio",
        title: "Deutsch",
        lang: "de",
        codec: "eac3",
        channels: 6,
        selected: true,
        default: true,
        forced: false,
        external: false,
      },
      {
        id: 1,
        kind: "sub",
        title: "Deutsch (SRT)",
        lang: "de",
        codec: "srt",
        channels: null,
        selected: true,
        default: false,
        forced: false,
        external: true,
      },
    ],
    chapters: [
      { title: "Intro", startSec: 0 },
      { title: "Kapitel 1", startSec: 45 },
      { title: "Abspann", startSec: 2680 },
    ],
    intro: null,
    outro: null,
    hasNextEpisode: true,
    nextEpisodeTitle: "S02 E05 · Trojan's Horse",
    nowMs: new Date("2026-12-30T21:15:00Z").getTime(),
    ...overrides,
  };
}

describe("PlayerHud state machine", () => {
  it("opens SeekPreview on left/right when HUD is hidden (decision 1)", () => {
    const hud = new PlayerHud();
    expect(hud.visible).toBe(false);
    expect(hud.handleKey("left", snapshot())).toEqual({ type: "open_preview", direction: "back" });
    expect(hud.handleKey("right", snapshot())).toEqual({ type: "open_preview", direction: "forward" });
    expect(hud.visible).toBe(false);
  });

  it("handles intro skip pill when OK is pressed inside the intro", () => {
    const hud = new PlayerHud();
    const snap = snapshot({ positionSec: 20, intro: { startSec: 10, endSec: 45 } });
    expect(hud.contextPill(snap)).toEqual({ kind: "intro", label: "Intro überspringen" });
    expect(hud.handleKey("ok", snap)).toEqual({ type: "skip_intro" });
  });

  it("exits hierarchically on back: panel -> carousel -> cancel next / hide HUD -> quit", () => {
    const hud = new PlayerHud();
    const snap = snapshot();
    expect(hud.handleKey("back", snap)).toEqual({ type: "quit" });

    hud.show("controls");
    hud.carouselOpen = true;
    hud.panelOpen = "settings";
    hud.focusZone = "panel";

    expect(hud.handleKey("back", snap)).toEqual({ type: "none" });
    expect(hud.panelOpen).toBeNull();
    expect(hud.carouselOpen).toBe(true);

    expect(hud.handleKey("back", snap)).toEqual({ type: "none" });
    expect(hud.carouselOpen).toBe(false);
    expect(hud.visible).toBe(true);

    expect(hud.handleKey("back", snap)).toEqual({ type: "none" });
    expect(hud.visible).toBe(false);

    expect(hud.handleKey("back", snap)).toEqual({ type: "quit" });
  });

  it("supports cancelling next-episode countdown in the outro", () => {
    const hud = new PlayerHud();
    const snap = snapshot({ positionSec: 2940, outro: { startSec: 2925, endSec: 2970 } });
    hud.show("controls");
    expect(hud.contextPill(snap)?.kind).toBe("next");
    expect(hud.handleKey("back", snap)).toEqual({ type: "cancel_next_countdown" });
    expect(hud.nextCancelled).toBe(true);
    expect(hud.contextPill(snap)).toBeNull();
  });

  it("adjusts subtitle sync offset in 50 ms steps", () => {
    const hud = new PlayerHud();
    const snap = snapshot({ subtitleDelayMs: 100 });
    hud.show("controls");
    hud.controlIndex = HUD_CONTROLS.findIndex((c) => c.id === "subtitles");
    hud.handleKey("ok", snap);
    expect(hud.panelOpen).toBe("subtitles");
    // Move to the last entry (Timing anpassen / Sync).
    const items = hud.panelItems(snap);
    hud.panelIndex = items.length - 1;
    expect(hud.handleKey("right", snap)).toEqual({ type: "set_subtitle_delay", delayMs: 150 });
    expect(hud.handleKey("left", snap)).toEqual({ type: "set_subtitle_delay", delayMs: 50 });
  });

  it("cycles quality, speed, aspect, accent and stats in settings panel", () => {
    const hud = new PlayerHud();
    const snap = snapshot();
    hud.show("panel");
    hud.panelOpen = "settings";

    hud.panelIndex = 0;
    expect(hud.handleKey("ok", snap)).toEqual({ type: "set_quality", qualityId: "4k_40" });
    hud.panelIndex = 1;
    expect(hud.handleKey("ok", snap)).toEqual({ type: "set_speed", speed: 1.25 });
    hud.panelIndex = 2;
    expect(hud.handleKey("ok", snap)).toEqual({ type: "set_aspect", aspect: "zoom" });
    hud.panelIndex = 3;
    expect(hud.handleKey("ok", snap)).toEqual({ type: "set_accent", accent: "youtube" });
    hud.panelIndex = 4;
    expect(hud.handleKey("ok", snap)).toEqual({ type: "toggle_stats" });
  });

  it("raises subtitle position when chapter carousel is open", () => {
    const hud = new PlayerHud();
    expect(hud.subtitlePosPct()).toBe(90);
    hud.show("carousel");
    hud.carouselOpen = true;
    expect(hud.subtitlePosPct()).toBe(68);
  });
});

describe("PlayerHud rendering and trickplay fan", () => {
  it("renders title, episode badge, chapter label, and OLED-safe colors scaled to 4K", () => {
    const hud = new PlayerHud();
    hud.show("controls");
    const out = hud.render({ width: 3840, height: 2160 }, snapshot());
    expect(out).toContain("Severance [S02 E04]");
    expect(out).toContain("Der Weg des Wassers");
    expect(out).toContain("Kapitel 1");
    expect(out).toContain("&HD8D8D8&");
    expect(out).toContain("&HDCA400&");
  });

  it("draws scrim bands that neither overlap nor leave gaps", () => {
    for (const [width, height] of [
      [1920, 1080],
      [3840, 2160],
      [1366, 768],
    ] as const) {
      const hud = new PlayerHud();
      hud.show("controls");
      const out = hud.render({ width, height }, snapshot());
      const bands = [...out.matchAll(/\\pos\(0,(\d+)\)\S*?\\p1\}m 0 0 l (\d+) 0 \d+ (\d+) /g)]
        .filter((m) => Number(m[2]) === width)
        .map((m) => ({ y: Number(m[1]), h: Number(m[3]) }))
        .sort((a, b) => a.y - b.y);
      expect(bands).toHaveLength(48);
      for (const part of [bands.slice(0, 24), bands.slice(24)]) {
        part.slice(1).forEach((b, i) => {
          expect(b.y).toBe(part[i]!.y + part[i]!.h);
        });
      }
      expect(bands[0]!.y).toBe(0);
      expect(bands.at(-1)!.y + bands.at(-1)!.h).toBe(height);
    }
  });

  it("keeps the focused entry of a long panel in view", () => {
    const hud = new PlayerHud();
    const sub = snapshot().tracks[1]!;
    const snap = snapshot({
      tracks: Array.from({ length: 20 }, (_, i) => ({ ...sub, id: i + 1, title: `Spur ${i + 1}`, selected: false })),
    });
    hud.show("panel");
    hud.panelOpen = "subtitles";
    expect(hud.render({ width: 1920, height: 1080 }, snap)).not.toContain("Timing anpassen");
    hud.panelIndex = 21;
    const out = hud.render({ width: 1920, height: 1080 }, snap);
    expect(out).toContain("Timing anpassen");
    expect(out).toContain("Spur 20");
  });

  it("names channel layouts and escapes titles", () => {
    const hud = new PlayerHud();
    hud.show("panel");
    hud.panelOpen = "audio";
    const track = { ...snapshot().tracks[0]!, title: "{\\fs200}\nTon" };
    const out = hud.render({ width: 1920, height: 1080 }, snapshot({ tracks: [track] }));
    expect(out).toContain("EAC3 5.1");
    expect(out).toContain("(/fs200) Ton");
  });

  it("lays the chapter cards out with a picture area inside each card", () => {
    for (const [width, height] of [
      [1920, 1080],
      [3840, 2160],
      [1366, 768],
    ] as const) {
      for (const pictureAspect of [16 / 9, 2.4, 4 / 3]) {
        const { slots, titleY } = carouselLayout({ width, height }, { count: 20, focused: 0, pictureAspect });
        expect(slots.map((s) => s.index)).toEqual([0, 1, 2, 3, 4]);
        for (const { x, y, width: w, height: h, picture, pictureArea } of slots) {
          expect(x + w).toBeLessThanOrEqual(width);
          expect(y).toBeGreaterThan(titleY);
          // Above the time line.
          expect(y + h).toBeLessThan(height * 0.855);
          for (const inner of [pictureArea!, picture!]) {
            expect(inner.x).toBeGreaterThanOrEqual(x);
            expect(inner.y).toBeGreaterThanOrEqual(y);
            expect(inner.x + inner.width).toBeLessThanOrEqual(x + w);
            expect(inner.y + inner.height).toBeLessThan(y + h);
          }
          expect(Math.abs(picture!.width / picture!.height - pictureAspect)).toBeLessThan(0.06);
        }
      }
    }
    const screen = { width: 1920, height: 1080 };
    const text = carouselLayout(screen, { count: 20, focused: 19, pictureAspect: null });
    expect(text.slots.map((s) => s.index)).toEqual([15, 16, 17, 18, 19]);
    expect(text.slots.every((s) => s.picture === null)).toBe(true);
    expect(carouselLayout(screen, { count: 0, focused: 0, pictureAspect: null }).slots).toEqual([]);
  });

  it("names the chapter pictures only while the carousel can be seen", () => {
    const screen = { width: 1920, height: 1080 };
    const hud = new PlayerHud();
    const snap = snapshot();
    hud.show("carousel");
    hud.carouselOpen = true;
    expect(hud.carouselPictures(screen, snap)).toEqual([]);
    hud.pictureAspect = 16 / 9;
    // A little into the chapter; the next episode has no picture.
    expect(hud.carouselPictures(screen, snap).map((p) => [p.slot, p.positionSec])).toEqual([
      [0, 10],
      [1, 55],
      [2, 2690],
    ]);
    // Subtitles and cards do not overlap.
    const { titleY } = carouselLayout(screen, { count: 4, focused: 0, pictureAspect: 16 / 9 });
    expect((hud.subtitlePosPct(screen) / 100) * screen.height).toBeLessThan(titleY);
    hud.panelOpen = "settings";
    expect(hud.carouselPictures(screen, snap)).toEqual([]);
    hud.hide();
    expect(hud.carouselPictures(screen, snap)).toEqual([]);
  });

  it("does not switch through the settings while right is held down", () => {
    const hud = new PlayerHud();
    hud.show("panel");
    hud.panelOpen = "settings";
    expect(hud.handleKey("right", snapshot())).toMatchObject({ type: "set_quality" });
    expect(hud.handleKey("right", snapshot(), true)).toEqual({ type: "none" });
  });

  it("formats times cleanly", () => {
    expect(formatHudTime(14)).toBe("00:14");
    expect(formatHudTime(3725)).toBe("1:02:05");
  });

  it("clamps a 5-card trickplay fan inside the screen edges", () => {
    const screen = { width: 1920, height: 1080 };
    const startFan = trickplayFanLayout(screen, 16 / 9, 0, 2970, 10);
    expect(startFan.every((s) => s.x >= 0 && s.x + s.width <= screen.width)).toBe(true);
    const midFan = trickplayFanLayout(screen, 16 / 9, 1000, 2970, 10);
    expect(midFan).toHaveLength(5);
    expect(midFan.find((s) => s.offset === 0)?.brightness).toBe(1);
    expect(midFan.find((s) => s.offset === -2)?.brightness).toBe(0.45);
  });
});
