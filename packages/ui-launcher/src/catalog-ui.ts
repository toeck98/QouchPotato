import type { CatalogImage, CatalogItem, CatalogRowLayout, CatalogSection, DashboardRow } from "@qouchpotato/ui-core";

export {
  badgeLabel,
  cardImage,
  formatRuntime,
  itemLabel,
  metaParts,
  primaryAction,
  primaryTitle,
  progressOf,
  secondaryTitle,
} from "@qouchpotato/ui-core";

/** Launcher specific presentation of catalog items (navigation, sizes, focus keys). */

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

export const backdropOf = (item: CatalogItem | null): CatalogImage | null =>
  item?.images.backdrop ?? item?.images.thumb ?? null;

/** Card sizes in rem (1rem = 1/120 of the screen width). */
export const CARD_SIZE: Readonly<Record<CatalogRowLayout, { w: number; h: number }>> = {
  poster: { w: 13, h: 19.5 },
  landscape: { w: 24, h: 13.5 },
  hero: { w: 36, h: 20.25 },
  square: { w: 15, h: 15 },
};

export const rowKeyOf = (row: Pick<DashboardRow, "provider" | "id">): string => `ROW_${row.provider}_${row.id}`;
export const cardKeyOf = (rowKey: string, itemId: string): string => `CARD_${rowKey}_${itemId}`;
