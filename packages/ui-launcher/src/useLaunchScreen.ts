import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CatalogItem } from "@qouchpotato/ui-core";

/**
 * When the loading screen of a title is there: from the press on „Abspielen“ until its player covers the launcher.
 * The daemon answers as soon as the player has been told what to play, but that only opens its window with the first
 * picture. So the screen stays behind it for a while, unless the launcher is back in front (ended, or failed).
 */

/** Longest wait for the first picture after the start was accepted. */
export const LAUNCH_COVER_MS = 30_000;
/** Accepted, but no app took the screen. */
export const LAUNCH_IDLE_MS = 4_000;

export interface LaunchScreen {
  /** What is starting; `null`: no loading screen. */
  item: CatalogItem | null;
  show: (item: CatalogItem) => void;
  /** The daemon has started it. */
  started: () => void;
  hide: () => void;
}

/** `inFront`: the launcher is the active app. */
export function useLaunchScreen(inFront: boolean): LaunchScreen {
  const [item, setItem] = useState<CatalogItem | null>(null);
  const [accepted, setAccepted] = useState(false);

  const show = useCallback((next: CatalogItem) => {
    setItem(next);
    setAccepted(false);
  }, []);
  const started = useCallback(() => setAccepted(true), []);
  const hide = useCallback(() => setItem(null), []);

  // While the request runs the screen stays in any case: it always ends, at the latest with its timeout.
  useEffect(() => {
    if (!item || !accepted) return;
    const timer = window.setTimeout(hide, inFront ? LAUNCH_IDLE_MS : LAUNCH_COVER_MS);
    return () => window.clearTimeout(timer);
  }, [item, accepted, inFront, hide]);

  const wasInFront = useRef(inFront);
  useEffect(() => {
    const returned = inFront && !wasInFront.current;
    wasInFront.current = inFront;
    if (returned) hide();
  }, [inFront, hide]);

  return useMemo(() => ({ item, show, started, hide }), [item, show, started, hide]);
}
