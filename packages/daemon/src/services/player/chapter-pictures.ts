import type { CarouselPicture } from "./player-hud.js";
import type { SeekPreviewSource } from "./seek-preview.js";

/**
 * Pictures on the cards of the chapter carousel: tiles of the decoded trickplay sheets, which mpv scales into the
 * cards (`overlay-add` with `dw` / `dh`). mpv draws them on top of the HUD, so they are removed as soon as a card is
 * gone.
 */

/** Overlay id of the first card; the seek preview has 0 and 10 … 14. */
export const CHAPTER_OVERLAY_ID = 20;

export interface ChapterPicturesOptions {
  source: SeekPreviewSource;
  command: (command: readonly unknown[]) => Promise<unknown>;
  log?: { warn(message: string): void };
}

const keyOf = (p: CarouselPicture): string => `${p.positionSec}@${p.x},${p.y},${p.width}x${p.height}`;

export class ChapterPictures {
  /** What each overlay should show, and what was sent to mpv. */
  private wanted = new Map<number, string>();
  private readonly shown = new Map<number, string>();
  private readonly failed = new Set<string>();

  constructor(private readonly options: ChapterPicturesOptions) {}

  /** Shows exactly these pictures; an empty list removes all. */
  async update(pictures: readonly CarouselPicture[]): Promise<void> {
    this.wanted = new Map(pictures.map((p) => [CHAPTER_OVERLAY_ID + p.slot, keyOf(p)]));
    if (pictures.length === 0) this.failed.clear();
    // Right away: rather no picture than one of another chapter.
    const outdated = [...this.shown].filter(([id, key]) => this.wanted.get(id) !== key).map(([id]) => id);
    for (const id of outdated) this.shown.delete(id);
    await Promise.all([
      ...outdated.map((id) => this.options.command(["overlay-remove", id]).catch(() => undefined)),
      ...pictures.map((picture) => this.show(picture)),
    ]);
  }

  clear(): Promise<void> {
    return this.update([]);
  }

  private async show(picture: CarouselPicture): Promise<void> {
    const id = CHAPTER_OVERLAY_ID + picture.slot;
    const key = keyOf(picture);
    if (this.shown.get(id) === key || this.failed.has(key)) return;
    const { x, y, width: dw, height: dh } = picture;
    try {
      const frame = await this.options.source.frame(picture.positionSec, { width: dw, height: dh });
      // Scrolled on or closed meanwhile, or an update in between was faster.
      if (!frame || this.wanted.get(id) !== key || this.shown.get(id) === key) return;
      const { file, width, height, offset = 0, stride = width * 4 } = frame;
      // Noted before it is sent, so that an update from now on removes it again.
      this.shown.set(id, key);
      // overlay-add <id> <x> <y> <file> <offset> <fmt> <w> <h> <stride> <dw> <dh>
      await this.options.command(["overlay-add", id, x, y, file, offset, "bgra", width, height, stride, dw, dh]);
    } catch (e) {
      if (this.shown.get(id) === key) this.shown.delete(id);
      if (this.wanted.get(id) !== key) return;
      // The card stays without a picture; not tried again with every key, but the next time the carousel is opened.
      this.failed.add(key);
      this.options.log?.warn(`[player] no chapter picture: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
