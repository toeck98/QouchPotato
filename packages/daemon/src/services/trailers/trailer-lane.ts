import { z } from "zod";
import type { TrailerErrorCode } from "./trailer-types.js";

/**
 * Pace of one trailer source: distance between jobs, upper limits, and a circuit breaker. After several rejections in
 * a row the source rests; then a single job tests whether it works again.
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
}

/** Survives a restart, otherwise restarting the daemon would get around the limits. */
export const laneStateSchema = z.object({
  starts: z.array(z.number()).catch([]),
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
/** One of these is enough: the next job would fail the same way. */
const BROKEN: ReadonlySet<TrailerErrorCode> = new Set(["TOOL_OUTDATED", "TOOL_MISSING"]);

export class TrailerLane {
  private state: LaneState = laneStateSchema.parse({});
  private nextAt = 0;

  constructor(
    private readonly limits: LaneLimits,
    private readonly now: () => number = Date.now,
    private readonly random: () => number = Math.random,
  ) {}

  restore(value: unknown): void {
    const state = laneStateSchema.safeParse(value).data;
    if (!state) return;
    const now = this.now();
    // The clock may have been wrong: times in the future must not block the lane for ever.
    this.state = {
      ...state,
      starts: state.starts.filter((at) => at <= now && now - at < DAY_MS),
      open_until: Math.min(state.open_until, now + this.limits.maxOpenMs),
    };
    const last = this.state.starts.at(-1);
    if (last !== undefined) this.nextAt = last + this.limits.minGapMs;
  }

  snapshot(): LaneState {
    return { ...this.state, starts: [...this.state.starts] };
  }

  /** Milliseconds until the next job may start, 0 = now. */
  readyIn(): number {
    const now = this.now();
    const { starts, open_until } = this.state;
    const limit = (count: number, windowMs: number): number => {
      const oldest = starts.filter((at) => now - at < windowMs).at(-count);
      return oldest === undefined ? 0 : oldest + windowMs;
    };
    const at = Math.max(
      this.nextAt,
      open_until,
      limit(this.limits.perHour, HOUR_MS),
      limit(this.limits.perDay, DAY_MS),
    );
    return Math.max(at - now, 0);
  }

  started(): void {
    const now = this.now();
    this.state.starts = [...this.state.starts.filter((at) => now - at < DAY_MS), now];
    const { minGapMs, maxGapMs } = this.limits;
    this.nextAt = now + minGapMs + this.random() * Math.max(maxGapMs - minGapMs, 0);
  }

  /** Result of a job, `null` = success. Returns true if the breaker opened. */
  finished(code: TrailerErrorCode | null): boolean {
    const { state, limits } = this;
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

  status(): LaneStatus {
    const { open_until, opens, reason } = this.state;
    const open = open_until > this.now();
    return {
      state: open ? "open" : opens > 0 ? "half_open" : "closed",
      until: open ? new Date(open_until).toISOString() : null,
      reason,
    };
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
