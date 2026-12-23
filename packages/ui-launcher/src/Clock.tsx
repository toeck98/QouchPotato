import { memo, useEffect, useState } from "react";

/** `HH:MM` in German locale. */
export function formatClock(date: Date): string {
  return date.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
}

/**
 * Self-updating clock. It owns its tick state, so only this tiny component re-renders each second
 * instead of the whole launcher tree (`App`). It only commits to the DOM when the displayed minute changes.
 */
export const Clock = memo(function Clock({ className }: { className?: string }) {
  const [text, setText] = useState(() => formatClock(new Date()));
  useEffect(() => {
    const t = window.setInterval(() => setText(formatClock(new Date())), 1000);
    return () => window.clearInterval(t);
  }, []);
  return <div className={className}>{text}</div>;
});
