import { describe, expect, it, vi } from "vitest";
import { ChapterPictures } from "../src/services/player/chapter-pictures.js";
import type { PreviewFrame, SeekPreviewSource } from "../src/services/player/seek-preview.js";

const tile = (positionSec: number): PreviewFrame => ({
  file: "/sheet",
  width: 320,
  height: 180,
  offset: positionSec * 4,
  stride: 12_800,
});
const card = (slot: number, positionSec: number) => ({
  slot,
  positionSec,
  x: 100 + slot * 300,
  y: 665,
  width: 266,
  height: 150,
});

function setup(frame: SeekPreviewSource["frame"] = async (position) => tile(position)) {
  const sent: unknown[][] = [];
  const shown = new Map<unknown, unknown[]>();
  const source = { aspect: 16 / 9, pictureWidth: 320, frame: vi.fn(frame) };
  const warn = vi.fn();
  const pictures = new ChapterPictures({
    source,
    command: async (command) => {
      sent.push([...command]);
      if (command[0] === "overlay-add") shown.set(command[1], [...command]);
      else shown.delete(command[1]);
    },
    log: { warn },
  });
  return { pictures, source, sent, shown, warn };
}

describe("ChapterPictures", () => {
  it("scales the tiles into the cards, with overlay ids of its own", async () => {
    const t = setup();
    await t.pictures.update([card(0, 10), card(1, 600)]);
    expect([...t.shown.keys()]).toEqual([20, 21]);
    // overlay-add <id> <x> <y> <file> <offset> <fmt> <w> <h> <stride> <dw> <dh>
    const args = ["/sheet", 2400, "bgra", 320, 180, 12_800, 266, 150];
    expect(t.shown.get(21)).toEqual(["overlay-add", 21, 400, 665, ...args]);
  });

  it("sends nothing again that is on the screen, and removes what is not wanted any more", async () => {
    const t = setup();
    await t.pictures.update([card(0, 10), card(1, 600)]);
    const before = t.sent.length;
    await t.pictures.update([card(0, 10), card(1, 600)]);
    expect(t.sent).toHaveLength(before);
    await t.pictures.update([card(0, 600)]);
    expect([...t.shown.keys()]).toEqual([20]);
    expect(t.shown.get(20)?.[5]).toBe(2400);
    await t.pictures.clear();
    expect(t.shown.size).toBe(0);
  });

  it("does not show a picture that arrives after the carousel was closed", async () => {
    let release = (): void => {};
    const t = setup(
      (position) =>
        new Promise((resolve) => {
          release = () => resolve(tile(position));
        }),
    );
    const update = t.pictures.update([card(0, 10)]);
    await t.pictures.clear();
    release();
    await update;
    expect(t.sent).toEqual([]);
  });

  it("shows the others if one cannot be loaded, and tries that one again only after reopening", async () => {
    const t = setup(async (position) => {
      if (position === 600) throw new Error("no sheet");
      return tile(position);
    });
    const cards = [card(0, 10), card(1, 600), card(2, 900)];
    await t.pictures.update(cards);
    await t.pictures.update(cards);
    expect([...t.shown.keys()]).toEqual([20, 22]);
    expect(t.warn).toHaveBeenCalledTimes(1);
    await t.pictures.clear();
    await t.pictures.update(cards);
    expect(t.warn).toHaveBeenCalledTimes(2);
  });
});
