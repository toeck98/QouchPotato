import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadOrder,
  parseTrickplay,
  sheetCount,
  sweepTrickplay,
  thumbnailAt,
  TrickplayLoader,
  type TrickplayInfo,
} from "../src/services/player/trickplay.js";
import { FakeFfmpeg, JPEG, trickplayOf } from "./helpers/fake-ffmpeg.js";
import { waitFor } from "./helpers/fakes.js";

const info: TrickplayInfo = {
  width: 320,
  height: 180,
  tileWidth: 10,
  tileHeight: 10,
  thumbnailCount: 720,
  intervalMs: 10_000,
};
const size = { width: 640, height: 360 };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "qp-tp-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("trickplay metadata", () => {
  it("takes the widest reasonable resolution of the media source", () => {
    const widths = (list: number[]) => ({
      abc123: Object.fromEntries(
        list.map((w) => [
          String(w),
          { Width: w, Height: 180, TileWidth: 10, TileHeight: 10, ThumbnailCount: 5, Interval: 10_000 },
        ]),
      ),
    });
    expect(parseTrickplay(widths([1280, 320, 640]), "ABC-123")?.width).toBe(640);
    expect(parseTrickplay(widths([1280, 960]), "abc123")?.width).toBe(960);
    expect(parseTrickplay(trickplayOf("src1"), "src1")).toEqual(info);
  });

  it("refuses missing, foreign and implausible data", () => {
    expect(parseTrickplay(undefined, "src1")).toBeNull();
    expect(parseTrickplay({}, "src1")).toBeNull();
    expect(parseTrickplay(trickplayOf("other"), "src1")).toBeNull();
    const broken = (patch: object) => ({ src1: { "320": { ...trickplayOf("src1")["src1"]?.["320"], ...patch } } });
    for (const patch of [{ Width: "320" }, { Interval: 0 }, { TileWidth: 1000 }, { ThumbnailCount: 0 }]) {
      expect(parseTrickplay(broken(patch), "src1")).toBeNull();
    }
  });
});

describe("tile maths", () => {
  it.each([
    [-5, 0, 0, 0, 0],
    [0, 0, 0, 0, 0],
    [9.99, 0, 0, 0, 0],
    [10, 1, 0, 320, 0],
    [100, 10, 0, 0, 180],
    [999, 99, 0, 2880, 1620],
    [1000, 100, 1, 0, 0],
    [1234, 123, 1, 960, 360],
    // Behind the last picture.
    [99_999, 719, 7, 2880, 180],
  ])("%s s is picture %s in sheet %s at %s,%s", (position, index, tileIndex, x, y) => {
    expect(thumbnailAt(info, position)).toEqual({ index, tileIndex, x, y });
  });

  it("counts the sheets and loads those near the position first", () => {
    expect(sheetCount(info)).toBe(8);
    expect(loadOrder(8, 3)).toEqual([3, 4, 2, 5, 1, 6, 0, 7]);
    expect(loadOrder(4, 0)).toEqual([0, 1, 2, 3]);
    expect(loadOrder(4, 9)).toEqual([3, 2, 1, 0]);
    expect(loadOrder(0, 0)).toEqual([]);
  });
});

describe("TrickplayLoader", () => {
  const loader = (options: { tools?: FakeFfmpeg; fetchSheet?: (i: number, s: AbortSignal) => Promise<Uint8Array> }) =>
    new TrickplayLoader({
      info,
      tools: options.tools ?? new FakeFfmpeg(),
      fetchSheet: options.fetchSheet ?? (async () => JPEG),
      dir,
      log: { warn: () => {} },
    });
  const files = () => readdirSync(dir, { recursive: true }) as string[];

  it("loads the sheets around the position first and removes everything at the end", async () => {
    const loaded: number[] = [];
    const tools = new FakeFfmpeg();
    const trickplay = loader({
      tools,
      fetchSheet: async (index) => {
        loaded.push(index);
        return JPEG;
      },
    });
    // 3500 s is picture 350: sheet 3.
    expect(await trickplay.start(3500)).toBe(true);
    await waitFor(() => loaded.length === 8);
    expect(loaded).toEqual([3, 4, 2, 5, 1, 6, 0, 7]);

    const frame = await trickplay.frame(1234, size);
    expect(frame).toMatchObject({
      width: info.width,
      height: info.height,
      stride: info.width * info.tileWidth * 4,
      offset: (360 * (info.width * info.tileWidth) + 960) * 4,
      displayWidth: size.width,
      displayHeight: size.height,
    });
    const { args, options } = tools.runs.at(-1)!;
    expect(args).toContain("scale=3200:1800,format=bgra");
    expect(args[args.indexOf("-i") + 1]).toMatch(/sheet-1\.jpg$/);
    expect(options.signal.aborted).toBe(false);
    // Subsequent tiles in the same sheet reuse the decoded BGRA sheet without running ffmpeg again.
    const runs = tools.runs.length;
    expect(await trickplay.frame(1235, size)).toEqual(frame);
    expect(await trickplay.frame(1245, size)).toMatchObject({ width: info.width, height: info.height });
    expect(tools.runs).toHaveLength(runs);

    await trickplay.finish();
    expect(readdirSync(dir)).toEqual([]);
    expect(options.signal.aborted).toBe(true);
    expect(await trickplay.frame(0, size)).toBeNull();
    expect(readdirSync(dir)).toEqual([]);
  });

  it("decodes each sheet once into a single BGRA file", async () => {
    const tools = new FakeFfmpeg();
    const trickplay = loader({ tools });
    await trickplay.start(0);
    for (let i = 1; i <= 60; i++) await trickplay.frame(i * 10, size);
    expect(files().filter((f) => f.endsWith(".bgra"))).toHaveLength(1);
    expect(tools.runs).toHaveLength(1);
    await trickplay.finish();
  });

  it("aborts a running download when the playback ends", async () => {
    let signal: AbortSignal | undefined;
    const trickplay = loader({
      fetchSheet: (_index, s) => {
        signal = s;
        return new Promise((_resolve, reject) => s.addEventListener("abort", () => reject(new Error("aborted"))));
      },
    });
    const started = trickplay.start(0);
    await waitFor(() => signal !== undefined);
    await trickplay.finish();
    expect(await started).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("gives no preview without usable data or ffmpeg", async () => {
    const missing = loader({ fetchSheet: () => Promise.reject(new Error("404")) });
    expect(await missing.start(0)).toBe(false);
    const html = loader({ fetchSheet: async () => new TextEncoder().encode("<html>") });
    expect(await html.start(0)).toBe(false);
    const tools = new FakeFfmpeg();
    tools.code = 1;
    const failing = loader({ tools });
    expect(await failing.start(0)).toBe(false);
    await Promise.all([missing.finish(), html.finish(), failing.finish()]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("gives up the background download after repeated failures", async () => {
    const fetchSheet = vi.fn(async (index: number) => {
      if (index === 0) return JPEG;
      throw new Error("gone");
    });
    const trickplay = loader({ fetchSheet });
    expect(await trickplay.start(0)).toBe(true);
    await waitFor(() => fetchSheet.mock.calls.length === 4);
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchSheet).toHaveBeenCalledTimes(4);
    await trickplay.finish();
  });
});

describe("sweepTrickplay", () => {
  it("removes what earlier playbacks left and nothing else", async () => {
    mkdirSync(path.join(dir, "tp-abc123"));
    writeFileSync(path.join(dir, "tp-abc123", "sheet-0.jpg"), JPEG);
    writeFileSync(path.join(dir, "keep.txt"), "x");
    await sweepTrickplay(dir);
    expect(readdirSync(dir)).toEqual(["keep.txt"]);
    await sweepTrickplay(path.join(dir, "missing"));
    expect(existsSync(path.join(dir, "missing"))).toBe(false);
  });
});
