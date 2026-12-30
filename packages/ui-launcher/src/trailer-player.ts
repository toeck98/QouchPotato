import type { TrailerCodec } from "@qouchpotato/ui-core";

/** Plays one trailer after the other in a single `<video>` element. No React: every step here depends on timing. */

export interface TrailerPlayerTimings {
  /** A local file shows its first picture at once; whoever takes longer is not worth waiting for. */
  startTimeoutMs: number;
  /** Until the picture is gone after a change of the focus. */
  leaveMs: number;
  /** … and at the end of the trailer. */
  endMs: number;
  soundInMs: number;
  soundOutMs: number;
}

export const TRAILER_TIMINGS: TrailerPlayerTimings = {
  startTimeoutMs: 2500,
  leaveMs: 200,
  endMs: 800,
  soundInMs: 800,
  soundOutMs: 600,
};

export type TrailerPlayerPhase = "idle" | "loading" | "playing";

export interface TrailerPlayerOptions {
  onPhase: (phase: TrailerPlayerPhase) => void;
  /** Shows (or hides within `fadeMs`) the video. */
  onVisible: (visible: boolean, fadeMs: number) => void;
  /** The file itself cannot be decoded. */
  onBroken: (url: string) => void;
  /** Whether the element can be heard right now: from the start of a fade in until the end of a fade out. */
  onAudible?: (audible: boolean) => void;
  timings?: Partial<TrailerPlayerTimings>;
}

const FADE_STEP_MS = 40;
const players = new Set<TrailerPlayer>();

/** A trailer can be heard right now. */
export function hasAudibleTrailer(): boolean {
  return [...players].some((player) => player.isAudible);
}

/** Fades out what is playing. Resolves once the picture is gone, right away if there is none. */
export async function fadeOutTrailers(ms: number): Promise<void> {
  const playing = [...players].filter((player) => player.isPlaying);
  if (playing.length === 0) return;
  for (const player of playing) player.leave(ms);
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export class TrailerPlayer {
  private readonly timings: TrailerPlayerTimings;
  private phase: TrailerPlayerPhase = "idle";
  private url: string | null = null;
  private sound = false;
  private audible = false;
  /** Raised with every new trailer: whatever belongs to an older one is ignored. */
  private run = 0;
  private startTimer: number | undefined;
  private releaseTimer: number | undefined;
  private fadeTimer: number | undefined;

  constructor(
    private readonly video: HTMLVideoElement,
    private readonly options: TrailerPlayerOptions,
  ) {
    this.timings = { ...TRAILER_TIMINGS, ...options.timings };
    video.addEventListener("ended", this.onEnded);
    video.addEventListener("error", this.onError);
    video.addEventListener("emptied", this.onEmptied);
    players.add(this);
  }

  get isPlaying(): boolean {
    return this.phase === "playing";
  }

  get isAudible(): boolean {
    return this.audible;
  }

  play(url: string, sound: boolean): void {
    this.release();
    const run = ++this.run;
    const { video } = this;
    this.url = url;
    this.sound = sound;
    video.muted = true;
    video.volume = 0;
    video.src = url;
    this.setPhase("loading");
    this.startTimer = window.setTimeout(() => this.leave(0), this.timings.startTimeoutMs);
    const shown = (): void => {
      if (run !== this.run || this.phase !== "loading") return;
      window.clearTimeout(this.startTimer);
      this.setPhase("playing");
      this.options.onVisible(true, 0);
      this.applySound();
    };
    // Only a decoded picture counts, otherwise the backdrop turns black for a moment.
    if ("requestVideoFrameCallback" in video) video.requestVideoFrameCallback(shown);
    else (video as HTMLVideoElement).addEventListener("timeupdate", shown, { once: true });
    video.play()?.catch(() => {
      if (run === this.run && this.phase === "loading") this.leave(0);
    });
  }

  /** Fades out and frees the decoder. */
  leave(fadeMs = this.timings.leaveMs): void {
    if (this.phase === "idle") return;
    window.clearTimeout(this.startTimer);
    this.run++;
    this.url = null;
    this.setPhase("idle");
    this.options.onVisible(false, fadeMs);
    this.fade(0, fadeMs);
    this.releaseTimer = window.setTimeout(() => this.release(), fadeMs);
  }

  setSound(on: boolean): void {
    if (this.sound === on) return;
    this.sound = on;
    if (this.phase === "playing") this.applySound();
  }

  dispose(): void {
    const { video } = this;
    players.delete(this);
    video.removeEventListener("ended", this.onEnded);
    video.removeEventListener("error", this.onError);
    video.removeEventListener("emptied", this.onEmptied);
    window.clearTimeout(this.startTimer);
    this.run++;
    this.release();
  }

  /** `src = ""` would raise an error event; this is the way the specification intends. */
  private release(): void {
    window.clearTimeout(this.releaseTimer);
    window.clearInterval(this.fadeTimer);
    this.url = null;
    releaseMedia(this.video);
    this.setAudible(false);
  }

  private setAudible(audible: boolean): void {
    if (this.audible === audible) return;
    this.audible = audible;
    this.options.onAudible?.(audible);
  }

  private setPhase(phase: TrailerPlayerPhase): void {
    if (this.phase === phase) return;
    this.phase = phase;
    this.options.onPhase(phase);
  }

  private applySound(): void {
    const { video, timings } = this;
    if (this.sound) {
      video.muted = false;
      // A browser that forbids sound without a user gesture pauses the video on unmuting: play on without sound.
      if (video.paused) {
        video.muted = true;
        video.play()?.catch(() => this.leave(0));
        return;
      }
      this.setAudible(true);
      this.fade(1, timings.soundInMs);
    } else {
      this.fade(0, timings.soundOutMs, () => {
        video.muted = true;
        this.setAudible(false);
      });
    }
  }

  private fade(to: number, ms: number, done?: () => void): void {
    window.clearInterval(this.fadeTimer);
    const { video } = this;
    const from = video.volume;
    const steps = video.muted ? 1 : Math.max(Math.round(ms / FADE_STEP_MS), 1);
    let step = 0;
    this.fadeTimer = window.setInterval(() => {
      step += 1;
      video.volume = Math.min(Math.max(from + ((to - from) * step) / steps, 0), 1);
      if (step < steps) return;
      window.clearInterval(this.fadeTimer);
      done?.();
    }, FADE_STEP_MS);
  }

  private readonly onEnded = (): void => this.leave(this.timings.endMs);

  private readonly onError = (): void => {
    const { url } = this;
    if (url === null) return;
    // 3 = the data is there but cannot be decoded. A daemon that is restarting looks different.
    if (this.video.error?.code === 3) this.options.onBroken(url);
    this.leave(0);
  };

  /** Somebody else took the video away (an app is about to start). */
  private readonly onEmptied = (): void => {
    if (this.url === null || this.video.hasAttribute("src")) return;
    this.leave(0);
  };
}

/** Stops a media element and frees its decoder. */
export function releaseMedia(media: HTMLMediaElement): void {
  if (!media.paused) media.pause();
  if (!media.hasAttribute("src")) return;
  media.removeAttribute("src");
  media.load();
}

const PROBES: Readonly<Record<TrailerCodec, string>> = {
  av1: 'video/mp4; codecs="av01.0.13M.08"',
  vp9: 'video/mp4; codecs="vp09.00.51.08"',
  h264: 'video/mp4; codecs="avc1.640028"',
};

/** Codecs this browser decodes smoothly and in hardware at 2160p; H.264 always counts as supported. */
export async function probeCodecs(capabilities = navigator.mediaCapabilities): Promise<TrailerCodec[]> {
  const found = await Promise.all(
    (["av1", "vp9"] as const).map(async (codec) => {
      const video = { contentType: PROBES[codec], width: 3840, height: 2160, bitrate: 25_000_000, framerate: 60 };
      const info = await capabilities?.decodingInfo({ type: "file", video }).catch(() => null);
      return info?.supported && info.smooth && info.powerEfficient ? codec : null;
    }),
  );
  return [...found.filter((codec) => codec !== null), "h264"];
}
