import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { type DaemonClient, InputGate } from "@qouchpotato/ui-core";
import type { Ambient } from "./useAmbient";

/** The picture has to be on screen for a moment before everything else disappears. */
const MIN_IDLE_MS = 1000;
/** The daemon only needs to know roughly when somebody touched something. */
const ACTIVITY_REPORT_MS = 5000;

export interface Cinema {
  /** The menu is hidden, only the trailer is visible. */
  active: boolean;
  gate: InputGate;
}

/**
 * Cinema mode: without an input the menu disappears while a trailer plays. The next input only brings it back.
 * `idleMs` 0 switches it off.
 */
export function useCinema(options: {
  client: DaemonClient;
  playing: boolean;
  idleMs: number;
  /** The screensaver hides the menu as well and shares the gate. */
  ambient: Ambient;
}): Cinema {
  const { client, idleMs, ambient } = options;
  const [active, setActive] = useState(false);
  const rearm = useRef<(() => void) | null>(null);
  const reportedAt = useRef(Number.NEGATIVE_INFINITY);
  const live = useRef({ client, ambient });
  live.current = { client, ambient };

  const onActivity = useCallback(() => {
    rearm.current?.();
    // A gamepad does not count as input for Windows.
    const now = performance.now();
    if (now - reportedAt.current < ACTIVITY_REPORT_MS) return;
    reportedAt.current = now;
    live.current.client.reportActivity();
  }, []);
  const onReveal = (): void => {
    setActive(false);
    live.current.ambient.dismiss();
  };
  const [gate] = useState(() => new InputGate({ onReveal, onActivity }));
  useEffect(() => gate.start(), [gate]);

  const waiting = options.playing && idleMs > 0;
  useEffect(() => {
    if (!waiting) return;
    let timer: number | undefined;
    const arm = (): void => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setActive(true), Math.max(idleMs, MIN_IDLE_MS));
    };
    rearm.current = arm;
    arm();
    return () => {
      window.clearTimeout(timer);
      rearm.current = null;
      setActive(false);
    };
  }, [waiting, idleMs]);

  // Together with the picture that hides (or shows) the menu: no key may slip through in between.
  useLayoutEffect(() => {
    if (!active) return;
    const root = document.documentElement;
    root.dataset["cinema"] = "on";
    return () => {
      delete root.dataset["cinema"];
    };
  }, [active]);
  const saver = ambient.active;
  useLayoutEffect(() => {
    if (!active && !saver) return;
    gate.close();
    // The TV remote ends the screensaver through the daemon and may still send its key here.
    return () => gate.open(saver);
  }, [active, saver, gate]);

  return { active, gate };
}
