import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FOCUS_MS, INFO_MS, startTwitchPage } from "../src/twitch-page";

const HTML = readFileSync(path.join(import.meta.dirname, "..", "twitch.html"), "utf8");
const EVENTS = {
  READY: "ready",
  PLAYING: "playing",
  PAUSE: "pause",
  OFFLINE: "offline",
  ENDED: "ended",
  PLAYBACK_BLOCKED: "playbackBlocked",
};

class FakePlayer {
  static last: FakePlayer;
  static count = 0;
  static readonly READY = EVENTS.READY;
  static readonly PLAYING = EVENTS.PLAYING;
  static readonly PAUSE = EVENTS.PAUSE;
  static readonly OFFLINE = EVENTS.OFFLINE;
  static readonly ENDED = EVENTS.ENDED;
  static readonly PLAYBACK_BLOCKED = EVENTS.PLAYBACK_BLOCKED;
  calls: string[] = [];
  paused = false;
  private listeners = new Map<string, () => void>();
  constructor(
    readonly element: string,
    readonly options: Record<string, unknown>,
  ) {
    FakePlayer.last = this;
    FakePlayer.count++;
  }
  setChannel = (channel: string) => void this.calls.push(channel);
  play = () => void this.calls.push("play");
  pause = () => void this.calls.push("pause");
  isPaused = () => this.paused;
  addEventListener = (event: string, listener: () => void) => void this.listeners.set(event, listener);
  fire = (event: string) => this.listeners.get(event)?.();
}

class FakeEvents {
  static last: FakeEvents;
  onmessage: ((e: { data: string }) => void) | null = null;
  close = vi.fn();
  constructor(readonly url: string) {
    FakeEvents.last = this;
  }
}

const tell = (message: object): void => FakeEvents.last.onmessage?.({ data: JSON.stringify(message) });
const show = (login: string, more: object = {}): void =>
  tell({ type: "show", login, name: login.toUpperCase(), title: "Titel", game: "Chess", chat: true, ...more });
const press = (key: string): void => void window.dispatchEvent(new KeyboardEvent("keydown", { key }));
const el = (id: string): HTMLElement => document.getElementById(id) as HTMLElement;

describe("Twitch page", () => {
  let reports: object[];
  let stop: () => void;

  beforeEach(async () => {
    vi.useFakeTimers();
    document.body.innerHTML = /<body>([\s\S]*?)<script/.exec(HTML)?.[1] ?? "";
    location.hash = "#key";
    reports = [];
    FakePlayer.count = 0;
    vi.stubGlobal("EventSource", FakeEvents);
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      expect(url).toBe("/twitch/player/report?k=key");
      reports.push(JSON.parse(String(init.body)) as object);
      return Response.json({ ok: true });
    });
    stop = startTwitchPage(async () => ({ Player: FakePlayer }));
    await vi.advanceTimersByTimeAsync(0);
  });
  afterEach(() => {
    stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("starts the player and changes channels in it", async () => {
    expect(FakeEvents.last.url).toBe("/twitch/player/events?k=key");
    show("anna");
    const player = FakePlayer.last;
    expect(player.options).toMatchObject({ channel: "anna", parent: [location.hostname], autoplay: true });
    // Chosen before the player was ready.
    show("ben");
    expect(player.calls).toEqual([]);
    player.fire(EVENTS.READY);
    expect(player.calls).toEqual(["ben"]);
    show("carl");
    expect(player.calls).toEqual(["ben", "carl"]);
    // Only the title is new.
    show("carl", { title: "Neu" });
    expect(player.calls).toHaveLength(2);
    expect(FakePlayer.count).toBe(1);
    player.fire(EVENTS.PLAYING);
    player.fire(EVENTS.PAUSE);
    expect(reports).toEqual([
      { event: "playing", login: "carl" },
      { event: "paused", login: "carl" },
    ]);
    tell({ type: "pause" });
    expect(player.calls.at(-1)).toBe("pause");
  });

  it("shows what is playing for a moment, and the chat beside it", async () => {
    show("anna");
    expect(document.title).toBe("Twitch – ANNA");
    expect(document.title).not.toContain("QouchPotato");
    expect(el("title").textContent).toBe("Titel · Chess");
    expect(el("info").hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(INFO_MS);
    expect(el("info").hidden).toBe(true);
    const chat = el("chat") as HTMLIFrameElement;
    expect(chat.src).toBe(`https://www.twitch.tv/embed/anna/chat?parent=${location.hostname}&darkpopout`);
    show("anna", { chat: false });
    expect([chat.hidden, chat.hasAttribute("src")]).toEqual([true, false]);
  });

  it("is used with the remote", () => {
    show("anna");
    const player = FakePlayer.last;
    player.fire(EVENTS.READY);
    for (const key of ["ArrowUp", "ArrowDown", "ArrowRight", "Escape", "x"]) press(key);
    expect(reports).toEqual([{ event: "next" }, { event: "previous" }, { event: "chat" }, { event: "back" }]);
    press("Enter");
    player.paused = true;
    press("Enter");
    expect(player.calls).toEqual(["pause", "play"]);
  });

  it("does what the daemon says for the OK key of the TV remote", () => {
    show("anna");
    const player = FakePlayer.last;
    player.fire(EVENTS.READY);
    tell({ type: "toggle" });
    player.paused = true;
    tell({ type: "toggle" });
    expect(player.calls).toEqual(["pause", "play"]);
  });

  describe("focus", () => {
    const pointer = (x: number): void =>
      void document.dispatchEvent(new MouseEvent("pointerover", { screenX: x, screenY: 5 }));
    /** The frame gets the focus, with the pointer above it. jsdom cannot take it away again: see whether it is asked to. */
    const enter = (frame: HTMLIFrameElement) => {
      const matches = frame.matches.bind(frame);
      vi.spyOn(frame, "matches").mockImplementation((selector: string) => selector === ":hover" || matches(selector));
      frame.focus();
      expect(document.activeElement).toBe(frame);
      return vi.spyOn(frame, "blur");
    };
    beforeEach(() => void vi.spyOn(window, "focus").mockImplementation(() => {}));
    afterEach(() => void vi.restoreAllMocks());
    const chat = (): HTMLIFrameElement => el("chat") as HTMLIFrameElement;
    const video = (): HTMLIFrameElement => {
      const frame = document.createElement("iframe");
      el("video").append(frame);
      return frame;
    };

    it("comes back from the player although the pointer of the mouse rests above it", async () => {
      show("anna");
      pointer(1);
      const left = enter(video());
      window.dispatchEvent(new Event("blur"));
      await vi.advanceTimersByTimeAsync(1);
      expect(left).toHaveBeenCalledOnce();
      expect(window.focus).toHaveBeenCalledOnce();
    });

    it("comes back from a frame that took it without an event", async () => {
      show("anna");
      pointer(1);
      pointer(1);
      const left = enter(chat());
      await vi.advanceTimersByTimeAsync(FOCUS_MS);
      expect(left).toHaveBeenCalled();
    });

    it("stays in the chat for whoever went there with the mouse", async () => {
      show("anna");
      pointer(1);
      pointer(900);
      const leftChat = enter(chat());
      await vi.advanceTimersByTimeAsync(FOCUS_MS * 2);
      expect(leftChat).not.toHaveBeenCalled();
      // But never in the player.
      const leftVideo = enter(video());
      await vi.advanceTimersByTimeAsync(FOCUS_MS);
      expect(leftVideo).toHaveBeenCalled();
    });
  });

  it("says when a stream is over or does not start", () => {
    show("anna");
    FakePlayer.last.fire(EVENTS.PLAYBACK_BLOCKED);
    expect(el("message").textContent).toContain("Drücke OK");
    FakePlayer.last.fire(EVENTS.OFFLINE);
    expect(reports).toEqual([{ event: "offline", login: "anna" }]);
    expect(el("message").textContent).toContain("beendet");
    show("ben");
    expect(el("message").hidden).toBe(true);
  });

  it("says when Twitch cannot be reached", async () => {
    stop();
    stop = startTwitchPage(() => Promise.reject(new Error("offline")));
    await vi.advanceTimersByTimeAsync(0);
    expect(el("message").textContent).toContain("nicht erreichbar");
  });
});
