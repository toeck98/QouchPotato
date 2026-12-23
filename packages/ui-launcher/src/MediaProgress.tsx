import { memo, useEffect, useState } from "react";
import type { MediaState } from "./types";

export function fmtTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/**
 * Position the player is at right now: the daemon only broadcasts on state/seek changes, so the UI advances
 * `position_sec` by `(now - position_at) * playback_rate` itself. Clamped to `[0, duration]` when known.
 */
export function interpolatePosition(media: MediaState, nowMs: number): number {
  let pos = media.position_sec;
  const at = media.position_at ? Date.parse(media.position_at) : Number.NaN;
  if (media.playback_rate > 0 && Number.isFinite(at)) {
    pos += Math.max(0, (nowMs - at) / 1000) * media.playback_rate;
  }
  if (media.duration_sec > 0) pos = Math.min(pos, media.duration_sec);
  return Math.max(0, pos);
}

/** Progress bar + time label. Ticks every second on its own (only while time is actually advancing). */
export const MediaProgress = memo(function MediaProgress({ media }: { media: MediaState }) {
  const [now, setNow] = useState(() => Date.now());
  const advancing = media.playback_rate > 0 && media.position_at !== null;
  useEffect(() => {
    setNow(Date.now());
    if (!advancing) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [advancing, media.position_sec, media.position_at]);

  const pos = interpolatePosition(media, now);
  const pct = media.duration_sec > 0 ? Math.min(100, (pos / media.duration_sec) * 100) : 0;
  return (
    <>
      <div className="mt-[0.8rem] h-[0.5rem] overflow-hidden rounded-full bg-white/10">
        <div className="h-full bg-indigo-400" style={{ width: `${pct}%` }} />
      </div>
      <div className="mt-[0.4rem] text-[1.1rem] tabular-nums text-slate-400">
        {fmtTime(pos)} / {fmtTime(media.duration_sec)}
      </div>
    </>
  );
});
