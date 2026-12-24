import type { WinHelperIdleInfo } from "../platform/win-helper-client.js";

/**
 * Single source of truth for "how long has nobody touched the appliance" and "what must not be interrupted".
 * Consumed later by the self-update `IdleGate` and the ambient screensaver.
 *
 * - Activity: `recordActivity(source)`; `ui` events are throttled to 1/s; the Windows helper's `getIdleMs()` is
 *   polled so physical keyboard/mouse/remote input counts as well (`os_input`).
 * - Hard inhibitors (gaming, pairing, …) block auto-update / ambient as long as they are active.
 * - Soft inhibitors (preview, cinema mode) only defer for `max_defer_ms`; afterwards they no longer block, so
 *   they cannot starve ambient mode or updates forever.
 *
 * Snapshots contain no secrets, only kinds, timestamps and counters.
 */

export const ACTIVITY_SOURCES = ["api", "ui", "cec", "hotkey", "mqtt", "os_input", "startup"] as const;
export type ActivitySource = (typeof ACTIVITY_SOURCES)[number];

export const HARD_INHIBITORS = [
  "active_app_not_launcher",
  "gaming",
  "foreground_media",
  "tv_standby",
  "manual",
  "pairing",
  "steam_switch",
] as const;
export type HardInhibitor = (typeof HARD_INHIBITORS)[number];

export const SOFT_INHIBITORS = ["preview_playing", "cinema_mode"] as const;
export type SoftInhibitor = (typeof SOFT_INHIBITORS)[number];

export const DEFAULT_SOFT_MAX_DEFER_MS = 300_000;
export const DEFAULT_OS_POLL_INTERVAL_MS = 5_000;
export const UI_ACTIVITY_THROTTLE_MS = 1_000;

export interface HardInhibitorInfo {
  kind: HardInhibitor;
  reason: string | null;
  /** Epoch ms since when the inhibitor is active. */
  since: number;
}

export interface SoftInhibitorInfo {
  kind: SoftInhibitor;
  reason: string | null;
  since: number;
  max_defer_ms: number;
  /** `true` once `now - since >= max_defer_ms`: no longer blocks. */
  expired: boolean;
}

export interface ActivitySnapshot {
  last_activity_at: number;
  last_source: ActivitySource;
  idle_ms: number;
  hard_inhibitors: HardInhibitorInfo[];
  soft_inhibitors: SoftInhibitorInfo[];
  /** Soft inhibitors that currently still defer (not yet past their `max_defer_ms`). */
  effective_soft_inhibitors: SoftInhibitor[];
  can_auto_update_idle: boolean;
  can_start_ambient: boolean;
}

/** Idle threshold used by the `can_*` flags of a snapshot (default 10 min). */
export const DEFAULT_IDLE_THRESHOLD_MS = 600_000;

export interface IdleSource {
  getIdleMs(): Promise<WinHelperIdleInfo>;
}

export interface ActivityTrackerOptions {
  /** Clock (default `Date.now`). */
  now?: () => number;
  /** Every recorded activity (not the polled input of the OS). */
  onActivity?: (source: ActivitySource) => void;
  /** Windows helper (or anything with `getIdleMs()`); `null`/absent disables OS input polling. */
  idleSource?: IdleSource | null;
  /** OS idle poll interval (default 5 s); `0` disables polling. */
  pollIntervalMs?: number;
  /** Default `max_defer_ms` of soft inhibitors (default 5 min). */
  softMaxDeferMs?: number;
  /** Per-inhibitor `max_defer_ms` overrides. */
  softMaxDeferOverrides?: Partial<Record<SoftInhibitor, number>>;
  /**
   * Derived hard inhibitors, evaluated on every query (e.g. `pairing: () => pairing.hasActiveSession`). A source
   * returning `true` counts as active in addition to explicit `setInhibitor()` calls.
   */
  hardSources?: Partial<Record<HardInhibitor, () => boolean>>;
  /** Idle threshold for the `can_*` flags in snapshots. */
  idleThresholdMs?: number;
  setInterval?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval?: (handle: ReturnType<typeof setInterval>) => void;
  /** Called with a short message when polling fails (never throws). */
  onWarning?: (message: string) => void;
}

interface InhibitorEntry {
  reason: string | null;
  since: number;
  maxDeferMs?: number;
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class ActivityTracker {
  private readonly nowFn: () => number;
  private readonly idleSource: IdleSource | null;
  private readonly pollIntervalMs: number;
  private readonly softMaxDeferMs: number;
  private readonly softOverrides: Partial<Record<SoftInhibitor, number>>;
  private readonly hardSources: Partial<Record<HardInhibitor, () => boolean>>;
  private readonly idleThresholdMs: number;
  private readonly setIntervalFn: NonNullable<ActivityTrackerOptions["setInterval"]>;
  private readonly clearIntervalFn: NonNullable<ActivityTrackerOptions["clearInterval"]>;
  private readonly onWarning: ((message: string) => void) | undefined;
  private readonly onActivity: ((source: ActivitySource) => void) | undefined;

  private lastActivityAt: number;
  private lastSource: ActivitySource = "startup";
  private lastUiAt: number | null = null;
  private readonly hard = new Map<HardInhibitor, InhibitorEntry>();
  /** `since` of currently active derived hard inhibitors (kept stable between queries). */
  private readonly derivedSince = new Map<HardInhibitor, number>();
  private readonly soft = new Map<SoftInhibitor, InhibitorEntry>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  private osSupported = true;

  constructor(options: ActivityTrackerOptions = {}) {
    this.nowFn = options.now ?? Date.now;
    this.idleSource = options.idleSource ?? null;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_OS_POLL_INTERVAL_MS;
    this.softMaxDeferMs = options.softMaxDeferMs ?? DEFAULT_SOFT_MAX_DEFER_MS;
    this.softOverrides = options.softMaxDeferOverrides ?? {};
    this.hardSources = options.hardSources ?? {};
    this.idleThresholdMs = options.idleThresholdMs ?? DEFAULT_IDLE_THRESHOLD_MS;
    this.setIntervalFn = options.setInterval ?? ((fn, ms) => setInterval(fn, ms));
    this.clearIntervalFn = options.clearInterval ?? ((h) => clearInterval(h));
    this.onWarning = options.onWarning;
    this.onActivity = options.onActivity;
    this.lastActivityAt = this.nowFn();
  }

  // ---- lifecycle ---------------------------------------------------------------

  /** Starts OS input polling (if a helper is configured). Idempotent. */
  start(): void {
    if (this.timer || !this.idleSource || this.pollIntervalMs <= 0 || !this.osSupported) return;
    this.timer = this.setIntervalFn(() => void this.pollOsIdle(), this.pollIntervalMs);
    // Polling must never keep the process alive.
    (this.timer as { unref?: () => void }).unref?.();
    void this.pollOsIdle();
  }

  /** Stops polling. Idempotent; state (activity, inhibitors) is kept. */
  stop(): void {
    if (!this.timer) return;
    this.clearIntervalFn(this.timer);
    this.timer = null;
  }

  // ---- activity ----------------------------------------------------------------

  recordActivity(source: ActivitySource, atMs?: number): void {
    const at = Math.min(atMs ?? this.nowFn(), this.nowFn());
    if (source === "ui") {
      if (this.lastUiAt !== null && at - this.lastUiAt < UI_ACTIVITY_THROTTLE_MS) return;
      this.lastUiAt = at;
    }
    if (at < this.lastActivityAt) return; // activity never moves backwards
    this.lastActivityAt = at;
    this.lastSource = source;
    this.onActivity?.(source);
  }

  /** One OS idle poll: advances `lastActivityAt` if physical input is newer. Never rejects. */
  async pollOsIdle(): Promise<void> {
    if (!this.idleSource || this.polling || !this.osSupported) return;
    this.polling = true;
    try {
      const info = await this.idleSource.getIdleMs();
      if (!info.supported) {
        this.disableOsPolling();
        return;
      }
      const idle = info.idleMs;
      if (typeof idle !== "number" || !Number.isFinite(idle) || idle < 0) return;
      const osAt = this.nowFn() - idle;
      if (osAt > this.lastActivityAt) {
        this.lastActivityAt = osAt;
        this.lastSource = "os_input";
      }
    } catch (e) {
      if ((e as { code?: unknown } | null)?.code === "not_supported") this.disableOsPolling();
      else this.onWarning?.(`[activity] OS idle poll failed: ${errMsg(e)}`);
    } finally {
      this.polling = false;
    }
  }

  private disableOsPolling(): void {
    this.osSupported = false;
    this.stop();
  }

  // ---- inhibitors --------------------------------------------------------------

  /** Activates/clears a hard inhibitor. `sinceMs` defaults to now; re-activating keeps the original `since`. */
  setInhibitor(kind: HardInhibitor, active: boolean, reason?: string, sinceMs?: number): void {
    if (!active) {
      this.hard.delete(kind);
      return;
    }
    const existing = this.hard.get(kind);
    this.hard.set(kind, {
      reason: reason ?? existing?.reason ?? null,
      since: sinceMs ?? existing?.since ?? this.nowFn(),
    });
  }

  /**
   * Activates/clears a soft inhibitor. `maxDeferMs` overrides the configured default for this activation. A new
   * activation while already active keeps the original `since` (the defer budget is not refreshed).
   */
  setSoftInhibitor(kind: SoftInhibitor, active: boolean, reason?: string, sinceMs?: number, maxDeferMs?: number): void {
    if (!active) {
      this.soft.delete(kind);
      return;
    }
    const existing = this.soft.get(kind);
    const max = maxDeferMs ?? existing?.maxDeferMs;
    this.soft.set(kind, {
      reason: reason ?? existing?.reason ?? null,
      since: sinceMs ?? existing?.since ?? this.nowFn(),
      ...(max !== undefined ? { maxDeferMs: max } : {}),
    });
  }

  // ---- queries -----------------------------------------------------------------

  isIdleFor(ms: number, nowMs: number = this.nowFn()): boolean {
    return nowMs - this.lastActivityAt >= ms;
  }

  canAutoUpdateIdle(idleThresholdMs: number = this.idleThresholdMs, nowMs: number = this.nowFn()): boolean {
    return this.isIdleAndUninhibited(idleThresholdMs, nowMs);
  }

  canStartAmbient(idleThresholdMs: number = this.idleThresholdMs, nowMs: number = this.nowFn()): boolean {
    return this.isIdleAndUninhibited(idleThresholdMs, nowMs);
  }

  getSnapshot(nowMs: number = this.nowFn()): ActivitySnapshot {
    const hard = this.activeHard();
    const soft = this.softInfos(nowMs);
    return {
      last_activity_at: this.lastActivityAt,
      last_source: this.lastSource,
      idle_ms: Math.max(0, nowMs - this.lastActivityAt),
      hard_inhibitors: hard,
      soft_inhibitors: soft,
      effective_soft_inhibitors: soft.filter((s) => !s.expired).map((s) => s.kind),
      can_auto_update_idle: this.canAutoUpdateIdle(this.idleThresholdMs, nowMs),
      can_start_ambient: this.canStartAmbient(this.idleThresholdMs, nowMs),
    };
  }

  private isIdleAndUninhibited(idleThresholdMs: number, nowMs: number): boolean {
    if (!this.isIdleFor(idleThresholdMs, nowMs)) return false;
    if (this.activeHard().length > 0) return false;
    return this.softInfos(nowMs).every((s) => s.expired);
  }

  private activeHard(): HardInhibitorInfo[] {
    const out = new Map<HardInhibitor, HardInhibitorInfo>();
    for (const [kind, e] of this.hard) out.set(kind, { kind, reason: e.reason, since: e.since });
    for (const kind of HARD_INHIBITORS) {
      const source = this.hardSources[kind];
      let active = false;
      try {
        active = source?.() === true;
      } catch {
        active = false;
      }
      if (!active) {
        this.derivedSince.delete(kind);
        continue;
      }
      let since = this.derivedSince.get(kind);
      if (since === undefined) {
        since = this.nowFn();
        this.derivedSince.set(kind, since);
      }
      if (!out.has(kind)) out.set(kind, { kind, reason: null, since });
    }
    return HARD_INHIBITORS.flatMap((k) => out.get(k) ?? []);
  }

  private softInfos(nowMs: number): SoftInhibitorInfo[] {
    return SOFT_INHIBITORS.flatMap((kind) => {
      const e = this.soft.get(kind);
      if (!e) return [];
      const max = e.maxDeferMs ?? this.softOverrides[kind] ?? this.softMaxDeferMs;
      return [{ kind, reason: e.reason, since: e.since, max_defer_ms: max, expired: nowMs - e.since >= max }];
    });
  }
}
