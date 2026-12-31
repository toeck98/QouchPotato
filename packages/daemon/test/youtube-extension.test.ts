import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { YOUTUBE_BRIDGE_ASSETS } from "../src/index.js";
import { FakeVideo, fakePage, loadContentScript, loadPageState, visibleElement } from "./support/youtube-extension.js";

const state = loadPageState();

describe("youtube-bridge: manifest", () => {
  it("asks only for YouTube and the daemon on the loopback address", () => {
    const manifest = JSON.parse(readFileSync(path.join(YOUTUBE_BRIDGE_ASSETS, "manifest.json"), "utf8"));
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.host_permissions).toEqual(["https://www.youtube.com/*", "http://127.0.0.1/*"]);
    expect(manifest.content_scripts[0].matches).toEqual(["https://www.youtube.com/tv*"]);
    // Nothing a web page could read (config.json holds the token) or reach.
    for (const key of ["permissions", "web_accessible_resources", "externally_connectable"]) {
      expect(manifest).not.toHaveProperty(key);
    }
  });

  it("styles the kiosk before the page paints", () => {
    const manifest = JSON.parse(readFileSync(path.join(YOUTUBE_BRIDGE_ASSETS, "manifest.json"), "utf8"));
    expect(manifest.content_scripts[0]).toMatchObject({ css: ["kiosk.css"], run_at: "document_start" });
    const css = readFileSync(path.join(YOUTUBE_BRIDGE_ASSETS, "kiosk.css"), "utf8");
    // Hiding the scrollbars must not stop youtube.com/tv from scrolling.
    expect(css).not.toMatch(/overflow(-[xy])?\s*:/);
  });
});

describe("youtube-bridge: which screen is shown", () => {
  it.each(["", "#", "#/", "#/?resume=1", "#/browse", "#/browse?c=FEsubscriptions", "#/browse?c=default"])(
    "start page: '%s'",
    (hash) => {
      expect(state.isBrowseRoute({ pathname: "/tv", hash })).toBe(true);
      expect(state.isBrowseRoute({ pathname: "/tv/", hash })).toBe(true);
    },
  );

  it.each([
    "#/watch?v=abc",
    "#/watch",
    "#/?v=abc",
    "#/search",
    "#/search?query=x",
    "#/browse?c=UC123",
    "#/browse?c=VLPL123",
    "#/settings",
    "#/something-new",
  ])("not the start page: '%s'", (hash) => {
    expect(state.isBrowseRoute({ pathname: "/tv", hash })).toBe(false);
  });

  it("only youtube.com/tv counts", () => {
    expect(state.isBrowseRoute({ pathname: "/watch", hash: "" })).toBe(false);
  });

  it("leaves Back to YouTube while a text field or a dialog is open", () => {
    const page = fakePage();
    const exits = () => state.shouldExit(page.location, page.document);
    expect(exits()).toBe(true);
    for (const element of [{ tagName: "INPUT" }, { tagName: "TEXTAREA" }, { isContentEditable: true }]) {
      page.document.activeElement = element;
      expect(exits()).toBe(false);
    }
    page.document.activeElement = { tagName: "BODY" };
    page.document.overlays = [visibleElement()];
    expect(exits()).toBe(false);
    // Kept in the page but not shown.
    page.document.overlays = [
      { getClientRects: () => [], getAttribute: () => null },
      { getClientRects: () => [{}], getAttribute: (name) => (name === "aria-hidden" ? "true" : null) },
    ];
    expect(exits()).toBe(true);
  });
});

describe("youtube-bridge: content script", () => {
  let close: (() => void) | null = null;
  afterEach(() => {
    close?.();
    close = null;
  });

  /** A daemon that answers the first heartbeat and holds the following ones until `push`. */
  async function setup(hash = "#/", first: unknown = { ok: true, seq: 1, foreground: true }) {
    const page = fakePage(hash);
    const sent: { type: string; seq?: number | null }[] = [];
    let release: ((reply: unknown) => void) | null = null;
    let next: unknown = first;
    const script = loadContentScript(page, (message) => {
      sent.push(message);
      if (message.type === "exit") return Promise.resolve({ ok: true });
      if (next !== undefined) {
        const reply = next;
        next = undefined;
        return Promise.resolve(reply);
      }
      return new Promise((resolve) => {
        release = resolve;
      });
    });
    close = script.close;
    await new Promise((r) => setTimeout(r, 0));
    const push = async (reply: unknown) => {
      release!(reply);
      await new Promise((r) => setTimeout(r, 0));
    };
    const exits = () => sent.filter((m) => m.type === "exit").length;
    return { page, sent, script, push, exits };
  }

  it("takes Back on the start page, including its repeats and release, and asks to exit once", async () => {
    const { script, exits } = await setup();
    expect(script.keydown()).toBe(true);
    expect(script.keydown({ repeat: true })).toBe(true);
    expect(script.keyup()).toBe(true);
    expect(exits()).toBe(1);
  });

  it.each(["#/watch?v=abc", "#/search"])("leaves Back to YouTube on %s", async (hash) => {
    const { script, exits } = await setup(hash);
    expect(script.keydown()).toBe(false);
    expect(script.keyup()).toBe(false);
    expect(exits()).toBe(0);
  });

  it("does not exit with a key that was held since the video player", async () => {
    const { page, script, exits } = await setup("#/watch?v=abc");
    expect(script.keydown()).toBe(false);
    page.location.hash = "#/";
    expect(script.keydown({ repeat: true })).toBe(true); // not to the channel picker either
    expect(script.keyup()).toBe(false);
    expect(exits()).toBe(0);
  });

  it("ignores other keys, shortcuts and events made by scripts", async () => {
    const { script, exits } = await setup();
    expect(script.keydown({ key: "Enter" })).toBe(false);
    expect(script.keydown({ ctrlKey: true })).toBe(false);
    expect(script.keydown({ isTrusted: false })).toBe(false);
    expect(exits()).toBe(0);
  });

  it("does not swallow Back while the daemon cannot be reached", async () => {
    const { script, exits } = await setup("#/", { ok: false });
    expect(script.keydown()).toBe(false);
    expect(exits()).toBe(0);
  });

  it("pauses in the background, keeps videos paused and confirms it with the next heartbeat", async () => {
    const { page, sent, push } = await setup();
    const video = new FakeVideo();
    page.document.videos = [video];

    await push({ ok: true, seq: 2, foreground: false });
    expect(video.paused).toBe(true);
    expect(sent.at(-1)).toEqual({ type: "heartbeat", seq: 2 });
    page.play(video); // autoplay, next video, cast
    expect(video.paused).toBe(true);

    await push({ ok: true, seq: 3, foreground: true });
    expect(video.pauses).toBe(2); // back on screen: no further pause, and no automatic resume
    page.play(video);
    expect(video.paused).toBe(false);
  });

  it("tries again after a failed heartbeat", async () => {
    const { sent } = await setup("#/", { ok: false });
    await vi.waitFor(() => expect(sent.length).toBeGreaterThan(1));
  });
});
