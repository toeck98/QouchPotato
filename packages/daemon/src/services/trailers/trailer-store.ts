import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { atomicWriteFile } from "../../core/atomic-write.js";
import { type LaneState, laneStateSchema } from "./trailer-lane.js";
import { laneOfKey, TRAILER_KEY, TRAILER_LANES, type TrailerLaneId } from "./trailer-types.js";

/**
 * Trailer files and their manifest. Layout: `files/<key>.mp4`, `tmp/` (emptied on every start), `manifest.json`.
 * A file only gets into `files/` when it is complete. The manifest is a cache: without it everything is found again.
 */

const fileSchema = z.object({
  lane: z.enum(TRAILER_LANES),
  bytes: z.number().int().positive(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  duration_s: z.number().positive(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  video_codec: z.string(),
  has_audio: z.boolean(),
  created_at: z.number(),
  last_served_at: z.number().nullable(),
});
export type TrailerFile = z.output<typeof fileSchema>;
export type TrailerFileInfo = Pick<
  TrailerFile,
  "lane" | "duration_s" | "width" | "height" | "video_codec" | "has_audio"
>;

const manifestSchema = z.object({
  schema_version: z.literal(1),
  files: z.record(z.string(), z.unknown()),
  lanes: z.record(z.string(), z.unknown()).catch({}),
});

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const WRITE_DELAY_MS = 2000;

async function sha256Of(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file, { highWaterMark: 1024 * 1024 })) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** Everything with limits that survive a restart: the sources and the search on YouTube. */
const LANE_STATES = [...TRAILER_LANES, "search"] as const;
export type LaneStateId = (typeof LANE_STATES)[number];

export interface TrailerStoreOptions {
  dir: string;
  /** Describes a finished file again when the manifest is lost; `null` = not usable. */
  inspect?: (file: string, lane: TrailerLaneId) => Promise<TrailerFileInfo | null>;
  now?: () => number;
  log?: { warn(message: string): void };
}

export class TrailerStore {
  private readonly files = new Map<string, TrailerFile>();
  private lanes: Partial<Record<LaneStateId, LaneState>> = {};
  private readonly now: () => number;
  private timer: NodeJS.Timeout | null = null;
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly options: TrailerStoreOptions) {
    this.now = options.now ?? Date.now;
  }

  private get filesDir(): string {
    return path.join(this.options.dir, "files");
  }
  private get tmpDir(): string {
    return path.join(this.options.dir, "tmp");
  }
  private get manifestFile(): string {
    return path.join(this.options.dir, "manifest.json");
  }

  /** Reads the manifest, drops what does not match the disk and removes leftovers. */
  async open(): Promise<{ ready: number; missing: number; removed: number }> {
    await fs.mkdir(this.filesDir, { recursive: true });
    await this.remove(this.tmpDir);
    await fs.mkdir(this.tmpDir, { recursive: true });
    this.files.clear();
    let missing = 0;
    const manifest = await this.readManifest();
    for (const [key, value] of Object.entries(manifest?.files ?? {})) {
      const entry = TRAILER_KEY.test(key) ? fileSchema.safeParse(value).data : undefined;
      const stat = entry ? await fs.lstat(this.fileOf(key)).catch(() => null) : null;
      if (entry && stat?.isFile() && stat.size === entry.bytes) this.files.set(key, entry);
      else missing += 1;
    }
    for (const lane of LANE_STATES) {
      const state = laneStateSchema.safeParse(manifest?.lanes[lane]).data;
      if (state) this.lanes[lane] = state;
    }
    let removed = 0;
    for (const name of await fs.readdir(this.filesDir)) {
      const key = name.replace(/\.mp4$/, "");
      if (this.files.has(key) || (!manifest && (await this.adopt(key)))) continue;
      await this.remove(path.join(this.filesDir, name));
      removed += 1;
    }
    if (missing > 0 || !manifest) this.changed();
    return { ready: this.files.size, missing, removed };
  }

  get(key: string): TrailerFile | undefined {
    return this.files.get(key);
  }

  entries(): ReadonlyMap<string, TrailerFile> {
    return this.files;
  }

  totalBytes(): number {
    let sum = 0;
    for (const { bytes } of this.files.values()) sum += bytes;
    return sum;
  }

  /** Path of a finished trailer. It never comes from the key alone: unknown keys have none. */
  pathOf(key: string): string | null {
    return this.files.has(key) ? this.fileOf(key) : null;
  }

  /** Working directory of one job, removed afterwards. */
  async withTempDir<T>(work: (dir: string) => Promise<T>): Promise<T> {
    const dir = path.join(this.tmpDir, randomBytes(8).toString("hex"));
    await fs.mkdir(dir, { recursive: true });
    try {
      return await work(dir);
    } finally {
      await this.remove(dir);
    }
  }

  /** Moves a finished file into the store. `source` has to be in a {@link withTempDir} directory (same drive). */
  async commit(key: string, source: string, info: TrailerFileInfo): Promise<TrailerFile> {
    if (!TRAILER_KEY.test(key)) throw new Error("invalid trailer key");
    const handle = await fs.open(source, "r+");
    let bytes: number;
    try {
      bytes = (await handle.stat()).size;
      await handle.sync().catch(() => {});
    } finally {
      await handle.close();
    }
    const entry: TrailerFile = {
      ...info,
      bytes,
      sha256: await sha256Of(source),
      created_at: this.now(),
      last_served_at: null,
    };
    await fs.rename(source, this.fileOf(key));
    this.files.set(key, entry);
    this.changed();
    return entry;
  }

  /** `false`: the file is in use (Windows); it stays in the store. */
  async delete(key: string): Promise<boolean> {
    if (!this.files.has(key)) return true;
    if (!(await this.remove(this.fileOf(key)))) return false;
    this.files.delete(key);
    this.changed();
    return true;
  }

  touch(key: string): void {
    const entry = this.files.get(key);
    if (!entry) return;
    entry.last_served_at = this.now();
    this.changed();
  }

  laneState(lane: LaneStateId): LaneState | undefined {
    return this.lanes[lane];
  }

  setLaneState(lane: LaneStateId, state: LaneState): void {
    this.lanes[lane] = state;
    this.changed();
  }

  /** Writes pending changes now. */
  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
      this.writing = this.writing.then(() => this.writeManifest());
    }
    return this.writing;
  }

  /** The manifest is gone, the file is not: a few gigabytes that do not have to be loaded again. */
  private async adopt(key: string): Promise<boolean> {
    const lane = laneOfKey(key);
    const file = this.fileOf(key);
    if (!lane || !this.options.inspect) return false;
    const stat = await fs.lstat(file).catch(() => null);
    const info = stat?.isFile() ? await this.options.inspect(file, lane).catch(() => null) : null;
    if (!stat || !info) return false;
    this.files.set(key, {
      ...info,
      bytes: stat.size,
      sha256: await sha256Of(file),
      created_at: this.now(),
      last_served_at: null,
    });
    return true;
  }

  private fileOf(key: string): string {
    return path.join(this.filesDir, `${key}.mp4`);
  }

  private changed(): void {
    this.timer ??= setTimeout(() => void this.flush(), WRITE_DELAY_MS).unref();
  }

  private async readManifest(): Promise<z.output<typeof manifestSchema> | null> {
    try {
      return manifestSchema.parse(JSON.parse(await fs.readFile(this.manifestFile, "utf8")));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        this.options.log?.warn("[trailers] the manifest is damaged, starting with an empty cache");
      }
      return null;
    }
  }

  private async writeManifest(): Promise<void> {
    const manifest = { schema_version: 1, files: Object.fromEntries(this.files), lanes: this.lanes };
    try {
      await atomicWriteFile(this.manifestFile, JSON.stringify(manifest), { mode: 0o600 });
    } catch (e) {
      this.options.log?.warn(`[trailers] saving the manifest failed: ${errMsg(e)}`);
    }
  }

  /** Virus scanners like to hold new files open for a moment. */
  private async remove(target: string): Promise<boolean> {
    try {
      await fs.rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      return true;
    } catch (e) {
      this.options.log?.warn(`[trailers] cannot delete ${path.basename(target)}: ${(e as NodeJS.ErrnoException).code}`);
      return false;
    }
  }
}
