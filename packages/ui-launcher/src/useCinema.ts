import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { type DaemonClient, InputGate } from "@qouchpotato/ui-core";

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
export function useCinema(options: { client: DaemonClient; playing: boolean; idleMs: number }): Cinema {
  const { client, idleMs } = options;
  const [active, setActive] = useState(false);
  const rearm = useRef<(() => void) | null>(null);
  const reportedAt = useRef(Number.NEGATIVE_INFINITY);
  const live = useRef(client);
  live.current = client;

  const onActivity = useCallback(() => {
    rearm.current?.();
    // A gamepad does not count as input for Windows.
    const now = performance.now();
    if (now - reportedAt.current < ACTIVITY_REPORT_MS) return;
    reportedAt.current = now;
    live.current.reportActivity();
  }, []);
  const [gate] = useState(() => new InputGate({ onReveal: () => setActive(false), onActivity }));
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
    gate.close();
    return () => {
      delete root.dataset["cinema"];
      gate.open();
    };
  }, [active, gate]);

  return { active, gate };
}
