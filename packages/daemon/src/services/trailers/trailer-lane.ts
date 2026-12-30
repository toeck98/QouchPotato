import { z } from "zod";
import type { TrailerErrorCode } from "./trailer-types.js";

/**
 * Pace of one trailer source: distance between jobs, upper limits, and a circuit breaker. After several rejections in
 * a row the source rests; then a single job tests whether it works again. An urgent job (somebody looks at the card)
 * may skip the distance and the hourly limit, within its own small allowance.
 *
 * A job that never asked the source counts against nothing. One for a video that does not work is counted on its own,
 * with the same limits, and the next candidate may be tried at once.
 */

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export interface LaneLimits {
  minGapMs: number;
  maxGapMs: number;
  perHour: number;
  perDay: number;
  /** Rejections in a row that open the breaker. */
  threshold: number;
  openMs: number;
  maxOpenMs: number;
  /** Allowance of urgent jobs beyond the normal pace; absent: none. */
  urgent?: { minGapMs: number; perHour: number };
}

/** Survives a restart, otherwise restarting the daemon would get around the limits. */
export const laneStateSchema = z.object({
  starts: z.array(z.number()).catch([]),
  /** Those of `starts` that were ahead of the normal pace. */
  urgent: z.array(z.number()).catch([]),
  /** Jobs for videos that did not work; not part of `starts`. */
  skipped: z.array(z.number()).catch([]),
  /** Totals since the installation, for the status. */
  stats: z
    .object({
      bot_checks: z.number().int().min(0).catch(0),
      rate_limits: z.number().int().min(0).catch(0),
      unsuitable: z.number().int().min(0).catch(0),
    })
    .catch(() => ({ bot_checks: 0, rate_limits: 0, unsuitable: 0 })),
  /** When the pace was reduced after a rejection, 0 = not. */
  slowed_down_at: z.number().catch(0),
  rejections: z.number().int().min(0).catch(0),
  opens: z.number().int().min(0).catch(0),
  open_until: z.number().catch(0),
  reason: z.string().nullable().catch(null),
});
export type LaneState = z.output<typeof laneStateSchema>;

export interface LaneStatus {
  state: "closed" | "open" | "half_open";
  /** ISO time the breaker closes for a test. */
  until: string | null;
  reason: string | null;
}

const REJECTED: ReadonlySet<TrailerErrorCode> = new Set(["BOT_CHECK", "RATE_LIMIT"]);
/** The video does not work: that says nothing against the source. */
const SKIPPED: ReadonlySet<TrailerErrorCode> = new Set(["GONE", "AGE_GATE", "GEO", "UNSUITABLE"]);
/** One of these is enough: the next job would fail the same way. */
const BROKEN: ReadonlySet<TrailerErrorCode> = new Set(["TOOL_OUTDATED", "TOOL_MISSING"]);

export class TrailerLane {
  private state: LaneState = laneStateSchema.parse({});
  private nextAt = 0;
  /** The running job: when it was counted and the distance that applied before it. */
  private running: { at: number; nextAt: number } | null = null;

  constructor(
    private readonly source: LaneLimits | (() => LaneLimits),
    private readonly now: () => number = Date.now,
    private readonly random: () => number = Math.random,
  ) {}

  /** A function: the settings can change the pace at any time. */
  private get limits(): LaneLimits {
    return typeof this.source === "function" ? this.source() : this.source;
  }

  restore(value: unknown): void {
    const state = laneStateSchema.safeParse(value).data;
    if (!state) return;
    const now = this.now();
    // The clock may have been wrong: times in the future must not block the lane for ever.
    this.state = {
      ...state,
      starts: state.starts.filter((at) => at <= now && now - at < DAY_MS),
      urgent: state.urgent.filter((at) => at <= now && now - at < HOUR_MS),
      skipped: state.skipped.filter((at) => at <= now && now - at < DAY_MS),
      open_until: Math.min(state.open_until, now + this.limits.maxOpenMs),
    };
    const last = this.state.starts.at(-1);
    if (last !== undefined) this.nextAt = last + this.limits.minGapMs;
  }

  snapshot(): LaneState {
    const { starts, urgent, skipped, stats } = this.state;
    return { ...this.state, starts: [...starts], urgent: [...urgent], skipped: [...skipped], stats: { ...stats } };
  }

  /** Milliseconds until the next job may start, 0 = now. */
  readyIn(): number {
    const now = this.now();
    const { hour, day } = this.windows();
    const at = Math.max(this.nextAt, this.state.open_until, hour, day);
    return Math.max(at - now, 0);
  }

  /**
   * The same for an urgent job. The daily limit and the breaker still apply, and after a rejection nothing is allowed
   * ahead of the normal pace until a job succeeds. `Infinity`: only the normal pace.
   */
  urgentReadyIn(): number {
    const { urgent, perDay } = this.limits;
    const { starts, rejections, opens, open_until } = this.state;
    if (!urgent || rejections > 0 || opens > 0) return Number.POSITIVE_INFINITY;
    const last = starts.at(-1);
    const at = Math.max(
      open_until,
      last === undefined ? 0 : last + urgent.minGapMs,
      this.freeAt(this.state.urgent, urgent.perHour, HOUR_MS),
      this.freeAt(starts, perDay, DAY_MS),
      this.freeAt(this.state.skipped, perDay, DAY_MS),
    );
    return Math.min(Math.max(at - this.now(), 0), this.readyIn());
  }

  /** The hourly or daily limit that holds back the next job, `null` = neither does. */
  limit(): { reason: "hourly_limit" | "daily_limit"; until: number } | null {
    const { hour, day } = this.windows();
    const until = Math.max(hour, day);
    if (until <= this.now()) return null;
    return { reason: day >= hour ? "daily_limit" : "hourly_limit", until };
  }

  started(): void {
    const now = this.now();
    const ahead = this.readyIn() > 0;
    this.state.starts = [...this.state.starts.filter((at) => now - at < DAY_MS), now];
    this.state.urgent = this.state.urgent.filter((at) => now - at < HOUR_MS);
    if (ahead) this.state.urgent.push(now);
    this.running = { at: now, nextAt: this.nextAt };
    const { minGapMs, maxGapMs } = this.limits;
    this.nextAt = now + minGapMs + this.random() * Math.max(maxGapMs - minGapMs, 0);
  }

  /** The job ended before it asked the source: as if it had never started. Call before {@link finished}. */
  refund(): void {
    if (!this.running) return;
    this.uncount(this.running.at);
    this.nextAt = this.running.nextAt;
    this.running = null;
  }

  /** Result of a job, `null` = success. Returns true if the breaker opened. */
  finished(code: TrailerErrorCode | null): boolean {
    const { state, limits, running } = this;
    this.running = null;
    if (code === "BOT_CHECK") state.stats.bot_checks += 1;
    if (code === "RATE_LIMIT") state.stats.rate_limits += 1;
    if (code !== null && SKIPPED.has(code)) {
      state.stats.unsuitable += 1;
      if (running) {
        this.uncount(running.at);
        state.skipped = [...state.skipped.filter((at) => this.now() - at < DAY_MS), running.at];
        this.nextAt = this.now();
      }
    }
    if (code !== null && BROKEN.has(code)) return this.open(code);
    if (code !== null && REJECTED.has(code)) {
      state.rejections += 1;
      // After a pause a single rejection is enough.
      return state.opens > 0 || state.rejections >= limits.threshold ? this.open(code) : false;
    }
    // An abort or a network problem says nothing about the source.
    if (code !== "ABORTED" && code !== "NETWORK") {
      state.rejections = 0;
      state.opens = 0;
      state.reason = null;
    }
    return false;
  }

  /** The cause is fixed (e.g. a new yt-dlp): forget the pause. */
  reset(): void {
    this.state = { ...this.state, rejections: 0, opens: 0, open_until: 0, reason: null };
  }

  /** Totals of rejections and unusable videos. */
  stats(): LaneState["stats"] & { slowed_down_at: number } {
    return { ...this.state.stats, slowed_down_at: this.state.slowed_down_at };
  }

  /** Remembers that the pace was reduced; `0`: somebody chose another one since. */
  slowedDown(at: number): void {
    this.state.slowed_down_at = at;
  }

  status(): LaneStatus {
    const { open_until, opens, reason } = this.state;
    const open = open_until > this.now();
    return {
      state: open ? "open" : opens > 0 ? "half_open" : "closed",
      until: open ? new Date(open_until).toISOString() : null,
      reason,
    };
  }

  private uncount(at: number): void {
    for (const list of [this.state.starts, this.state.urgent]) {
      const index = list.lastIndexOf(at);
      if (index >= 0) list.splice(index, 1);
    }
  }

  /** When the hourly and the daily window have room again; unusable videos have windows of their own. */
  private windows(): { hour: number; day: number } {
    const { starts, skipped } = this.state;
    const { perHour, perDay } = this.limits;
    return {
      hour: Math.max(this.freeAt(starts, perHour, HOUR_MS), this.freeAt(skipped, perHour, HOUR_MS)),
      day: Math.max(this.freeAt(starts, perDay, DAY_MS), this.freeAt(skipped, perDay, DAY_MS)),
    };
  }

  /** When the window has room for another of these starts. */
  private freeAt(starts: readonly number[], count: number, windowMs: number): number {
    const now = this.now();
    const oldest = starts.filter((at) => now - at < windowMs).at(-count);
    return oldest === undefined ? 0 : oldest + windowMs;
  }

  private open(reason: TrailerErrorCode): true {
    const { openMs, maxOpenMs } = this.limits;
    const ms = Math.min(openMs * 2 ** this.state.opens, maxOpenMs);
    this.state = {
      ...this.state,
      rejections: 0,
      opens: Math.min(this.state.opens + 1, 16),
      open_until: this.now() + ms,
      reason,
    };
    return true;
  }
}
