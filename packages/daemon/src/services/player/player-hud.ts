import type { PlayerTrack } from "@qouchpotato/protocol";

/**
 * 10-foot YouTube TV × Jellyfin HUD rendered inside mpv via ASS (`osd-overlay`).
 * Pure state machine and renderer: zero mpv/IPC dependency so every interaction is unit-testable.
 *
 * Visual craft (Option C Polish):
 * - True rounded rectangles, circles, and pill buttons via ASS cubic Bézier paths (`b`).
 * - Smooth 24-band ease-out gradient scrims (eliminates horizontal banding).
 * - Crisp vector icons instead of Unicode text glyphs (play, pause, prev/next, CC, audio, chapters, settings, skip).
 * - Subtle borders, drop shadows, active accent dots, badge pills, and rounded timeline thumb.
 * - Uses OLED-safe luminance (`#D8D8D8` primary text) and proportional scaling to `osd-dimensions`.
 * - Left/Right while HUD is hidden opens SeekPreview (decision 1).
 * - Back is hierarchical: panel -> carousel -> cancel next countdown / hide HUD -> quit player.
 */

export type HudAccent = "jellyfin" | "youtube";
export type HudAspect = "original" | "zoom" | "stretch";
export type HudPanelKind = "audio" | "subtitles" | "settings";
export type HudFocusZone = "controls" | "timeline" | "carousel" | "context" | "panel";

export interface HudChapter {
  title: string;
  startSec: number;
  isNext?: boolean;
}

export interface HudSegment {
  startSec: number;
  endSec: number;
}

export interface HudQualityOption {
  id: string;
  label: string;
  meta: string;
  maxStreamingBitrate: number | null;
  maxHeight: number | null;
}

export const HUD_QUALITY_OPTIONS: readonly HudQualityOption[] = [
  { id: "direct", label: "Direct Play (Original)", meta: "Originaldatei", maxStreamingBitrate: null, maxHeight: null },
  { id: "4k_40", label: "4K · 40 Mbit/s", meta: "Transcode · H.264", maxStreamingBitrate: 40_000_000, maxHeight: 2160 },
  {
    id: "1080_20",
    label: "1080p · 20 Mbit/s",
    meta: "Transcode · H.264",
    maxStreamingBitrate: 20_000_000,
    maxHeight: 1080,
  },
  { id: "720_8", label: "720p · 8 Mbit/s", meta: "Transcode · H.264", maxStreamingBitrate: 8_000_000, maxHeight: 720 },
];

export const HUD_SPEED_OPTIONS = [0.75, 1.0, 1.25, 1.5, 2.0] as const;
export const HUD_ASPECT_OPTIONS: readonly { id: HudAspect; label: string }[] = [
  { id: "original", label: "Original" },
  { id: "zoom", label: "Zoom" },
  { id: "stretch", label: "Strecken" },
];

export const HUD_SUBTITLE_OFFSET_STEP_MS = 50;
export const HUD_SUBTITLE_OFFSET_MAX_MS = 10_000;
export const HUD_AUTO_HIDE_MS = 4_000;
export const HUD_FEEDBACK_MS = 720;
/** Whole sentences stay long enough to be read. */
export const HUD_NOTICE_MS = 6_000;

export const HUD_CONTROLS = [
  { id: "play_pause", label: "Play/Pause" },
  { id: "prev", label: "Vorherige" },
  { id: "rewind", label: "-10s" },
  { id: "forward", label: "+30s" },
  { id: "next", label: "Nächste" },
  { id: "subtitles", label: "Untertitel" },
  { id: "audio", label: "Audio" },
  { id: "chapters", label: "Kapitel" },
  { id: "settings", label: "Einstellungen" },
] as const;

export type HudControlId = (typeof HUD_CONTROLS)[number]["id"];

export interface HudSnapshot {
  title: string;
  seriesTitle: string | null;
  episodeBadge: string | null;
  positionSec: number;
  durationSec: number;
  bufferSec: number;
  paused: boolean;
  speed: number;
  subtitleDelayMs: number;
  aspect: HudAspect;
  accent: HudAccent;
  statsVisible: boolean;
  qualityId: string;
  tracks: readonly PlayerTrack[];
  chapters: readonly HudChapter[];
  intro: HudSegment | null;
  outro: HudSegment | null;
  hasNextEpisode: boolean;
  nextEpisodeTitle: string | null;
  /** Real wall-clock timestamp (ms). */
  nowMs: number;
}

export type HudKey = "up" | "down" | "left" | "right" | "ok" | "back" | "play_pause";

export type HudAction =
  | { type: "none" }
  | { type: "quit" }
  | { type: "open_preview"; direction: "back" | "forward" }
  | { type: "play_pause" }
  | { type: "seek_absolute"; positionSec: number }
  | { type: "seek_relative"; deltaSec: number }
  | { type: "skip_intro" }
  | { type: "next_episode" }
  | { type: "prev_episode" }
  | { type: "select_track"; kind: "audio" | "sub"; id: number | "no" }
  | { type: "set_subtitle_delay"; delayMs: number }
  | { type: "set_quality"; qualityId: string }
  | { type: "set_speed"; speed: number }
  | { type: "set_aspect"; aspect: HudAspect }
  | { type: "set_accent"; accent: HudAccent }
  | { type: "toggle_stats" }
  | { type: "cancel_next_countdown" };

export interface HudScreen {
  width: number;
  height: number;
}

export interface FanSlot {
  offset: -2 | -1 | 0 | 1 | 2;
  x: number;
  y: number;
  width: number;
  height: number;
  positionSec: number;
  /** Approximate brightness for `gpu-next` or UI dimming (0..1). */
  brightness: number;
}

/** ASS BBGGRR color codes. */
const ACCENT_ASS: Readonly<Record<HudAccent, string>> = {
  jellyfin: "&HDCA400&", // #00A4DC
  youtube: "&H3300FF&", // #FF0033
};

const TEXT_PRIMARY = "&HD8D8D8&"; // OLED-safe white
const TEXT_SECONDARY = "&HA4A4A4&";
const FOCUS_BG = "&HE4E4E4&";
const FOCUS_TEXT = "&H0F0F0F&";
const GLASS_BG = "&H181414&";
const PANEL_BG = "&H12100E&";
const CARD_BG = "&H201C1A&";
const BORDER_SUBTLE = "&HFFFFFF&";
const FONT_SANS = "Segoe UI";
const BEZIER_K = 0.5522847;
const SCRIM_BANDS = 24;

/** Escape ASS override tags and `$` expansion. */
const assText = (value: string): string =>
  value.replaceAll("\\", "/").replaceAll("{", "(").replaceAll("}", ")").replaceAll("$", "").replace(/\s+/g, " ").trim();

const r1 = (n: number): number => Math.round(n * 10) / 10;
const hex2 = (n: number): string =>
  Math.max(0, Math.min(255, Math.round(n)))
    .toString(16)
    .toUpperCase()
    .padStart(2, "0");

/** ASS drawing path for a rounded rectangle at origin (0,0) with size w×h and corner radius r. */
export function roundedRectPath(w: number, h: number, radius: number): string {
  const rr = Math.max(0, Math.min(radius, w / 2, h / 2));
  if (rr <= 0.5) return `m 0 0 l ${r1(w)} 0 ${r1(w)} ${r1(h)} 0 ${r1(h)}`;
  const k = rr * BEZIER_K;
  return [
    `m ${r1(rr)} 0`,
    `l ${r1(w - rr)} 0`,
    `b ${r1(w - rr + k)} 0 ${r1(w)} ${r1(rr - k)} ${r1(w)} ${r1(rr)}`,
    `l ${r1(w)} ${r1(h - rr)}`,
    `b ${r1(w)} ${r1(h - rr + k)} ${r1(w - rr + k)} ${r1(h)} ${r1(w - rr)} ${r1(h)}`,
    `l ${r1(rr)} ${r1(h)}`,
    `b ${r1(rr - k)} ${r1(h)} 0 ${r1(h - rr + k)} 0 ${r1(h - rr)}`,
    `l 0 ${r1(rr)}`,
    `b 0 ${r1(rr - k)} ${r1(rr - k)} 0 ${r1(rr)} 0`,
  ].join(" ");
}

function drawRounded(
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
  fillColor: string,
  fillAlpha: string,
  borderWidth = 0,
  borderColor = BORDER_SUBTLE,
  borderAlpha = "&HD8&",
): string {
  const bord = borderWidth > 0 ? `\\bord${r1(borderWidth)}\\3c${borderColor}\\3a${borderAlpha}` : "\\bord0";
  return `{\\an7\\pos(${Math.round(x)},${Math.round(y)})${bord}\\shad0\\1c${fillColor}\\1a${fillAlpha}\\p1}${roundedRectPath(w, h, radius)}{\\p0}`;
}

function drawCircle(cx: number, cy: number, diameter: number, fillColor: string, fillAlpha: string): string {
  return drawRounded(cx - diameter / 2, cy - diameter / 2, diameter, diameter, diameter / 2, fillColor, fillAlpha);
}

/** Crisp ASS vector icon centered at (cx, cy) with nominal bounding size `s`. */
function drawIcon(
  kind:
    | "play"
    | "pause"
    | "prev"
    | "next"
    | "rewind"
    | "forward"
    | "subtitles"
    | "audio"
    | "chapters"
    | "settings"
    | "skip",
  cx: number,
  cy: number,
  s: number,
  color: string,
): string {
  const px = (nx: number): number => r1(nx * s);
  const py = (ny: number): number => r1(ny * s);
  const wrap = (path: string): string =>
    `{\\an7\\pos(${Math.round(cx - s / 2)},${Math.round(cy - s / 2)})\\bord0\\shad0\\1c${color}\\1a&H00&\\p1}${path}{\\p0}`;
  const box = (x: number, y: number, w: number, h: number): string =>
    `m ${px(x)} ${py(y)} l ${px(x + w)} ${py(y)} ${px(x + w)} ${py(y + h)} ${px(x)} ${py(y + h)}`;

  switch (kind) {
    case "play":
      return wrap(`m ${px(0.24)} ${py(0.14)} l ${px(0.86)} ${py(0.5)} ${px(0.24)} ${py(0.86)}`);
    case "pause":
      return wrap(`${box(0.2, 0.16, 0.22, 0.68)} ${box(0.58, 0.16, 0.22, 0.68)}`);
    case "prev":
      return wrap(
        `${box(0.18, 0.18, 0.12, 0.64)} m ${px(0.82)} ${py(0.18)} l ${px(0.36)} ${py(0.5)} ${px(0.82)} ${py(0.82)}`,
      );
    case "next":
    case "skip":
      return wrap(
        `m ${px(0.18)} ${py(0.18)} l ${px(0.64)} ${py(0.5)} ${px(0.18)} ${py(0.82)} ${box(0.7, 0.18, 0.12, 0.64)}`,
      );
    case "rewind":
      return wrap(
        `m ${px(0.48)} ${py(0.22)} l ${px(0.12)} ${py(0.5)} ${px(0.48)} ${py(0.78)} m ${px(0.88)} ${py(0.22)} l ${px(0.52)} ${py(0.5)} ${px(0.88)} ${py(0.78)}`,
      );
    case "forward":
      return wrap(
        `m ${px(0.12)} ${py(0.22)} l ${px(0.48)} ${py(0.5)} ${px(0.12)} ${py(0.78)} m ${px(0.52)} ${py(0.22)} l ${px(0.88)} ${py(0.5)} ${px(0.52)} ${py(0.78)}`,
      );
    case "subtitles":
      return [
        drawRounded(
          cx - s * 0.46,
          cy - s * 0.34,
          s * 0.92,
          s * 0.68,
          s * 0.12,
          color,
          "&HFF&",
          Math.max(1.5, s * 0.08),
          color,
          "&H00&",
        ),
        wrap(
          `${box(0.2, 0.42, 0.24, 0.09)} ${box(0.52, 0.42, 0.28, 0.09)} ${box(0.2, 0.6, 0.36, 0.09)} ${box(0.64, 0.6, 0.16, 0.09)}`,
        ),
      ].join("\n");
    case "audio":
      return wrap(
        `m ${px(0.14)} ${py(0.36)} l ${px(0.34)} ${py(0.36)} ${px(0.56)} ${py(0.18)} ${px(0.56)} ${py(0.82)} ${px(0.34)} ${py(0.64)} ${px(0.14)} ${py(0.64)} ${box(0.68, 0.34, 0.08, 0.32)} ${box(0.82, 0.24, 0.08, 0.52)}`,
      );
    case "chapters":
      return wrap(
        `${box(0.14, 0.14, 0.31, 0.31)} ${box(0.55, 0.14, 0.31, 0.31)} ${box(0.14, 0.55, 0.31, 0.31)} ${box(0.55, 0.55, 0.31, 0.31)}`,
      );
    case "settings": {
      const teeth: string[] = [];
      for (let i = 0; i < 8; i += 1) {
        const a = (i * Math.PI) / 4;
        const tx = 0.5 + Math.cos(a) * 0.33 - 0.08;
        const ty = 0.5 + Math.sin(a) * 0.33 - 0.08;
        teeth.push(box(tx, ty, 0.16, 0.16));
      }
      return [
        wrap(teeth.join(" ")),
        drawRounded(
          cx - s * 0.3,
          cy - s * 0.3,
          s * 0.6,
          s * 0.6,
          s * 0.3,
          color,
          "&HFF&",
          Math.max(2, s * 0.11),
          color,
          "&H00&",
        ),
      ].join("\n");
    }
  }
}

export function formatHudTime(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const mm = String(m).padStart(2, "0");
  const rr = String(r).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${rr}` : `${mm}:${rr}`;
}

export function formatClock(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function currentChapterOf(chapters: readonly HudChapter[], positionSec: number): HudChapter | null {
  for (let i = chapters.length - 1; i >= 0; i -= 1) {
    const ch = chapters[i];
    if (ch && !ch.isNext && positionSec >= ch.startSec) return ch;
  }
  return null;
}

/** Usual name of a channel count: 6 channels are "5.1", not "6.0". */
function channelLabel(channels: number): string {
  return channels >= 6 ? `${channels - 1}.1` : `${channels}.0`;
}

/** Calculates a proportional 5-card trickplay fan clamped inside the viewport. */
export function trickplayFanLayout(
  screen: HudScreen,
  aspect: number,
  targetSec: number,
  durationSec: number,
  intervalSec: number,
): FanSlot[] {
  const safeX = Math.round(screen.width * 0.045);
  const barY = Math.round(screen.height * 0.855);
  const baseW = Math.round(screen.width * 0.12);
  const totalSpan = Math.round(baseW * 3.15);
  const fraction = durationSec > 0 ? Math.min(1, Math.max(0, targetSec / durationSec)) : 0.5;
  const minCenter = safeX + Math.round(totalSpan / 2);
  const maxCenter = screen.width - safeX - Math.round(totalSpan / 2);
  // Above the marker of the time line, which has margins of its own (`previewLayout`).
  const barMargin = screen.width * 0.06;
  const markerX = barMargin + (screen.width - 2 * barMargin) * fraction;
  const centerX = Math.round(Math.min(maxCenter, Math.max(minCenter, markerX)));
  const centerY = barY - Math.round(baseW / aspect) - Math.round(screen.height * 0.065);
  const step = Math.max(1, intervalSec);

  const specs: readonly { offset: -2 | -1 | 0 | 1 | 2; scale: number; dxFactor: number; brightness: number }[] = [
    { offset: -2, scale: 0.68, dxFactor: -1.16, brightness: 0.45 },
    { offset: 2, scale: 0.68, dxFactor: 1.16, brightness: 0.45 },
    { offset: -1, scale: 0.82, dxFactor: -0.66, brightness: 0.68 },
    { offset: 1, scale: 0.82, dxFactor: 0.66, brightness: 0.68 },
    { offset: 0, scale: 1.0, dxFactor: 0, brightness: 1.0 },
  ];

  const even = (n: number): number => Math.max(2, Math.round(n / 2) * 2);
  const slots: FanSlot[] = [];
  for (const s of specs) {
    const sec = targetSec + s.offset * step;
    if (sec < 0 || (durationSec > 0 && sec > durationSec)) continue;
    const width = even(baseW * s.scale);
    const height = even(width / aspect);
    const x = Math.round(centerX + baseW * s.dxFactor - width / 2);
    const y = Math.round(centerY + (baseW / aspect - height) / 2);
    slots.push({ offset: s.offset, x, y, width, height, positionSec: sec, brightness: s.brightness });
  }
  return slots;
}

export interface HudRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CarouselSlot extends HudRect {
  /** Position on the screen, from 0. */
  slot: number;
  /** Which card is shown there. */
  index: number;
  /** Area of the picture inside the card, and the picture in it (its own shape, centred). */
  pictureArea: HudRect | null;
  picture: HudRect | null;
}

export interface CarouselLayout {
  /** Top edge of the heading above the cards. */
  titleY: number;
  slots: CarouselSlot[];
}

/** A chapter picture to put on the screen (window pixels). */
export interface CarouselPicture extends HudRect {
  slot: number;
  positionSec: number;
}

const CAROUSEL_MAX_SLOTS = 6;
/** The picture at the very start of a chapter often still shows the one before, or black. */
const CHAPTER_PICTURE_OFFSET_S = 10;

const hudSafeX = (screen: HudScreen): number => Math.round(screen.width * 0.042);
const hudBarY = (screen: HudScreen): number => Math.round(screen.height * 0.855);

/**
 * Where the cards of the chapter carousel are. Both the HUD (ASS) and the chapter pictures (bitmaps on top of it) are
 * placed with it. `pictureAspect` (width / height) `null`: no pictures, low cards with text only.
 */
export function carouselLayout(
  screen: HudScreen,
  cards: { count: number; focused: number; pictureAspect: number | null },
): CarouselLayout {
  const { width: W, height: H } = screen;
  const { count, focused, pictureAspect } = cards;
  const safeX = hudSafeX(screen);
  const width = Math.round(W * 0.145);
  const gap = Math.round(W * 0.011);
  const inset = Math.max(2, Math.round(H * 0.006));
  const area =
    pictureAspect === null ? null : { width: width - 2 * inset, height: Math.round(((width - 2 * inset) * 9) / 16) };
  const height = area ? inset + area.height + Math.round(H * 0.052) : Math.round(H * 0.105);
  const y = hudBarY(screen) - height - Math.round(H * 0.048);
  const first = Math.max(0, Math.min(focused - 2, count - 5));

  const even = (n: number): number => Math.max(2, Math.floor(n / 2) * 2);
  const slots: CarouselSlot[] = [];
  for (let slot = 0; slot < CAROUSEL_MAX_SLOTS && first + slot < count; slot += 1) {
    const x = safeX + slot * (width + gap);
    if (x + width > W - safeX) break;
    let pictureArea: HudRect | null = null;
    let picture: HudRect | null = null;
    if (area && pictureAspect !== null) {
      pictureArea = { x: x + inset, y: y + inset, ...area };
      const pw = even(Math.min(area.width, area.height * pictureAspect));
      const ph = even(Math.min(area.height, area.width / pictureAspect));
      picture = {
        x: pictureArea.x + Math.round((area.width - pw) / 2),
        y: pictureArea.y + Math.round((area.height - ph) / 2),
        width: pw,
        height: ph,
      };
    }
    slots.push({ slot, index: first + slot, x, y, width, height, pictureArea, picture });
  }
  return { titleY: y - Math.round(H * 0.03), slots };
}

export class PlayerHud {
  /** Shape of the chapter pictures; `null` as long as there are none. */
  pictureAspect: number | null = null;
  visible = false;
  focusZone: HudFocusZone = "controls";
  controlIndex = 0;
  carouselIndex = 0;
  carouselOpen = false;
  panelOpen: HudPanelKind | null = null;
  panelIndex = 0;
  nextCancelled = false;
  feedbackText: string | null = null;

  /** Returns the active context pill (`intro`, `next`, or `null`). */
  contextPill(snap: HudSnapshot): { kind: "intro" | "next"; label: string } | null {
    if (this.panelOpen) return null;
    if (snap.intro && snap.positionSec >= snap.intro.startSec && snap.positionSec < snap.intro.endSec) {
      return { kind: "intro", label: "Intro überspringen" };
    }
    if (!this.nextCancelled && snap.hasNextEpisode && snap.durationSec > 0) {
      const outroStart = snap.outro?.startSec ?? snap.durationSec - 45;
      if (snap.positionSec >= outroStart) {
        const left = Math.max(0, Math.ceil(snap.durationSec - snap.positionSec));
        return { kind: "next", label: `Nächste Episode in ${left}s` };
      }
    }
    return null;
  }

  /** Subtitle vertical position (%) moves up when the carousel is open. */
  subtitlePosPct(screen: HudScreen = { width: 1920, height: 1080 }): number {
    if (!this.visible || !this.carouselOpen) return 90;
    if (this.pictureAspect === null) return 68;
    const { titleY } = carouselLayout(screen, { count: 0, focused: 0, pictureAspect: this.pictureAspect });
    return Math.max(0, Math.floor((titleY / screen.height) * 100) - 1);
  }

  /** The chapters, then the next episode. */
  private carouselCards(snap: HudSnapshot): HudChapter[] {
    return [
      ...snap.chapters,
      ...(snap.hasNextEpisode
        ? [{ title: snap.nextEpisodeTitle ?? "Nächste Episode", startSec: 0, isNext: true }]
        : []),
    ];
  }

  private carousel(screen: HudScreen, count: number): CarouselLayout {
    return carouselLayout(screen, { count, focused: this.carouselIndex, pictureAspect: this.pictureAspect });
  }

  /** The chapter pictures that belong on the screen now; none while a panel lies on top of the cards. */
  carouselPictures(screen: HudScreen, snap: HudSnapshot): CarouselPicture[] {
    if (!this.visible || !this.carouselOpen || this.panelOpen) return [];
    const cards = this.carouselCards(snap);
    return this.carousel(screen, cards.length).slots.flatMap(({ slot, index, picture }) => {
      const card = cards[index];
      if (!card || card.isNext || !picture) return [];
      const next = snap.chapters[index + 1]?.startSec ?? snap.durationSec;
      const inside = card.startSec + CHAPTER_PICTURE_OFFSET_S;
      return [{ slot, positionSec: next > card.startSec ? Math.min(inside, next) : inside, ...picture }];
    });
  }

  show(zone: HudFocusZone = "controls"): void {
    this.visible = true;
    this.focusZone = zone;
  }

  hide(): void {
    this.visible = false;
    this.carouselOpen = false;
    this.panelOpen = null;
    this.focusZone = "controls";
  }

  panelItems(snap: HudSnapshot): { id: string; title: string; subtitle: string; badge: string; selected?: boolean }[] {
    if (this.panelOpen === "audio") {
      return snap.tracks
        .filter((t) => t.kind === "audio")
        .map((t) => ({
          id: `audio:${t.id}`,
          title: t.title ?? t.lang ?? `Spur ${t.id}`,
          subtitle: t.lang ?? "",
          badge:
            [t.codec?.toUpperCase(), t.channels ? channelLabel(t.channels) : null].filter(Boolean).join(" ") || "Audio",
          selected: t.selected,
        }));
    }
    if (this.panelOpen === "subtitles") {
      const subs = snap.tracks.filter((t) => t.kind === "sub");
      const anySelected = subs.some((t) => t.selected);
      const sign = snap.subtitleDelayMs > 0 ? "+" : "";
      return [
        {
          id: "sub:no",
          title: "Aus",
          subtitle: "Keine Untertitel",
          badge: anySelected ? "Wählen" : "Aktiv",
          selected: !anySelected,
        },
        ...subs.map((t) => ({
          id: `sub:${t.id}`,
          title: t.title ?? t.lang ?? `Untertitel ${t.id}`,
          subtitle: t.external ? "Extern" : t.forced ? "Forced" : "Intern",
          badge: t.selected ? "Aktiv" : "Wählen",
          selected: t.selected,
        })),
        {
          id: "sub:delay",
          title: "Timing anpassen (Sync)",
          subtitle: "◄ / ► in 50 ms-Schritten",
          badge: `${sign}${snap.subtitleDelayMs} ms`,
        },
      ];
    }
    if (this.panelOpen === "settings") {
      const qual = HUD_QUALITY_OPTIONS.find((q) => q.id === snap.qualityId) ?? HUD_QUALITY_OPTIONS[0]!;
      const aspect = HUD_ASPECT_OPTIONS.find((a) => a.id === snap.aspect) ?? HUD_ASPECT_OPTIONS[0]!;
      return [
        { id: "set:quality", title: "Qualität & Transcoding", subtitle: qual.meta, badge: qual.label },
        {
          id: "set:speed",
          title: "Geschwindigkeit",
          subtitle: snap.speed !== 1 ? "PCM-Ton (kein Atmos)" : "Standard",
          badge: `${snap.speed}x`,
        },
        { id: "set:aspect", title: "Seitenverhältnis", subtitle: "Bildanpassung", badge: aspect.label },
        {
          id: "set:accent",
          title: "Akzentfarbe",
          subtitle: "Jellyfin-Blau / YouTube-Rot",
          badge: snap.accent === "jellyfin" ? "Jellyfin" : "YouTube",
        },
        {
          id: "set:stats",
          title: "Stats for Nerds",
          subtitle: "mpv Wiedergabe-Statistik",
          badge: snap.statsVisible ? "Ein" : "Aus",
          selected: snap.statsVisible,
        },
      ];
    }
    return [];
  }

  /** Left and right move along the film now (and not between controls or cards). */
  get seeksWithArrows(): boolean {
    return !this.visible || this.focusZone === "timeline";
  }

  /** `repeated`: the key is being held down. */
  handleKey(key: HudKey, snap: HudSnapshot, repeated = false): HudAction {
    if (key === "play_pause") {
      this.visible = true;
      return { type: "play_pause" };
    }

    // Back is strictly hierarchical.
    if (key === "back") {
      if (this.panelOpen) {
        this.panelOpen = null;
        this.focusZone = "controls";
        return { type: "none" };
      }
      if (this.carouselOpen) {
        this.carouselOpen = false;
        this.focusZone = "timeline";
        return { type: "none" };
      }
      if (this.visible) {
        const pill = this.contextPill(snap);
        if (pill?.kind === "next") {
          this.nextCancelled = true;
          return { type: "cancel_next_countdown" };
        }
        this.hide();
        return { type: "none" };
      }
      return { type: "quit" };
    }

    // HUD hidden: Left/Right open SeekPreview (decision 1).
    if (!this.visible) {
      if (key === "left") return { type: "open_preview", direction: "back" };
      if (key === "right") return { type: "open_preview", direction: "forward" };
      if (key === "up") {
        this.show("carousel");
        this.carouselOpen = snap.chapters.length > 0 || snap.hasNextEpisode;
        if (!this.carouselOpen) this.focusZone = "timeline";
        return { type: "none" };
      }
      if (key === "down") {
        this.show("timeline");
        return { type: "none" };
      }
      if (key === "ok") {
        const pill = this.contextPill(snap);
        if (pill?.kind === "intro") return { type: "skip_intro" };
        this.show("controls");
        return { type: "play_pause" };
      }
      return { type: "none" };
    }

    // Panel zone
    if (this.focusZone === "panel" && this.panelOpen) {
      const items = this.panelItems(snap);
      if (items.length === 0) return { type: "none" };
      if (key === "down") {
        this.panelIndex = (this.panelIndex + 1) % items.length;
        return { type: "none" };
      }
      if (key === "up") {
        this.panelIndex = (this.panelIndex - 1 + items.length) % items.length;
        return { type: "none" };
      }
      const item = items[Math.min(this.panelIndex, items.length - 1)]!;
      if ((key === "left" || key === "right") && item.id === "sub:delay") {
        const delta = key === "right" ? HUD_SUBTITLE_OFFSET_STEP_MS : -HUD_SUBTITLE_OFFSET_STEP_MS;
        const next = Math.max(
          -HUD_SUBTITLE_OFFSET_MAX_MS,
          Math.min(HUD_SUBTITLE_OFFSET_MAX_MS, snap.subtitleDelayMs + delta),
        );
        return { type: "set_subtitle_delay", delayMs: next };
      }
      if (key === "left") {
        this.panelOpen = null;
        this.focusZone = "controls";
        return { type: "none" };
      }
      // Held down, "right" would switch through the qualities, each of them a new playback.
      if (key === "ok" || (key === "right" && !repeated)) {
        return this.activatePanelItem(item.id, snap);
      }
      return { type: "none" };
    }

    // Carousel zone
    if (this.focusZone === "carousel") {
      const total = snap.chapters.length + (snap.hasNextEpisode ? 1 : 0);
      if (total === 0) {
        this.carouselOpen = false;
        this.focusZone = "timeline";
        return { type: "none" };
      }
      // The cards may have changed since (chapters and segments are loaded later).
      this.carouselIndex = Math.min(this.carouselIndex, total - 1);
      if (key === "right") {
        this.carouselIndex = Math.min(total - 1, this.carouselIndex + 1);
        return { type: "none" };
      }
      if (key === "left") {
        this.carouselIndex = Math.max(0, this.carouselIndex - 1);
        return { type: "none" };
      }
      if (key === "down") {
        this.carouselOpen = false;
        this.focusZone = "timeline";
        return { type: "none" };
      }
      if (key === "ok") {
        const ch = snap.chapters[this.carouselIndex];
        this.carouselOpen = false;
        this.focusZone = "controls";
        if (ch && !ch.isNext) return { type: "seek_absolute", positionSec: ch.startSec };
        return { type: "next_episode" };
      }
      return { type: "none" };
    }

    // Timeline zone
    if (this.focusZone === "timeline") {
      if (key === "left") return { type: "open_preview", direction: "back" };
      if (key === "right") return { type: "open_preview", direction: "forward" };
      if (key === "down") {
        this.focusZone = "controls";
        return { type: "none" };
      }
      if (key === "up") {
        if (snap.chapters.length > 0 || snap.hasNextEpisode) {
          this.carouselOpen = true;
          this.focusZone = "carousel";
        }
        return { type: "none" };
      }
      if (key === "ok") return { type: "play_pause" };
      return { type: "none" };
    }

    // Context pill zone
    if (this.focusZone === "context") {
      const pill = this.contextPill(snap);
      if (!pill) {
        this.focusZone = "controls";
        return { type: "none" };
      }
      if (key === "ok") {
        this.focusZone = "controls";
        return pill.kind === "intro" ? { type: "skip_intro" } : { type: "next_episode" };
      }
      if (key === "down" || key === "left") {
        this.focusZone = "controls";
        return { type: "none" };
      }
      return { type: "none" };
    }

    // Controls zone
    if (key === "right") {
      this.controlIndex = Math.min(HUD_CONTROLS.length - 1, this.controlIndex + 1);
      return { type: "none" };
    }
    if (key === "left") {
      this.controlIndex = Math.max(0, this.controlIndex - 1);
      return { type: "none" };
    }
    if (key === "up") {
      const pill = this.contextPill(snap);
      this.focusZone = pill && this.controlIndex >= 5 ? "context" : "timeline";
      return { type: "none" };
    }
    if (key === "ok") {
      return this.activateControl(HUD_CONTROLS[this.controlIndex]!.id, snap);
    }
    return { type: "none" };
  }

  private activateControl(id: HudControlId, snap: HudSnapshot): HudAction {
    switch (id) {
      case "play_pause":
        return { type: "play_pause" };
      case "prev":
        return { type: "prev_episode" };
      case "rewind":
        return { type: "seek_relative", deltaSec: -10 };
      case "forward":
        return { type: "seek_relative", deltaSec: 30 };
      case "next":
        return { type: "next_episode" };
      case "subtitles":
        this.panelOpen = "subtitles";
        this.panelIndex = 0;
        this.focusZone = "panel";
        return { type: "none" };
      case "audio":
        this.panelOpen = "audio";
        this.panelIndex = 0;
        this.focusZone = "panel";
        return { type: "none" };
      case "chapters":
        if (snap.chapters.length > 0 || snap.hasNextEpisode) {
          this.carouselOpen = !this.carouselOpen;
          if (this.carouselOpen) this.focusZone = "carousel";
        }
        return { type: "none" };
      case "settings":
        this.panelOpen = "settings";
        this.panelIndex = 0;
        this.focusZone = "panel";
        return { type: "none" };
    }
  }

  private activatePanelItem(id: string, snap: HudSnapshot): HudAction {
    if (id.startsWith("audio:")) {
      return { type: "select_track", kind: "audio", id: Number(id.slice(6)) };
    }
    if (id === "sub:no") return { type: "select_track", kind: "sub", id: "no" };
    if (id.startsWith("sub:")) return { type: "select_track", kind: "sub", id: Number(id.slice(4)) };
    if (id === "set:quality") {
      const idx = HUD_QUALITY_OPTIONS.findIndex((q) => q.id === snap.qualityId);
      const next = HUD_QUALITY_OPTIONS[(idx + 1) % HUD_QUALITY_OPTIONS.length]!;
      return { type: "set_quality", qualityId: next.id };
    }
    if (id === "set:speed") {
      const idx = HUD_SPEED_OPTIONS.indexOf(snap.speed as (typeof HUD_SPEED_OPTIONS)[number]);
      const next = HUD_SPEED_OPTIONS[(idx + 1) % HUD_SPEED_OPTIONS.length]!;
      return { type: "set_speed", speed: next };
    }
    if (id === "set:aspect") {
      const idx = HUD_ASPECT_OPTIONS.findIndex((a) => a.id === snap.aspect);
      const next = HUD_ASPECT_OPTIONS[(idx + 1) % HUD_ASPECT_OPTIONS.length]!;
      return { type: "set_aspect", aspect: next.id };
    }
    if (id === "set:accent") {
      return { type: "set_accent", accent: snap.accent === "jellyfin" ? "youtube" : "jellyfin" };
    }
    if (id === "set:stats") {
      return { type: "toggle_stats" };
    }
    return { type: "none" };
  }

  /** Renders the full polished 10-foot HUD as ASS events scaled to `screen`. */
  render(screen: HudScreen, snap: HudSnapshot): string {
    const events: string[] = [];
    const { width: W, height: H } = screen;
    const safeX = hudSafeX(screen);
    const safeY = Math.round(H * 0.038);
    const cards = this.carouselCards(snap);
    const carousel = this.carousel(screen, cards.length);
    const pictures = this.pictureAspect !== null;
    const accent = ACCENT_ASS[snap.accent];
    const borderPx = Math.max(1, Math.round(H / 720));
    /** Pixels of a 1080p screen, so that shadows and ticks look the same in 4K. */
    const dp = (n: number): number => Math.max(1, Math.round((n * H) / 1080));

    const label = (
      align: number,
      x: number,
      y: number,
      size: number,
      color: string,
      text: string,
      bold = false,
      shadow = false,
    ): string =>
      `{\\an${align}\\fn${FONT_SANS}\\pos(${Math.round(x)},${Math.round(y)})\\fs${Math.round(size)}\\b${bold ? 1 : 0}\\bord0\\shad${shadow ? dp(2) : 0}\\4c&H000000&\\4a&H60&\\1c${color}}${assText(text)}`;

    // Context pill (visible even while HUD is hidden, e.g. Intro Skip).
    const pill = this.contextPill(snap);
    if (pill) {
      const ph = Math.round(H * 0.052);
      const pw = Math.round(W * 0.175);
      const px = W - safeX - pw;
      // Above the cards of an open carousel, which reach below the pill.
      const aboveCards = pictures ? carousel.titleY - ph - Math.round(H * 0.012) : Math.round(H * 0.6);
      const py = this.visible && this.carouselOpen ? aboveCards : Math.round(H * (this.visible ? 0.72 : 0.86));
      const focused = this.visible && this.focusZone === "context";
      events.push(drawRounded(px + dp(2), py + dp(4), pw, ph, ph / 2, "&H000000&", "&H80&"));
      events.push(
        drawRounded(
          px,
          py,
          pw,
          ph,
          ph / 2,
          focused ? FOCUS_BG : GLASS_BG,
          focused ? "&H08&" : "&H26&",
          focused ? 0 : borderPx * 1.4,
          BORDER_SUBTLE,
          "&HB0&",
        ),
      );
      const fg = focused ? FOCUS_TEXT : TEXT_PRIMARY;
      const iconS = Math.round(ph * 0.36);
      events.push(label(4, px + Math.round(ph * 0.44), py + ph / 2, H * 0.02, fg, pill.label, true));
      events.push(drawIcon("skip", px + pw - Math.round(ph * 0.48), py + ph / 2, iconS, fg));
    }

    // Center feedback toast (rounded pill card with subtle border).
    if (this.feedbackText) {
      // Messages are longer than "+10s".
      const fw = Math.round(Math.min(W * 0.92, Math.max(W * 0.19, this.feedbackText.length * H * 0.0155 + H * 0.06)));
      const fh = Math.round(H * 0.09);
      const fx = Math.round((W - fw) / 2);
      const fy = Math.round((H - fh) / 2);
      events.push(drawRounded(fx, fy + dp(6), fw, fh, fh * 0.32, "&H000000&", "&H70&"));
      events.push(drawRounded(fx, fy, fw, fh, fh * 0.32, "&H0E0C0C&", "&H38&", borderPx, BORDER_SUBTLE, "&HC8&"));
      events.push(label(5, W / 2, H / 2, H * 0.028, TEXT_PRIMARY, this.feedbackText, true));
    }

    if (!this.visible) return events.join("\n");

    // Smooth 24-band ease-out gradient scrims (top & bottom).
    const topH = Math.round(H * 0.22);
    const botH = !this.carouselOpen
      ? Math.round(H * 0.3)
      : pictures
        ? H - carousel.titleY + Math.round(H * 0.08)
        : Math.round(H * 0.42);
    // Whole pixels and shared edges: translucent bands that overlap would show as dark lines.
    const band = (y: number, h: number, alpha: string): string =>
      `{\\an7\\pos(0,${y})\\bord0\\shad0\\1c&H000000&\\1a${alpha}\\p1}m 0 0 l ${W} 0 ${W} ${h} 0 ${h}{\\p0}`;
    for (let i = 0; i < SCRIM_BANDS; i += 1) {
      const t = i / SCRIM_BANDS;
      const opacity = (1 - t) ** 1.85;
      const topAlpha = `&H${hex2(255 * (1 - opacity * 0.84))}&`;
      const botAlpha = `&H${hex2(255 * (1 - opacity * 0.9))}&`;
      const topFrom = Math.round((i * topH) / SCRIM_BANDS);
      const topTo = Math.round(((i + 1) * topH) / SCRIM_BANDS);
      const botFrom = Math.round((i * botH) / SCRIM_BANDS);
      const botTo = Math.round(((i + 1) * botH) / SCRIM_BANDS);
      if (topTo > topFrom) events.push(band(topFrom, topTo - topFrom, topAlpha));
      if (botTo > botFrom) events.push(band(H - botTo, botTo - botFrom, botAlpha));
    }

    // Top bar: title + episode badge pill + subtitle | live clock & finish time.
    const titleSize = Math.round(H * 0.036);
    const subSize = Math.round(H * 0.02);
    const heading = snap.seriesTitle ?? snap.title;
    const badge = snap.episodeBadge ? `  [${snap.episodeBadge}]` : "";
    events.push(label(7, safeX, safeY, titleSize, TEXT_PRIMARY, `${heading}${badge}`, true, true));
    if (snap.seriesTitle) {
      events.push(
        label(7, safeX, safeY + Math.round(titleSize * 1.18), subSize, TEXT_SECONDARY, snap.title, false, true),
      );
    }

    const nowClock = formatClock(snap.nowMs);
    const remainRealSec =
      snap.durationSec > 0 ? Math.max(0, (snap.durationSec - snap.positionSec) / Math.max(0.25, snap.speed)) : 0;
    const finishText = snap.durationSec > 0 ? `Endet um ${formatClock(snap.nowMs + remainRealSec * 1000)}` : "";
    events.push(label(9, W - safeX, safeY, Math.round(H * 0.03), TEXT_PRIMARY, nowClock, true, true));
    if (finishText) {
      events.push(
        label(
          9,
          W - safeX,
          safeY + Math.round(H * 0.036),
          Math.round(H * 0.018),
          TEXT_SECONDARY,
          finishText,
          false,
          true,
        ),
      );
    }

    // Rounded timeline bar with chapter ticks and circular thumb.
    const barY = hudBarY(screen);
    const barW = W - 2 * safeX;
    const barFocused = this.focusZone === "timeline";
    const barH = Math.max(4, Math.round(H * (barFocused ? 0.0085 : 0.0048)));
    const frac = (s: number): number => (snap.durationSec > 0 ? Math.min(1, Math.max(0, s / snap.durationSec)) : 0);

    events.push(drawRounded(safeX, barY, barW, barH, barH / 2, "&HFFFFFF&", "&HB8&"));
    const bufW = Math.round(barW * frac(snap.bufferSec));
    if (bufW > barH) events.push(drawRounded(safeX, barY, bufW, barH, barH / 2, "&HFFFFFF&", "&H94&"));
    const progW = Math.round(barW * frac(snap.positionSec));
    if (progW > 0) events.push(drawRounded(safeX, barY, Math.max(barH, progW), barH, barH / 2, accent, "&H00&"));
    for (const ch of snap.chapters) {
      if (ch.isNext || ch.startSec <= 0) continue;
      events.push(
        drawRounded(safeX + Math.round(barW * frac(ch.startSec)), barY, dp(2), barH, 0, "&H000000&", "&H20&"),
      );
    }
    if (barFocused) {
      const thumbD = Math.round(barH * 2.3);
      events.push(drawCircle(safeX + progW, barY + barH / 2, thumbD + borderPx * 4, "&HFFFFFF&", "&H20&"));
      events.push(drawCircle(safeX + progW, barY + barH / 2, thumbD, accent, "&H00&"));
    }

    // Time labels under timeline.
    const timeY = barY + barH + Math.round(H * 0.015);
    const timeSize = Math.round(H * 0.019);
    const chapter = currentChapterOf(snap.chapters, snap.positionSec);
    events.push(
      label(
        7,
        safeX,
        timeY,
        timeSize,
        TEXT_PRIMARY,
        `${formatHudTime(snap.positionSec)}${chapter ? `  •  ${chapter.title}` : ""}`,
        false,
        true,
      ),
    );
    if (snap.durationSec > 0) {
      events.push(
        label(
          9,
          W - safeX,
          timeY,
          timeSize,
          TEXT_SECONDARY,
          `-${formatHudTime(snap.durationSec - snap.positionSec)} / ${formatHudTime(snap.durationSec)}`,
          false,
          true,
        ),
      );
    }

    // Control bar: true pill buttons and circular primary Play/Pause button with crisp vector icons.
    const btnH = Math.round(H * 0.048);
    const btnY = Math.round(H * 0.908);
    const gap = Math.round(W * 0.008);
    const iconSize = Math.round(btnH * 0.42);
    const labelSize = Math.round(H * 0.0175);

    const drawBtn = (
      x: number,
      w: number,
      h: number,
      y: number,
      focused: boolean,
      icon: Parameters<typeof drawIcon>[0],
      text: string | null,
      primary = false,
    ): void => {
      const scale = focused ? 1.07 : 1;
      const bw = Math.round(w * scale);
      const bh = Math.round(h * scale);
      const bx = Math.round(x - (bw - w) / 2);
      const by = Math.round(y - (bh - h) / 2);
      const fg = focused ? FOCUS_TEXT : TEXT_PRIMARY;
      if (focused) {
        events.push(drawRounded(bx, by + dp(5), bw, bh, bh / 2, "&H000000&", "&H78&"));
      }
      events.push(
        drawRounded(
          bx,
          by,
          bw,
          bh,
          bh / 2,
          focused ? FOCUS_BG : GLASS_BG,
          focused ? "&H04&" : primary ? "&H46&" : "&H56&",
          focused ? 0 : borderPx,
          BORDER_SUBTLE,
          "&HCE&",
        ),
      );
      if (text) {
        const iconX = bx + Math.round(bh * 0.48);
        events.push(drawIcon(icon, iconX, by + bh / 2, Math.round(iconSize * 0.92), fg));
        events.push(label(4, bx + Math.round(bh * 0.78), by + bh / 2, labelSize, fg, text, true));
      } else {
        events.push(drawIcon(icon, bx + bw / 2, by + bh / 2, primary ? Math.round(bh * 0.42) : iconSize, fg));
      }
    };

    const primaryD = Math.round(H * 0.056);
    const primaryY = btnY - Math.round((primaryD - btnH) / 2);
    const leftDefs: readonly {
      idx: number;
      w: number;
      h: number;
      y: number;
      icon: Parameters<typeof drawIcon>[0];
      text: string | null;
      primary?: boolean;
    }[] = [
      {
        idx: 0,
        w: primaryD,
        h: primaryD,
        y: primaryY,
        icon: snap.paused ? "play" : "pause",
        text: null,
        primary: true,
      },
      { idx: 1, w: btnH, h: btnH, y: btnY, icon: "prev", text: null },
      { idx: 2, w: Math.round(W * 0.068), h: btnH, y: btnY, icon: "rewind", text: "-10s" },
      { idx: 3, w: Math.round(W * 0.068), h: btnH, y: btnY, icon: "forward", text: "+30s" },
      { idx: 4, w: btnH, h: btnH, y: btnY, icon: "next", text: null },
    ];
    let lx = safeX;
    for (const b of leftDefs) {
      drawBtn(
        lx,
        b.w,
        b.h,
        b.y,
        this.focusZone === "controls" && this.controlIndex === b.idx,
        b.icon,
        b.text,
        b.primary,
      );
      lx += b.w + gap;
    }

    const rightDefs: readonly { idx: number; w: number; icon: Parameters<typeof drawIcon>[0]; text: string | null }[] =
      [
        { idx: 8, w: btnH, icon: "settings", text: null },
        { idx: 7, w: Math.round(W * 0.076), icon: "chapters", text: "Kapitel" },
        { idx: 6, w: Math.round(W * 0.07), icon: "audio", text: "Audio" },
        { idx: 5, w: Math.round(W * 0.088), icon: "subtitles", text: "Untertitel" },
      ];
    let rx = W - safeX;
    for (const b of rightDefs) {
      rx -= b.w;
      drawBtn(rx, b.w, btnH, btnY, this.focusZone === "controls" && this.controlIndex === b.idx, b.icon, b.text);
      rx -= gap;
    }

    // Chapter carousel with rounded 16:9 cards.
    if (this.carouselOpen) {
      const cardR = Math.round(H * 0.014);
      events.push(
        label(7, safeX, carousel.titleY, Math.round(H * 0.016), TEXT_SECONDARY, "KAPITEL & ALS NÄCHSTES", true),
      );
      carousel.slots.forEach(({ index: idx, x, y: cy, width: cw, height: chH, pictureArea }) => {
        const card = cards[idx]!;
        const focused = this.focusZone === "carousel" && this.carouselIndex === idx;
        if (focused) events.push(drawRounded(x, cy + dp(6), cw, chH, cardR, "&H000000&", "&H70&"));
        events.push(
          drawRounded(
            x,
            cy,
            cw,
            chH,
            cardR,
            focused ? FOCUS_BG : CARD_BG,
            focused ? "&H04&" : "&H26&",
            focused ? borderPx * 1.8 : borderPx,
            BORDER_SUBTLE,
            focused ? "&H10&" : "&HD6&",
          ),
        );
        if (pictureArea) {
          // The bitmap of a chapter covers this; the next episode has none.
          const { x: ax, y: ay, width: aw, height: ah } = pictureArea;
          events.push(drawRounded(ax, ay, aw, ah, 0, "&H0C0A0A&", "&H10&"));
          const icon = card.isNext ? "next" : "chapters";
          events.push(drawIcon(icon, ax + aw / 2, ay + ah / 2, Math.round(ah * 0.3), TEXT_SECONDARY));
        }
        // Below the picture, if there is one.
        const captionY = pictureArea ? pictureArea.y + pictureArea.height : null;
        const tagText = card.isNext ? "ALS NÄCHSTES" : formatHudTime(card.startSec);
        events.push(
          label(
            7,
            x + Math.round(cw * 0.07),
            captionY === null ? cy + Math.round(chH * 0.18) : captionY + Math.round(H * 0.006),
            Math.round(H * 0.015),
            focused ? FOCUS_TEXT : accent,
            tagText,
            true,
          ),
        );
        events.push(
          label(
            7,
            x + Math.round(cw * 0.07),
            captionY === null ? cy + Math.round(chH * 0.5) : captionY + Math.round(H * 0.024),
            Math.round(H * 0.018),
            focused ? FOCUS_TEXT : TEXT_PRIMARY,
            card.title.slice(0, 22),
            true,
          ),
        );
      });
    }

    // Right side-panel drawer with rounded cards, accent dots, and badge pills.
    if (this.panelOpen) {
      const pw = Math.round(W * 0.27);
      const px = W - pw;
      const titles: Record<HudPanelKind, string> = {
        audio: "Audio-Spur",
        subtitles: "Untertitel (CC)",
        settings: "Einstellungen",
      };
      events.push(drawRounded(px, 0, pw, H, 0, PANEL_BG, "&H16&"));
      events.push(drawRounded(px, 0, borderPx, H, 0, BORDER_SUBTLE, "&HC8&"));
      events.push(
        label(
          7,
          px + Math.round(pw * 0.075),
          safeY + Math.round(H * 0.008),
          Math.round(H * 0.03),
          TEXT_PRIMARY,
          titles[this.panelOpen],
          true,
        ),
      );
      events.push(
        label(
          7,
          px + Math.round(pw * 0.075),
          safeY + Math.round(H * 0.05),
          Math.round(H * 0.015),
          TEXT_SECONDARY,
          "▲▼ wählen · OK bestätigen · Zurück schließen",
        ),
      );
      events.push(
        drawRounded(
          px + Math.round(pw * 0.06),
          safeY + Math.round(H * 0.082),
          Math.round(pw * 0.88),
          borderPx,
          0,
          BORDER_SUBTLE,
          "&HD8&",
        ),
      );

      const items = this.panelItems(snap);
      const itemH = Math.round(H * 0.076);
      const itemR = Math.round(H * 0.016);
      const itemGap = Math.round(H * 0.012);
      const innerX = px + Math.round(pw * 0.055);
      const innerW = Math.round(pw * 0.89);
      let y = safeY + Math.round(H * 0.106);
      // Films with many subtitles have more entries than fit: the focused one stays in view.
      const fitting = Math.max(1, Math.floor((H - safeY - y + itemGap) / (itemH + itemGap)));
      const focusedIdx = Math.min(this.panelIndex, items.length - 1);
      const firstIdx = Math.max(0, focusedIdx - fitting + 1);

      items.slice(firstIdx, firstIdx + fitting).forEach((item, row) => {
        const idx = firstIdx + row;
        const focused = this.focusZone === "panel" && focusedIdx === idx;
        if (focused) events.push(drawRounded(innerX, y + dp(4), innerW, itemH, itemR, "&H000000&", "&H76&"));
        events.push(
          drawRounded(
            innerX,
            y,
            innerW,
            itemH,
            itemR,
            focused ? FOCUS_BG : item.selected ? "&H322E2C&" : CARD_BG,
            focused ? "&H04&" : "&H34&",
            focused ? 0 : borderPx,
            BORDER_SUBTLE,
            "&HE0&",
          ),
        );
        const titleX = innerX + Math.round(innerW * 0.05);
        events.push(
          label(
            7,
            titleX,
            y + Math.round(itemH * 0.18),
            Math.round(H * 0.0185),
            focused ? FOCUS_TEXT : TEXT_PRIMARY,
            item.title.slice(0, 24),
            true,
          ),
        );
        if (item.selected) {
          events.push(
            drawCircle(
              innerX + Math.round(innerW * 0.024),
              y + Math.round(itemH * 0.34),
              Math.round(H * 0.0085),
              focused ? FOCUS_TEXT : accent,
              "&H00&",
            ),
          );
        }
        if (item.subtitle) {
          events.push(
            label(
              7,
              titleX,
              y + Math.round(itemH * 0.56),
              Math.round(H * 0.0145),
              focused ? "&H3A3A3A&" : TEXT_SECONDARY,
              item.subtitle.slice(0, 30),
            ),
          );
        }
        // Badge pill on the right.
        const badgeH = Math.round(itemH * 0.38);
        const badgeW = Math.min(
          Math.round(innerW * 0.38),
          Math.max(Math.round(innerW * 0.18), Math.round(item.badge.length * H * 0.0095)),
        );
        const badgeX = innerX + innerW - Math.round(innerW * 0.04) - badgeW;
        const badgeY = y + Math.round((itemH - badgeH) / 2);
        events.push(
          drawRounded(
            badgeX,
            badgeY,
            badgeW,
            badgeH,
            badgeH / 2,
            focused ? "&H000000&" : BORDER_SUBTLE,
            focused ? "&HD4&" : "&HD8&",
          ),
        );
        events.push(
          label(
            5,
            badgeX + badgeW / 2,
            badgeY + badgeH / 2,
            Math.round(H * 0.014),
            focused ? FOCUS_TEXT : accent,
            item.badge,
            true,
          ),
        );
        y += itemH + itemGap;
      });
    }

    return events.join("\n");
  }
}
