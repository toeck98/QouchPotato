import type { DownloadJob, DownloadKind, DownloadStatus, UpdateTriggerSource } from "@qouchpotato/protocol";
import type { TransferProgress } from "./download-progress.js";

/**
 * The download jobs of all kinds in one place. Whoever loads something reports here; the API lists the jobs, repeats
 * failed ones and tells the clients what changed, at most once per {@link DOWNLOAD_EVENT_INTERVAL_MS}.
 */

export const DOWNLOAD_EVENT_INTERVAL_MS = 1000;
/** Completed and cancelled jobs that are kept; the oldest go first. Failed ones stay until they are dealt with. */
export const MAX_FINISHED_DOWNLOADS = 100;

export interface DownloadRef {
  id: string;
  kind: DownloadKind;
  title: string;
}

export interface DownloadRetryContext {
  /** Who asked, for downloads that care about it (the self-update). */
  source: UpdateTriggerSource;
}

/** Starts another attempt; the job reports itself from then on. A throw keeps the job as it was. */
export type DownloadRetry = (context: DownloadRetryContext) => unknown;

export interface DownloadState extends Partial<TransferProgress> {
  status: DownloadStatus;
  error?: string | null;
}

export class DownloadError extends Error {
  constructor(
    readonly code: "not_found" | "not_retryable",
    message: string,
    readonly status: number = code === "not_found" ? 404 : 409,
  ) {
    super(message);
    this.name = "DownloadError";
  }
}

export interface DownloadRegistryOptions {
  now?: () => number;
  intervalMs?: number;
}

interface Entry {
  job: DownloadJob;
  retry: DownloadRetry | null;
}

const ACTIVE: readonly DownloadStatus[] = ["downloading", "queued"];

const percent = (value: number | null): number | null =>
  value === null || !Number.isFinite(value) ? null : Math.round(Math.min(Math.max(value, 0), 100) * 10) / 10;
const byteCount = (value: number | null): number | null =>
  value === null || !Number.isFinite(value) ? null : Math.max(Math.round(value), 0);

export class DownloadRegistry {
  private readonly entries = new Map<string, Entry>();
  private readonly changed = new Set<string>();
  private readonly listeners = new Set<(jobs: DownloadJob[]) => void>();
  private readonly now: () => number;
  private readonly intervalMs: number;
  private timer: NodeJS.Timeout | null = null;
  private sentAt = Number.NEGATIVE_INFINITY;

  constructor(options: DownloadRegistryOptions = {}) {
    this.now = options.now ?? Date.now;
    this.intervalMs = options.intervalMs ?? DOWNLOAD_EVENT_INTERVAL_MS;
  }

  get(id: string): DownloadJob | undefined {
    const job = this.entries.get(id)?.job;
    return job ? { ...job } : undefined;
  }

  /** Running and waiting ones first, then the finished ones, newest first. */
  list(): DownloadJob[] {
    const rank = (job: DownloadJob): number => {
      const active = ACTIVE.indexOf(job.status);
      return active >= 0 ? active : ACTIVE.length;
    };
    return [...this.entries.values()]
      .map(({ job }) => ({ ...job }))
      .sort((a, b) => rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  }

  /**
   * Creates or changes a job. A new status starts with an unknown progress unless one is given. `retry`: how to try
   * again after a failure; `null`: not possible; absent: as before.
   */
  set(ref: DownloadRef, state: DownloadState, retry?: DownloadRetry | null): void {
    const previous = this.entries.get(ref.id);
    const kept = previous && previous.job.status === state.status ? previous.job : null;
    const handler = retry === undefined ? (previous?.retry ?? null) : retry;
    const done = state.status === "completed";
    // A finished job keeps the byte counts of its run.
    const counted = kept ?? (done ? previous?.job : undefined);
    this.store(
      {
        id: ref.id,
        kind: ref.kind,
        title: ref.title.slice(0, 512),
        status: state.status,
        progressPct: done ? 100 : percent(pick(state.progressPct, kept?.progressPct)),
        bytesDownloaded: byteCount(pick(state.bytesDownloaded, counted?.bytesDownloaded)),
        bytesTotal: byteCount(pick(state.bytesTotal, counted?.bytesTotal)),
        error: state.error?.slice(0, 512) ?? null,
        retryable: state.status === "failed" && handler !== null,
        updatedAt: "",
      },
      handler,
    );
  }

  /** Progress of a running job; ignored for every other one. */
  progress(id: string, progress: Partial<TransferProgress>): void {
    const entry = this.entries.get(id);
    if (entry?.job.status !== "downloading") return;
    const { job } = entry;
    this.set(job, { status: "downloading", ...progress });
  }

  remove(id: string): void {
    this.entries.delete(id);
    this.changed.delete(id);
  }

  /** Tries a failed job again. Throws {@link DownloadError}, or what the job itself throws. */
  async retry(id: string, context: DownloadRetryContext): Promise<DownloadJob> {
    const entry = this.entries.get(id);
    if (!entry) throw new DownloadError("not_found", "Diesen Download gibt es nicht.");
    const { job, retry } = entry;
    if (!job.retryable || !retry) {
      throw new DownloadError("not_retryable", "Dieser Download lässt sich gerade nicht wiederholen.");
    }
    // At once, so that a second request finds nothing to repeat.
    this.set(job, { status: "queued" });
    const queued = this.entries.get(id)?.job;
    try {
      await retry(context);
    } catch (e) {
      if (queued && this.entries.get(id)?.job === queued) this.store({ ...job }, retry);
      throw e;
    }
    return this.get(id) ?? { ...job, status: "queued", error: null, retryable: false };
  }

  /** Returns the unsubscribe function. */
  onChange(listener: (jobs: DownloadJob[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.listeners.clear();
  }

  private store(job: DownloadJob, retry: DownloadRetry | null): void {
    const previous = this.entries.get(job.id);
    if (previous && same(previous.job, job)) {
      previous.retry = retry;
      return;
    }
    this.entries.set(job.id, { job: { ...job, updatedAt: new Date(this.now()).toISOString() }, retry });
    this.changed.add(job.id);
    // Only these two are limited; a running download stores with every block of data.
    if (job.status === "completed" || job.status === "cancelled") this.trim();
    this.schedule();
  }

  private trim(): void {
    const finished = this.list().filter((job) => job.status === "completed" || job.status === "cancelled");
    for (const { id } of finished.slice(MAX_FINISHED_DOWNLOADS)) this.remove(id);
  }

  private schedule(): void {
    if (this.timer || this.listeners.size === 0) {
      if (this.listeners.size === 0) this.changed.clear();
      return;
    }
    const delay = Math.max(this.sentAt + this.intervalMs - this.now(), 0);
    this.timer = setTimeout(() => this.flush(), delay);
    this.timer.unref?.();
  }

  private flush(): void {
    this.timer = null;
    const jobs = [...this.changed].flatMap((id) => this.get(id) ?? []);
    this.changed.clear();
    if (jobs.length === 0) return;
    this.sentAt = this.now();
    for (const listener of this.listeners) listener(jobs);
  }
}

/** `undefined` = not given, `null` = given as unknown. */
const pick = (value: number | null | undefined, fallback: number | null | undefined): number | null =>
  value === undefined ? (fallback ?? null) : value;

const same = (a: DownloadJob, b: DownloadJob): boolean =>
  (Object.keys(b) as (keyof DownloadJob)[]).every((key) => key === "updatedAt" || a[key] === b[key]);
