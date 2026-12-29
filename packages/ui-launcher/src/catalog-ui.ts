import type {
  CatalogImage,
  CatalogItem,
  CatalogMediaStream,
  CatalogRowLayout,
  CatalogSection,
  DashboardRow,
} from "@qouchpotato/ui-core";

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

/** A stream as the viewer reads it: the server's title, else language, codec and channels. */
export function streamText(stream: CatalogMediaStream): string {
  if (stream.title) return stream.title;
  const parts = [stream.language?.toUpperCase(), stream.codec?.toUpperCase()];
  if (stream.channels) parts.push(stream.channels > 2 ? `${stream.channels - 1}.1` : `${stream.channels}.0`);
  return parts.filter(Boolean).join(" ") || "Unbekannt";
}
