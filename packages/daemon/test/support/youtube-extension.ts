/** Runs the real extension scripts of `assets/youtube-bridge` against a fake page and browser. */
import { readFileSync } from "node:fs";
import path from "node:path";
import { createContext, runInContext } from "node:vm";
import { YOUTUBE_BRIDGE_ASSETS } from "../../src/index.js";

export interface FakeElement {
  tagName?: string;
  isContentEditable?: boolean;
  getClientRects?: () => unknown[];
  getAttribute?: (name: string) => string | null;
}

export class FakeVideo {
  paused = false;
  pauses = 0;
  pause(): void {
    this.paused = true;
    this.pauses++;
  }
}

export interface FakePage {
  location: { pathname: string; hash: string };
  document: {
    activeElement: FakeElement | null;
    overlays: FakeElement[];
    videos: FakeVideo[];
    querySelectorAll(selector: string): unknown[];
    addEventListener(type: string, listener: (event: { target: FakeVideo }) => void): void;
  };
  /** Starts playback of a video, as the page would. */
  play(video: FakeVideo): void;
}

export function fakePage(hash = "#/"): FakePage {
  const playListeners: ((event: { target: FakeVideo }) => void)[] = [];
  const document: FakePage["document"] = {
    activeElement: null,
    overlays: [],
    videos: [],
    querySelectorAll: (selector) => (selector === "video" ? document.videos : document.overlays),
    addEventListener: (type, listener) => {
      if (type === "play") playListeners.push(listener);
    },
  };
  return {
    location: { pathname: "/tv", hash },
    document,
    play: (video) => {
      video.paused = false;
      for (const listener of playListeners) listener({ target: video });
    },
  };
}

export const visibleElement = (): FakeElement => ({ getClientRects: () => [{}], getAttribute: () => null });

const source = (file: string): string => readFileSync(path.join(YOUTUBE_BRIDGE_ASSETS, file), "utf8");

export interface PageState {
  isBrowseRoute(location: FakePage["location"]): boolean;
  shouldExit(location: FakePage["location"], document: FakePage["document"]): boolean;
}

export function loadPageState(): PageState {
  const context = createContext({ URLSearchParams });
  runInContext(source("page-state.js"), context);
  return (context as unknown as { qpPageState: PageState }).qpPageState;
}

export interface KeyOptions {
  key?: string;
  repeat?: boolean;
  isTrusted?: boolean;
  ctrlKey?: boolean;
}

type Send = (message: { type: string; seq?: number | null }) => Promise<unknown>;

/** `content.js` on `page`; `send` stands for the service worker. */
export function loadContentScript(page: FakePage, send: Send) {
  const keys = new Map<string, (event: unknown) => void>();
  let closed = false;
  const context = createContext({
    URLSearchParams,
    location: page.location,
    document: page.document,
    window: { addEventListener: (type: string, listener: (event: unknown) => void) => keys.set(type, listener) },
    chrome: {
      runtime: {
        // After `close()` nothing is answered any more, which ends the heartbeat loop.
        sendMessage: (message: Parameters<Send>[0]) => (closed ? new Promise(() => {}) : send({ ...message })),
      },
    },
    setTimeout: (fn: () => void) => setTimeout(fn, 5),
  });
  runInContext(source("page-state.js"), context);
  runInContext(source("content.js"), context);

  /** `true`: the event was kept from the page. */
  const fire = (type: "keydown" | "keyup", options: KeyOptions = {}): boolean => {
    let blocked = false;
    keys.get(type)!({
      key: "Escape",
      repeat: false,
      isTrusted: true,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      shiftKey: false,
      ...options,
      preventDefault: () => {
        blocked = true;
      },
      stopImmediatePropagation: () => {},
    });
    return blocked;
  };
  return {
    keydown: (options?: KeyOptions) => fire("keydown", options),
    keyup: (options?: KeyOptions) => fire("keyup", options),
    close: () => {
      closed = true;
    },
  };
}

/** `background.js` with the files of the prepared extension directory `dir`; API calls go out for real. */
export function loadServiceWorker(dir: string): Send {
  type Listener = (message: unknown, sender: { id: string }, respond: (reply: unknown) => void) => boolean;
  let listener: Listener | undefined;
  const context = createContext({
    fetch: async (url: string, init?: RequestInit) =>
      url.startsWith("ext:")
        ? { json: async () => JSON.parse(readFileSync(path.join(dir, url.slice(4)), "utf8")) as unknown }
        : fetch(url, init),
    chrome: {
      runtime: {
        id: "qp",
        getURL: (file: string) => `ext:${file}`,
        onMessage: {
          addListener: (fn: Listener) => {
            listener = fn;
          },
        },
      },
    },
  });
  runInContext(source("background.js"), context);
  return (message) =>
    new Promise((resolve) => {
      if (!listener!(message, { id: "qp" }, resolve)) resolve(undefined);
    });
}
