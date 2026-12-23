/**
 * Own module so tests can replace it. After an update the PWA must not keep running the old shell: ask a waiting
 * service worker to take over (`SKIP_WAITING`, handled in `public/sw.js`), give it a moment to become the
 * controller, then reload (navigations are network-first, so the reload fetches the new app).
 */
const CONTROLLER_WAIT_MS = 1500;

export function reloadPage(): void {
  window.location.reload();
}

export async function reloadForUpdate(reload: () => void = reloadPage): Promise<void> {
  try {
    const sw = navigator.serviceWorker;
    const registration = sw ? await sw.getRegistration() : undefined;
    if (sw && registration) {
      await registration.update().catch(() => undefined);
      const waiting =
        registration.waiting ?? (registration.installing?.state === "installed" ? registration.installing : null);
      if (waiting) {
        const changed = new Promise<void>((resolve) => {
          sw.addEventListener("controllerchange", () => resolve(), { once: true });
          setTimeout(resolve, CONTROLLER_WAIT_MS);
        });
        waiting.postMessage({ type: "SKIP_WAITING" });
        await changed;
      }
    }
  } catch {
    /* a missing / failing service worker must never block the reload */
  }
  reload();
}
