import type { CatalogItem, CatalogResponse, TrailerLoadScope } from "@qouchpotato/protocol";
import { type TrailerTitle, titleOf } from "./trailer-resolver.js";

/** Which trailers matter most: the closer a card is to being seen, the earlier. */

/**
 * 0 the focused card, 1 first cards of every row on the start page, 2 the rest of the start page, 3 other sections and
 * the view of a single account, 4 stock for accounts that are not shown right now.
 */
export type TrailerPriority = 0 | 1 | 2 | 3 | 4;

export interface WantedTrailer {
  title: TrailerTitle;
  priority: TrailerPriority;
  /** Cards that show this trailer. */
  items: string[];
}

export interface TrailerViews {
  home: CatalogResponse;
  /** Visible after one more step: films, shows, games, account filter. */
  sections: readonly CatalogResponse[];
  /** Not reachable without switching the account. */
  stock: readonly CatalogResponse[];
}

const FIRST_CARDS = 3;
/** Rows that hold a whole library: far more than anybody looks at. */
const LIBRARY_ROW = /^steam_library_/;

export interface TrailerPlanOptions {
  /** `visible`: no whole libraries and no stock; their trailers are loaded once their card is looked at. */
  scope?: TrailerLoadScope;
  /** Titles somebody is waiting for: planned even if only a library or the stock has them. */
  keep?: ReadonlySet<string>;
}

/** Every title once with its best priority; within a priority the accounts take turns. */
export function planTrailers(
  views: TrailerViews,
  { scope = "visible", keep = new Set() }: TrailerPlanOptions = {},
): WantedTrailer[] {
  const wanted = new Map<string, WantedTrailer>();
  const add = (item: CatalogItem, priority: TrailerPriority): void => {
    // E36: every account of the card turned them off.
    if (item.meta?.["trailers_enabled"] === "false") return;
    const title = titleOf(item);
    if (!title) return;
    const known = wanted.get(title.id);
    if (!known) {
      wanted.set(title.id, { title, priority, items: [item.id] });
      return;
    }
    if (!known.items.includes(item.id)) known.items.push(item.id);
    known.title.accounts = [...new Set([...known.title.accounts, ...title.accounts])];
  };
  // Best priority first: a title keeps the first one it gets.
  for (const row of views.home.rows) for (const item of row.items.slice(0, FIRST_CARDS)) add(item, 1);
  for (const row of views.home.rows) for (const item of row.items.slice(FIRST_CARDS)) add(item, 2);
  const all = scope === "all";
  const kept = (item: CatalogItem): boolean => keep.has(titleOf(item)?.id ?? "");
  for (const view of views.sections) {
    for (const row of view.rows) {
      const library = LIBRARY_ROW.test(row.id);
      for (const item of row.items) if (all || !library || kept(item)) add(item, 3);
    }
  }
  for (const view of views.stock) {
    for (const row of view.rows) for (const item of row.items) if (all || kept(item)) add(item, 4);
  }
  return takeTurns([...wanted.values()]);
}

function takeTurns(all: readonly WantedTrailer[]): WantedTrailer[] {
  const turns = new Map<string, number>();
  return all
    .map((wanted, index) => {
      const { provider, accounts } = wanted.title;
      const group = `${wanted.priority}|${provider}|${accounts[0] ?? ""}`;
      const turn = turns.get(group) ?? 0;
      turns.set(group, turn + 1);
      return { wanted, turn, index };
    })
    .sort((a, b) => a.wanted.priority - b.wanted.priority || a.turn - b.turn || a.index - b.index)
    .map(({ wanted }) => wanted);
}
