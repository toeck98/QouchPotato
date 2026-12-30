/** The launch screen of `index.html`. */

/** Since the page was opened: long enough that the animation does not just flash by. */
export const SPLASH_MIN_MS = 700;
export const SPLASH_FADE_MS = 400;
/** Without a daemon the launcher itself has to say so. */
export const SPLASH_MAX_MS = 8000;

/** How long the first page may wait for the settings before it counts as ready without them. */
export const UI_READY_SETTINGS_GRACE_MS = 3000;
/** A covered or hidden window may paint no frames at all. */
export const PAINT_FALLBACK_MS = 500;

/**
 * Calls `callback` once, after what was just rendered is on the screen (two animation frames) and not before
 * `delayMs`. Returns a function that cancels it.
 */
export function afterPaint(callback: () => void, delayMs = 0): () => void {
  let done = false;
  let frame = 0;
  let fallback = 0;
  const run = (): void => {
    if (done) return;
    done = true;
    callback();
  };
  const delay = window.setTimeout(() => {
    fallback = window.setTimeout(run, PAINT_FALLBACK_MS);
    frame = window.requestAnimationFrame(() => {
      frame = window.requestAnimationFrame(run);
    });
  }, delayMs);
  return () => {
    done = true;
    window.clearTimeout(delay);
    window.clearTimeout(fallback);
    window.cancelAnimationFrame(frame);
  };
}

/** Fades the launch screen out and removes it; calling it again does nothing. */
export function dismissSplash(sinceOpen = performance.now()): void {
  const splash = document.getElementById("qp-splash");
  if (!splash || splash.dataset["leaving"]) return;
  splash.dataset["leaving"] = "true";
  window.setTimeout(
    () => {
      splash.classList.add("qp-splash-out");
      window.setTimeout(() => splash.remove(), SPLASH_FADE_MS);
    },
    Math.max(0, SPLASH_MIN_MS - sinceOpen),
  );
}
