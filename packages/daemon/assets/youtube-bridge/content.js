// Runs in youtube.com/tv before the page's own scripts, so its key listeners come first.
(() => {
  const BACK_KEYS = ["Escape", "GoBack", "BrowserBack"];
  const RETRY_MS = 2000;

  /** The daemon answered the last heartbeat. Without it Back stays with YouTube instead of doing nothing. */
  let connected = false;
  /** Something else is on the screen: every video stays paused. */
  let background = false;
  /** Individual features enabled by the daemon (default on for backwards compatibility). */
  let backExit = true;
  let pauseOnHome = true;
  /** State number of the daemon that was applied; sent back with the next heartbeat as the confirmation. */
  let seq = null;
  /** The current press was taken, so its repeats and release must not reach YouTube either. */
  let taken = false;

  const block = (event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  window.addEventListener(
    "keydown",
    (event) => {
      if (!event.isTrusted || !BACK_KEYS.includes(event.key)) return;
      if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
      if (!event.repeat) taken = false;
      if (taken) return block(event);
      if (!connected || !backExit || !globalThis.qpPageState.shouldExit(location, document)) return;
      block(event);
      // A key held since the video player must not leave YouTube as soon as the start page shows up.
      if (event.repeat) return;
      taken = true;
      chrome.runtime.sendMessage({ type: "exit" }).catch(() => {});
    },
    true,
  );

  window.addEventListener(
    "keyup",
    (event) => {
      if (!taken || !BACK_KEYS.includes(event.key)) return;
      taken = false;
      block(event);
    },
    true,
  );

  // Autoplay, the next video or a cast must not start behind the launcher.
  document.addEventListener(
    "play",
    (event) => {
      if (pauseOnHome && background) event.target.pause();
    },
    true,
  );

  function apply(state) {
    if (typeof state.backExit === "boolean") backExit = state.backExit;
    if (typeof state.pauseOnHome === "boolean") pauseOnHome = state.pauseOnHome;
    background = pauseOnHome && state.foreground === false;
    if (background) for (const video of document.querySelectorAll("video")) video.pause();
  }

  /** Long poll: the daemon answers when its state changed, or after a while. */
  async function heartbeat() {
    for (;;) {
      let reply = null;
      try {
        reply = await chrome.runtime.sendMessage({ type: "heartbeat", seq });
      } catch {
        // The service worker was restarted or the extension is gone.
      }
      connected = reply?.ok === true;
      if (!connected) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
        continue;
      }
      if (reply.seq !== seq) {
        apply(reply);
        seq = reply.seq;
      }
    }
  }

  void heartbeat();
})();
