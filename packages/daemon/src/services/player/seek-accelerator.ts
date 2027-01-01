/**
 * Left / right held down: the longer, the bigger the steps. mpv only sends the same message over and over (40 times a
 * second by default, a remote more slowly), so a key counts as held while the messages follow each other closely.
 */

/** A longer gap than this means that the key was released. */
export const SEEK_HOLD_GAP_MS = 450;
/** Steps follow each other no faster than this, however fast the key repeats. */
export const SEEK_REPEAT_INTERVAL_MS = 150;
export const SEEK_STEPS_S = [10, 30, 60, 120] as const;
/** So many steps of one size before the next bigger one. */
export const SEEK_STEPS_PER_SIZE = 5;

export type SeekDirection = "back" | "forward";

export class SeekAccelerator {
  private direction: SeekDirection | null = null;
  private lastKeyAt = 0;
  private lastStepAt = 0;
  private steps = 0;

  constructor(private readonly now: () => number = Date.now) {}

  /** Seconds to move for this key message (negative: back); 0 if it came too soon after the last step. */
  next(direction: SeekDirection): number {
    const now = this.now();
    const held = direction === this.direction && now - this.lastKeyAt < SEEK_HOLD_GAP_MS;
    this.direction = direction;
    this.lastKeyAt = now;
    if (!held) this.steps = 0;
    else if (now - this.lastStepAt < SEEK_REPEAT_INTERVAL_MS) return 0;
    this.lastStepAt = now;
    const size = Math.min(SEEK_STEPS_S.length - 1, Math.floor(this.steps / SEEK_STEPS_PER_SIZE));
    this.steps++;
    const step = SEEK_STEPS_S[size]!;
    return direction === "forward" ? step : -step;
  }

  /** The next step is a small one again. */
  reset(): void {
    this.direction = null;
  }
}
