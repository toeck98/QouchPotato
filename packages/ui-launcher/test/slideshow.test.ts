import type { PhotoSlide } from "@qouchpotato/ui-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fillsScreen, isPortrait, SLIDESHOW_RETRY_MS, Slideshow } from "../src/slideshow";
import { makeSlide } from "./support/photos";

const portrait = (id: string): PhotoSlide => makeSlide(id, { width: 3000, height: 4000 });

describe("slide formats", () => {
  it("fills the screen only when little is cut off", () => {
    expect(fillsScreen(makeSlide("a"))).toBe(true);
    expect(fillsScreen(makeSlide("a", { width: 4000, height: 3000 }))).toBe(true);
    expect(fillsScreen(makeSlide("a", { width: 3000, height: 3000 }))).toBe(false);
    expect(fillsScreen(makeSlide("a", { width: 6000, height: 1500 }))).toBe(false);
    expect(fillsScreen(makeSlide("a", { width: null, height: null }))).toBe(false);
  });

  it("knows the portrait format", () => {
    expect(isPortrait(portrait("a"))).toBe(true);
    expect(isPortrait(makeSlide("a"))).toBe(false);
    expect(isPortrait(makeSlide("a", { width: null, height: null }))).toBe(false);
  });
});

describe("Slideshow", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  function setup(pages: PhotoSlide[][], options: { pair?: boolean; broken?: string[] } = {}) {
    const shown: string[] = [];
    const cursors: (string | undefined)[] = [];
    const loaded: string[] = [];
    const ctx = { offline: false };
    const show = new Slideshow({
      fetch: async (cursor) => {
        cursors.push(cursor);
        if (ctx.offline) throw new TypeError("Failed to fetch");
        const page = cursor === undefined ? 0 : Number(cursor);
        const slides = pages[page % pages.length] ?? [];
        return { ok: true, slides, cursor: slides.length > 0 ? String(page + 1) : null, total: slides.length };
      },
      load: async (url) => {
        const id = url.slice("/img/v1/".length);
        loaded.push(id);
        if (options.broken?.includes(id)) throw new Error("broken");
      },
      onFrame: ({ slides }) => void shown.push(slides.map((s) => s.id).join("+")),
      durationMs: 10_000,
      pair: options.pair ?? false,
    });
    return { show, shown, cursors, loaded, ctx };
  }

  it("shows the photos in order and loads the next one ahead", async () => {
    const { show, shown, cursors, loaded } = setup([[makeSlide("a"), makeSlide("b")], [makeSlide("c")]]);
    show.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(shown).toEqual(["a"]);
    expect(loaded).toEqual(["a", "b"]);
    await vi.advanceTimersByTimeAsync(9_900);
    expect(shown).toEqual(["a"]);
    await vi.advanceTimersByTimeAsync(200);
    expect(shown).toEqual(["a", "b"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(shown).toEqual(["a", "b", "c"]);
    expect(cursors.slice(0, 2)).toEqual([undefined, "1"]);
  });

  it("skips broken photos", async () => {
    const { show, shown } = setup([[makeSlide("a"), makeSlide("b"), makeSlide("c")]], { broken: ["a", "b"] });
    show.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(shown).toEqual(["c"]);
    show.stop();
  });

  it("rests when no photo can be loaded or the daemon is away, and tries again", async () => {
    const all = ["a", "b"];
    const broken = [...all];
    const { show, shown, loaded, ctx } = setup([all.map((id) => makeSlide(id))], { broken });
    show.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(loaded).toHaveLength(5);
    await vi.advanceTimersByTimeAsync(SLIDESHOW_RETRY_MS - 100);
    expect(loaded).toHaveLength(5);
    broken.length = 0;
    ctx.offline = true;
    await vi.advanceTimersByTimeAsync(200);
    ctx.offline = false;
    await vi.advanceTimersByTimeAsync(SLIDESHOW_RETRY_MS);
    expect(shown.length).toBeGreaterThan(0);
    show.stop();
  });

  it("puts two photos in portrait format side by side", async () => {
    const { show, shown } = setup([[portrait("a")], [portrait("b"), portrait("c"), makeSlide("d")]], { pair: true });
    show.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(shown).toEqual(["a+b"]);
    await vi.advanceTimersByTimeAsync(20_100);
    expect(shown).toEqual(["a+b", "c", "d"]);
    show.stop();
  });

  it("does not pair a photo with itself", async () => {
    const { show, shown } = setup([[portrait("a")]], { pair: true });
    show.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(shown).toEqual(["a"]);
    show.stop();
  });

  it("shows nothing after it was stopped", async () => {
    const { show, shown } = setup([[makeSlide("a"), makeSlide("b")]]);
    show.start();
    await vi.advanceTimersByTimeAsync(0);
    show.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(shown).toEqual(["a"]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
