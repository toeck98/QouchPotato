import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ToolRunner } from "../../platform/tool-runner.js";
import type { PreviewFrame, PreviewSize, SeekPreviewSource } from "./seek-preview.js";

/**
 * Jellyfin trickplay: the server keeps small pictures of a film, several per JPEG ("sheet") in a grid. The sheets
 * are downloaded to a directory of their own playback (those around the position first), and ffmpeg cuts the one
 * picture that is shown into the raw BGRA mpv's `overlay-add` reads.
 */

export interface TrickplayInfo {
  /** Size of one picture. */
  width: number;
  height: number;
  /** Pictures per row and column of a sheet. */
  tileWidth: number;
  tileHeight: number;
  thumbnailCount: number;
  intervalMs: number;
}

/** Widest picture worth downloading: the preview covers about a quarter of the screen. */
const PREFERRED_MAX_WIDTH = 640;
const FFMPEG_TIMEOUT_MS = 5000;
const MAX_CACHED_FRAMES = 40;
/** The background download gives up after that many sheets in a row failed. */
const MAX_BACKGROUND_FAILURES = 3;
const SESSION_PREFIX = "tp-";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const plainId = (id: string): string => id.replaceAll("-", "").toLowerCase();
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function parseInfo(raw: unknown): TrickplayInfo | null {
  if (!isRecord(raw)) return null;
  const int = (name: string, min: number, max: number): number | null => {
    const value = raw[name];
    return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : null;
  };
  const width = int("Width", 16, 1920);
  const height = int("Height", 16, 1920);
  const tileWidth = int("TileWidth", 1, 32);
  const tileHeight = int("TileHeight", 1, 32);
  const thumbnailCount = int("ThumbnailCount", 1, 100_000);
  const intervalMs = int("Interval", 100, 600_000);
  if (!width || !height || !tileWidth || !tileHeight || !thumbnailCount || !intervalMs) return null;
  return { width, height, tileWidth, tileHeight, thumbnailCount, intervalMs };
}

/**
 * The resolution to use from an item's `Trickplay` property (`{ mediaSourceId: { width: info } }`), `null` if the
 * server has none for this media source (another version of the film may be cut differently).
 */
export function parseTrickplay(raw: unknown, mediaSourceId: string): TrickplayInfo | null {
  if (!isRecord(raw)) return null;
  const source = Object.entries(raw).find(([id]) => plainId(id) === plainId(mediaSourceId))?.[1];
  if (!isRecord(source)) return null;
  const infos = Object.values(source)
    .map(parseInfo)
    .filter((i): i is TrickplayInfo => i !== null)
    .sort((a, b) => a.width - b.width);
  return infos.filter((i) => i.width <= PREFERRED_MAX_WIDTH).at(-1) ?? infos[0] ?? null;
}

export interface Thumbnail {
  index: number;
  /** Which sheet, and where the picture is in it (pixels). */
  tileIndex: number;
  x: number;
  y: number;
}

export function thumbnailAt(info: TrickplayInfo, positionSec: number): Thumbnail {
  const wanted = Math.floor((Math.max(0, positionSec) * 1000) / info.intervalMs);
  const index = Math.min(wanted, info.thumbnailCount - 1);
  const perSheet = info.tileWidth * info.tileHeight;
  const inSheet = index % perSheet;
  return {
    index,
    tileIndex: Math.floor(index / perSheet),
    x: (inSheet % info.tileWidth) * info.width,
    y: Math.floor(inSheet / info.tileWidth) * info.height,
  };
}

export const sheetCount = (info: TrickplayInfo): number =>
  Math.ceil(info.thumbnailCount / (info.tileWidth * info.tileHeight));

/** All sheets, the one at `center` first, then alternating outwards (ahead before behind). */
export function loadOrder(count: number, center: number): number[] {
  if (count <= 0) return [];
  const start = Math.min(Math.max(0, center), count - 1);
  const order = [start];
  for (let distance = 1; order.length < count; distance++) {
    if (start + distance < count) order.push(start + distance);
    if (start - distance >= 0) order.push(start - distance);
  }
  return order;
}

/** Removes what a crashed daemon left behind. */
export async function sweepTrickplay(dir: string): Promise<void> {
  const names = await readdir(dir).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return [];
    throw e;
  });
  for (const name of names) {
    if (name.startsWith(SESSION_PREFIX)) await rm(path.join(dir, name), { recursive: true, force: true });
  }
}

export interface TrickplayLoaderOptions {
  info: TrickplayInfo;
  /** One JPEG sheet from the server. */
  fetchSheet: (index: number, signal: AbortSignal) => Promise<Uint8Array>;
  tools: ToolRunner;
  /** Parent of the directories of the playbacks. */
  dir: string;
  log?: { warn(message: string): void };
}

export class TrickplayLoader implements SeekPreviewSource {
  private readonly abort = new AbortController();
  private readonly sheets = new Map<number, Promise<string>>();
  private readonly decodedSheets = new Map<number, Promise<string>>();
  private readonly failed = new Set<number>();
  /** Cut out frame metadata by key, oldest first. */
  private readonly frames = new Map<string, PreviewFrame>();
  private readonly pending = new Set<Promise<unknown>>();
  private dir: Promise<string> | null = null;
  private center = 0;
  private finishing: Promise<void> | null = null;

  constructor(private readonly options: TrickplayLoaderOptions) {}

  get aspect(): number {
    return this.options.info.width / this.options.info.height;
  }

  get pictureWidth(): number {
    return this.options.info.width;
  }

  /**
   * Loads the sheet at `positionSec` and cuts one picture to prove that data and ffmpeg work, then loads the other
   * sheets in the background. `false`: there will be no preview.
   */
  async start(positionSec: number): Promise<boolean> {
    const { info, log } = this.options;
    try {
      const probe = await this.frame(positionSec, { width: info.width, height: info.height });
      if (!probe) return false;
    } catch (e) {
      if (!this.abort.signal.aborted) log?.warn(`[trickplay] no seek preview: ${errMsg(e)}`);
      return false;
    }
    void this.track(this.loadRest());
    return true;
  }

  /** The picture at `positionSec` as BGRA of the given size; `null` once {@link finish} was called. */
  async frame(positionSec: number, size: PreviewSize): Promise<PreviewFrame | null> {
    if (this.abort.signal.aborted) return null;
    return this.track(this.cut(positionSec, size));
  }

  /** Stops downloads and ffmpeg and removes every file. */
  finish(): Promise<void> {
    this.finishing ??= (async () => {
      this.abort.abort();
      // Nothing may write into the directory while it is removed.
      while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
      const dir = await this.dir?.catch(() => null);
      if (dir) {
        await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch((e: unknown) => {
          this.options.log?.warn(`[trickplay] could not remove temporary files: ${errMsg(e)}`);
        });
      }
    })();
    return this.finishing;
  }

  private async cut(positionSec: number, size: PreviewSize): Promise<PreviewFrame> {
    const { info } = this.options;
    const thumbnail = thumbnailAt(info, positionSec);
    this.center = thumbnail.tileIndex;
    const key = `${thumbnail.tileIndex}-${thumbnail.index}-${size.width}x${size.height}`;
    const cached = this.frames.get(key);
    if (cached) return cached;

    const sheetFile = await this.sheetBgra(thumbnail.tileIndex);
    const sheetWidth = info.width * info.tileWidth;
    const stride = sheetWidth * 4;
    const offset = (thumbnail.y * sheetWidth + thumbnail.x) * 4;
    const frame: PreviewFrame = {
      file: sheetFile,
      width: info.width,
      height: info.height,
      offset,
      stride,
      displayWidth: size.width,
      displayHeight: size.height,
    };
    this.frames.set(key, frame);
    while (this.frames.size > MAX_CACHED_FRAMES) {
      const oldest = this.frames.keys().next().value;
      if (oldest === undefined) break;
      this.frames.delete(oldest);
    }
    return frame;
  }

  /**
   * Decodes a downloaded JPEG sheet once into a raw BGRA spritesheet (ADR-16 update).
   * mpv's `overlay-add` then reads each tile directly via `offset` and `stride` with zero extra ffmpeg calls.
   */
  private sheetBgra(index: number): Promise<string> {
    let decoded = this.decodedSheets.get(index);
    if (!decoded) {
      decoded = this.track(this.decodeSheet(index));
      this.decodedSheets.set(index, decoded);
      decoded.catch(() => this.decodedSheets.delete(index));
    }
    return decoded;
  }

  private async decodeSheet(index: number): Promise<string> {
    const { info, tools } = this.options;
    const { signal } = this.abort;
    const sheetJpg = await this.sheet(index);
    const dir = await this.directory();
    const file = path.join(dir, `sheet-${index}.bgra`);
    const sheetWidth = info.width * info.tileWidth;
    const sheetHeight = info.height * info.tileHeight;
    const filter = `scale=${sheetWidth}:${sheetHeight},format=bgra`;
    const { code } = await tools.run(
      "ffmpeg",
      [
        ...["-hide_banner", "-nostdin", "-nostats", "-y", "-v", "error"],
        // The file comes from the server: read it as a JPEG and nothing else.
        ...["-protocol_whitelist", "file", "-f", "mjpeg", "-i", sheetJpg],
        ...["-vf", filter, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "bgra", file],
      ],
      { timeoutMs: FFMPEG_TIMEOUT_MS, signal, cwd: dir },
    );
    if (code !== 0) throw new Error(`ffmpeg ended with code ${code}`);
    const expected = sheetWidth * sheetHeight * 4;
    if ((await stat(file)).size !== expected) throw new Error("ffmpeg wrote an incomplete trickplay sheet");
    // The JPEG is no longer needed once decoded.
    await rm(sheetJpg, { force: true }).catch(() => undefined);
    return file;
  }

  private sheet(index: number): Promise<string> {
    let sheet = this.sheets.get(index);
    if (!sheet) {
      sheet = this.track(this.download(index));
      this.sheets.set(index, sheet);
      // A later request tries again.
      sheet.catch(() => this.sheets.delete(index));
    }
    return sheet;
  }

  private async download(index: number): Promise<string> {
    const { signal } = this.abort;
    const bytes = await this.options.fetchSheet(index, signal);
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new Error("the server did not send a JPEG");
    const file = path.join(await this.directory(), `sheet-${index}.jpg`);
    await writeFile(file, bytes, { signal });
    return file;
  }

  private directory(): Promise<string> {
    this.dir ??= mkdir(this.options.dir, { recursive: true, mode: 0o700 }).then(() =>
      mkdtemp(path.join(this.options.dir, SESSION_PREFIX)),
    );
    return this.dir;
  }

  private async loadRest(): Promise<void> {
    const count = sheetCount(this.options.info);
    let failures = 0;
    while (!this.abort.signal.aborted && failures < MAX_BACKGROUND_FAILURES) {
      // The order follows the viewer: `center` moves with the preview.
      const next = loadOrder(count, this.center).find((i) => !this.sheets.has(i) && !this.failed.has(i));
      if (next === undefined) break;
      try {
        await this.sheet(next);
        failures = 0;
      } catch (e) {
        if (this.abort.signal.aborted) break;
        failures++;
        this.failed.add(next);
        this.options.log?.warn(`[trickplay] could not load sheet ${next}: ${errMsg(e)}`);
      }
    }
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    this.pending.add(promise);
    const done = (): void => void this.pending.delete(promise);
    promise.then(done, done);
    return promise;
  }
}
