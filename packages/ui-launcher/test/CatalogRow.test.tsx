import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { getCurrentFocusKey, setFocus } from "@noriginmedia/norigin-spatial-navigation";
import type { CatalogRowLayout } from "@qouchpotato/ui-core";
import { describe, expect, it, vi } from "vitest";
import { CARD_GAP, CatalogRow, ROW_WINDOW, trackOffset } from "../src/CatalogRow";
import { CARD_SIZE, cardKeyOf, rowKeyOf } from "../src/catalog-ui";
import { makeItem, makeRow } from "./support/catalog";

const items = (n: number) => Array.from({ length: n }, (_, i) => makeItem(String(i)));
const cards = () => screen.getAllByRole("button").map((b) => b.getAttribute("aria-label"));
const names = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `Film ${from + i}`);
const focus = (key: string) => act(async () => void (await setFocus(key)));

function renderRow(row = makeRow("a", items(100))) {
  const onItemFocus = vi.fn();
  const onItemPress = vi.fn();
  const utils = render(<CatalogRow row={row} onItemFocus={onItemFocus} onItemPress={onItemPress} />);
  const rowKey = rowKeyOf(row);
  return { ...utils, row, rowKey, onItemFocus, onItemPress, keyOf: (i: number) => cardKeyOf(rowKey, `jellyfin:${i}`) };
}

describe("CatalogRow", () => {
  it(`renders only the focused card and ${ROW_WINDOW} cards on each side`, async () => {
    const { keyOf, onItemFocus, rowKey } = renderRow();
    expect(cards()).toEqual(names(0, 8));
    await focus(keyOf(8));
    expect(cards()).toEqual(names(0, 16));
    await focus(keyOf(16));
    expect(cards()).toEqual(names(8, 24));
    expect(onItemFocus).toHaveBeenLastCalledWith(expect.objectContaining({ id: "jellyfin:16" }), rowKey);

    // Skipped cards are replaced by padding: every card keeps its place in the track.
    const step = CARD_SIZE.poster.w + CARD_GAP;
    const { style } = screen.getByTestId("row-track");
    expect(Number.parseFloat(style.paddingLeft)).toBeCloseTo(8 * step);
    expect(Number.parseFloat(style.paddingRight)).toBeCloseTo((100 - 25) * step);
    expect(style.transform).toBe(`translateX(-${16 * step}rem)`);
  });

  it("scrolls no further than the end of the row", () => {
    expect(trackOffset(0, 10, 10, 50)).toBe(0);
    expect(trackOffset(2, 10, 10, 50)).toBeCloseTo(2 * (10 + CARD_GAP));
    expect(trackOffset(9, 10, 10, 50)).toBeCloseTo(10 * (10 + CARD_GAP) - CARD_GAP - 50);
    expect(trackOffset(2, 3, 10, 50)).toBe(0); // everything fits
  });

  it("returns to the card that was focused last", async () => {
    const { keyOf, rowKey } = renderRow();
    await focus(keyOf(3));
    await focus("SN:ROOT");
    await focus(rowKey);
    expect(getCurrentFocusKey()).toBe(keyOf(3));
  });

  it("follows the focused card when the row changes", async () => {
    const { keyOf, rerender, onItemFocus, onItemPress } = renderRow();
    await focus(keyOf(5));
    rerender(
      <CatalogRow row={makeRow("a", items(100).slice(5))} onItemFocus={onItemFocus} onItemPress={onItemPress} />,
    );
    expect(getCurrentFocusKey()).toBe(keyOf(5));
    expect(cards()).toEqual(names(5, 13));
  });

  it("opens the pressed item and marks guessed rows", () => {
    const { onItemPress } = renderRow(makeRow("next", items(2), { heuristic: true }));
    expect(screen.getByRole("heading", { name: /Reihe next Vorschlag/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Film 1" }));
    expect(onItemPress).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "jellyfin:1" }));
  });

  it.each(["poster", "landscape", "hero", "square"] satisfies CatalogRowLayout[])("sizes %s cards", (layout) => {
    renderRow(makeRow("x", items(1), { layout }));
    const card = screen.getByRole("button", { name: "Film 0" }).firstElementChild as HTMLElement;
    expect([card.style.width, card.style.height]).toEqual([`${CARD_SIZE[layout].w}rem`, `${CARD_SIZE[layout].h}rem`]);
  });
});

describe("MediaCard", () => {
  it("names episodes, shows progress, live badge and the avatars of the accounts", () => {
    const account = (id: string, name: string) => ({ id, provider: "jellyfin" as const, name });
    renderRow(
      makeRow(
        "x",
        [
          makeItem("e", {
            kind: "episode",
            title: "Pilot",
            episode: { series: "Ozark", season: 1, episode: 2 },
            progress_pct: 40.4,
            badges: ["LIVE", "HDR"],
            accounts: [account("1", "Anna Berg"), account("2", "Ben"), account("3", "Cem"), account("4", "Dana")],
          }),
        ],
        { layout: "landscape" },
      ),
    );
    const card = screen.getByRole("button", { name: "Ozark, S1 · F2 – Pilot" });
    expect(within(card).getByRole("progressbar")).toHaveAttribute("aria-valuenow", "40");
    expect(within(card).getByText("LIVE")).toBeInTheDocument();
    expect(within(card).queryByText("HDR")).toBeNull(); // only in the hero and the details
    expect(within(card).getByTestId("avatar-stack")).toHaveTextContent("ABBC+1");
  });

  it("falls back to the title when the poster cannot be loaded", () => {
    const { container } = renderRow(makeRow("x", [makeItem("0", { images: { poster: { url: "/p.jpg" } } })]));
    const image = container.querySelector<HTMLImageElement>('img[src="/p.jpg"]');
    expect(screen.queryByText("Film 0")).toBeNull(); // a poster names itself
    fireEvent.error(image as HTMLImageElement);
    expect(screen.getByText("Film 0")).toBeInTheDocument();
    expect(container.querySelector("img")).toBeNull();
  });
});
