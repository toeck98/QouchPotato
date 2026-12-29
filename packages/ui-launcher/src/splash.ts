/** The launch screen of `index.html`. */

/** Since the page was opened: long enough that the animation does not just flash by. */
export const SPLASH_MIN_MS = 700;
export const SPLASH_FADE_MS = 400;
/** Without a daemon the launcher itself has to say so. */
export const SPLASH_MAX_MS = 8000;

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
