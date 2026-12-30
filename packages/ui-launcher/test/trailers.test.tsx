import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App, { releasePreviews } from "../src/App";
import { probeCodecs, releaseMedia, TrailerPlayer, type TrailerPlayerPhase } from "../src/trailer-player";
import type { SystemState } from "../src/types";
import { installCatalogRoutes, makeItem, makeRow, makeSettings } from "./support/catalog";
import { FakeWebSocket, flushAsync, installDaemonFakes, makeState } from "./support/daemon-fakes";
import { mockLayout } from "./support/layout";

/** jsdom has no media playback: this is the part of it the player relies on. */
function mockMedia() {
  const frames = new Map<HTMLVideoElement, () => void>();
  const proto = HTMLVideoElement.prototype as unknown as Record<string, unknown>;
  const paused = new WeakMap<object, boolean>();
  const spies = [
    vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockImplementation(function (this: HTMLMediaElement) {
      return paused.get(this) ?? true;
    }),
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async function (this: HTMLMediaElement) {
      paused.set(this, false);
    }),
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) {
      paused.set(this, true);
    }),
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(function (this: HTMLMediaElement) {
      this.dispatchEvent(new Event("emptied"));
    }),
  ];
  proto["requestVideoFrameCallback"] = function (this: HTMLVideoElement, callback: () => void) {
    frames.set(this, callback);
    return 1;
  };
  return {
    showFrame: (video: HTMLVideoElement) => act(() => frames.get(video)?.()),
    restore: () => {
      for (const spy of spies) spy.mockRestore();
      delete proto["requestVideoFrameCallback"];
    },
  };
}

let media: ReturnType<typeof mockMedia>;
beforeEach(() => {
  media = mockMedia();
});
afterEach(() => {
  media.restore();
  vi.useRealTimers();
});

describe("TrailerPlayer", () => {
  const setup = () => {
    vi.useFakeTimers();
    const video = document.createElement("video");
    const phases: TrailerPlayerPhase[] = [];
    const onVisible = vi.fn();
    const onBroken = vi.fn();
    const player = new TrailerPlayer(video, { onPhase: (p) => phases.push(p), onVisible, onBroken });
    return { video, phases, onVisible, onBroken, player };
  };

  it("appears with the first picture and fades the sound in to 100 %", () => {
    const t = setup();
    t.player.play("/a.mp4", true);
    expect(t.phases).toEqual(["loading"]);
    expect(t.onVisible).not.toHaveBeenCalled();
    media.showFrame(t.video);
    expect(t.phases).toEqual(["loading", "playing"]);
    expect(t.onVisible).toHaveBeenLastCalledWith(true, 0);
    vi.advanceTimersByTime(400);
    expect(t.video.muted).toBe(false);
    expect(t.video.volume).toBeGreaterThan(0.2);
    expect(t.video.volume).toBeLessThan(0.8);
    vi.advanceTimersByTime(500);
    expect(t.video.volume).toBe(1);
  });

  it("stays silent without sound and fades it out before muting", () => {
    const t = setup();
    t.player.play("/a.mp4", false);
    media.showFrame(t.video);
    vi.advanceTimersByTime(1000);
    expect(t.video.muted).toBe(true);
    t.player.setSound(true);
    vi.advanceTimersByTime(1000);
    expect([t.video.muted, t.video.volume]).toEqual([false, 1]);
    t.player.setSound(false);
    vi.advanceTimersByTime(100);
    expect(t.video.muted).toBe(false);
    vi.advanceTimersByTime(600);
    expect([t.video.muted, t.video.volume]).toEqual([true, 0]);
  });

  it("reports when it can be heard, not when sound is merely wanted", () => {
    vi.useFakeTimers();
    const video = document.createElement("video");
    const onAudible = vi.fn();
    const player = new TrailerPlayer(video, {
      onPhase: () => {},
      onVisible: () => {},
      onBroken: () => {},
      onAudible,
    });
    player.play("/a.mp4", true);
    expect(onAudible).not.toHaveBeenCalled();
    media.showFrame(video);
    expect(onAudible).toHaveBeenLastCalledWith(true);
    vi.advanceTimersByTime(1000);
    player.setSound(false);
    vi.advanceTimersByTime(500);
    expect(player.isAudible).toBe(true);
    vi.advanceTimersByTime(100);
    expect(onAudible).toHaveBeenLastCalledWith(false);

    // Switching back during a fade must not leave the old timer running.
    player.setSound(true);
    vi.advanceTimersByTime(200);
    player.setSound(false);
    vi.advanceTimersByTime(100);
    player.setSound(true);
    vi.advanceTimersByTime(2000);
    expect([video.muted, video.volume]).toEqual([false, 1]);
    player.dispose();
    expect(player.isAudible).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("plays on silently when the browser refuses the sound", () => {
    const t = setup();
    t.player.play("/a.mp4", false);
    media.showFrame(t.video);
    vi.spyOn(t.video, "paused", "get").mockReturnValue(true);
    t.player.setSound(true);
    expect(t.video.muted).toBe(true);
    expect(t.player.isAudible).toBe(false);
    expect(t.phases.at(-1)).toBe("playing");
  });

  it("frees the decoder after leaving and at the end", () => {
    const t = setup();
    t.player.play("/a.mp4", false);
    media.showFrame(t.video);
    t.player.leave();
    expect(t.onVisible).toHaveBeenLastCalledWith(false, 200);
    expect(t.video.hasAttribute("src")).toBe(true);
    vi.advanceTimersByTime(200);
    expect(t.video.hasAttribute("src")).toBe(false);

    t.player.play("/b.mp4", false);
    media.showFrame(t.video);
    t.video.dispatchEvent(new Event("ended"));
    expect(t.onVisible).toHaveBeenLastCalledWith(false, 800);
    vi.advanceTimersByTime(800);
    expect(t.video.hasAttribute("src")).toBe(false);
    expect(t.phases).toEqual(["loading", "playing", "idle", "loading", "playing", "idle"]);
  });

  it("gives up when no picture appears, and ignores a late one", () => {
    const t = setup();
    t.player.play("/a.mp4", false);
    vi.advanceTimersByTime(2500);
    expect(t.phases).toEqual(["loading", "idle"]);
    media.showFrame(t.video);
    expect(t.phases).toEqual(["loading", "idle"]);
  });

  it("only calls a file broken that cannot be decoded", () => {
    const t = setup();
    const fail = (code: number) => {
      t.player.play("/a.mp4", false);
      Object.defineProperty(t.video, "error", { value: { code }, configurable: true });
      t.video.dispatchEvent(new Event("error"));
    };
    fail(4);
    expect(t.onBroken).not.toHaveBeenCalled();
    fail(3);
    expect(t.onBroken).toHaveBeenCalledWith("/a.mp4");
  });

  it("notices when the video is taken away for an app", () => {
    const t = setup();
    t.player.play("/a.mp4", false);
    media.showFrame(t.video);
    releaseMedia(t.video);
    expect(t.phases.at(-1)).toBe("idle");
    expect(t.onVisible).toHaveBeenLastCalledWith(false, 0);
  });
});

describe("probeCodecs", () => {
  it("lists what is decoded smoothly in hardware, best first", async () => {
    const decodingInfo = vi.fn(async ({ video }: { video: { contentType: string } }) => ({
      supported: true,
      smooth: true,
      powerEfficient: video.contentType.includes("vp09"),
    }));
    expect(await probeCodecs({ decodingInfo } as never)).toEqual(["vp9", "h264"]);
    decodingInfo.mockRejectedValue(new TypeError("unknown"));
    expect(await probeCodecs({ decodingInfo } as never)).toEqual(["h264"]);
    expect(await probeCodecs(undefined)).toEqual(["h264"]);
  });
});

describe("Launcher App: trailers", () => {
  let restoreLayout: (() => void) | null = null;
  let fakes: ReturnType<typeof installDaemonFakes>;
  /** Answers of `POST /api/v1/trailers/preview` by item. */
  let answers: Record<string, unknown>;
  let idleSeconds = 600;
  let cinemaSound = false;
  let debounceMs: number | undefined = 20;
  const calls: { path: string; body: any }[] = [];
  const trailer = (key: string, has_audio = true) => ({
    ok: true,
    status: "ready",
    trailer: { key, url: `/video/v1/trailer/${key}`, duration_s: 90, width: 3840, height: 2160, has_audio },
  });
  const syncState = { phase: "idle" } as SystemState["trailers"];
  const live = (patch: Partial<SystemState> = {}) =>
    makeState({ ...(syncState ? { trailers: syncState } : {}), ...patch });

  beforeEach(() => {
    restoreLayout = mockLayout({
      "YouTube TV": { x: 40, y: 100, w: 600, h: 300 },
      "Film 1": { x: 40, y: 600, w: 200, h: 300 },
      "Film 2": { x: 260, y: 600, w: 200, h: 300 },
      "Trailer mit Ton": { x: 40, y: 500, w: 60, h: 60 },
      "Trailer stummschalten": { x: 40, y: 500, w: 60, h: 60 },
    });
    calls.length = 0;
    fakes = installDaemonFakes(live());
    const catalog = installCatalogRoutes(fakes);
    const items = [makeItem("1", { actions: ["play", "details"] }), makeItem("2")];
    catalog.sections.home = [makeRow("latest", items)];
    idleSeconds = 600;
    cinemaSound = false;
    debounceMs = 20;
    const trailers = {
      enabled: true,
      start_muted: true,
      get cinema_sound() {
        return cinemaSound;
      },
      get debounce_ms() {
        return debounceMs;
      },
      get cinema_idle_s() {
        return idleSeconds;
      },
    };
    catalog.settings = { ...makeSettings(), trailers } as typeof catalog.settings;
    answers = { "jellyfin:1": trailer("yt-one-00000000"), "jellyfin:2": { ok: true, status: "pending" } };
    const base = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input)).pathname;
        if (!path.startsWith("/api/v1/trailers/")) return base(input, init);
        const body = JSON.parse(String(init?.body));
        calls.push({ path: path.slice("/api/v1/trailers/".length), body });
        return Response.json(answers[body.item_id] ?? { ok: true });
      }),
    );
  });
  afterEach(() => {
    restoreLayout?.();
    restoreLayout = null;
  });

  const video = () => screen.getByTestId<HTMLVideoElement>("trailer");
  const key = (k: string, keyCode?: number) => fireEvent.keyDown(window, { key: k, code: k, keyCode });
  const reports = () => calls.filter((c) => c.path === "state").map((c) => c.body);
  const push = (state: SystemState) => FakeWebSocket.last.serverSend({ type: "STATE_UPDATED", payload: state });

  async function renderLive(state = live()) {
    render(<App />);
    await flushAsync();
    FakeWebSocket.last.serverOpen();
    push(state);
    await screen.findByText("Reihe latest");
  }
  /** From the app tiles to the first card. */
  async function focusFirstCard() {
    key("ArrowDown", 40);
    await screen.findByTestId("hero-info");
  }
  async function playFirst() {
    await focusFirstCard();
    await waitFor(() => expect(video().getAttribute("src")).toBe("/video/v1/trailer/yt-one-00000000"));
    media.showFrame(video());
  }

  it("plays the trailer of the focused card and reports it", async () => {
    await renderLive();
    await playFirst();
    expect(video()).toHaveStyle({ opacity: "1" });
    expect(calls[0]).toEqual({ path: "preview", body: { item_id: "jellyfin:1", codecs: ["h264"] } });
    await waitFor(() => expect(reports().at(-1)).toEqual({ phase: "playing", item_id: "jellyfin:1", muted: true }));

    key("ArrowRight", 39);
    await waitFor(() => expect(video()).toHaveStyle({ opacity: "0" }));
    await waitFor(() => expect(reports().at(-1)).toEqual({ phase: "idle", item_id: null, muted: true }));
    await waitFor(() => expect(video().hasAttribute("src")).toBe(false));
  });

  it("waits 3 seconds on a card unless the settings say otherwise", async () => {
    debounceMs = undefined;
    await renderLive();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await focusFirstCard();
    await act(() => vi.advanceTimersByTimeAsync(2500));
    expect(calls).toEqual([]);
    await act(() => vi.advanceTimersByTimeAsync(600));
    expect(calls[0]?.path).toBe("preview");
  });

  it("starts a trailer that becomes ready while the card is still focused", async () => {
    await renderLive();
    await focusFirstCard();
    key("ArrowRight", 39);
    await waitFor(() => expect(calls.some((c) => c.body.item_id === "jellyfin:2")).toBe(true));
    await flushAsync();
    answers["jellyfin:2"] = trailer("yt-two-00000000");
    FakeWebSocket.last.serverSend({
      type: "EVENT",
      name: "trailer_ready",
      payload: { item_ids: ["jellyfin:2"] },
      ts: "",
    });
    await waitFor(() => expect(video().getAttribute("src")).toBe("/video/v1/trailer/yt-two-00000000"));
  });

  it("switches the sound with M and with the button, for the following trailers too", async () => {
    answers["jellyfin:2"] = trailer("yt-two-00000000");
    await renderLive();
    await playFirst();
    expect(screen.getByLabelText("Trailer mit Ton")).toBeInTheDocument();
    key("m");
    await waitFor(() => expect(video().muted).toBe(false));
    expect(screen.getByLabelText("Trailer stummschalten")).toBeInTheDocument();
    key("ArrowRight", 39);
    await waitFor(() => expect(video().getAttribute("src")).toContain("yt-two"));
    expect(video().muted).toBe(true);
    media.showFrame(video());
    expect(video().muted).toBe(false);
    fireEvent.click(screen.getByLabelText("Trailer stummschalten"));
    await waitFor(() => expect(video().muted).toBe(true));
  });

  it("is muted when somebody starts music, and plays on", async () => {
    await renderLive();
    await playFirst();
    key("m");
    expect(video().muted).toBe(false);
    act(() => FakeWebSocket.last.serverSend({ type: "UI_COMMAND", payload: { command: "PREVIEW_MUTE" } }));
    await waitFor(() => expect(video().muted).toBe(true));
    expect(screen.getByLabelText("Trailer mit Ton")).toBeInTheDocument();
  });

  it("offers no sound for a silent trailer", async () => {
    answers["jellyfin:1"] = trailer("yt-one-00000000", false);
    await renderLive();
    await playFirst();
    expect(screen.queryByLabelText("Trailer mit Ton")).toBeNull();
  });

  it("makes room for an app and forgets the sound", async () => {
    await renderLive();
    await playFirst();
    key("m");
    await waitFor(() => expect(video().muted).toBe(false));
    act(() => void releasePreviews());
    expect(video().hasAttribute("src")).toBe(false);
    expect(video()).toHaveStyle({ opacity: "0" });
    push(live({ active_app: "youtube" }));
    expect(screen.queryByTestId("trailer")).toBeNull();
    push(live());
    await waitFor(() => expect(video().getAttribute("src")).toContain("yt-one"));
    media.showFrame(video());
    expect(screen.getByLabelText("Trailer mit Ton")).toBeInTheDocument();
  });

  it("fades out for the screensaver, and starts again after it without sound", async () => {
    const saver = (active: boolean) =>
      live({ ambient: { active, reason: active ? "idle" : null, since: active ? "1" : null, inhibited_by: [] } });
    await renderLive();
    await playFirst();
    key("m");
    await waitFor(() => expect(video().muted).toBe(false));
    const acks = () => FakeWebSocket.last.sent.filter((m) => JSON.stringify(m).includes("UI_ACK"));
    FakeWebSocket.last.serverSend({
      type: "UI_COMMAND",
      payload: { command: "PREVIEW_RELEASE", request_id: "r-1", fade_ms: 200 },
    });
    await waitFor(() => expect(video()).toHaveStyle({ opacity: "0" }));
    expect(video().hasAttribute("src")).toBe(true);
    expect(acks()).toEqual([]);
    await waitFor(() => expect(acks()).toHaveLength(1));
    expect(video().hasAttribute("src")).toBe(false);
    push(saver(true));
    expect(screen.queryByTestId("trailer")).toBeNull();
    push(saver(false));
    await waitFor(() => expect(video().getAttribute("src")).toContain("yt-one"));
    media.showFrame(video());
    expect(screen.getByLabelText("Trailer mit Ton")).toBeInTheDocument();
  });

  it("moves to the details page with its item", async () => {
    await renderLive();
    await playFirst();
    key("Enter", 13);
    await screen.findByTestId("details-page");
    // One video at most.
    expect(screen.getByTestId("details-page")).toContainElement(video());
  });

  describe("cinema mode", () => {
    const root = document.documentElement;
    const inCinema = () => root.dataset["cinema"] === "on";
    beforeEach(() => {
      idleSeconds = 1;
    });
    const enter = async () => {
      await playFirst();
      await waitFor(() => expect(inCinema()).toBe(true), { timeout: 2500 });
    };

    it("hides the menu without an input; the next key only brings it back", async () => {
      await renderLive();
      await enter();
      expect(screen.getByTestId("cinema-hint")).toHaveTextContent("Beliebige Taste");
      await waitFor(() => expect(reports().at(-1)).toEqual({ phase: "cinema", item_id: "jellyfin:1", muted: true }));

      key("ArrowRight", 39);
      fireEvent.keyUp(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
      expect(inCinema()).toBe(false);
      expect(screen.queryByTestId("cinema-hint")).toBeNull();
      expect(screen.getByRole("button", { name: /^Film 1/ })).toHaveClass("is-focused");
      await waitFor(() => expect(reports().at(-1)).toMatchObject({ phase: "playing", item_id: "jellyfin:1" }));
      key("ArrowRight", 39);
      await waitFor(() => expect(reports().at(-1)).toMatchObject({ phase: "idle" }));
    });

    it("fades the sound in for cinema mode and out again, if chosen", async () => {
      cinemaSound = true;
      await renderLive();
      await playFirst();
      expect(video().muted).toBe(true);
      await waitFor(() => expect(inCinema()).toBe(true), { timeout: 2500 });
      await waitFor(() => expect(video().muted).toBe(false));
      expect(video().volume).toBeLessThan(1);
      await waitFor(() => expect(video().volume).toBe(1), { timeout: 2000 });
      await waitFor(() => expect(reports().at(-1)).toEqual({ phase: "cinema", item_id: "jellyfin:1", muted: false }));

      key("ArrowRight", 39);
      expect(inCinema()).toBe(false);
      expect(video().muted).toBe(false);
      await waitFor(() => expect(video().muted).toBe(true), { timeout: 2000 });
      expect(video().volume).toBe(0);
      await waitFor(() => expect(reports().at(-1)).toEqual({ phase: "playing", item_id: "jellyfin:1", muted: true }));
    });

    it("stays silent in cinema mode after the sound was switched off by hand", async () => {
      cinemaSound = true;
      await renderLive();
      await playFirst();
      key("m");
      await waitFor(() => expect(video().muted).toBe(false));
      key("m");
      await waitFor(() => expect(inCinema()).toBe(true), { timeout: 2500 });
      await waitFor(() => expect(video().muted).toBe(true), { timeout: 2000 });
    });

    it("fades a trailer with sound out before an app starts", async () => {
      cinemaSound = true;
      await renderLive();
      await enter();
      await waitFor(() => expect(video().muted).toBe(false));
      FakeWebSocket.last.serverSend({ type: "UI_COMMAND", payload: { command: "PREVIEW_RELEASE", request_id: "r-2" } });
      expect(video().hasAttribute("src")).toBe(true);
      await waitFor(() => expect(video().hasAttribute("src")).toBe(false));
    });

    it("shows the menu again when the trailer is over", async () => {
      await renderLive();
      await enter();
      fireEvent.ended(video());
      expect(inCinema()).toBe(false);
      key("ArrowRight", 39);
      await waitFor(() => expect(calls.some((c) => c.body.item_id === "jellyfin:2")).toBe(true));
    });

    it("comes back on request of the daemon", async () => {
      await renderLive();
      await enter();
      FakeWebSocket.last.serverSend({ type: "UI_COMMAND", payload: { command: "UI_REVEAL" } });
      await waitFor(() => expect(inCinema()).toBe(false));
    });

    it("waits while a drawer is open, and never starts with 0 seconds", async () => {
      await renderLive();
      await playFirst();
      key("F4");
      await new Promise((r) => setTimeout(r, 1200));
      expect(inCinema()).toBe(false);
      cleanup();
      idleSeconds = 0;
      await renderLive();
      await playFirst();
      await new Promise((r) => setTimeout(r, 1200));
      expect(inCinema()).toBe(false);
    });

    it("ignores the gamepad button that ended it until it is released", async () => {
      const buttons = Array.from({ length: 16 }, () => ({ pressed: false }));
      const pads = [{ connected: true, buttons, axes: [0, 0] }];
      Object.defineProperty(navigator, "getGamepads", { value: () => pads, configurable: true });
      try {
        await renderLive();
        await enter();
        buttons[0]!.pressed = true;
        await waitFor(() => expect(inCinema()).toBe(false));
        await new Promise((r) => setTimeout(r, 60));
        expect(screen.queryByTestId("details-page")).toBeNull();
        buttons[0]!.pressed = false;
        await new Promise((r) => setTimeout(r, 60));
        buttons[0]!.pressed = true;
        await screen.findByTestId("details-page");
      } finally {
        delete (navigator as unknown as Record<string, unknown>)["getGamepads"];
      }
    });
  });

  it("does nothing with a daemon that has no trailers", async () => {
    await renderLive(makeState());
    await focusFirstCard();
    await new Promise((r) => setTimeout(r, 60));
    expect(calls).toEqual([]);
    expect(screen.queryByTestId("trailer")).toBeNull();
  });
});
