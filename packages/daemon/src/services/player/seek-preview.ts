import { type FanSlot, trickplayFanLayout } from "./player-hud.js";
import { SeekAccelerator } from "./seek-accelerator.js";

/**
 * Seek preview in mpv: left / right move a target time while the film goes on, OK jumps there, back gives up. The
 * picture of the target is an `overlay-add` bitmap, the time line an `osd-overlay`. The keys are bound in input
 * sections, so that disabling them brings back exactly what mpv does without a preview.
 */

export interface PreviewSize {
  width: number;
  height: number;
}

/** A raw BGRA file of `width` × `height` (or a slice of a BGRA spritesheet via `offset`/`stride`). */
export interface PreviewFrame extends PreviewSize {
  file: string;
  /** Byte offset inside `file` where the top-left pixel starts (default 0). */
  offset?: number;
  /** Bytes per row in `file` (default `width * 4`). */
  stride?: number;
  /** Optional display size in window pixels when mpv scales an overlay slice (`dw`/`dh`). */
  displayWidth?: number;
  displayHeight?: number;
}

export interface SeekPreviewSource {
  /** Width / height of the pictures. */
  readonly aspect: number;
  /** Width of the pictures the server has. */
  readonly pictureWidth: number;
  frame(positionSec: number, size: PreviewSize): Promise<PreviewFrame | null>;
}

export const SEEK_MESSAGE = "qp-seek";
export const SEEK_SECTION = "qp-seek";
export const SEEK_OPEN_SECTION = "qp-seek-open";
export const SEEK_STEP_S = 10;
export const SEEK_LONG_STEP_S = 60;
export const SEEK_TIMEOUT_MS = 15_000;
const OVERLAY_ID = 0;
/** Extra overlay ids for the 5-card trickplay fan, one per card (lower ids sit behind higher ones). */
const FAN_OVERLAYS: Readonly<Record<FanSlot["offset"], number>> = { [-2]: 10, 2: 11, [-1]: 12, 1: 13, 0: 14 };
const FAN_OVERLAY_IDS: readonly number[] = Object.values(FAN_OVERLAYS);
const OSD_ID = 1;
const MAX_FRAME_FAILURES = 3;
/** Jumping to the very end would end the film. */
const END_MARGIN_S = 5;

const section = (keys: readonly (readonly [string, string])[]): string =>
  keys.map(([key, action]) => `${key} repeatable script-message ${SEEK_MESSAGE} ${action}\n`).join("");

/** While a preview source is there: these open the preview. Held down they take bigger steps. */
const ARROW_BINDINGS = section([
  ["LEFT", "back"],
  ["RIGHT", "forward"],
]);
/** While the preview is open. */
const OPEN_BINDINGS = [
  section([
    ["UP", "forward-long"],
    ["DOWN", "back-long"],
  ]),
  ...["ENTER", "ESC", "BS", "GO_BACK"].map(
    (key) => `${key} script-message ${SEEK_MESSAGE} ${key === "ENTER" ? "confirm" : "cancel"}\n`,
  ),
].join("");

/** `back` and `forward` are up to the {@link SeekAccelerator}. */
const LONG_STEPS: Readonly<Record<string, number>> = {
  "back-long": -SEEK_LONG_STEP_S,
  "forward-long": SEEK_LONG_STEP_S,
};

export function formatTime(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec));
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
}

export function clampTarget(targetSec: number, durationSec: number): number {
  const end = durationSec > 0 ? Math.max(0, durationSec - END_MARGIN_S) : Number.POSITIVE_INFINITY;
  return Math.min(Math.max(0, targetSec), end);
}

export interface PreviewLayout {
  /** The picture: size and top left corner in window pixels. */
  picture: PreviewSize & { x: number; y: number };
  bar: { x: number; y: number; width: number; height: number };
  fontSize: number;
}

/** The picture sits above the point of the time line it shows, inside the margins of the bar. */
export function previewLayout(
  screen: PreviewSize,
  source: Pick<SeekPreviewSource, "aspect" | "pictureWidth">,
  fraction: number,
): PreviewLayout {
  const even = (n: number): number => Math.max(2, Math.round(n / 2) * 2);
  const margin = Math.round(screen.width * 0.06);
  const fontSize = Math.round(screen.height * 0.035);
  const bar = {
    x: margin,
    y: Math.round(screen.height * 0.88),
    width: screen.width - 2 * margin,
    height: Math.max(4, Math.round(screen.height * 0.008)),
  };
  // Never more than three times the size of the source, and no taller than a third of the screen.
  const widest = Math.min(screen.width * 0.25, source.pictureWidth * 3, (screen.height / 3) * source.aspect);
  const width = even(widest);
  const height = even(width / source.aspect);
  const centered = bar.x + bar.width * Math.min(1, Math.max(0, fraction)) - width / 2;
  const x = Math.round(Math.min(Math.max(centered, bar.x), bar.x + bar.width - width));
  return { picture: { width, height, x, y: bar.y - height - fontSize * 2 }, bar, fontSize };
}

/** The time line as ASS events (coordinates are window pixels). */
export function renderTimeline(
  layout: PreviewLayout,
  state: { targetSec: number; positionSec: number; durationSec: number },
): string {
  const { bar, picture, fontSize } = layout;
  const { targetSec, positionSec, durationSec } = state;
  const at = (sec: number): number =>
    durationSec > 0 ? Math.round(bar.width * Math.min(1, Math.max(0, sec / durationSec))) : 0;
  const rectangle = (x: number, y: number, width: number, height: number, style: string): string =>
    `{\\an7\\pos(${x},${y})\\bord0\\shad0${style}\\p1}m 0 0 l ${width} 0 ${width} ${height} 0 ${height}{\\p0}`;
  const label = (x: number, y: number, size: number, text: string): string =>
    `{\\an2\\pos(${x},${y})\\fs${size}\\bord2\\shad0}${text}`;

  const offset = Math.round(targetSec - positionSec);
  const sign = offset < 0 ? "−" : "+";
  const total = durationSec > 0 ? ` / ${formatTime(durationSec)}` : "";
  const marker = bar.x + at(targetSec);
  return [
    rectangle(bar.x, bar.y, bar.width, bar.height, "\\1c&HFFFFFF&\\1a&HA0&"),
    ...(at(positionSec) > 0 ? [rectangle(bar.x, bar.y, at(positionSec), bar.height, "\\1c&HFFFFFF&")] : []),
    rectangle(marker - bar.height / 2, bar.y - bar.height, bar.height, bar.height * 3, "\\1c&H00B4FF&"),
    label(
      Math.round(picture.x + picture.width / 2),
      bar.y - Math.round(fontSize * 0.5),
      fontSize,
      `${formatTime(targetSec)}${total}  (${sign}${formatTime(Math.abs(offset))})`,
    ),
    label(
      bar.x + Math.round(bar.width / 2),
      bar.y + Math.round(fontSize * 1.8),
      Math.round(fontSize * 0.7),
      "OK: springen   Zurück: abbrechen",
    ),
  ].join("\n");
}

export interface SeekPreviewOptions {
  source: SeekPreviewSource;
  /** An mpv command; an array, or an object with named arguments. */
  command: (command: readonly unknown[] | Record<string, unknown>) => Promise<unknown>;
  status: () => { positionSec: number; durationSec: number };
  setTimeout: (callback: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  now?: () => number;
  log?: { warn(message: string): void };
}

export class SeekPreview {
  private readonly accelerator: SeekAccelerator;
  private target: number | null = null;
  private timer: unknown = null;
  private screen: PreviewSize = { width: 1920, height: 1080 };
  private drawing = false;
  private dirty = false;
  /** Counts openings and closings: a picture cut for an earlier one is not shown. */
  private generation = 0;
  private shown: string | null = null;
  private failures = 0;
  private broken = false;

  constructor(private readonly options: SeekPreviewOptions) {
    this.accelerator = new SeekAccelerator(options.now);
  }

  get isOpen(): boolean {
    return this.target !== null;
  }

  get targetSec(): number | null {
    return this.target;
  }

  /** Takes over left and right. Also needed again after a new IPC connection (mpv drops the sections). */
  async arm(): Promise<void> {
    if (this.broken) return;
    // A preview that was open when the connection dropped may still be on the screen.
    await this.close();
    const { command } = this.options;
    await command(["define-section", SEEK_SECTION, ARROW_BINDINGS, "force"]);
    await command(["define-section", SEEK_OPEN_SECTION, OPEN_BINDINGS, "force"]);
    await command(["enable-section", SEEK_SECTION]);
  }

  /** A key of the remote. */
  async handle(action: unknown): Promise<void> {
    if (this.broken || typeof action !== "string") return;
    try {
      if (action === "back" || action === "forward") {
        const step = this.accelerator.next(action);
        if (step !== 0) await this.move(step);
      } else if (Object.hasOwn(LONG_STEPS, action)) await this.move(LONG_STEPS[action]!);
      else if (action === "confirm") await this.confirm();
      else if (action === "cancel") await this.close();
    } catch (e) {
      this.warn(e);
      await this.disarm();
    }
  }

  /** Removes picture and time line without seeking. */
  async close(): Promise<void> {
    if (this.target === null) return;
    this.reset();
    const { command } = this.options;
    // Every one on its own: a refused command must not leave the keys bound.
    await Promise.all(
      [
        command(["disable-section", SEEK_OPEN_SECTION]),
        command(["overlay-remove", OVERLAY_ID]),
        ...FAN_OVERLAY_IDS.map((id) => command(["overlay-remove", id])),
        command({ name: "osd-overlay", id: OSD_ID, format: "none", data: "" }),
        command(["show-text", "", 1]),
      ].map((sent) => sent.catch((e: unknown) => this.warn(e))),
    );
  }

  /** The playback ends: only the timer is left to clean up. */
  dispose(): void {
    this.broken = true;
    this.reset();
  }

  private reset(): void {
    this.options.clearTimeout(this.timer);
    this.timer = null;
    this.target = null;
    this.shown = null;
    this.accelerator.reset();
    this.generation++;
  }

  private async move(step: number): Promise<void> {
    const { command, status } = this.options;
    const { positionSec, durationSec } = status();
    const opening = this.target === null;
    this.target = clampTarget((this.target ?? positionSec) + step, durationSec);
    this.options.clearTimeout(this.timer);
    this.timer = this.options.setTimeout(() => void this.close(), SEEK_TIMEOUT_MS);
    if (opening) {
      // Both at once: an OK that follows right away must not open the track menu.
      const [, size] = await Promise.all([
        command(["enable-section", SEEK_OPEN_SECTION]),
        command(["get_property", "osd-dimensions"]).catch(() => null),
      ]);
      const { w, h } = (size ?? {}) as { w?: unknown; h?: unknown };
      if (typeof w === "number" && typeof h === "number" && w >= 320 && h >= 180) {
        this.screen = { width: w, height: h };
      }
    }
    await this.drawTimeline();
    void this.drawPicture();
  }

  private async confirm(): Promise<void> {
    const target = this.target;
    if (target === null) return;
    await this.close();
    await this.options.command(["seek", target, "absolute"]);
  }

  private layout(targetSec: number): PreviewLayout {
    const { durationSec } = this.options.status();
    return previewLayout(this.screen, this.options.source, durationSec > 0 ? targetSec / durationSec : 0.5);
  }

  private async drawTimeline(): Promise<void> {
    const targetSec = this.target;
    if (targetSec === null) return;
    const { command, status } = this.options;
    const data = renderTimeline(this.layout(targetSec), { targetSec, ...status() });
    const { width: res_x, height: res_y } = this.screen;
    try {
      await command({ name: "osd-overlay", id: OSD_ID, format: "ass-events", data, res_x, res_y });
    } catch {
      // An mpv without it still shows the times.
      if (this.target !== null) await command(["show-text", formatTime(this.target), SEEK_TIMEOUT_MS]);
    }
  }

  /** One picture at a time; keys pressed meanwhile are caught up with the latest target. */
  private async drawPicture(): Promise<void> {
    this.dirty = true;
    if (this.drawing) return;
    this.drawing = true;
    try {
      while (this.dirty && this.target !== null && !this.broken) {
        this.dirty = false;
        await this.drawOnce(this.target);
      }
    } finally {
      this.drawing = false;
    }
  }

  private async drawOnce(targetSec: number): Promise<void> {
    const { source, command } = this.options;
    const generation = this.generation;
    const { picture } = this.layout(targetSec);
    try {
      const frame = await source.frame(targetSec, { width: picture.width, height: picture.height });
      if (generation !== this.generation || !frame) return;
      const key = `${frame.file}@${frame.offset ?? 0}:${picture.x},${picture.y}`;
      if (key === this.shown) return;

      // BGRA spritesheet available: render a 5-card fan using mpv's overlay-add scaling (dw/dh).
      if (frame.offset !== undefined && frame.stride !== undefined) {
        if (await this.drawFan(targetSec, frame, generation)) {
          if (generation === this.generation) this.shown = key;
          this.failures = 0;
          return;
        }
        // Closed meanwhile: a picture added now would stay on the screen.
        if (generation !== this.generation) return;
      }

      // One picture in its own size (an mpv without dw/dh cannot scale it): in the middle, right above the times.
      const { file, width, height } = frame;
      const offset = frame.offset ?? 0;
      const stride = frame.stride ?? width * 4;
      const x = Math.max(0, picture.x + Math.round((picture.width - width) / 2));
      const y = Math.max(0, picture.y + picture.height - height);
      await command(["overlay-add", OVERLAY_ID, x, y, file, offset, "bgra", width, height, stride]);
      if (generation === this.generation) this.shown = key;
      this.failures = 0;
    } catch (e) {
      if (generation !== this.generation) return;
      this.warn(e);
      this.shown = null;
      // Rather no picture than one of another moment.
      await this.removeOverlays([OVERLAY_ID, ...FAN_OVERLAY_IDS]);
      if (++this.failures >= MAX_FRAME_FAILURES) await this.disarm();
    }
  }

  /**
   * The picture of the target between its neighbours. `false` if mpv refused the one in the middle: then nothing of
   * the fan is left on the screen.
   */
  private async drawFan(targetSec: number, center: PreviewFrame, generation: number): Promise<boolean> {
    const { source, command, status } = this.options;
    const slots = trickplayFanLayout(this.screen, source.aspect, targetSec, status().durationSec, SEEK_STEP_S);
    const cards = await Promise.all(
      slots.map(async (slot) => ({
        slot,
        // A neighbour may be on a sheet that cannot be loaded: the others are shown without it.
        frame:
          slot.offset === 0
            ? center
            : await source.frame(slot.positionSec, { width: slot.width, height: slot.height }).catch(() => null),
      })),
    );
    if (generation !== this.generation) return false;
    const drawn = new Set<number>();
    await Promise.all(
      cards.map(async ({ slot, frame }) => {
        if (!frame) return;
        const { file, width, height, offset = 0, stride = width * 4 } = frame;
        const id = FAN_OVERLAYS[slot.offset];
        // overlay-add <id> <x> <y> <file> <offset> <fmt> <w> <h> <stride> <dw> <dh>
        const args = [id, slot.x, slot.y, file, offset, "bgra", width, height, stride, slot.width, slot.height];
        await command(["overlay-add", ...args]).then(
          () => drawn.add(id),
          () => undefined,
        );
      }),
    );
    // `close` has removed everything (or a new preview is open): these ids are not ours any more.
    if (generation !== this.generation) return false;
    const ok = drawn.has(FAN_OVERLAYS[0]);
    // Cards without a picture (start and end of the film, errors) would keep the one of an earlier target.
    const unused = FAN_OVERLAY_IDS.filter((id) => !ok || !drawn.has(id));
    await this.removeOverlays(ok ? [OVERLAY_ID, ...unused] : unused);
    return ok;
  }

  private async removeOverlays(ids: readonly number[]): Promise<void> {
    await Promise.all(ids.map((id) => this.options.command(["overlay-remove", id]).catch(() => undefined)));
  }

  /** It does not work: give left and right back to mpv for the rest of the playback. */
  private async disarm(): Promise<void> {
    if (this.broken) return;
    this.broken = true;
    await this.close();
    await this.options.command(["disable-section", SEEK_SECTION]).catch((e: unknown) => this.warn(e));
  }

  private warn(e: unknown): void {
    this.options.log?.warn(`[player] seek preview: ${e instanceof Error ? e.message : String(e)}`);
  }
}
