import type { CatalogImage, CatalogItem, CatalogRowLayout } from "@qouchpotato/protocol";

/** Presentation of catalog items shared by launcher and phone (German texts). */

const BADGE_LABELS: Readonly<Record<string, string>> = {
  // Both players (mpv) put Dolby Vision out as HDR10.
  DV: "Dolby Vision (als HDR10)",
  ATMOS: "Dolby Atmos",
  TRUEHD: "TrueHD",
  CONTROLLER_FULL: "Controller",
  CONTROLLER_PARTIAL: "Controller teilweise",
  INSTALLED: "Installiert",
  NOT_INSTALLED: "Nicht installiert",
  UPDATE_PENDING: "Update ausstehend",
  HEURISTIC: "Vorschlag",
};

/** Text of a badge; unknown ones (newer daemon) are shown as sent. */
export const badgeLabel = (badge: string): string =>
  Object.hasOwn(BADGE_LABELS, badge) ? (BADGE_LABELS[badge] as string) : badge;

/** The subtitle; without one `S2 · F5 – Titel` for episodes. */
export function secondaryTitle(item: CatalogItem): string | null {
  if (item.subtitle) return item.subtitle;
  return item.episode ? `S${item.episode.season} · F${item.episode.episode} – ${item.title}` : null;
}

/** Large title: the series for episodes, otherwise the item itself. */
export const primaryTitle = (item: CatalogItem): string => item.episode?.series || item.title;

/** Accessible name of a card. */
export function itemLabel(item: CatalogItem): string {
  const secondary = secondaryTitle(item);
  return secondary ? `${primaryTitle(item)}, ${secondary}` : primaryTitle(item);
}

export function formatRuntime(minutes: number): string {
  const total = Math.round(minutes);
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h === 0) return `${m} Min.`;
  return m === 0 ? `${h} Std.` : `${h} Std. ${m} Min.`;
}

/** Year, runtime, ratings; for a live stream its viewers and how long it has been running – only what is known. */
export function metaParts(item: CatalogItem): string[] {
  const parts: string[] = [];
  if (item.kind === "stream") {
    const { viewers, started_at } = item.meta ?? {};
    if (typeof viewers === "number") parts.push(`${viewers.toLocaleString("de-DE")} Zuschauer`);
    const minutes = (Date.now() - Date.parse(String(started_at))) / 60_000;
    if (minutes >= 1) parts.push(`seit ${formatRuntime(minutes)}`);
  }
  if (item.year !== undefined) parts.push(String(item.year));
  if (item.runtime_min !== undefined && item.runtime_min > 0) parts.push(formatRuntime(item.runtime_min));
  if (item.rating?.official) parts.push(item.rating.official);
  if (item.rating?.community !== undefined) {
    parts.push(`★ ${item.rating.community.toLocaleString("de-DE", { maximumFractionDigits: 1 })}`);
  }
  return parts;
}

/** What OK on „Abspielen“, `PLAY_PAUSE` and gamepad X do; `null` if the item can only be opened. */
export function primaryAction(item: CatalogItem): { label: string; resume?: boolean } | null {
  if (item.actions.includes("resume")) return { label: "Fortsetzen", resume: true };
  if (item.actions.includes("play")) {
    return { label: item.badges.includes("NOT_INSTALLED") ? "Installieren" : "Abspielen" };
  }
  return null;
}

/** 1–100 while partly watched, `null` otherwise. */
export function progressOf(item: CatalogItem): number | null {
  const pct = item.progress_pct;
  return pct !== undefined && pct > 0 ? Math.min(100, pct) : null;
}

/** Best picture for a card: upright layouts prefer the poster, wide ones the thumbnail. */
export function cardImage(item: CatalogItem, layout: CatalogRowLayout): CatalogImage | null {
  const { poster, thumb, backdrop } = item.images;
  const order =
    layout === "poster"
      ? [poster, thumb, backdrop]
      : layout === "square"
        ? [thumb, poster, backdrop]
        : [thumb, backdrop, poster];
  return order.find((image) => image !== undefined) ?? null;
}
