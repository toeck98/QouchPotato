import path from "node:path";
import { CACHE_IMAGE_CATEGORIES, type CacheImageCategory } from "@qouchpotato/protocol";
import { z } from "zod";
import { type AtomicWriteFs, atomicWriteFile } from "../../core/atomic-write.js";

/**
 * What is known about the cached images, whose file names are only hashes: `index.json` beside them. The files are
 * the truth; without the index (or an entry) an image is still served and only shown without a name.
 */

export const IMAGE_INDEX_FILE = "index.json";
/** Failed downloads that are remembered; they have no file that would bound them. */
export const MAX_FAILED_IMAGES = 200;
const WRITE_DELAY_MS = 2000;

const recordSchema = z.object({
  category: z.enum(CACHE_IMAGE_CATEGORIES),
  provider: z.string().nullable(),
  ref: z.string().nullable(),
  title: z.string().nullable(),
  source_url: z.string().nullable(),
  /** `null`: nobody knows whose it is. */
  profile_ids: z.array(z.string()).nullable(),
  bytes: z.number().int().min(0),
  mime_type: z.string().nullable(),
  created_at: z.number(),
  last_accessed_at: z.number(),
  /** Why loading it failed; only without a file. */
  error: z.string().nullable(),
});
export type ImageRecord = z.output<typeof recordSchema>;

const fileSchema = z.object({ schema_version: z.literal(1), images: z.record(z.string(), z.unknown()) });

/** What a caller can tell about an image. */
export interface ImageMeta {
  provider?: string;
  ref?: string;
  title?: string | null;
  sourceUrl?: string;
  profileIds?: readonly string[];
}

export interface CachedFile {
  bytes: number;
  mimeType: string;
  mtime: number;
}

export function imageCategory(provider: string): CacheImageCategory {
  if (provider === "jf") return "jellyfin_images";
  return provider === "immich" ? "immich_photos" : "other_images";
}

/** Origin and path only: queries and user names can carry credentials. */
function publicUrl(value: string): string | null {
  try {
    const { protocol, host, pathname } = new URL(value);
    return `${protocol}//${host}${pathname}`;
  } catch {
    return null;
  }
}

export interface ImageIndexOptions {
  dir: string;
  /** Category of files the index knows nothing about. */
  category: CacheImageCategory;
  fs: AtomicWriteFs & { readFile(file: string): Promise<Buffer> };
  platform?: NodeJS.Platform;
}

export class ImageIndex {
  private readonly records = new Map<string, ImageRecord>();
  private readonly file: string;
  private timer: NodeJS.Timeout | null = null;
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly options: ImageIndexOptions) {
    this.file = path.join(options.dir, IMAGE_INDEX_FILE);
  }

  /** Reads the index and drops entries whose file is gone. A damaged index counts as empty. */
  async load(files: ReadonlyMap<string, CachedFile>): Promise<void> {
    let images: Record<string, unknown> = {};
    try {
      images = fileSchema.parse(JSON.parse(String(await this.options.fs.readFile(this.file)))).images;
    } catch {
      /* missing or damaged: entries come back as the images are used */
    }
    for (const [key, value] of Object.entries(images)) {
      const record = recordSchema.safeParse(value).data;
      const found = files.get(key);
      if (record && found) this.records.set(key, { ...record, bytes: found.bytes, error: null });
      else if (record?.error) this.records.set(key, record);
      else this.changed();
    }
  }

  get(key: string): ImageRecord | undefined {
    return this.records.get(key);
  }

  entries(): ReadonlyMap<string, ImageRecord> {
    return this.records;
  }

  /** The file was written. */
  stored(key: string, file: CachedFile): void {
    const old = this.records.get(key);
    this.records.set(key, {
      ...(old ?? this.blank(file.mtime)),
      bytes: file.bytes,
      mime_type: file.mimeType,
      created_at: file.mtime,
      last_accessed_at: file.mtime,
      error: null,
    });
    this.changed();
  }

  /** The file was used; one from before the index gets its entry now. */
  used(key: string, file: CachedFile, createdAt: number): void {
    const record = this.records.get(key) ?? {
      ...this.blank(createdAt),
      bytes: file.bytes,
      mime_type: file.mimeType,
    };
    this.records.set(key, { ...record, last_accessed_at: file.mtime });
    this.changed();
  }

  describe(key: string, meta: ImageMeta): void {
    const record = this.records.get(key);
    if (!record) return;
    const next = this.merge(record, meta);
    if (JSON.stringify(next) === JSON.stringify(record)) return;
    this.records.set(key, next);
    this.changed();
  }

  failed(key: string, meta: ImageMeta, error: string): void {
    const now = Date.now();
    const record = this.records.get(key) ?? this.blank(now);
    this.records.delete(key);
    this.records.set(key, { ...this.merge(record, meta), bytes: 0, last_accessed_at: now, error });
    const failed = [...this.records].filter(([, r]) => r.error !== null);
    for (const [old] of failed.slice(0, -MAX_FAILED_IMAGES)) this.records.delete(old);
    this.changed();
  }

  delete(key: string): void {
    if (this.records.delete(key)) this.changed();
  }

  /** Writes pending changes now. */
  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
      this.writing = this.writing.then(() => this.write());
    }
    return this.writing;
  }

  private blank(at: number): ImageRecord {
    return {
      category: this.options.category,
      provider: null,
      ref: null,
      title: null,
      source_url: null,
      profile_ids: null,
      bytes: 0,
      mime_type: null,
      created_at: at,
      last_accessed_at: at,
      error: null,
    };
  }

  private merge(record: ImageRecord, { provider, ref, title, sourceUrl, profileIds }: ImageMeta): ImageRecord {
    return {
      ...record,
      ...(provider ? { provider, category: imageCategory(provider) } : {}),
      ...(ref ? { ref } : {}),
      ...(title ? { title } : {}),
      ...(sourceUrl ? { source_url: publicUrl(sourceUrl) } : {}),
      ...(profileIds ? { profile_ids: [...profileIds].sort() } : {}),
    };
  }

  private changed(): void {
    this.timer ??= setTimeout(() => void this.flush(), WRITE_DELAY_MS).unref();
  }

  private async write(): Promise<void> {
    const data = { schema_version: 1, images: Object.fromEntries(this.records) };
    try {
      await atomicWriteFile(this.file, JSON.stringify(data), {
        mode: 0o600,
        fs: this.options.fs,
        ...(this.options.platform ? { platform: this.options.platform } : {}),
      });
    } catch {
      /* best effort, like the images themselves */
    }
  }
}
