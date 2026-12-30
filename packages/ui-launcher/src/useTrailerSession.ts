import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type DaemonClient, type PreviewReport, reportPreview, type Settings } from "@qouchpotato/ui-core";
import type { TrailerSession, TrailerStatus } from "./TrailerLayer";
import type { SystemState } from "./types";
import type { Ambient } from "./useAmbient";
import { type Cinema, useCinema } from "./useCinema";

export interface Trailers {
  /** For the page on screen; `null` = no trailers now. */
  session: TrailerSession | null;
  status: TrailerStatus | null;
  sound: boolean;
  /** Switches the sound of the running trailer; `false`: there is none, or it is silent anyway. */
  toggleSound: () => boolean;
  /** Until the user switches the sound on again, or an app has been on screen. */
  mute: () => void;
  cinema: Cinema;
}

const usePageVisible = (): boolean => {
  const [visible, setVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const update = (): void => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return visible;
};

/**
 * Trailers of the launcher as a whole: whether they may run, and the sound, which stays switched on from card to card
 * until an app or the screensaver starts.
 */
export function useTrailerSession(options: {
  client: DaemonClient;
  settings: Settings | null;
  state: SystemState | null;
  /** Something covers the cards. */
  covered: boolean;
  /** Something is open beside the cards that must not disappear. */
  busy: boolean;
  ambient: Ambient;
}): Trailers {
  const { client, settings, state, busy, ambient } = options;
  const covered = options.covered || ambient.active;
  const trailers = settings?.trailers;
  const startMuted = trailers?.start_muted ?? true;
  const cinemaSound = trailers?.cinema_sound ?? false;
  const debounceMs = trailers?.debounce_ms ?? 3000;
  const visible = usePageVisible();
  const inFront = visible && state?.active_app === "launcher";
  // Older daemons do not report the feature and have no route for it.
  const available = trailers?.enabled === true && state?.trailers !== undefined && state.trailers.phase !== "disabled";

  const [wanted, setWanted] = useState<boolean | null>(null);
  const left = !inFront || ambient.active;
  useEffect(() => {
    if (left) setWanted(null);
  }, [left]);
  const [status, setStatus] = useState<TrailerStatus | null>(null);
  const shown = available && inFront && !covered;
  const cinema = useCinema({
    client,
    playing: shown && status?.phase === "playing" && !busy,
    idleMs: (trailers?.cinema_idle_s ?? 6) * 1000,
    ambient,
  });
  // Whatever the user chose by hand wins over both settings.
  const sound = wanted ?? (!startMuted || (cinemaSound && cinema.active));

  const session = useMemo<TrailerSession | null>(
    () => (shown ? { client, debounceMs, sound, onStatus: setStatus } : null),
    [shown, client, debounceMs, sound],
  );

  const phase = cinema.active ? "cinema" : (status?.phase ?? "idle");
  const itemId = phase === "idle" ? null : (status?.itemId ?? null);
  const muted = status?.audible !== true;
  const reported = useRef("");
  useEffect(() => {
    const report: PreviewReport = { phase, item_id: itemId, muted: phase === "idle" || muted };
    const text = JSON.stringify(report);
    if (text === reported.current || (reported.current === "" && phase === "idle")) return;
    reported.current = text;
    reportPreview(client, report);
  }, [client, phase, itemId, muted]);

  const live = useRef({ sound, status });
  live.current = { sound, status };
  const toggleSound = useCallback((): boolean => {
    const { status: now, sound: on } = live.current;
    if (now?.phase !== "playing" || !now.hasAudio) return false;
    setWanted(!on);
    return true;
  }, []);
  const mute = useCallback(() => setWanted(false), []);
  return { session, status, sound, toggleSound, mute, cinema };
}
