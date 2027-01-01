import * as fs from "node:fs/promises";
import { z } from "zod";
import { atomicWriteFile } from "../../core/atomic-write.js";
import { TRAILER_KEY, TRAILER_LANES } from "./trailer-types.js";

/**
 * What is known about the titles on the dashboard: which videos exist, which of them do not work and when each title
 * was last seen. Only a cache: without the file everything is looked up again.
 */

const candidateSchema = z.object({
  lane: z.enum(TRAILER_LANES),
  ref: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  /** Steam only. */
  url: z.string().optional(),
});
/** A candidate that can be saved; Jellyfin files get their credentials when they are loaded. */
export type StoredCandidate = z.output<typeof candidateSchema>;

const titleSchema = z.object({
  provider: z.string(),
  last_seen: z.number(),
  /** For the cache menu. */
  name: z.string().optional(),
  /** Jellyfin accounts whose cards had this title. */
  profile_ids: z.array(z.string()).optional(),
  /** Best first. */
  candidates: z.array(candidateSchema),
  /** Look for videos again after this time, 0 = never looked. */
  resolve_at: z.number(),
  /** Found by searching YouTube, because none of `candidates` works. */
  searched: z.array(candidateSchema).catch([]),
  /** No other search before this time, 0 = never searched. */
  search_at: z.number().catch(0),
  /** Finished file. */
  key: z.string().regex(TRAILER_KEY).nullable(),
  /** Size of the last file, to know whether it fits before loading it again. */
  bytes: z.number().catch(0),
  failures: z.number().int().min(0).catch(0),
  retry_at: z.number().catch(0),
});
export type TitleEntry = z.output<typeof titleSchema>;

const fileSchema = z.object({
  schema_version: z.literal(1),
  sources: z.string().catch(""),
  titles: z.record(z.string(), z.unknown()),
  blocked: z.record(z.string(), z.number()).catch(() => ({})),
  provider_seen: z.record(z.string(), z.number()).catch(() => ({})),
});

const WRITE_DELAY_MS = 5000;

export interface TrailerIndexOptions {
  file: string;
  /** Changes when other services or languages are used: everything is looked up again then. */
  sources: string;
  now?: () => number;
  log?: { warn(message: string): void };
}

export class TrailerIndex {
  readonly titles = new Map<string, TitleEntry>();
  /** Provider → when it last delivered anything. */
  readonly providerSeen = new Map<string, number>();
  private readonly blocked = new Map<string, number>();
  private readonly now: () => number;
  private timer: NodeJS.Timeout | null = null;
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly options: TrailerIndexOptions) {
    this.now = options.now ?? Date.now;
  }

  async open(): Promise<void> {
    let data: z.output<typeof fileSchema>;
    try {
      data = fileSchema.parse(JSON.parse(await fs.readFile(this.options.file, "utf8")));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        this.options.log?.warn("[trailers] the title index is damaged, looking everything up again");
      }
      return;
    }
    const stale = data.sources !== this.options.sources;
    for (const [id, value] of Object.entries(data.titles)) {
      const entry = titleSchema.safeParse(value).data;
      if (entry) this.titles.set(id, stale ? { ...entry, resolve_at: 0, search_at: 0 } : entry);
    }
    for (const [name, until] of Object.entries(data.blocked)) this.blocked.set(name, until);
    for (const [name, at] of Object.entries(data.provider_seen)) this.providerSeen.set(name, at);
  }

  /** The title is on the dashboard right now. */
  seen(id: string, provider: string): TitleEntry {
    const now = this.now();
    let entry = this.titles.get(id);
    if (entry) entry.last_seen = now;
    else {
      entry = {
        provider,
        last_seen: now,
        candidates: [],
        resolve_at: 0,
        searched: [],
        search_at: 0,
        key: null,
        bytes: 0,
        failures: 0,
        retry_at: 0,
      };
      this.titles.set(id, entry);
    }
    this.providerSeen.set(provider, now);
    this.changed();
    return entry;
  }

  block(candidate: StoredCandidate, ms: number): void {
    this.blocked.set(`${candidate.lane}:${candidate.ref}`, this.now() + ms);
    this.changed();
  }

  unblock(candidate: StoredCandidate): void {
    if (this.blocked.delete(`${candidate.lane}:${candidate.ref}`)) this.changed();
  }

  isBlocked(candidate: StoredCandidate): boolean {
    return (this.blocked.get(`${candidate.lane}:${candidate.ref}`) ?? 0) > this.now();
  }

  /**
   * Forgets titles that left the dashboard long ago. Measured against the last answer of their provider: a server
   * that is off for a month must not empty the cache.
   */
  prune(retentionMs: number): void {
    for (const [id, { provider, last_seen }] of this.titles) {
      if ((this.providerSeen.get(provider) ?? 0) - last_seen > retentionMs) this.titles.delete(id);
    }
    for (const [name, until] of this.blocked) if (until <= this.now()) this.blocked.delete(name);
    this.changed();
  }

  changed(): void {
    this.timer ??= setTimeout(() => void this.flush(), WRITE_DELAY_MS).unref();
  }

  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
      this.writing = this.writing.then(() => this.write());
    }
    return this.writing;
  }

  private async write(): Promise<void> {
    const data: z.input<typeof fileSchema> = {
      schema_version: 1,
      sources: this.options.sources,
      titles: Object.fromEntries(this.titles),
      blocked: Object.fromEntries(this.blocked),
      provider_seen: Object.fromEntries(this.providerSeen),
    };
    try {
      await atomicWriteFile(this.options.file, JSON.stringify(data), { mode: 0o600 });
    } catch (e) {
      this.options.log?.warn(`[trailers] saving the title index failed: ${(e as NodeJS.ErrnoException).code}`);
    }
  }
}
