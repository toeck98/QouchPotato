import { EventEmitter } from "node:events";
import {
  type CatalogItem,
  type CatalogSection,
  type SystemState,
  TRAILER_ERROR_LABELS,
  TRAILER_PACE_LIMITS,
  TRAILER_QUEUE_LIMIT,
  TRAILER_QUEUE_STATUSES,
  type TrailerItemResponse,
  type TrailerPauseReason,
  type TrailerQueueItem,
  type TrailerQueueResponse,
  type TrailerSettings,
  type TrailerStatus,
  type TrailerSyncState,
  trailerDownloadId,
} from "@qouchpotato/protocol";
import type { TrailersConfig } from "../../config/schema.js";
import type { CatalogService } from "../catalog/catalog-service.js";
import { DownloadError, type DownloadRef, type DownloadRegistry } from "../downloads.js";
import type { StoredCandidate, TitleEntry, TrailerIndex } from "./trailer-index.js";
import { type LaneLimits, TrailerLane } from "./trailer-lane.js";
import type { TrailerPipeline } from "./trailer-pipeline.js";
import { planTrailers, type TrailerPriority, type WantedTrailer } from "./trailer-plan.js";
import { type TrailerResolver, type TrailerTitle, titleOf } from "./trailer-resolver.js";
import type { TrailerStore } from "./trailer-store.js";
import type { MediaJob } from "./trailer-media.js";
import { TRAILER_LANES, TrailerError, type TrailerErrorCode, type TrailerLaneId } from "./trailer-types.js";

/**
 * Keeps the trailers of the dashboard in the cache: compares it with the catalog, looks up what is missing and loads
 * it in the order of {@link TrailerPriority}, one job per source. It steps back whenever somebody uses the computer
 * for something else, and removes what nobody has seen for a while.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const GB = 1024 ** 3;
const MB = 1024 ** 2;

export const TRAILER_SYNC_TIMINGS = {
  startDelayMs: 20_000,
  resyncMs: 6 * HOUR_MS,
  debounceMs: 30_000,
  /** Progress of a film also changes the catalog: do not compare after every minute of it. */
  minDistanceMs: 5 * MINUTE_MS,
  /** Time without the reason for a pause before work goes on. */
  resumeMs: 30_000,
  pollMs: 30_000,
  publishMs: 1000,
};

const RESOLVE_AGAIN_MS = 7 * DAY_MS;
const RESOLVE_INCOMPLETE_MS = HOUR_MS;
/** A search that found nothing, or whose videos all stopped working. */
const SEARCH_AGAIN_MS = 3 * DAY_MS;
const SEARCH_FAILED_MS = HOUR_MS;
const TOOLS_RETRY_MS = 30 * MINUTE_MS;
/** Size of a trailer that was never loaded. */
const EXPECTED_BYTES = 300 * MB;
const MAX_FOCUSED = 10;
const RECENTLY_SERVED_MS = 10 * MINUTE_MS;
const STOCK_MIN_FREE_SHARE = 0.2;
/** Failed downloads in a row after which a source rests: the network is probably gone. */
const NETWORK_FAILURES = 3;
const NETWORK_REST_MS = 5 * MINUTE_MS;
const NETWORK_BACKOFF_MS = 5 * MINUTE_MS;

const BLOCK_MS: Partial<Record<TrailerErrorCode, number>> = {
  GONE: 365 * DAY_MS,
  AGE_GATE: 365 * DAY_MS,
  GEO: 30 * DAY_MS,
  UNSUITABLE: 90 * DAY_MS,
  FAILED: 7 * DAY_MS,
};

/** The card somebody looks at does not wait for the normal pace of YouTube; kept small because of bot checks. */
const YOUTUBE_URGENT = { minGapMs: 5000, perHour: 10 };

/** Searches on YouTube: far fewer than downloads, most titles are found without. */
const SEARCH_LIMITS: LaneLimits = {
  minGapMs: 15_000,
  maxGapMs: 45_000,
  perHour: 40,
  perDay: 200,
  threshold: 2,
  openMs: 6 * HOUR_MS,
  maxOpenMs: 48 * HOUR_MS,
  urgent: YOUTUBE_URGENT,
};

const UNLIMITED = { perHour: 1000, perDay: 10_000 };
const LIMITS: Record<"jellyfin" | "steam", LaneLimits> = {
  jellyfin: { minGapMs: 0, maxGapMs: 0, ...UNLIMITED, threshold: 3, openMs: 15 * MINUTE_MS, maxOpenMs: 6 * HOUR_MS },
  steam: { minGapMs: 2000, maxGapMs: 5000, ...UNLIMITED, threshold: 3, openMs: 15 * MINUTE_MS, maxOpenMs: 6 * HOUR_MS },
};

type Reason = TrailerPauseReason;
const DELAYED: readonly Reason[] = ["gaming", "foreground_media", "app", "vpn"];

export interface TrailerSyncOptions {
  config: TrailersConfig;
  settings: () => TrailerSettings;
  /** Jellyfin accounts that want trailers, and whether the start page shows all of them. */
  accounts: () => { ids: readonly string[]; all: boolean };
  catalog: Pick<CatalogService, "getSection" | "getDetail" | "on" | "off">;
  state: {
    getState(): Readonly<SystemState>;
    subscribe(listener: () => void): () => void;
    setTrailers(value: TrailerSyncState): unknown;
  };
  resolver: Pick<TrailerResolver, "resolve" | "prepare">;
  /**
   * Searches YouTube for a film or show without a working trailer and returns ids, best first. Rejects with a
   * {@link TrailerError}; absent: no search.
   */
  search?: ((title: TrailerTitle, job: Pick<MediaJob, "signal" | "onContact">) => Promise<string[]>) | null;
  pipeline: Pick<TrailerPipeline, "load" | "keyOf" | "codecs">;
  store: TrailerStore;
  index: TrailerIndex;
  /** Installs and updates the tools; `false`: something is missing. */
  tools?: ((signal: AbortSignal) => Promise<boolean>) | null;
  /** Why {@link tools} could not install something. */
  toolError?: () => string | null;
  /** Sets the pace of the settings to `gentle`, after YouTube rejected a download. */
  slowDown?: () => Promise<unknown>;
  /** Where the downloads are listed with their progress; absent: nowhere. */
  downloads?: DownloadRegistry;
  /** Runs before every comparison, e.g. to look at the display. */
  prepare?: () => Promise<void>;
  /** Nobody is there: TV off or no input for a while. */
  idle: () => boolean;
  /** Free space of the drive, `null` = unknown. */
  freeBytes: () => Promise<number | null>;
  timings?: Partial<typeof TRAILER_SYNC_TIMINGS>;
  now?: () => number;
  random?: () => number;
  log?: { info(message: string): void; warn(message: string): void };
}

interface TrailerSyncEvents {
  /** Cards somebody asked for whose trailer can be played now. */
  ready: [itemIds: string[]];
}

/** A title as the cache menu shows it. */
export interface CachedTrailerTitle {
  id: string;
  name: string | null;
  provider: string;
  profileIds: readonly string[] | null;
  /** On the dashboard right now: only then is it loaded. */
  wanted: boolean;
}

/** A trailer file, or a title whose download failed (`error`, no file; `key` is the title id then). */
export interface CachedTrailer {
  key: string;
  /** `null`: no source was found. */
  lane: TrailerLaneId | null;
  /** Titles on the dashboard that use it. */
  titles: readonly CachedTrailerTitle[];
  bytes: number;
  createdAt: number;
  servedAt: number | null;
  error: string | null;
}

const accountsOf = (items: readonly CatalogItem[]): Map<string, Set<string>> => {
  const result = new Map<string, Set<string>>();
  for (const item of items) {
    const id = titleOf(item)?.id;
    if (!id) continue;
    const ids = result.get(id) ?? new Set();
    for (const account of item.accounts ?? []) ids.add(account.id);
    result.set(id, ids);
  }
  return result;
};

interface Job {
  wanted: WantedTrailer;
  entry: TitleEntry;
  candidate: StoredCandidate;
}

/** The ids of {@link trailerDownloadId} start with it. */
const DOWNLOADS = trailerDownloadId("");

const downloadRef = (lane: TrailerLaneId, { id, name, season }: TrailerTitle): DownloadRef => ({
  id: trailerDownloadId(id),
  kind: `trailer_${lane}`,
  title: season ? `${name} (Staffel ${season})` : name,
});

const notRetryable = (reason: string): DownloadError => new DownloadError("not_retryable", reason);

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Result of a look at only some of the services: what the others found before stays, in its order. */
function keepKnown(before: readonly StoredCandidate[], now: readonly StoredCandidate[]): StoredCandidate[] {
  const same = (a: StoredCandidate) => (b: StoredCandidate) => a.lane === b.lane && a.ref === b.ref;
  return [...before.map((c) => now.find(same(c)) ?? c), ...now.filter((c) => !before.some(same(c)))];
}

/** Failures that say something about this computer or the source, not about one video. */
const REPORTED: ReadonlySet<TrailerErrorCode> = new Set([
  "BOT_CHECK",
  "RATE_LIMIT",
  "NETWORK",
  "TOOL_MISSING",
  "TOOL_OUTDATED",
  "FAILED",
]);

export class TrailerSync extends EventEmitter<TrailerSyncEvents> {
  private readonly timings: typeof TRAILER_SYNC_TIMINGS;
  private readonly now: () => number;
  private readonly lanes: Record<TrailerLaneId, TrailerLane>;
  private readonly searchLane: TrailerLane;
  /** The running search. */
  private searching: AbortController | null = null;
  /** After a network failure: the next title would fail the same way. */
  private searchRestUntil = 0;
  private readonly jobs = new Map<TrailerLaneId, AbortController>();
  /** What the running job of a source loads. */
  private readonly loading = new Map<TrailerLaneId, WantedTrailer>();
  /** Title id → why its last download failed (for the queue, until the next restart). */
  private readonly errors = new Map<string, TrailerErrorCode>();
  /** Title id → wanted trailer, most important first. */
  private wanted = new Map<string, WantedTrailer>();
  /** Card → title id. */
  private byItem = new Map<string, string>();
  /** Focused cards, latest last. */
  private readonly focused = new Set<string>();
  /** Title of the card asked for last: the only one that may go ahead of the normal pace. */
  private current: string | null = null;
  /** The KinoCheck switch of the last look at the settings. */
  private kinocheck: boolean;
  /** Wait that was logged last. */
  private loggedWait: string | null = null;
  /** Title id → cards that wait for it. */
  private readonly asked = new Map<string, Set<string>>();
  /** Reason → the pause ends then; Infinity while it applies. */
  private readonly pauses = new Map<Reason, number>();
  private readonly networkFailures = new Map<TrailerLaneId, { count: number; restUntil: number }>();
  /** Needs the CPU for a long time. */
  private readonly laterTitles = new Set<string>();
  private readonly running = new Set<Promise<void>>();
  private readonly stopped = new AbortController();
  private toolsAbort: AbortController | null = null;
  /** Somebody asked for another attempt while one was running. */
  private toolsRetry = false;
  private toolsDueAt = 0;
  private toolsReady: boolean;
  /** `true` once every tool was there; `false` after an attempt that did not get all of them. */
  private toolsComplete: boolean | null = null;
  private lastError: TrailerErrorCode | null = null;
  private resolving = false;
  private scanning = false;
  private pumping = false;
  private pumpAgain = false;
  private opened = false;
  private lastSyncAt = Number.NEGATIVE_INFINITY;
  private free: number | null = null;
  private syncTimer: NodeJS.Timeout | null = null;
  private syncDueAt = Number.POSITIVE_INFINITY;
  private pumpTimer: NodeJS.Timeout | null = null;
  private publishTimer: NodeJS.Timeout | null = null;
  private unsubscribe: (() => void) | null = null;

  constructor(private readonly options: TrailerSyncOptions) {
    super();
    this.timings = { ...TRAILER_SYNC_TIMINGS, ...options.timings };
    this.now = options.now ?? Date.now;
    this.toolsReady = !options.tools;
    this.kinocheck = options.settings().kinocheck;
    const lane = (limits: LaneLimits) => new TrailerLane(limits, this.now, options.random);
    this.lanes = {
      jellyfin: lane(LIMITS.jellyfin),
      steam: lane(LIMITS.steam),
      youtube: new TrailerLane(() => this.youtubeLimits(), this.now, options.random),
    };
    this.searchLane = lane(SEARCH_LIMITS);
  }

  /** The pace of the settings, never above a ceiling of the config. */
  private youtubeLimits(): LaneLimits {
    const { min_interval_s: min, max_interval_s: max, max_per_hour, max_per_day } = this.options.config.youtube;
    const pace = TRAILER_PACE_LIMITS[this.options.settings().pace];
    const perHour = Math.min(pace.per_hour, max_per_hour ?? pace.per_hour);
    // A fast pace needs shorter distances, otherwise its hourly limit could never be reached.
    const longest = Math.min(max, Math.max(min, (2 * 3600) / perHour - min));
    return {
      minGapMs: min * 1000,
      maxGapMs: longest * 1000,
      perHour,
      perDay: Math.min(pace.per_day, max_per_day ?? pace.per_day),
      threshold: 3,
      openMs: 6 * HOUR_MS,
      maxOpenMs: 48 * HOUR_MS,
      urgent: YOUTUBE_URGENT,
    };
  }

  /** Reads the cache and starts comparing shortly after. */
  async start(): Promise<void> {
    if (this.unsubscribe || this.stopped.signal.aborted) return;
    this.options.catalog.on("invalidated", this.onInvalidated);
    this.unsubscribe = this.options.state.subscribe(() => this.onState());
    this.onState();
    const { ready, missing, removed } = await this.options.store.open();
    await this.options.index.open();
    if (this.stopped.signal.aborted) return;
    for (const id of TRAILER_LANES) this.lanes[id].restore(this.options.store.laneState(id));
    this.searchLane.restore(this.options.store.laneState("search"));
    this.opened = true;
    this.options.log?.info(`[trailers] ${ready} in the cache (${missing} missing, ${removed} leftovers removed)`);
    this.publish();
    this.scheduleSync(this.timings.startDelayMs);
  }

  async stop(): Promise<void> {
    this.stopped.abort();
    this.options.catalog.off("invalidated", this.onInvalidated);
    this.unsubscribe?.();
    for (const timer of [this.syncTimer, this.pumpTimer, this.publishTimer]) if (timer) clearTimeout(timer);
    this.toolsAbort?.abort();
    for (const job of this.jobs.values()) job.abort();
    this.searching?.abort();
    await Promise.allSettled(this.running);
    if (!this.opened) return;
    await this.options.store.flush();
    await this.options.index.flush();
  }

  /** Settings changed: compare now. */
  refresh(): void {
    const { kinocheck, pace } = this.options.settings();
    // One more service to ask: look up everything again. Switching it off keeps what was found.
    if (kinocheck && !this.kinocheck && this.opened) {
      for (const entry of this.options.index.titles.values()) entry.resolve_at = 0;
      this.options.index.changed();
    }
    this.kinocheck = kinocheck;
    if (pace !== "gentle" && this.opened && this.lanes.youtube.stats().slowed_down_at) {
      this.lanes.youtube.slowedDown(0);
      this.saveLane("youtube");
    }
    this.onState();
    this.lastSyncAt = Number.NEGATIVE_INFINITY;
    this.scheduleSync(0);
  }

  /** The focused card: its trailer, or the promise to load it next. */
  async preview(itemId: string): Promise<{ status: TrailerStatus; key?: string }> {
    if (!this.enabled) return { status: "disabled" };
    if (!this.opened) return { status: "pending" };
    const id = this.byItem.get(itemId) ?? (await this.adopt(itemId));
    if (id === null) return { status: "disabled" };
    const entry = this.options.index.titles.get(id);
    if (!entry) return { status: "unavailable" };
    this.current = id;
    this.updateKey(id, entry);
    if (entry.key) {
      this.options.store.touch(entry.key);
      return { status: "ready", key: entry.key };
    }
    if (this.hopeless(id, entry)) return { status: "unavailable" };
    this.prefer(id, itemId);
    return { status: "pending" };
  }

  /** Everything is known about the title and nothing of it can be loaded. */
  private hopeless(id: string, entry: TitleEntry): boolean {
    if (this.missing(id, entry) || this.searchDue(id, entry)) return false;
    return entry.resolve_at > this.now() || this.choice(id) !== null;
  }

  /** The services know no video that works: YouTube itself has not been searched yet, or not for a while. */
  private searchDue(id: string, entry: TitleEntry): boolean {
    if (!this.options.search || entry.provider !== "jellyfin") return false;
    if (entry.resolve_at === 0 || entry.search_at > this.now() || this.choice(id) !== null) return false;
    return this.usable(id, entry).length === 0;
  }

  /** Loads the trailer of a title next. `itemId`: the card that waits for it. */
  private prefer(id: string, itemId?: string): void {
    this.current = id;
    if (itemId !== undefined) {
      const waiting = this.asked.get(id) ?? new Set();
      this.asked.set(id, waiting.add(itemId));
    }
    this.focused.delete(id);
    this.focused.add(id);
    // Scrolling through a row must not turn everything into the most important one.
    for (const old of this.focused) {
      if (this.focused.size <= MAX_FOCUSED) break;
      this.focused.delete(old);
      this.asked.delete(old);
    }
    this.pump();
  }

  /**
   * Somebody wants another attempt for a failed title: blocks and waits are forgotten. The limits of the sources stay,
   * so it may wait in the queue.
   */
  retryDownload(id: string): void {
    const entry = this.options.index.titles.get(id);
    if (!this.enabled || !this.opened) throw notRetryable("Trailer sind ausgeschaltet.");
    if (!entry || !this.wanted.has(id)) throw notRetryable("Für diesen Titel werden keine Trailer mehr geladen.");
    for (const candidate of this.candidates(id, entry)) this.options.index.unblock(candidate);
    Object.assign(entry, { failures: 0, retry_at: 0 });
    this.errors.delete(id);
    this.laterTitles.delete(id);
    this.updateKey(id, entry);
    const lane = this.missing(id, entry)?.lane;
    if (lane) {
      this.networkFailures.delete(lane);
      // A missing or old tool may have been repaired since.
      const { reason } = this.lanes[lane].status();
      if (reason === "TOOL_MISSING" || reason === "TOOL_OUTDATED") {
        this.lanes[lane].reset();
        this.saveLane(lane);
      }
    } else if (!entry.key) Object.assign(entry, { resolve_at: 0, search_at: 0 });
    this.options.index.changed();
    this.prefer(id);
  }

  /** Another attempt to install the tools, now instead of in half an hour. */
  retryTools(): void {
    if (!this.options.tools || !this.enabled) throw notRetryable("Trailer sind ausgeschaltet.");
    this.toolsDueAt = 0;
    if (this.toolsAbort) this.toolsRetry = true;
    // A pause (e.g. a game) still counts: then it starts when that is over.
    else if (!this.reasons().some((r) => r !== "vpn")) this.track(this.updateTools());
  }

  /** Which trailer a card has, without loading anything; `null`: its accounts do not want trailers. */
  async describe(itemId: string): Promise<Omit<TrailerItemResponse, "ok"> & { title: string | null }> {
    const id = this.opened ? (this.byItem.get(itemId) ?? (await this.adopt(itemId))) : null;
    const entry = id === null ? undefined : this.options.index.titles.get(id);
    if (id === null || !entry) return { title: null, status: "disabled", choice: "auto", source: null, video: null };
    this.updateKey(id, entry);
    const choice = this.choice(id);
    const candidates = choice ?? this.usable(id, entry);
    const used = candidates.find((c) => entry.key !== null && this.fileOf(c) === entry.key) ?? candidates[0];
    return {
      title: id,
      status: !this.enabled ? "disabled" : entry.key ? "ready" : this.hopeless(id, entry) ? "unavailable" : "pending",
      choice: choice === null ? "auto" : choice.length > 0 ? "video" : "none",
      source: used?.lane ?? null,
      video: used?.lane === "youtube" ? used.ref : null,
    };
  }

  /** Somebody chose another trailer for the title of this card. */
  chosen(id: string, itemId: string): void {
    const entry = this.options.index.titles.get(id);
    if (!entry) return;
    // The video may have failed before; whoever chooses it wants another attempt.
    for (const candidate of this.choice(id) ?? []) this.options.index.unblock(candidate);
    Object.assign(entry, { failures: 0, retry_at: 0, bytes: 0 });
    this.errors.delete(id);
    this.options.downloads?.remove(trailerDownloadId(id));
    this.updateKey(id, entry);
    this.options.index.changed();
    if (!entry.key && !this.hopeless(id, entry)) this.prefer(id, itemId);
    else this.pump();
  }

  /** Empties the cache. What is wanted is loaded again, unless that is paused. */
  async clear(): Promise<void> {
    const { store, index } = this.options;
    if (!this.opened) return;
    for (const job of this.jobs.values()) job.abort();
    for (const key of [...store.entries().keys()]) await store.delete(key);
    for (const [id, entry] of index.titles) this.updateKey(id, entry);
    for (const { id, status } of this.options.downloads?.list() ?? []) {
      if (id.startsWith(DOWNLOADS) && status !== "downloading") this.options.downloads?.remove(id);
    }
    this.pump();
  }

  /** A file the launcher cannot play: never use this video again. */
  async broken(key: string): Promise<void> {
    const { index, store } = this.options;
    const prefix = key.slice(0, key.lastIndexOf("-") + 1);
    if (!store.get(key)) return;
    for (const [id, entry] of index.titles) {
      for (const candidate of this.candidates(id, entry)) {
        if (this.options.pipeline.keyOf(candidate).startsWith(prefix)) index.block(candidate, 90 * DAY_MS);
      }
    }
    await store.delete(key);
    for (const [id, entry] of index.titles) {
      if (entry.key !== key) continue;
      this.options.downloads?.remove(trailerDownloadId(id));
      this.updateKey(id, entry);
    }
    this.pump();
  }

  /** A card that is not in the plan, e.g. from a search; `null`: its accounts do not want trailers. */
  private async adopt(itemId: string): Promise<string | null> {
    const item = await this.options.catalog.getDetail(itemId).catch(() => null);
    const title = item && item.meta?.["trailers_enabled"] !== "false" ? titleOf(item) : null;
    if (!title) return null;
    const entry = this.options.index.seen(title.id, title.provider);
    if (item) this.note(entry, title.name, accountsOf([item]).get(title.id));
    if (!this.wanted.has(title.id)) this.wanted.set(title.id, { title, priority: 3, items: [itemId] });
    this.byItem.set(itemId, title.id);
    return title.id;
  }

  private note(entry: TitleEntry, name: string, accounts: ReadonlySet<string> | undefined): void {
    entry.name = name;
    entry.profile_ids = [...(accounts ?? [])].sort();
  }

  // ---- cache menu --------------------------------------------------------------

  /** The files, then the titles that could not be loaded. */
  cached(): CachedTrailer[] {
    if (!this.opened) return [];
    const { store, index } = this.options;
    const describe = (id: string, entry: TitleEntry): CachedTrailerTitle => ({
      id,
      name: entry.name ?? null,
      provider: entry.provider,
      profileIds: entry.profile_ids ?? null,
      wanted: this.wanted.has(id),
    });
    const users = new Map<string, CachedTrailerTitle[]>();
    for (const [id, entry] of index.titles) {
      if (entry.key) users.set(entry.key, [...(users.get(entry.key) ?? []), describe(id, entry)]);
    }
    const files = [...store.entries()].map(
      ([key, file]): CachedTrailer => ({
        key,
        lane: file.lane,
        titles: users.get(key) ?? [],
        bytes: file.bytes,
        createdAt: file.created_at,
        servedAt: file.last_served_at,
        error: null,
      }),
    );
    const failed: CachedTrailer[] = [];
    const loading = new Set([...this.loading.values()].map((wanted) => wanted.title.id));
    for (const id of new Set([...this.wanted.keys(), ...this.errors.keys()])) {
      const entry = index.titles.get(id);
      if (!entry || entry.key || loading.has(id) || this.choice(id)?.length === 0) continue;
      const [next] = this.usable(id, entry);
      // The file is there already; the title is only not linked to it yet.
      if (next && this.fileOf(next)) continue;
      const known = this.errors.get(id);
      // As in the queue: something went wrong, or everything was looked at and nothing is left.
      if (!known && (next || entry.resolve_at === 0 || this.searchDue(id, entry))) continue;
      const candidates = this.candidates(id, entry);
      failed.push({
        key: id,
        lane: (next ?? candidates[0])?.lane ?? null,
        titles: [describe(id, entry)],
        bytes: 0,
        createdAt: entry.last_seen,
        servedAt: null,
        error: known ?? (candidates.length === 0 ? "NOT_FOUND" : "FAILED"),
      });
    }
    return [...files, ...failed];
  }

  /** Deletes a file; it is loaded again as long as it is wanted. `false`: in use. */
  async remove(key: string): Promise<boolean> {
    const { store, index } = this.options;
    if (!(await store.delete(key))) return false;
    for (const [id, entry] of index.titles) if (entry.key === key) this.updateKey(id, entry);
    this.publish();
    return true;
  }

  /** Loads the trailers of these titles next, with a fresh start after failures. */
  reload(ids: readonly string[]): void {
    const { index } = this.options;
    for (const id of ids) {
      const entry = index.titles.get(id);
      if (!entry) continue;
      for (const candidate of this.candidates(id, entry)) index.unblock(candidate);
      Object.assign(entry, {
        failures: 0,
        retry_at: 0,
        resolve_at: entry.candidates.length > 0 ? entry.resolve_at : 0,
        search_at: 0,
      });
      this.errors.delete(id);
      this.updateKey(id, entry);
      this.focused.add(id);
    }
    index.changed();
    this.pump();
  }

  /** These titles were just set to have no trailer: nothing of them is loaded any more. */
  dropped(ids: readonly string[]): void {
    for (const [lane, wanted] of this.loading) {
      if (ids.includes(wanted.title.id)) this.jobs.get(lane)?.abort();
    }
    for (const id of ids) {
      const entry = this.options.index.titles.get(id);
      this.errors.delete(id);
      this.focused.delete(id);
      this.asked.delete(id);
      if (entry) this.updateKey(id, entry);
    }
    this.publish();
  }

  pause(paused: boolean): void {
    if (paused) this.pauses.set("manual", Number.POSITIVE_INFINITY);
    else this.pauses.delete("manual");
    this.abortPaused();
    this.pump();
  }

  /** A new yt-dlp may work again. */
  ytDlpUpdated(): void {
    this.lanes.youtube.reset();
    this.saveLane("youtube");
    this.searchLane.reset();
    this.saveSearchLane();
    this.pump();
  }

  status(): TrailerSyncState {
    const { entries, ready, queued, failed } = this.counts();
    const reasons = this.reasons();
    const settings = this.options.settings();
    return {
      phase: !this.enabled
        ? "disabled"
        : reasons.some((r) => r !== "vpn")
          ? "paused"
          : this.scanning
            ? "scanning"
            : this.jobs.size > 0
              ? "downloading"
              : this.resolving || this.searching
                ? "resolving"
                : "idle",
      paused_reasons: this.enabled ? reasons : [],
      queued: this.enabled ? queued : 0,
      ready: this.enabled ? ready : entries,
      failed: this.enabled ? failed : 0,
      youtube_breaker: this.lanes.youtube.status(),
      youtube_stats: this.youtubeStats(),
      waiting: this.enabled && this.opened ? this.waiting() : null,
      disk_used_mb: Math.round(this.options.store.totalBytes() / MB),
      disk_budget_mb: Math.round(settings.max_cache_gb * 1024),
      ...this.toolStatus(),
      ...(this.lastError ? { last_error: this.lastError } : {}),
    };
  }

  private youtubeStats(): NonNullable<TrailerSyncState["youtube_stats"]> {
    const { slowed_down_at, ...counts } = this.lanes.youtube.stats();
    const slowed = slowed_down_at > 0 && this.options.settings().pace === "gentle";
    return { ...counts, slowed_down_at: slowed ? new Date(slowed_down_at).toISOString() : null };
  }

  /** Everything that is not in the cache yet: running first, then by importance. */
  queue(limit = TRAILER_QUEUE_LIMIT): Omit<TrailerQueueResponse, "ok"> {
    const counts = { running: 0, queued: 0, waiting: 0, failed: 0 };
    if (!this.enabled || !this.opened) return { enabled: this.enabled, counts, items: [] };
    const reasons = this.reasons();
    const items: TrailerQueueItem[] = [];
    const running = new Set<string>();
    for (const [lane, wanted] of this.loading) {
      running.add(wanted.title.id);
      items.push(this.queueItem(wanted, { status: "running", source: lane }));
    }
    for (const wanted of this.byImportance()) {
      const { id } = wanted.title;
      const entry = this.options.index.titles.get(id);
      // Somebody chose to have no trailer: nothing is outstanding.
      if (!entry || entry.key || running.has(id) || this.choice(id)?.length === 0) continue;
      const next = this.missing(id, entry);
      const error = this.errors.get(id) ?? null;
      const search = this.searchDue(id, entry);
      if (!next && entry.resolve_at !== 0 && !search) {
        const code = error ?? (this.candidates(id, entry).length === 0 ? "NOT_FOUND" : "FAILED");
        items.push(this.queueItem(wanted, { status: "failed", error: code }));
        continue;
      }
      const source = next?.lane ?? (search ? "youtube" : null);
      const wait = this.waitOf(wanted, entry, source, reasons);
      const status = wait.wait ? "waiting" : "queued";
      items.push(this.queueItem(wanted, { status, source, error, ...wait }));
    }
    for (const { status } of items) counts[status] += 1;
    const rank = (item: TrailerQueueItem): number => TRAILER_QUEUE_STATUSES.indexOf(item.status);
    // The sort is stable: within a status the order of importance stays.
    return { enabled: true, counts, items: items.sort((a, b) => rank(a) - rank(b)).slice(0, limit) };
  }

  private queueItem(
    { title, priority }: WantedTrailer,
    patch: Pick<TrailerQueueItem, "status"> & Partial<TrailerQueueItem>,
  ): TrailerQueueItem {
    return {
      id: title.id,
      title: title.name,
      season: title.season ?? null,
      provider: title.provider,
      source: null,
      priority,
      wait: null,
      until: null,
      error: null,
      ...patch,
    };
  }

  /** Why the title is not simply next in line. */
  private waitOf(
    { title, priority }: WantedTrailer,
    entry: TitleEntry,
    lane: TrailerLaneId | null,
    reasons: readonly Reason[],
  ): Pick<TrailerQueueItem, "wait" | "until"> {
    const now = this.now();
    const wait = (reason: TrailerQueueItem["wait"], until?: number) => ({
      wait: reason,
      until: until === undefined ? null : new Date(until).toISOString(),
    });
    if (reasons.some((r) => r !== "vpn")) return wait("paused");
    if (lane === null) return wait(null);
    if (lane === "youtube" && reasons.includes("vpn")) return wait("vpn");
    if (!this.toolsReady) return wait("tools");
    if (entry.retry_at > now) return wait("retry", entry.retry_at);
    const breaker = this.lanes[lane].status();
    if (breaker.state === "open" && breaker.until) return wait("source_blocked", Date.parse(breaker.until));
    const limit = this.lanes[lane].limit();
    if (limit) return wait(limit.reason, limit.until);
    const rest = this.networkFailures.get(lane)?.restUntil ?? 0;
    if (rest > now) return wait("network", rest);
    if (this.laterTitles.has(title.id) && !this.options.idle()) return wait("later");
    return wait(priority === 4 && !this.options.idle() ? "idle_only" : null);
  }

  /** Why nothing is loaded although something is missing and nothing else says so. */
  private waiting(): TrailerSyncState["waiting"] {
    const lanes = new Set<TrailerLaneId>();
    for (const id of this.wanted.keys()) {
      const entry = this.options.index.titles.get(id);
      const lane = entry && this.missing(id, entry)?.lane;
      if (lane) lanes.add(lane);
    }
    const youtube = lanes.has("youtube") && !this.jobs.has("youtube") ? this.lanes.youtube.limit() : null;
    if (youtube) return { reason: youtube.reason, until: new Date(youtube.until).toISOString() };
    for (const lane of lanes) {
      const until = this.networkFailures.get(lane)?.restUntil ?? 0;
      if (until > this.now()) return { reason: "network", until: new Date(until).toISOString() };
    }
    return null;
  }

  /** One line when a wait begins, not one per look at it. */
  private logWait({ waiting, paused_reasons }: TrailerSyncState): void {
    let wait: string | null = null;
    if (waiting) wait = `${waiting.reason} until ${waiting.until}`;
    else if (paused_reasons.includes("disk")) {
      wait = `less than ${this.options.settings().min_free_gb} GB free on the drive`;
    }
    if (wait === this.loggedWait) return;
    this.loggedWait = wait;
    if (wait) this.options.log?.info(`[trailers] downloads wait: ${wait}`);
  }

  private toolStatus(): Pick<TrailerSyncState, "tools" | "tool_error"> {
    if (!this.options.tools || !this.enabled) return {};
    if (this.toolsAbort && this.toolsComplete !== true) return { tools: "installing" };
    if (this.toolsComplete === null) return {};
    if (this.toolsComplete) return { tools: "ready" };
    return { tools: "failed", tool_error: this.options.toolError?.() ?? null };
  }

  // ---- comparing ---------------------------------------------------------------

  private get enabled(): boolean {
    const { enabled, cache_enabled } = this.options.settings();
    return this.options.config.enabled && enabled && cache_enabled;
  }

  private readonly onInvalidated = (): void => {
    const earliest = this.lastSyncAt + this.timings.minDistanceMs - this.now();
    this.scheduleSync(Math.max(this.timings.debounceMs, earliest));
  };

  /** Brings the next comparison forward, never back. */
  private scheduleSync(delayMs: number): void {
    const at = this.now() + delayMs;
    if (!this.opened || this.stopped.signal.aborted) return;
    // Timers stand still while the computer sleeps: one that is overdue does not count.
    if (this.syncDueAt > this.now() && at >= this.syncDueAt) return;
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncDueAt = at;
    this.syncTimer = setTimeout(() => {
      this.syncDueAt = Number.POSITIVE_INFINITY;
      this.track(this.sync());
    }, delayMs).unref();
  }

  private async sync(): Promise<void> {
    if (this.scanning) return;
    this.scanning = true;
    this.lastSyncAt = this.now();
    this.publish();
    try {
      if (this.enabled) {
        await this.options.prepare?.();
        await this.compare();
        // Also the weekly look for a new yt-dlp.
        if (this.toolsReady) this.toolsDueAt = 0;
      } else {
        this.wanted.clear();
        for (const job of this.jobs.values()) job.abort();
        this.searching?.abort();
      }
      await this.sweep();
    } catch (e) {
      this.options.log?.warn(`[trailers] comparing with the catalog failed: ${errMsg(e)}`);
    } finally {
      this.scanning = false;
      this.scheduleSync(this.timings.resyncMs);
      this.pump();
    }
  }

  private async compare(): Promise<void> {
    const view = async (section: CatalogSection, account?: string) =>
      (await this.options.catalog.getSection(section, account)).response;
    const { ids, all } = this.options.accounts();
    const scope = this.options.settings().load_scope;
    const home = await view("home");
    const sections = [];
    for (const section of ["movies", "series", "games"] as const) sections.push(await view(section));
    const single = [];
    // With one account its own view is the start page.
    // The views of single accounts that are not shown only matter as stock, or for a card somebody waits for.
    if (ids.length > 1 && (all || scope === "all" || this.focused.size > 0)) {
      for (const id of ids) single.push(await view("home", id));
    }
    const wanted = planTrailers(
      { home, sections: all ? [...sections, ...single] : sections, stock: all ? [] : single },
      { scope, keep: this.focused },
    );
    if (this.stopped.signal.aborted) return;
    const accounts = accountsOf(
      [home, ...sections, ...single].flatMap((response) => response.rows.flatMap((row) => row.items)),
    );
    for (const { title } of wanted) {
      const entry = this.options.index.seen(title.id, title.provider);
      this.note(entry, title.name, accounts.get(title.id));
      this.updateKey(title.id, entry);
    }
    this.wanted = new Map(wanted.map((w) => [w.title.id, w]));
    this.byItem = new Map(wanted.flatMap((w) => w.items.map((item) => [item, w.title.id])));
    this.options.index.prune(this.options.settings().retention_days * DAY_MS);
  }

  // ---- files -------------------------------------------------------------------

  /** A finished file, also one of an earlier configuration as long as it can be played. */
  private fileOf(candidate: StoredCandidate): string | null {
    const { store, pipeline } = this.options;
    const key = pipeline.keyOf(candidate);
    if (store.get(key)) return key;
    // The last part of a key names the settings it was made with.
    const prefix = key.slice(0, key.lastIndexOf("-") + 1);
    const codecs: readonly string[] = pipeline.codecs();
    for (const [other, file] of store.entries()) {
      if (other.startsWith(prefix) && other.length === key.length && codecs.includes(file.video_codec)) return other;
    }
    return null;
  }

  /** What somebody chose for the title, `null` = nothing. */
  private choice(id: string): StoredCandidate[] | null {
    const override = this.options.settings().overrides.find((o) => o.title === id);
    if (!override) return null;
    return override.video === null ? [] : [{ lane: "youtube", ref: override.video }];
  }

  private candidates(id: string, entry: TitleEntry): StoredCandidate[] {
    return this.choice(id) ?? [...entry.candidates, ...entry.searched];
  }

  private usable(id: string, entry: TitleEntry): StoredCandidate[] {
    const { index, config } = this.options;
    return this.candidates(id, entry).filter(
      (c) => (c.lane !== "youtube" || config.youtube.enabled) && !index.isBlocked(c),
    );
  }

  private updateKey(id: string, entry: TitleEntry): void {
    let key: string | null = null;
    for (const candidate of this.usable(id, entry)) {
      key = this.fileOf(candidate);
      if (key) break;
    }
    if (entry.key === key) return;
    entry.key = key;
    this.options.index.changed();
  }

  /** What would have to be loaded for a title, `null` = nothing (more) to do. */
  private missing(id: string, entry: TitleEntry): StoredCandidate | null {
    const [best] = this.usable(id, entry);
    return best && !this.fileOf(best) ? best : null;
  }

  private priorities(): Map<string, TrailerPriority> {
    const result = new Map<string, TrailerPriority>();
    for (const [id, { priority }] of this.wanted) {
      const key = this.options.index.titles.get(id)?.key;
      if (key && (result.get(key) ?? 4) >= priority) result.set(key, priority);
    }
    return result;
  }

  /** Deletes what nobody has seen for a while, and more if the budget or the drive demands it. */
  private async sweep(): Promise<void> {
    const { store, index } = this.options;
    const settings = this.options.settings();
    const referenced = new Set([...index.titles.values()].map((t) => t.key));
    const oldest = this.now() - settings.retention_days * DAY_MS;
    for (const [key, file] of [...store.entries()]) {
      if (!referenced.has(key) && Math.max(file.created_at, file.last_served_at ?? 0) < oldest) await store.delete(key);
    }
    await this.evict((total) => total > settings.max_cache_gb * GB, -1);
    this.free = await this.options.freeBytes();
    const short = settings.min_free_gb * GB - (this.free ?? Number.POSITIVE_INFINITY);
    if (short > 0) {
      const target = store.totalBytes() - short;
      await this.evict((total) => total > target, 1);
      this.free = await this.options.freeBytes();
    }
    for (const entry of index.titles.values()) if (entry.key && !store.get(entry.key)) entry.key = null;
  }

  /**
   * Deletes the least important files, longest unused first, while `needed`. Only files that matter less than
   * `priority` are touched: otherwise two equally important trailers would push each other out for ever.
   */
  private async evict(needed: (totalBytes: number) => boolean, priority: number): Promise<void> {
    const { store } = this.options;
    if (!needed(store.totalBytes())) return;
    const priorities = this.priorities();
    const files = [...store.entries()]
      .map(([key, file]) => ({
        key,
        priority: priorities.get(key) ?? 9,
        used: Math.max(file.last_served_at ?? 0, file.created_at),
        served: file.last_served_at ?? 0,
      }))
      .filter((f) => f.priority > priority && this.now() - f.served > RECENTLY_SERVED_MS)
      .sort((a, b) => b.priority - a.priority || a.used - b.used);
    for (const { key } of files) {
      if (!needed(store.totalBytes())) return;
      await store.delete(key);
    }
  }

  private room(bytes: number): (totalBytes: number) => boolean {
    const budget = this.options.settings().max_cache_gb * GB;
    return (total) => total + (bytes || Math.min(EXPECTED_BYTES, budget / 4)) > budget;
  }

  // ---- pauses ------------------------------------------------------------------

  private onState(): void {
    const { active_app, media, gaming, vpn } = this.options.state.getState();
    const settings = this.options.settings();
    const active: Record<string, boolean> = {
      gaming: gaming != null || active_app === "steam_game",
      foreground_media: media.state === "playing" && media.source !== "ytmusic",
      app: active_app !== "launcher",
      vpn: vpn.connected && settings.pause_on_vpn,
    };
    let changed = false;
    for (const reason of DELAYED) {
      const until = this.pauses.get(reason);
      if (active[reason] && until !== Number.POSITIVE_INFINITY) this.pauses.set(reason, Number.POSITIVE_INFINITY);
      else if (!active[reason] && until === Number.POSITIVE_INFINITY) {
        this.pauses.set(reason, this.now() + this.timings.resumeMs);
      } else continue;
      changed = true;
    }
    if (!changed) return;
    this.abortPaused();
    this.pump();
  }

  private reasons(): Reason[] {
    const now = this.now();
    const reasons = [...this.pauses].filter(([, until]) => until > now).map(([reason]) => reason);
    const { min_free_gb } = this.options.settings();
    if (this.free !== null && this.free < min_free_gb * GB) reasons.push("disk");
    return reasons;
  }

  private abortPaused(): void {
    const reasons = this.reasons();
    if (reasons.includes("vpn")) {
      this.jobs.get("youtube")?.abort();
      this.searching?.abort();
    }
    // Another app alone ("app") only keeps new jobs from starting: what is running is loaded to the end.
    if (!reasons.some((r) => r === "gaming" || r === "foreground_media" || r === "manual")) return;
    for (const job of this.jobs.values()) job.abort();
    this.searching?.abort();
    this.toolsAbort?.abort();
  }

  // ---- work --------------------------------------------------------------------

  private track(work: Promise<void>): void {
    const done = work
      .catch((e) => this.options.log?.warn(`[trailers] ${errMsg(e)}`))
      .finally(() => this.running.delete(done));
    this.running.add(done);
  }

  /** Starts whatever may start now. Cheap enough to be called after every change. */
  private pump(): void {
    if (!this.opened || this.stopped.signal.aborted) return;
    this.pumpAgain = this.pumping;
    if (this.pumping) return;
    this.pumping = true;
    const done = (): void => {
      this.pumping = false;
      this.publish();
      if (this.pumpAgain) {
        this.pump();
        return;
      }
      if (this.pumpTimer) clearTimeout(this.pumpTimer);
      const waits = [...Object.values(this.lanes), this.searchLane]
        .flatMap((lane) => [lane.readyIn(), lane.urgentReadyIn()])
        .filter((ms) => ms > 0);
      this.pumpTimer = setTimeout(() => this.pump(), Math.min(this.timings.pollMs, ...waits) + 10).unref();
    };
    this.track(this.startWork().finally(done));
  }

  private async startWork(): Promise<void> {
    if (!this.enabled || this.wanted.size === 0) return;
    this.free = await this.options.freeBytes();
    const reasons = this.reasons();
    if (reasons.some((r) => r !== "vpn")) return;
    if (!this.resolving) this.track(this.resolveAll());
    if (this.now() >= this.toolsDueAt && !this.toolsAbort) this.track(this.updateTools());
    if (!this.toolsReady) return;
    if (!reasons.includes("vpn")) this.startSearch();
    for (const lane of TRAILER_LANES) {
      if (this.jobs.has(lane) || (lane === "youtube" && reasons.includes("vpn"))) continue;
      // Ahead of the normal pace only the title somebody looks at.
      const ahead = this.lanes[lane].readyIn() > 0;
      if (ahead && this.lanes[lane].urgentReadyIn() > 0) continue;
      if ((this.networkFailures.get(lane)?.restUntil ?? 0) > this.now()) continue;
      const job = await this.nextJob(lane, ahead ? this.current : undefined);
      if (job && !this.stopped.signal.aborted) this.track(this.run(lane, job));
    }
  }

  private *byImportance(): Generator<WantedTrailer> {
    for (const id of [...this.focused].reverse()) {
      const wanted = this.wanted.get(id);
      if (wanted) yield { ...wanted, priority: 0 };
    }
    for (const wanted of this.wanted.values()) if (!this.focused.has(wanted.title.id)) yield wanted;
  }

  /** Looks for the videos of all titles, one after the other: the services limit how often they may be asked. */
  private async resolveAll(): Promise<void> {
    const { index } = this.options;
    const next = (): WantedTrailer | undefined => {
      if (this.stopped.signal.aborted || this.reasons().some((r) => r !== "vpn")) return undefined;
      for (const wanted of this.byImportance()) {
        const entry = index.titles.get(wanted.title.id);
        if (entry && entry.resolve_at <= this.now()) return wanted;
      }
      return undefined;
    };
    this.resolving = true;
    try {
      for (let wanted = next(); wanted; wanted = next()) {
        const entry = index.titles.get(wanted.title.id);
        if (entry) await this.resolve(wanted, entry);
        this.pump();
      }
    } finally {
      this.resolving = false;
    }
  }

  private async resolve({ title }: WantedTrailer, entry: TitleEntry): Promise<void> {
    let again = RESOLVE_INCOMPLETE_MS;
    try {
      const { candidates, complete } = await this.options.resolver.resolve(title);
      entry.candidates = complete ? candidates : keepKnown(entry.candidates, candidates);
      if (complete) again = RESOLVE_AGAIN_MS;
    } catch (e) {
      this.options.log?.warn(`[trailers] looking for a trailer failed: ${errMsg(e)}`);
    }
    entry.resolve_at = this.now() + again;
    this.updateKey(title.id, entry);
    this.options.index.changed();
  }

  /** Starts the next search on YouTube, if a title needs one and the limits allow it. */
  private startSearch(): void {
    const { search, index, idle } = this.options;
    // While YouTube rejects downloads it is left alone.
    if (!search || this.searching || this.lanes.youtube.status().state === "open") return;
    if (this.searchRestUntil > this.now()) return;
    const ahead = this.searchLane.readyIn() > 0;
    if (ahead && this.searchLane.urgentReadyIn() > 0) return;
    for (const { title, priority } of this.byImportance()) {
      if (ahead && title.id !== this.current) continue;
      if (priority === 4 && !idle()) return;
      const entry = index.titles.get(title.id);
      if (!entry || !this.searchDue(title.id, entry)) continue;
      this.track(this.search(search, title, entry));
      return;
    }
  }

  private async search(
    search: NonNullable<TrailerSyncOptions["search"]>,
    title: TrailerTitle,
    entry: TitleEntry,
  ): Promise<void> {
    const { log } = this.options;
    const abort = new AbortController();
    this.searching = abort;
    this.searchLane.started();
    this.saveSearchLane();
    let code: TrailerErrorCode | null = null;
    let contacted = false;
    const onContact = (): void => {
      contacted = true;
    };
    try {
      const found = await search(title, { signal: abort.signal, onContact });
      entry.searched = found.map((ref) => ({ lane: "youtube", ref }));
      entry.search_at = this.now() + SEARCH_AGAIN_MS;
      // An earlier failure was about a video that is no longer used.
      if (this.usable(title.id, entry).length > 0) this.errors.delete(title.id);
    } catch (e) {
      code = e instanceof TrailerError ? e.code : "FAILED";
      if (code !== "ABORTED") {
        entry.search_at = this.now() + SEARCH_FAILED_MS;
        if (code === "NETWORK") this.searchRestUntil = this.now() + NETWORK_REST_MS;
        log?.warn(`[trailers] searching YouTube failed (${code}): ${errMsg(e)}`);
      }
    } finally {
      this.searching = null;
    }
    if (!contacted) this.searchLane.refund();
    if (this.searchLane.finished(code)) {
      log?.warn(`[trailers] searching YouTube is paused until ${this.searchLane.status().until} (${code})`);
    }
    this.saveSearchLane();
    this.updateKey(title.id, entry);
    this.options.index.changed();
    this.pump();
  }

  private async updateTools(): Promise<void> {
    const { tools } = this.options;
    this.toolsDueAt = Number.POSITIVE_INFINITY;
    if (!tools) return;
    const abort = new AbortController();
    this.toolsAbort = abort;
    const ok = await tools(abort.signal).catch(() => false);
    this.toolsAbort = null;
    // An interrupted attempt says nothing.
    if (ok || !abort.signal.aborted) this.toolsComplete = ok;
    if (!ok) {
      // After an interruption by a game it goes on as soon as possible.
      this.toolsDueAt = abort.signal.aborted ? 0 : this.now() + TOOLS_RETRY_MS;
    }
    if (ok) {
      for (const lane of TRAILER_LANES) {
        if (this.lanes[lane].status().reason !== "TOOL_MISSING") continue;
        this.lanes[lane].reset();
        this.saveLane(lane);
      }
      if (this.searchLane.status().reason === "TOOL_MISSING") {
        this.searchLane.reset();
        this.saveSearchLane();
      }
    }
    // Without a complete set the lanes find out themselves what still works.
    if (ok || !abort.signal.aborted) this.toolsReady = true;
    if (this.toolsRetry && !this.stopped.signal.aborted && this.enabled) {
      this.toolsRetry = false;
      this.retryTools();
    }
    this.pump();
  }

  /** `only`: consider this title and no other. */
  private async nextJob(lane: TrailerLaneId, only?: string | null): Promise<Job | null> {
    const { index, store, idle } = this.options;
    const settings = this.options.settings();
    const calm = idle();
    const freeShare = 1 - store.totalBytes() / (settings.max_cache_gb * GB);
    for (const wanted of this.byImportance()) {
      const { title, priority } = wanted;
      if (only !== undefined && title.id !== only) continue;
      const entry = index.titles.get(title.id);
      if (!entry || entry.retry_at > this.now()) continue;
      if (this.laterTitles.has(title.id) && !calm) continue;
      if (priority === 4 && !(calm && freeShare > STOCK_MIN_FREE_SHARE)) break;
      const candidate = this.missing(title.id, entry);
      if (candidate?.lane !== lane) continue;
      const full = this.room(entry.bytes);
      await this.evict(full, priority);
      if (full(store.totalBytes())) continue;
      return { wanted, entry, candidate };
    }
    return null;
  }

  private async run(lane: TrailerLaneId, { wanted, entry, candidate }: Job): Promise<void> {
    const { index, pipeline, resolver } = this.options;
    const { id } = wanted.title;
    const abort = new AbortController();
    this.jobs.set(lane, abort);
    this.loading.set(lane, wanted);
    this.lanes[lane].started();
    this.saveLane(lane);
    this.publish();
    let code: TrailerErrorCode | null = null;
    // Only YouTube has limits that matter, and only what reached it counts against them.
    let contacted = lane !== "youtube";
    const onContact = (): void => {
      contacted = true;
    };
    const { downloads } = this.options;
    const ref = downloadRef(lane, wanted.title);
    const unknown = { progressPct: null, bytesDownloaded: null, bytesTotal: null };
    downloads?.set(ref, { status: "downloading", ...unknown }, () => this.retryDownload(id));
    try {
      const prepared = resolver.prepare(candidate, wanted.title);
      const { file } = await pipeline.load(prepared, abort.signal, onContact, (p) => downloads?.progress(ref.id, p));
      downloads?.set(ref, { status: "completed" });
      Object.assign(entry, { bytes: file.bytes, failures: 0, retry_at: 0 });
      this.lastError = null;
      this.laterTitles.delete(id);
      this.errors.delete(id);
      this.focused.delete(id);
    } catch (e) {
      code = e instanceof TrailerError ? e.code : "FAILED";
      if (REPORTED.has(code)) {
        this.lastError = code;
        this.options.log?.warn(`[trailers] ${lane} download failed (${code}): ${errMsg(e)}`);
      }
      this.failed(id, entry, candidate, code);
      if (code === "ABORTED") downloads?.set(ref, { status: "cancelled" });
      // Not a failure: it is converted when nobody is watching.
      else if (code === "ENCODE_LATER") downloads?.set(ref, { status: "queued" });
      else downloads?.set(ref, { status: "failed", error: TRAILER_ERROR_LABELS[code] ?? code });
    } finally {
      this.jobs.delete(lane);
      this.loading.delete(lane);
    }
    if (!contacted) this.lanes[lane].refund();
    if (this.lanes[lane].finished(code)) {
      const { until } = this.lanes[lane].status();
      this.options.log?.warn(`[trailers] ${lane} is paused until ${until} (${code})`);
    }
    if (lane === "youtube" && (code === "BOT_CHECK" || code === "RATE_LIMIT")) await this.reducePace(code);
    const network = this.networkFailures.get(lane)?.count ?? 0;
    if (code === "NETWORK") {
      const count = network + 1;
      const restUntil = count >= NETWORK_FAILURES ? this.now() + NETWORK_REST_MS : 0;
      this.networkFailures.set(lane, { count, restUntil });
    } else if (code !== "ABORTED") this.networkFailures.delete(lane);
    this.saveLane(lane);
    // Several titles can share a video.
    for (const [other, title] of index.titles) {
      const same = (c: StoredCandidate): boolean => c.lane === lane && c.ref === candidate.ref;
      if (this.candidates(other, title).some(same)) this.updateKey(other, title);
    }
    index.changed();
    const ready: string[] = [];
    for (const [title, items] of this.asked) {
      if (!index.titles.get(title)?.key) continue;
      ready.push(...items);
      this.asked.delete(title);
    }
    if (ready.length > 0) this.emit("ready", ready);
    this.pump();
  }

  /** YouTube pushes back: slow down until somebody chooses a faster pace again. */
  private async reducePace(code: TrailerErrorCode): Promise<void> {
    const { slowDown, log } = this.options;
    const { pace } = this.options.settings();
    if (pace === "gentle" || !slowDown) return;
    this.lanes.youtube.slowedDown(this.now());
    log?.warn(`[trailers] YouTube rejected a download (${code}): pace reduced from ${pace} to gentle`);
    await slowDown().catch((e) => log?.warn(`[trailers] saving the slower pace failed: ${errMsg(e)}`));
  }

  private failed(id: string, entry: TitleEntry, candidate: StoredCandidate, code: TrailerErrorCode): void {
    const now = this.now();
    const block = BLOCK_MS[code];
    if (code !== "ABORTED") this.errors.set(id, code);
    if (block !== undefined) {
      this.options.index.block(candidate, block);
      return;
    }
    switch (code) {
      case "NETWORK":
        entry.failures += 1;
        entry.retry_at = now + Math.min(NETWORK_BACKOFF_MS * 2 ** (entry.failures - 1), DAY_MS);
        break;
      case "BOT_CHECK":
      case "RATE_LIMIT":
        // The next attempt should not depend on this one video.
        entry.retry_at = now + HOUR_MS;
        break;
      case "ENCODE_LATER":
        this.laterTitles.add(id);
        break;
    }
  }

  private saveLane(lane: TrailerLaneId): void {
    this.options.store.setLaneState(lane, this.lanes[lane].snapshot());
  }

  private saveSearchLane(): void {
    this.options.store.setLaneState("search", this.searchLane.snapshot());
  }

  // ---- status ------------------------------------------------------------------

  private counts(): { entries: number; ready: number; queued: number; failed: number } {
    const counts = { entries: this.options.store.entries().size, ready: 0, queued: 0, failed: 0 };
    if (!this.opened) return counts;
    for (const id of this.wanted.keys()) {
      const entry = this.options.index.titles.get(id);
      if (!entry) continue;
      if (entry.key) counts.ready += 1;
      else if (entry.resolve_at === 0 || this.missing(id, entry) || this.searchDue(id, entry)) counts.queued += 1;
      else counts.failed += 1;
    }
    return counts;
  }

  /** Bundled: every change is sent to all clients. */
  private publish(): void {
    if (this.stopped.signal.aborted) return;
    this.publishTimer ??= setTimeout(() => {
      this.publishTimer = null;
      const status = this.status();
      this.logWait(status);
      this.options.state.setTrailers(status);
      this.syncDownloads();
    }, this.timings.publishMs).unref();
  }

  /**
   * Keeps the list of downloads in step with the queue: entries of titles that are done or no longer wanted go, and
   * titles that failed before a restart can be repeated as well.
   */
  private syncDownloads(): void {
    const { downloads, index } = this.options;
    if (!downloads || !this.opened) return;
    for (const job of downloads.list()) {
      if (!job.id.startsWith(DOWNLOADS) || job.status === "downloading" || job.status === "completed") continue;
      const id = job.id.slice(DOWNLOADS.length);
      const gone = !this.enabled || !this.wanted.has(id) || this.choice(id)?.length === 0;
      const entry = index.titles.get(id);
      // Waiting although the sources were asked and offer nothing to load: it would wait forever.
      const empty = job.status === "queued" && entry && entry.resolve_at !== 0 && !this.missing(id, entry);
      if (gone || entry?.key || empty) downloads.remove(job.id);
    }
    if (!this.enabled) return;
    for (const { title } of this.wanted.values()) {
      const entry = index.titles.get(title.id);
      if (!entry || entry.key || entry.resolve_at === 0 || downloads.get(trailerDownloadId(title.id))) continue;
      const blocked = this.candidates(title.id, entry).find((c) => index.isBlocked(c));
      if (!blocked || this.missing(title.id, entry)) continue;
      const code = this.errors.get(title.id) ?? "FAILED";
      const state = { status: "failed" as const, error: TRAILER_ERROR_LABELS[code] ?? code };
      downloads.set(downloadRef(blocked.lane, title), state, () => this.retryDownload(title.id));
    }
  }
}
