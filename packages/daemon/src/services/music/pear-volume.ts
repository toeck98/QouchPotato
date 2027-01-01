/**
 * The volume of Pear Desktop has two scales (pear-devs/pear-desktop#4458). `POST volume` moves the slider of YouTube
 * Music, which passes an exponential curve on to the player; what the app reports is the value behind that curve:
 * 50 comes back as 20. Whoever adds a step to the reported value therefore ends up below where they started.
 *
 * QouchPotato only knows the scale of the slider and translates what is reported.
 */

const CURVE = 16;
/** Reported values are whole numbers. */
const TOLERANCE = 1;

/** What the app reports for a position of the slider, both 0..100. */
export const reportedVolume = (slider: number): number => ((CURVE ** (slider / 100) - 1) / (CURVE - 1)) * 100;

/** The other way round. Coarse at the quiet end, where several positions are reported as the same number. */
export const sliderVolume = (reported: number): number =>
  Math.round((Math.log(1 + (Math.min(100, Math.max(0, reported)) / 100) * (CURVE - 1)) / Math.log(CURVE)) * 100);

export class PearVolume {
  /** Position of the slider that was set last. */
  private asked: number | null = null;
  /** The app has answered with exactly what was set: a version without the curve. */
  private linear = false;

  ask(volume: number): void {
    this.asked = volume;
  }

  isLatest(volume: number): boolean {
    return this.asked === volume;
  }

  /** Position of the slider for a reported value. */
  read(reported: number): number {
    const { asked } = this;
    if (asked !== null) {
      const curved = reportedVolume(asked);
      // At both ends the scales meet: nothing to learn there.
      const telling = Math.abs(curved - asked) > 2 * TOLERANCE;
      if (Math.abs(curved - reported) < TOLERANCE) {
        if (telling) this.linear = false;
        return asked;
      }
      if (reported === asked) {
        if (telling) this.linear = true;
        return asked;
      }
    }
    return this.linear ? reported : sliderVolume(reported);
  }
}
