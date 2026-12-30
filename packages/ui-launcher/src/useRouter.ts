import { useCallback, useRef, useState } from "react";
import { doesFocusableExist, getCurrentFocusKey, setFocus } from "@noriginmedia/norigin-spatial-navigation";
import type { CatalogItem, CatalogSection } from "@qouchpotato/ui-core";
import type { CacheView } from "./CachePage";
import type { NavTarget } from "./catalog-ui";
import type { SettingsTab } from "./SettingsPage";
import { navKeyOf } from "./TopNav";

/**
 * Router stack of the launcher. Pages (sections and settings) replace each other above the start section; details,
 * Bluetooth, system, the photo gallery and the cache submenus lie on top of the page, which stays mounted underneath
 * and keeps its rows and position.
 */
export type PageRoute = { name: CatalogSection } | { name: "settings"; tab?: SettingsTab };
export type OverlayRoute =
  | { name: "details"; item: CatalogItem }
  | { name: "bluetooth" }
  | { name: "system" }
  | { name: "gallery" }
  | { name: "cache"; view: CacheView };

type OverlayEntry = OverlayRoute & {
  /** Focused again when the overlay is closed. */
  returnFocus: string;
};

interface RouterState {
  /** Section the launcher starts with; BACK never leaves it. */
  root: CatalogSection;
  /** Page above the root (`null`: the root itself is shown). */
  page: PageRoute | null;
  overlays: readonly OverlayEntry[];
}

/** Focuses `key` after the pending render, or `fallback` if it is gone by then. */
export function focusLater(key: string, fallback?: string): void {
  window.setTimeout(() => {
    void setFocus(doesFocusableExist(key) || fallback === undefined ? key : fallback);
  }, 0);
}

/** Entry point of a page: the first app on „Start“, otherwise its navigation entry (rows may still be loading). */
const entryKeyOf = (target: NavTarget): string => (target === "home" ? "TILE_YOUTUBE" : navKeyOf(target));

export interface Router {
  page: PageRoute;
  overlay: OverlayRoute | null;
  /** Shows a page (closes all overlays). */
  navigate: (page: PageRoute) => void;
  /** Opens an overlay; `returnFocus` defaults to the element that is focused now. */
  open: (overlay: OverlayRoute, returnFocus?: string) => void;
  /** Goes one step back; `false` if the start section is reached already. */
  back: () => boolean;
  /** Changes the start section; only takes effect visibly while the user has not gone anywhere yet. */
  setRoot: (root: CatalogSection) => void;
}

export function useRouter(): Router {
  const [state, setState] = useState<RouterState>({ root: "home", page: null, overlays: [] });
  const live = useRef(state);
  const commit = useCallback((next: RouterState): void => {
    live.current = next;
    setState(next);
  }, []);
  const touched = useRef(false);

  const navigate = useCallback(
    (page: PageRoute): void => {
      touched.current = true;
      const { root } = live.current;
      commit({ root, page: page.name === root ? null : page, overlays: [] });
    },
    [commit],
  );

  const open = useCallback(
    (overlay: OverlayRoute, returnFocus = getCurrentFocusKey()): void => {
      touched.current = true;
      const { overlays } = live.current;
      if (overlays.at(-1)?.name === overlay.name) return;
      commit({ ...live.current, overlays: [...overlays, { ...overlay, returnFocus }] });
    },
    [commit],
  );

  const back = useCallback((): boolean => {
    const { root, page, overlays } = live.current;
    const top = overlays.at(-1);
    if (top) {
      commit({ ...live.current, overlays: overlays.slice(0, -1) });
      focusLater(top.returnFocus, entryKeyOf(page?.name ?? root));
      return true;
    }
    if (!page) return false;
    commit({ root, page: null, overlays: [] });
    focusLater(entryKeyOf(root), navKeyOf(root));
    return true;
  }, [commit]);

  const setRoot = useCallback(
    (root: CatalogSection): void => {
      if (touched.current || root === live.current.root) return;
      commit({ ...live.current, root });
      focusLater(entryKeyOf(root), navKeyOf(root));
    },
    [commit],
  );

  return {
    page: state.page ?? { name: state.root },
    overlay: state.overlays.at(-1) ?? null,
    navigate,
    open,
    back,
    setRoot,
  };
}
