import { memo, type ReactNode, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { FocusContext, useFocusable } from "@noriginmedia/norigin-spatial-navigation";
import type { CatalogItem, DashboardRow } from "@qouchpotato/ui-core";
import { CARD_SIZE, cardKeyOf, rowKeyOf } from "./catalog-ui";
import { MediaCard } from "./MediaCard";

/** Cards rendered on each side of the focused one. */
export const ROW_WINDOW = 8;
/** Gap between two cards (rem). */
export const CARD_GAP = 1.4;
/** Title plus the vertical padding that leaves room for the focus ring (rem). */
const ROW_CHROME = 6;
/** Visible track width until it has been measured (rem). */
const DEFAULT_TRACK_WIDTH = 112;

/** Total height of a row; fixed, so rows can be scrolled and skipped without measuring them. */
export const rowHeight = (cardHeight: number): number => cardHeight + ROW_CHROME;

/** Horizontal scroll (rem): keeps the focused card at the left edge until the end of the row is visible. */
export function trackOffset(index: number, count: number, cardWidth: number, trackWidth: number): number {
  const step = cardWidth + CARD_GAP;
  const end = Math.max(0, count * step - CARD_GAP - trackWidth);
  return Math.min(index * step, end);
}

export interface FocusRowProps<T> {
  rowKey: string;
  title: string;
  /** Small note next to the title. */
  hint?: string;
  items: readonly T[];
  idOf: (item: T) => string;
  cardWidth: number;
  cardHeight: number;
  renderCard: (item: T, onFocus: () => void) => ReactNode;
  /** A card of this row received the focus. */
  onItemFocus?: (item: T) => void;
}

/**
 * Horizontal row: remembers its last focused card, scrolls by `translateX` and renders only the cards around the
 * focused one (the others are replaced by padding, so positions stay stable).
 */
export function FocusRow<T>({
  rowKey,
  title,
  hint,
  items,
  idOf,
  cardWidth,
  cardHeight,
  renderCard,
  onItemFocus,
}: FocusRowProps<T>) {
  const { ref, focusKey } = useFocusable<object, HTMLElement>({ focusKey: rowKey, saveLastFocusedChild: true });
  const [focused, setFocused] = useState<{ id: string; index: number } | null>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const [trackWidth, setTrackWidth] = useState(DEFAULT_TRACK_WIDTH);

  useLayoutEffect(() => {
    const measure = (): void => {
      const px = trackRef.current?.clientWidth ?? 0;
      const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      if (px > 0) setTrackWidth(px / rem);
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);

  // After a refresh the focused card may have moved (or be gone: stay at its position).
  const moved = focused ? items.findIndex((item) => idOf(item) === focused.id) : 0;
  const index = Math.max(0, moved >= 0 ? moved : Math.min(focused?.index ?? 0, items.length - 1));
  const first = Math.max(0, index - ROW_WINDOW);
  const visible = items.slice(first, index + ROW_WINDOW + 1);
  const step = cardWidth + CARD_GAP;
  const after = Math.max(0, items.length - first - visible.length);

  return (
    <FocusContext.Provider value={focusKey}>
      <section
        ref={ref}
        aria-label={title}
        data-testid={`row-${rowKey}`}
        className="qp-row flex flex-col"
        style={{ height: `${rowHeight(cardHeight)}rem`, containIntrinsicSize: `auto ${rowHeight(cardHeight)}rem` }}
      >
        <h2 className="flex h-[3rem] items-center gap-[1rem] text-[1.6rem] font-bold">
          {title}
          {hint && " "}
          {hint && <span className="text-[1.1rem] font-semibold text-slate-400">{hint}</span>}
        </h2>
        <div ref={trackRef} className="py-[1.5rem]">
          <div
            data-testid="row-track"
            className="qp-scroll flex w-max"
            style={{
              gap: `${CARD_GAP}rem`,
              paddingLeft: `${first * step}rem`,
              paddingRight: `${after * step}rem`,
              transform: `translateX(-${trackOffset(index, items.length, cardWidth, trackWidth)}rem)`,
            }}
          >
            {visible.map((item, i) =>
              renderCard(item, () => {
                setFocused({ id: idOf(item), index: first + i });
                onItemFocus?.(item);
              }),
            )}
          </div>
        </div>
      </section>
    </FocusContext.Provider>
  );
}

/**
 * Card identity within a row. Personal rows may hold the same item once per account, so only repeated ids are
 * qualified with the account.
 */
function cardIds(items: readonly CatalogItem[]): (item: CatalogItem) => string {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const { id } of items) (seen.has(id) ? repeated : seen).add(id);
  return (item) => (repeated.has(item.id) ? `${item.id}@${item.accounts?.[0]?.id ?? ""}` : item.id);
}

export interface CatalogRowProps {
  row: DashboardRow;
  onItemFocus: (item: CatalogItem, rowKey: string) => void;
  onItemPress: (item: CatalogItem) => void;
}

/** A dashboard row of the media catalog. */
export const CatalogRow = memo(function CatalogRow({ row, onItemFocus, onItemPress }: CatalogRowProps) {
  const rowKey = rowKeyOf(row);
  const { w, h } = CARD_SIZE[row.layout];
  const handleFocus = useCallback((item: CatalogItem) => onItemFocus(item, rowKey), [onItemFocus, rowKey]);
  const idOf = useMemo(() => cardIds(row.items), [row.items]);
  return (
    <FocusRow
      rowKey={rowKey}
      title={row.title}
      {...(row.heuristic ? { hint: "Vorschlag" } : {})}
      items={row.items}
      idOf={idOf}
      cardWidth={w}
      cardHeight={h}
      onItemFocus={handleFocus}
      renderCard={(item, onFocus) => (
        <MediaCard
          key={idOf(item)}
          item={item}
          layout={row.layout}
          focusKey={cardKeyOf(rowKey, idOf(item))}
          onFocus={onFocus}
          onPress={() => onItemPress(item)}
        />
      )}
    />
  );
});
