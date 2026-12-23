/** localStorage key of the daemon API token (shared by launcher and remote: same origin). */
export const TOKEN_STORAGE_KEY = "qouchpotato.apiToken";

/**
 * API token: `?token=…` in the page URL (kiosk launcher URL, the remote's QR code) wins and is persisted, then
 * removed from the address bar so it does not end up in bookmarks or the PWA start URL; otherwise the stored
 * token is used. An empty `?token=` clears the stored token.
 */
export function resolveApiToken(storageKey: string = TOKEN_STORAGE_KEY): string | null {
  try {
    const url = new URL(window.location.href);
    if (url.searchParams.has("token")) {
      const token = url.searchParams.get("token")?.trim() ?? "";
      url.searchParams.delete("token");
      window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
      try {
        if (token) localStorage.setItem(storageKey, token);
        else localStorage.removeItem(storageKey);
      } catch {
        /* storage unavailable (private mode) – token still works for this page view */
      }
      return token || null;
    }
  } catch {
    /* unusable location – fall through to storage */
  }
  try {
    return localStorage.getItem(storageKey) || null;
  } catch {
    return null;
  }
}

/** `ws(s)://<daemon>/ws[?token=…]` – browsers cannot set headers on WebSocket handshakes. */
export function daemonWsUrl(baseUrl: string, token: string | null | undefined): string {
  const u = new URL("/ws", baseUrl);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  if (token) u.searchParams.set("token", token);
  return u.toString();
}
