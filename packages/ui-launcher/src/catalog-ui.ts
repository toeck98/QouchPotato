import type { CatalogImage, CatalogItem, CatalogRowLayout, CatalogSection, DashboardRow } from "@qouchpotato/ui-core";

/** Presentation helpers for catalog items (German texts, sizes, focus keys). */

export type NavTarget = CatalogSection | "settings";

export const NAV_ITEMS: readonly { id: NavTarget; label: string }[] = [
  { id: "home", label: "Start" },
  { id: "movies", label: "Filme" },
  { id: "series", label: "Serien" },
  { id: "games", label: "Spiele" },
  { id: "live", label: "Live" },
  { id: "music", label: "Musik" },
  { id: "photos", label: "Fotos" },
  { id: "settings", label: "Einstellungen" },
];

const BADGE_LABELS: Readonly<Record<string, string>> = {
  DV: "Dolby Vision",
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

/** `S2 · F5 – Titel` for episodes, otherwise the subtitle. */
export function secondaryTitle(item: CatalogItem): string | null {
  if (item.episode) return `S${item.episode.season} · F${item.episode.episode} – ${item.title}`;
  return item.subtitle || null;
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

/** Year, runtime, official and community rating – only what is known. */
export function metaParts(item: CatalogItem): string[] {
  const parts: string[] = [];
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

export const backdropOf = (item: CatalogItem | null): CatalogImage | null =>
  item?.images.backdrop ?? item?.images.thumb ?? null;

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

/** Card sizes in rem (1rem = 1/120 of the screen width). */
export const CARD_SIZE: Readonly<Record<CatalogRowLayout, { w: number; h: number }>> = {
  poster: { w: 13, h: 19.5 },
  landscape: { w: 24, h: 13.5 },
  hero: { w: 36, h: 20.25 },
  square: { w: 15, h: 15 },
};

export const rowKeyOf = (row: Pick<DashboardRow, "provider" | "id">): string => `ROW_${row.provider}_${row.id}`;
export const cardKeyOf = (rowKey: string, itemId: string): string => `CARD_${rowKey}_${itemId}`;
