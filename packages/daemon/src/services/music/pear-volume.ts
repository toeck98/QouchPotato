/**
 * The volume of Pear Desktop has two scales (pear-devs/pear-desktop#4458). `POST volume` moves the slider of YouTube
 * Music, which passes an exponential curve on to the player; what the app reports is the value behind that curve:
 * 50 comes back as 20. Whoever adds a step to the reported value therefore ends up below where they started.
 *
 * QouchPotato only knows the scale of the slider and translates what is reported. What was set here counts more than
 * any translation: YouTube Music can change its curve at any time, and louder has to stay louder then.
 */

/** Both directions as in the web player of YouTube Music (`music_web_enable_exponential_volume_control`). */
const OFFSET = 7.13431;
const clamp = (value: number): number => Math.min(100, Math.max(0, value));

/** What the app reports for a position of the slider, both 0..100. */
export const reportedVolume = (slider: number): number => clamp(2 ** (0.03917 * slider + 2.82823) - OFFSET);

/** The other way round. Coarse at the quiet end, where several positions are reported as the same number. */
export const sliderVolume = (reported: number): number =>
  clamp(Math.round(25.52556 * Math.log2(clamp(reported) + OFFSET) - 72.19224));

/** Reported values are whole numbers. */
const TOLERANCE = 1;
/** Reports that arrive this soon belong to what was set, or are older than that. */
export const VOLUME_SETTLE_MS = 1500;

export class PearVolume {
  /** Position of the slider that was set last; `null`: somebody else has moved it since. */
  private asked: number | null = null;
  private askedAt = 0;
  /** What the app has reported for `asked`. */
  private heard: number | null = null;
  /** The app has answered with exactly what was set: a version without the curve. */
  private linear = false;

  constructor(private readonly now: () => number = Date.now) {}

  ask(volume: number): void {
    this.asked = volume;
    this.askedAt = this.now();
    this.heard = null;
  }

  /** The app has refused it. */
  forget(volume: number): void {
    if (this.asked === volume) this.asked = null;
  }

  isLatest(volume: number): boolean {
    return this.asked === volume;
  }

  /** Position of the slider for a reported value. */
  read(reported: number, muted = false): number {
    const { asked } = this;
    if (asked !== null) {
      if (this.now() - this.askedAt < VOLUME_SETTLE_MS) {
        this.learn(asked, reported);
        this.heard = reported;
        return asked;
      }
      // Silent because of the mute: that says nothing about the slider.
      if (reported === this.heard || this.matches(asked, reported) || (muted && reported === 0)) return asked;
      this.asked = null;
    }
    return this.linear ? reported : sliderVolume(reported);
  }

  private learn(asked: number, reported: number): void {
    // At both ends the scales meet: nothing to learn there.
    if (Math.abs(reportedVolume(asked) - asked) <= 2 * TOLERANCE) return;
    if (Math.abs(reportedVolume(asked) - reported) < TOLERANCE) this.linear = false;
    else if (reported === asked) this.linear = true;
  }

  private matches(asked: number, reported: number): boolean {
    return this.linear ? reported === asked : Math.abs(reportedVolume(asked) - reported) < TOLERANCE;
  }
}
