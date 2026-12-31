import type { PlayerTrack } from "@qouchpotato/protocol";

/**
 * 10-foot YouTube TV × Jellyfin HUD rendered inside mpv via ASS (`osd-overlay`).
 * Pure state machine and renderer: zero mpv/IPC dependency so every interaction is unit-testable.
 *
 * Design notes (Option C):
 * - Uses ASS gradient strips instead of bitmap scrims so text stays crisp.
 * - Uses OLED-safe luminance (`#D8D8D8` primary text instead of stark `#FFFFFF`).
 * - Scales proportionally to `osd-dimensions` so 1080p and 4K look identical.
 * - Left/Right while HUD is hidden opens SeekPreview (decision 1).
 * - Back is hierarchical: panel -> carousel -> hide HUD -> quit player.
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
const TEXT_SECONDARY = "&H9E9E9E&";
const FOCUS_BG = "&HE0E0E0&";
const FOCUS_TEXT = "&H101010&";
const PILL_BG = "&H262626&";

/** Escape ASS override tags and `$` expansion. */
const assText = (value: string): string =>
  value.replaceAll("\\", "/").replaceAll("{", "(").replaceAll("}", ")").replaceAll("$", "").replace(/\s+/g, " ").trim();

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

/** Calculates a proportional 5-card trickplay fan clamped inside the viewport. */
export function trickplayFanLayout(
  screen: HudScreen,
  aspect: number,
  targetSec: number,
  durationSec: number,
  intervalSec: number,
): FanSlot[] {
  const safeX = Math.round(screen.width * 0.045);
  const barY = Math.round(screen.height * 0.875);
  const baseW = Math.round(screen.width * 0.125);
  const totalSpan = Math.round(baseW * 3.1);
  const fraction = durationSec > 0 ? Math.min(1, Math.max(0, targetSec / durationSec)) : 0.5;
  const minCenter = safeX + Math.round(totalSpan / 2);
  const maxCenter = screen.width - safeX - Math.round(totalSpan / 2);
  const centerX = Math.round(Math.min(maxCenter, Math.max(minCenter, screen.width * fraction)));
  const centerY = barY - Math.round(baseW / aspect) - Math.round(screen.height * 0.055);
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

export class PlayerHud {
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
  subtitlePosPct(): number {
    return this.visible && this.carouselOpen ? 68 : 90;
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
          badge: [t.codec?.toUpperCase(), t.channels ? `${t.channels}.0` : null].filter(Boolean).join(" ") || "Audio",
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

  handleKey(key: HudKey, snap: HudSnapshot): HudAction {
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
      if (key === "ok" || key === "right") {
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

  /** Renders the full HUD as ASS events scaled to `screen`. */
  render(screen: HudScreen, snap: HudSnapshot): string {
    const events: string[] = [];
    const { width: W, height: H } = screen;
    const safeX = Math.round(W * 0.045);
    const safeY = Math.round(H * 0.038);
    const accent = ACCENT_ASS[snap.accent];
    const rect = (x: number, y: number, w: number, h: number, color: string, alpha: string): string =>
      `{\\an7\\pos(${Math.round(x)},${Math.round(y)})\\bord0\\shad0\\1c${color}\\1a${alpha}\\p1}m 0 0 l ${Math.round(w)} 0 ${Math.round(w)} ${Math.round(h)} 0 ${Math.round(h)}{\\p0}`;
    const label = (
      align: number,
      x: number,
      y: number,
      size: number,
      color: string,
      text: string,
      bold = false,
    ): string =>
      `{\\an${align}\\pos(${Math.round(x)},${Math.round(y)})\\fs${Math.round(size)}\\b${bold ? 1 : 0}\\bord0\\shad0\\1c${color}}${assText(text)}`;

    // Context pill can appear even while HUD is hidden (e.g. Intro skip).
    const pill = this.contextPill(snap);
    if (pill) {
      const pw = Math.round(W * 0.16);
      const ph = Math.round(H * 0.048);
      const px = W - safeX - pw;
      const py = Math.round(H * (this.visible ? 0.72 : 0.86));
      const focused = this.visible && this.focusZone === "context";
      events.push(rect(px, py, pw, ph, focused ? FOCUS_BG : PILL_BG, focused ? "&H10&" : "&H30&"));
      events.push(label(5, px + pw / 2, py + ph / 2, H * 0.02, focused ? FOCUS_TEXT : TEXT_PRIMARY, pill.label, true));
    }

    // Center feedback toast.
    if (this.feedbackText) {
      const fw = Math.round(W * 0.18);
      const fh = Math.round(H * 0.08);
      const fx = Math.round((W - fw) / 2);
      const fy = Math.round((H - fh) / 2);
      events.push(rect(fx, fy, fw, fh, "&H000000&", "&H55&"));
      events.push(label(5, W / 2, H / 2, H * 0.026, TEXT_PRIMARY, this.feedbackText, true));
    }

    if (!this.visible) return events.join("\n");

    // Top & bottom gradient scrims (stepped ASS bands).
    const topH = Math.round(H * 0.18);
    const botH = Math.round(H * (this.carouselOpen ? 0.38 : 0.25));
    const bands = 6;
    for (let i = 0; i < bands; i += 1) {
      const alpha = Math.round(0x38 + (i / bands) * 0xa8)
        .toString(16)
        .toUpperCase()
        .padStart(2, "0");
      const bh = Math.ceil(topH / bands);
      events.push(rect(0, i * bh, W, bh + 1, "&H000000&", `&H${alpha}&`));
      const by = H - botH + (bands - 1 - i) * Math.ceil(botH / bands);
      events.push(rect(0, by, W, Math.ceil(botH / bands) + 1, "&H000000&", `&H${alpha}&`));
    }

    // Top bar: title, episode badge, series subtitle, live clock & finish time.
    const titleSize = Math.round(H * 0.036);
    const subSize = Math.round(H * 0.021);
    const heading = snap.seriesTitle ?? snap.title;
    const badge = snap.episodeBadge ? `  [${snap.episodeBadge}]` : "";
    events.push(label(7, safeX, safeY, titleSize, TEXT_PRIMARY, `${heading}${badge}`, true));
    if (snap.seriesTitle) {
      events.push(label(7, safeX, safeY + Math.round(titleSize * 1.2), subSize, TEXT_SECONDARY, snap.title));
    }

    const nowClock = formatClock(snap.nowMs);
    const remainRealSec =
      snap.durationSec > 0 ? Math.max(0, (snap.durationSec - snap.positionSec) / Math.max(0.25, snap.speed)) : 0;
    const finishText = snap.durationSec > 0 ? `Endet um ${formatClock(snap.nowMs + remainRealSec * 1000)}` : "";
    events.push(label(9, W - safeX, safeY, Math.round(H * 0.03), TEXT_PRIMARY, nowClock, true));
    if (finishText) {
      events.push(
        label(9, W - safeX, safeY + Math.round(H * 0.036), Math.round(H * 0.018), TEXT_SECONDARY, finishText),
      );
    }

    // Timeline bar.
    const barY = Math.round(H * 0.865);
    const barW = W - 2 * safeX;
    const barH = Math.max(4, Math.round(H * (this.focusZone === "timeline" ? 0.009 : 0.005)));
    const frac = (s: number): number => (snap.durationSec > 0 ? Math.min(1, Math.max(0, s / snap.durationSec)) : 0);
    events.push(rect(safeX, barY, barW, barH, "&HFFFFFF&", "&HB8&"));
    const bufW = Math.round(barW * frac(snap.bufferSec));
    if (bufW > 0) events.push(rect(safeX, barY, bufW, barH, "&HFFFFFF&", "&H90&"));
    const progW = Math.round(barW * frac(snap.positionSec));
    if (progW > 0) events.push(rect(safeX, barY, progW, barH, accent, "&H00&"));
    for (const ch of snap.chapters) {
      if (ch.isNext || ch.startSec <= 0) continue;
      events.push(rect(safeX + Math.round(barW * frac(ch.startSec)), barY, 2, barH, "&H000000&", "&H30&"));
    }
    if (this.focusZone === "timeline") {
      const thumb = Math.round(barH * 2.2);
      events.push(rect(safeX + progW - thumb / 2, barY + barH / 2 - thumb / 2, thumb, thumb, TEXT_PRIMARY, "&H00&"));
    }

    // Time labels under timeline.
    const timeY = barY + barH + Math.round(H * 0.014);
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
      ),
    );
    const rightTime =
      snap.durationSec > 0
        ? `-${formatHudTime(snap.durationSec - snap.positionSec)} / ${formatHudTime(snap.durationSec)}`
        : "";
    if (rightTime) events.push(label(9, W - safeX, timeY, timeSize, TEXT_SECONDARY, rightTime));

    // Control buttons row.
    const btnY = Math.round(H * 0.915);
    const btnH = Math.round(H * 0.045);
    const gap = Math.round(W * 0.008);
    const leftCount = 5;
    let cursorX = safeX;
    for (let i = 0; i < leftCount; i += 1) {
      const ctrl = HUD_CONTROLS[i]!;
      const btnW = Math.round(W * (i === 0 ? 0.09 : 0.068));
      const focused = this.focusZone === "controls" && this.controlIndex === i;
      const text = i === 0 ? (snap.paused ? "▶ Play" : "❚❚ Pause") : ctrl.label;
      events.push(rect(cursorX, btnY, btnW, btnH, focused ? FOCUS_BG : PILL_BG, focused ? "&H08&" : "&H55&"));
      events.push(
        label(
          5,
          cursorX + btnW / 2,
          btnY + btnH / 2,
          Math.round(H * 0.018),
          focused ? FOCUS_TEXT : TEXT_PRIMARY,
          text,
          focused,
        ),
      );
      cursorX += btnW + gap;
    }

    let rightX = W - safeX;
    for (let i = HUD_CONTROLS.length - 1; i >= leftCount; i -= 1) {
      const ctrl = HUD_CONTROLS[i]!;
      const btnW = Math.round(W * (i === 8 ? 0.088 : 0.078));
      rightX -= btnW;
      const focused = this.focusZone === "controls" && this.controlIndex === i;
      events.push(rect(rightX, btnY, btnW, btnH, focused ? FOCUS_BG : PILL_BG, focused ? "&H08&" : "&H55&"));
      events.push(
        label(
          5,
          rightX + btnW / 2,
          btnY + btnH / 2,
          Math.round(H * 0.018),
          focused ? FOCUS_TEXT : TEXT_PRIMARY,
          ctrl.label,
          focused,
        ),
      );
      rightX -= gap;
    }

    // Chapter carousel (optional).
    if (this.carouselOpen) {
      const cards: HudChapter[] = [
        ...snap.chapters,
        ...(snap.hasNextEpisode
          ? [{ title: snap.nextEpisodeTitle ?? "Nächste Episode", startSec: 0, isNext: true }]
          : []),
      ];
      const cw = Math.round(W * 0.145);
      const chH = Math.round(H * 0.095);
      const cGap = Math.round(W * 0.01);
      const cy = barY - chH - Math.round(H * 0.045);
      const startIdx = Math.max(0, Math.min(this.carouselIndex - 2, Math.max(0, cards.length - 5)));
      events.push(
        label(
          7,
          safeX,
          cy - Math.round(H * 0.028),
          Math.round(H * 0.018),
          TEXT_SECONDARY,
          "KAPITEL & ALS NÄCHSTES",
          true,
        ),
      );
      cards.slice(startIdx, startIdx + 6).forEach((card, offset) => {
        const idx = startIdx + offset;
        const x = safeX + offset * (cw + cGap);
        if (x + cw > W - safeX) return;
        const focused = this.focusZone === "carousel" && this.carouselIndex === idx;
        events.push(rect(x, cy, cw, chH, focused ? FOCUS_BG : PILL_BG, focused ? "&H10&" : "&H40&"));
        events.push(
          label(
            7,
            x + Math.round(cw * 0.06),
            cy + Math.round(chH * 0.18),
            Math.round(H * 0.016),
            focused ? FOCUS_TEXT : accent,
            card.isNext ? "ALS NÄCHSTES" : formatHudTime(card.startSec),
            true,
          ),
        );
        events.push(
          label(
            7,
            x + Math.round(cw * 0.06),
            cy + Math.round(chH * 0.52),
            Math.round(H * 0.018),
            focused ? FOCUS_TEXT : TEXT_PRIMARY,
            card.title.slice(0, 22),
            focused,
          ),
        );
      });
    }

    // Right side-panel drawer.
    if (this.panelOpen) {
      const pw = Math.round(W * 0.28);
      const px = W - pw;
      const titles: Record<HudPanelKind, string> = {
        audio: "Audio-Spur",
        subtitles: "Untertitel (CC)",
        settings: "Einstellungen",
      };
      events.push(rect(px, 0, pw, H, "&H101012&", "&H18&"));
      events.push(
        label(7, px + Math.round(pw * 0.07), safeY, Math.round(H * 0.03), TEXT_PRIMARY, titles[this.panelOpen], true),
      );
      events.push(
        label(
          7,
          px + Math.round(pw * 0.07),
          safeY + Math.round(H * 0.04),
          Math.round(H * 0.016),
          TEXT_SECONDARY,
          "▲▼ wählen · OK bestätigen · Zurück schließen",
        ),
      );

      const items = this.panelItems(snap);
      const itemH = Math.round(H * 0.072);
      const itemGap = Math.round(H * 0.012);
      let y = safeY + Math.round(H * 0.095);
      items.forEach((item, idx) => {
        if (y + itemH > H - safeY) return;
        const focused = this.focusZone === "panel" && this.panelIndex === idx;
        events.push(
          rect(
            px + Math.round(pw * 0.05),
            y,
            Math.round(pw * 0.9),
            itemH,
            focused ? FOCUS_BG : item.selected ? "&H363638&" : PILL_BG,
            focused ? "&H08&" : "&H30&",
          ),
        );
        events.push(
          label(
            7,
            px + Math.round(pw * 0.08),
            y + Math.round(itemH * 0.16),
            Math.round(H * 0.019),
            focused ? FOCUS_TEXT : TEXT_PRIMARY,
            item.title.slice(0, 26),
            true,
          ),
        );
        if (item.subtitle) {
          events.push(
            label(
              7,
              px + Math.round(pw * 0.08),
              y + Math.round(itemH * 0.56),
              Math.round(H * 0.015),
              focused ? "&H333333&" : TEXT_SECONDARY,
              item.subtitle.slice(0, 32),
            ),
          );
        }
        events.push(
          label(
            9,
            px + Math.round(pw * 0.92),
            y + Math.round(itemH * 0.18),
            Math.round(H * 0.016),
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
