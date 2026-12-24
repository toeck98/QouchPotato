import type { PhotoPlaylistResponse, PhotoSlide } from "@qouchpotato/ui-core";

/** One picture on the screen: a photo, or two in portrait format side by side. */
export interface SlideFrame {
  key: number;
  slides: readonly PhotoSlide[];
}

export interface SlideshowOptions {
  fetch: (cursor: string | undefined) => Promise<PhotoPlaylistResponse>;
  /** Resolves once the image can be drawn without a hitch. */
  load: (url: string) => Promise<unknown>;
  onFrame: (frame: SlideFrame) => void;
  durationMs: number;
  /** Two photos in portrait format share the screen. */
  pair: boolean;
}

export const SLIDESHOW_RETRY_MS = 30_000;
/** That many broken photos in a row look like a server that is away. */
const MAX_FAILURES = 5;

/** The screen is 16:9. Up to a quarter of the photo may be cut off (4:3 photos), more would ruin it. */
export function fillsScreen({ width, height }: PhotoSlide): boolean {
  if (!width || !height) return false;
  const ratio = width / height / (16 / 9);
  return Math.min(ratio, 1 / ratio) > 0.749;
}

export const isPortrait = ({ width, height }: PhotoSlide): boolean =>
  width !== null && height !== null && height > width;

/** Loads photo after photo and shows each one for a while. The next one is always ready before it is needed. */
export class Slideshow {
  private queue: PhotoSlide[] = [];
  private cursor: string | undefined;
  private stopped = false;
  private wake: (() => void) | null = null;
  private timer = 0;
  private frames = 0;

  constructor(private readonly options: SlideshowOptions) {}

  start(): void {
    void this.run();
  }

  stop(): void {
    this.stopped = true;
    window.clearTimeout(this.timer);
    this.wake?.();
  }

  private async run(): Promise<void> {
    let until = 0;
    while (!this.stopped) {
      const slides = await this.next();
      if (this.stopped) return;
      if (!slides) {
        await this.sleep(SLIDESHOW_RETRY_MS);
        continue;
      }
      await this.sleep(until - performance.now());
      if (this.stopped) return;
      until = performance.now() + this.options.durationMs;
      this.options.onFrame({ key: ++this.frames, slides });
    }
  }

  private async next(): Promise<PhotoSlide[] | null> {
    for (let failures = 0; failures < MAX_FAILURES && !this.stopped; failures++) {
      const first = await this.take();
      if (!first) return null;
      if (!(await this.loads(first))) continue;
      if (!this.options.pair || !isPortrait(first)) return [first];
      await this.fill();
      const [second] = this.queue;
      if (!second || second.id === first.id || !isPortrait(second) || !(await this.loads(second))) return [first];
      this.queue.shift();
      return [first, second];
    }
    return null;
  }

  private loads(slide: PhotoSlide): Promise<boolean> {
    return this.options.load(slide.url).then(
      () => true,
      () => false,
    );
  }

  private async take(): Promise<PhotoSlide | undefined> {
    await this.fill();
    return this.queue.shift();
  }

  private async fill(): Promise<void> {
    if (this.queue.length > 0) return;
    try {
      const { slides, cursor } = await this.options.fetch(this.cursor);
      this.queue = [...slides];
      this.cursor = cursor ?? undefined;
    } catch {
      /* tried again later */
    }
  }

  private sleep(ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      this.wake = resolve;
      this.timer = window.setTimeout(resolve, ms);
    });
  }
}
