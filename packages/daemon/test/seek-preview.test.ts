import { describe, expect, it, vi } from "vitest";
import {
  clampTarget,
  formatTime,
  previewLayout,
  renderTimeline,
  SeekPreview,
  SEEK_TIMEOUT_MS,
  type PreviewSize,
  type SeekPreviewSource,
} from "../src/services/player/seek-preview.js";
import { waitFor } from "./helpers/fakes.js";

type Command = readonly unknown[] | Record<string, unknown>;

function setup(options: { frame?: SeekPreviewSource["frame"]; refuse?: (name: string) => boolean } = {}) {
  const sent: Command[] = [];
  const status = { positionSec: 100, durationSec: 3600 };
  const clock = { now: 0, gapMs: 1000 };
  const timers: { callback: () => void; ms: number; cleared: boolean }[] = [];
  const nameOf = (c: Command): string => String(Array.isArray(c) ? c[0] : (c as Record<string, unknown>)["name"]);
  const frame = vi.fn(
    options.frame ??
      (async (position: number, size: PreviewSize) => ({ file: `/f/${Math.floor(position / 10)}`, ...size })),
  );
  const preview = new SeekPreview({
    source: { aspect: 16 / 9, pictureWidth: 320, frame },
    command: async (command) => {
      sent.push(command);
      if (options.refuse?.(nameOf(command))) throw new Error("refused");
      return Array.isArray(command) && command[1] === "osd-dimensions" ? { w: 3840, h: 2160 } : null;
    },
    status: () => status,
    // Every key is a press of its own unless a test holds it down.
    now: () => (clock.now += clock.gapMs),
    setTimeout: (callback, ms) => timers.push({ callback, ms, cleared: false }) - 1,
    clearTimeout: (handle) => {
      const timer = timers[handle as number];
      if (timer) timer.cleared = true;
    },
    log: { warn: () => {} },
  });
  const named = (name: string) => sent.filter((c) => nameOf(c) === name);
  const has = (...words: unknown[]) => sent.some((c) => Array.isArray(c) && words.every((w, i) => c[i] === w));
  return { preview, sent, status, clock, timers, frame, named, has };
}

describe("seek preview state machine", () => {
  it("binds only left and right until it is opened", async () => {
    const t = setup();
    await t.preview.arm();
    const [closed, open] = t.named("define-section") as unknown[][];
    expect(closed?.[2]).toBe(
      "LEFT repeatable script-message qp-seek back\nRIGHT repeatable script-message qp-seek forward\n",
    );
    expect(open?.[2]).toContain("ENTER script-message qp-seek confirm\n");
    expect(open?.[2]).toContain("GO_BACK script-message qp-seek cancel\n");
    expect(open?.[2]).not.toContain("STOP");
    expect(t.named("enable-section")).toEqual([["enable-section", "qp-seek"]]);
    // OK and back without an open preview do nothing.
    const before = t.sent.length;
    await t.preview.handle("confirm");
    await t.preview.handle("cancel");
    await t.preview.handle("toString");
    expect(t.sent).toHaveLength(before);
  });

  it("moves the target without seeking and jumps on OK", async () => {
    const t = setup();
    await t.preview.arm();
    await t.preview.handle("forward");
    expect(t.preview.targetSec).toBe(110);
    await t.preview.handle("forward");
    await t.preview.handle("forward-long");
    await t.preview.handle("back");
    expect(t.preview.targetSec).toBe(170);
    expect(t.named("seek")).toEqual([]);
    expect(t.has("enable-section", "qp-seek-open")).toBe(true);
    await waitFor(() => t.named("overlay-add").some((c) => (c as unknown[])[4] === "/f/17"));
    const [, id, x, y, , offset, format, width, height, stride] = t.named("overlay-add").at(-1) as number[];
    expect([id, offset, format, width, height, stride]).toEqual([0, 0, "bgra", 960, 540, 3840]);
    expect(x).toBeGreaterThanOrEqual(0);
    expect(y).toBeGreaterThan(0);
    expect(t.named("osd-overlay").at(-1)).toMatchObject({ format: "ass-events", res_x: 3840, res_y: 2160 });

    await t.preview.handle("confirm");
    expect(t.preview.isOpen).toBe(false);
    expect(t.sent.at(-1)).toEqual(["seek", 170, "absolute"]);
    expect(t.has("disable-section", "qp-seek-open")).toBe(true);
    expect(t.has("overlay-remove", 0)).toBe(true);
    expect(t.named("osd-overlay").at(-1)).toMatchObject({ format: "none" });
    // Left and right stay bound.
    expect(t.has("disable-section", "qp-seek")).toBe(false);
  });

  it("moves faster while the key is held down", async () => {
    const t = setup();
    t.clock.gapMs = 200;
    for (let i = 0; i < 12; i++) await t.preview.handle("forward");
    expect(t.preview.targetSec).toBe(100 + 5 * 10 + 5 * 30 + 2 * 60);
    t.clock.gapMs = 1000;
    await t.preview.handle("forward");
    expect(t.preview.targetSec).toBe(430);
  });

  it("gives up on back and after a while without a key", async () => {
    const t = setup();
    await t.preview.arm();
    await t.preview.handle("back");
    await t.preview.handle("cancel");
    expect(t.preview.isOpen).toBe(false);
    await t.preview.handle("back");
    const timer = t.timers.at(-1)!;
    expect(timer).toMatchObject({ ms: SEEK_TIMEOUT_MS, cleared: false });
    timer.callback();
    await waitFor(() => !t.preview.isOpen);
    expect(t.named("seek")).toEqual([]);
  });

  it("starts again from the current position", async () => {
    const t = setup();
    await t.preview.arm();
    await t.preview.handle("forward");
    await t.preview.handle("cancel");
    t.status.positionSec = 500;
    await t.preview.handle("back");
    expect(t.preview.targetSec).toBe(490);
  });

  it("does not show a picture that arrives after closing", async () => {
    let release = (): void => {};
    const t = setup({
      frame: (_position, size) =>
        new Promise((resolve) => {
          release = () => resolve({ file: "/late", ...size });
        }),
    });
    await t.preview.arm();
    await t.preview.handle("forward");
    await t.preview.handle("cancel");
    release();
    await new Promise((r) => setTimeout(r, 10));
    expect(t.named("overlay-add")).toEqual([]);
  });

  it("catches up with the latest target after a slow picture", async () => {
    const waiting: (() => void)[] = [];
    const t = setup({
      frame: (position, size) =>
        new Promise((resolve) => waiting.push(() => resolve({ file: `/f/${position}`, ...size }))),
    });
    await t.preview.arm();
    for (let i = 0; i < 5; i++) await t.preview.handle("forward");
    expect(t.frame).toHaveBeenCalledTimes(1);
    waiting.shift()?.();
    await waitFor(() => t.frame.mock.calls.length === 2);
    expect(t.frame.mock.calls[1]?.[0]).toBe(150);
  });

  it("gives the keys back to mpv after repeated failures", async () => {
    const t = setup({ frame: () => Promise.reject(new Error("broken")) });
    await t.preview.arm();
    await t.preview.handle("forward");
    await t.preview.handle("forward");
    await t.preview.handle("forward");
    await waitFor(() => t.has("disable-section", "qp-seek"));
    expect(t.preview.isOpen).toBe(false);
    const before = t.sent.length;
    await t.preview.handle("forward");
    await t.preview.arm();
    expect(t.sent).toHaveLength(before);
  });

  it("shows the time as text if mpv has no osd-overlay", async () => {
    const t = setup({ refuse: (name) => name === "osd-overlay" });
    await t.preview.arm();
    await t.preview.handle("forward");
    expect(t.has("show-text", "0:01:50")).toBe(true);
    expect(t.preview.isOpen).toBe(true);
  });
});

describe("seek preview fan", () => {
  /** A tile of a decoded sheet: 320 × 180 out of 3200 × 1800. */
  const tile = async (position: number) => ({
    file: "/sheet",
    width: 320,
    height: 180,
    offset: Math.floor(position / 10) * 1280,
    stride: 12_800,
  });
  const onScreen = (sent: Command[]): Map<unknown, unknown[]> => {
    const shown = new Map<unknown, unknown[]>();
    for (const c of sent as unknown[][]) {
      if (c[0] === "overlay-add") shown.set(c[1], c);
      else if (c[0] === "overlay-remove") shown.delete(c[1]);
    }
    return shown;
  };

  it("passes the display size after the stride, the target on top", async () => {
    const t = setup({ frame: tile });
    await t.preview.handle("forward");
    await waitFor(() => t.has("overlay-remove", 0));
    const shown = onScreen(t.sent);
    expect([...shown.keys()].sort()).toEqual([10, 11, 12, 13, 14]);
    const center = shown.get(14)!;
    // overlay-add <id> <x> <y> <file> <offset> <fmt> <w> <h> <stride> <dw> <dh>
    expect(center).toHaveLength(12);
    expect(center.slice(4)).toEqual(["/sheet", 11 * 1280, "bgra", 320, 180, 12_800, 462, 260]);
  });

  it("removes the cards that do not exist at the start and the end of the film", async () => {
    const t = setup({ frame: tile });
    await t.preview.handle("back");
    await waitFor(() => onScreen(t.sent).size === 5);
    await t.preview.handle("back-long");
    await t.preview.handle("back-long");
    expect(t.preview.targetSec).toBe(0);
    await waitFor(() => onScreen(t.sent).size === 3);
    expect([...onScreen(t.sent).keys()].sort()).toEqual([11, 13, 14]);
    await t.preview.handle("cancel");
    expect(onScreen(t.sent).size).toBe(0);

    t.status.positionSec = 3595;
    await t.preview.handle("forward");
    expect(t.preview.targetSec).toBe(3595);
    await waitFor(() => onScreen(t.sent).size === 3);
    expect([...onScreen(t.sent).keys()].sort()).toEqual([10, 12, 14]);
  });

  it("shows the others if a neighbour cannot be loaded", async () => {
    const t = setup({ frame: (p) => (p > 125 ? Promise.reject(new Error("no sheet")) : tile(p)) });
    await t.preview.handle("forward");
    await waitFor(() => t.has("overlay-remove", 11));
    expect([...onScreen(t.sent).keys()].sort()).toEqual([10, 12, 13, 14]);
  });

  it("falls back to one centred picture if mpv cannot scale", async () => {
    const t = setup({ frame: tile });
    const send = t.sent.push.bind(t.sent);
    t.sent.push = (command) => {
      if (Array.isArray(command) && command[0] === "overlay-add" && command.length > 10) throw new Error("refused");
      return send(command);
    };
    await t.preview.handle("forward");
    await waitFor(() => t.named("overlay-add").length === 1);
    expect([...onScreen(t.sent).keys()]).toEqual([0]);
    const { picture } = previewLayout({ width: 3840, height: 2160 }, { aspect: 16 / 9, pictureWidth: 320 }, 110 / 3600);
    const [, , x, y] = onScreen(t.sent).get(0) as number[];
    expect([x, y]).toEqual([picture.x + (picture.width - 320) / 2, picture.y + picture.height - 180]);
  });
});

describe("seek preview drawing", () => {
  const source = { aspect: 16 / 9, pictureWidth: 320 };

  it("formats and clamps times", () => {
    expect(formatTime(0)).toBe("0:00:00");
    expect(formatTime(3725.9)).toBe("1:02:05");
    expect(clampTarget(-3, 100)).toBe(0);
    expect(clampTarget(200, 100)).toBe(95);
    expect(clampTarget(200, 0)).toBe(200);
  });

  it("keeps the picture on the screen", () => {
    const screen = { width: 1920, height: 1080 };
    for (const fraction of [-1, 0, 0.5, 1, 2]) {
      const { picture, bar } = previewLayout(screen, source, fraction);
      expect(picture.x).toBeGreaterThanOrEqual(bar.x);
      expect(picture.x + picture.width).toBeLessThanOrEqual(bar.x + bar.width);
      expect(picture.y + picture.height).toBeLessThan(bar.y);
    }
    const tall = previewLayout(screen, { aspect: 0.5, pictureWidth: 320 }, 0).picture;
    expect(tall.height).toBeLessThanOrEqual(360);
  });

  it("names target and distance", () => {
    const layout = previewLayout({ width: 1920, height: 1080 }, source, 0.1);
    const text = renderTimeline(layout, { targetSec: 70, positionSec: 100, durationSec: 3600 });
    expect(text).toContain("0:01:10 / 1:00:00  (−0:00:30)");
    expect(text).toContain("OK: springen");
    expect(renderTimeline(layout, { targetSec: 70, positionSec: 0, durationSec: 0 })).not.toContain("NaN");
  });
});
