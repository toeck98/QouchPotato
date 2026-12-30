// Which screen of youtube.com/tv is shown? Classic script (content scripts cannot be modules); pure functions of
// `location` and `document`, so they are testable without a browser.
(() => {
  /** Open dialogs, menus and the on-screen keyboard: Back belongs to YouTube while one of them is visible. */
  const OVERLAYS =
    '[role="dialog"], [role="alertdialog"], [role="menu"], [aria-modal="true"], dialog[open], yt-virtual-keyboard';

  /** Start page or one of its sections. Watch, search, channels, playlists and unknown routes are not. */
  function isBrowseRoute(location) {
    if (location.pathname !== "/tv" && location.pathname !== "/tv/") return false;
    const [route, query = ""] = location.hash.replace(/^#/, "").split("?");
    if (!["", "/", "/browse"].includes(route)) return false;
    const params = new URLSearchParams(query);
    if (params.has("v")) return false;
    // `c` names what is browsed: feeds ("FE…") are sections of the start page, anything else is a page below it.
    const page = params.get("c");
    return page === null || page === "default" || page.startsWith("FE");
  }

  function isTextInput(element) {
    if (!element) return false;
    return element.tagName === "INPUT" || element.tagName === "TEXTAREA" || element.isContentEditable === true;
  }

  function hasVisibleOverlay(document) {
    for (const element of document.querySelectorAll(OVERLAYS)) {
      if (element.getClientRects().length > 0 && element.getAttribute("aria-hidden") !== "true") return true;
    }
    return false;
  }

  /** True if Back on this screen should leave YouTube. */
  function shouldExit(location, document) {
    return isBrowseRoute(location) && !isTextInput(document.activeElement) && !hasVisibleOverlay(document);
  }

  globalThis.qpPageState = { isBrowseRoute, shouldExit };
})();
