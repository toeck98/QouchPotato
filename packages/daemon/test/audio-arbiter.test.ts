/** PR 42: the music makes room for apps and comes back, the TV is the output, media keys mean the music. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AudioArbiter,
  CecSimplinkService,
  ImageProxy,
  InputRouter,
  MediaUrlSigner,
  MUSIC_RESUME_DELAY_MS,
  MusicService,
  pickTvAudioEndpoint,
  PREVIEW_ENDED_MS,
  PREVIEW_GAP_MS,
  PREVIEW_MUTED_MS,
  SettingsStore,
  SimulatedInputInjector,
  SimulatedMusicBackend,
  SimulatedWinHelper,
  StateStore,
  TvAudioOutput,
  usesOutputExclusively,
} from "../src/index.js";
import { defaultConfig } from "./helpers/fakes.js";

const NVIDIA = { id: "nv", name: "LG TV SSCR2 (NVIDIA High Definition Audio)", flow: "render" };
const INTEL = { id: "in", name: "LG TV SSCR2 (Intel(R) Display Audio)", flow: "render" };
const SPEAKERS = { id: "sp", name: "Lautsprecher (Realtek Audio)", flow: "render", isDefault: true };
const tv = { monitorName: "Generic PnP Monitor", adapterName: "NVIDIA GeForce RTX 5060" };

describe("pickTvAudioEndpoint", () => {
  it.each([
    ["the graphics card of the TV", [INTEL, NVIDIA, SPEAKERS], tv, "nv"],
    ["the other graphics card", [INTEL, NVIDIA], { ...tv, adapterName: "Intel(R) UHD Graphics" }, "in"],
    ["not a default without a TV", [SPEAKERS, { ...NVIDIA, name: "Monitor (NVIDIA High Definition Audio)" }], tv, "nv"],
    [
      "the name of the monitor",
      [NVIDIA, { ...INTEL, name: "BenQ (Intel(R) Display Audio)" }],
      { ...tv, monitorName: "BenQ" },
      "in",
    ],
    ["nothing", [SPEAKERS], tv, null],
  ])("%s", (_, endpoints, display, id) => {
    expect(pickTvAudioEndpoint(endpoints, display)?.id ?? null).toBe(id);
  });
});

describe("TvAudioOutput", () => {
  const create = (endpoints: (typeof NVIDIA)[], config: object = {}) => {
    const helper = new SimulatedWinHelper({
      audioEndpoints: endpoints.map((e) => ({ volume: 0.4, muted: true, ...e })),
    });
    const select = vi.spyOn(helper, "selectAudioEndpoint");
    const log = { info: vi.fn(), warn: vi.fn() };
    const output = new TvAudioOutput({
      config: { tv_output: "auto", tv_full_volume: true, ...config },
      helper,
      tvDisplay: async () => tv as never,
      log,
    });
    return { output, helper, select, log };
  };

  it("makes the TV the default at full volume, and leaves it alone if it is already", async () => {
    const { output, helper, select } = create([SPEAKERS, INTEL, NVIDIA]);
    await output.pin();
    const { endpoints } = await helper.getAudioEndpoints();
    expect(endpoints.find((e) => e.id === "nv")).toMatchObject({ isDefault: true, volume: 1, muted: false });
    expect(endpoints.find((e) => e.id === "sp")).toMatchObject({ isDefault: false, volume: 0.4 });
    await output.pin();
    expect(select).toHaveBeenCalledTimes(1);
  });

  it("follows the configuration", async () => {
    const off = create([SPEAKERS, NVIDIA], { tv_output: "off" });
    await off.output.pin();
    expect(off.select).not.toHaveBeenCalled();
    const named = create([SPEAKERS, NVIDIA, INTEL], { tv_output: "intel", tv_full_volume: false });
    await named.output.pin();
    expect(named.select).toHaveBeenCalledWith({ id: "in" });
  });

  it("reports a problem once and never fails", async () => {
    const { output, helper, log } = create([SPEAKERS]);
    await output.pin();
    await output.pin();
    expect(log.warn).toHaveBeenCalledTimes(1);
    vi.spyOn(helper, "getAudioEndpoints").mockRejectedValue(new Error("gone"));
    await output.pin();
    expect(log.warn).toHaveBeenCalledTimes(2);
  });
});

describe("AudioArbiter", () => {
  let dir: string;
  let settings: SettingsStore;
  let state: StateStore;
  let backend: SimulatedMusicBackend;
  let music: MusicService;
  let arbiter: AudioArbiter;
  const pinOutput = vi.fn(async () => {});
  const mutePreview = vi.fn();
  const trailer = (phase: "playing" | "cinema" | "idle", muted = false) =>
    state.setPreview({ phase, item_id: phase === "idle" ? null : "jf:1", muted, since: "2026-01-01T00:00:00Z" });
  const now = () => state.getState().music;
  const entry = { kind: "song", id: "simulated-1", title: "Regen" } as const;
  /** What the app manager does. */
  const open = async (app: "youtube" | "jellyfin" | "steam" | "steam_game" | "launcher") => {
    await arbiter.beforeLaunch(app);
    state.setActiveApp(app);
  };

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    dir = mkdtempSync(path.join(tmpdir(), "qp-audio-"));
    settings = new SettingsStore({ file: path.join(dir, "settings.json"), debounceMs: 0 });
    state = new StateStore();
    backend = new SimulatedMusicBackend();
    music = new MusicService({
      backend,
      settings,
      state,
      imageProxy: new ImageProxy({ cacheDir: null }),
      signer: new MediaUrlSigner(Buffer.alloc(32, 7)),
      recentFile: null,
      outputTaken: () => usesOutputExclusively(state.getState().active_app),
    });
    arbiter = new AudioArbiter({ music, settings, state, pinOutput, mutePreview });
    mutePreview.mockClear();
    pinOutput.mockClear();
    await music.start();
    arbiter.start();
    await music.setup();
    await vi.waitFor(() => expect(now()?.status).toBe("ready"));
    await music.play(entry);
    expect(now()?.state).toBe("playing");
  });
  afterEach(async () => {
    arbiter.stop();
    await music.stop();
    vi.useRealTimers();
    // Waits for the debounced write, which would otherwise race with removing the folder.
    await settings.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("pauses before the app starts and asks afterwards", async () => {
    await open("youtube");
    expect(now()).toMatchObject({ state: "paused", resume_offer: false });
    expect(pinOutput).toHaveBeenCalledTimes(2);
    await open("launcher");
    expect(now()).toMatchObject({ state: "paused", resume_offer: true });
    await music.transport({ command: "play" });
    expect(now()).toMatchObject({ state: "playing", resume_offer: false });
  });

  it("withdraws the question after a while, or keeps it over another app", async () => {
    await open("youtube");
    await open("launcher");
    await open("steam");
    await open("steam_game");
    expect(now()?.resume_offer).toBe(false);
    await open("launcher");
    expect(now()?.resume_offer).toBe(true);
    vi.advanceTimersByTime(2 * 60_000);
    expect(now()).toMatchObject({ state: "paused", resume_offer: false });
  });

  it("goes on by itself or not at all, as configured", async () => {
    await settings.patch({ music: { resume_on_return: "auto" } });
    await open("jellyfin");
    await open("launcher");
    expect(now()?.state).toBe("paused");
    await vi.advanceTimersByTimeAsync(MUSIC_RESUME_DELAY_MS);
    expect(now()?.state).toBe("playing");
    await settings.patch({ music: { resume_on_return: "never" } });
    await open("jellyfin");
    await open("launcher");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(now()).toMatchObject({ state: "paused", resume_offer: false });
  });

  it("does not bring back music the user had paused", async () => {
    await settings.patch({ music: { resume_on_return: "auto" } });
    await music.transport({ command: "pause" });
    await open("youtube");
    await open("launcher");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(now()).toMatchObject({ state: "paused", resume_offer: false });
  });

  it("plays on during games if wanted", async () => {
    await settings.patch({ music: { on_game: "keep" } });
    await open("steam_game");
    expect(now()?.state).toBe("playing");
    await open("youtube");
    expect(now()?.state).toBe("paused");
  });

  it("silences music that was still starting", async () => {
    await music.transport({ command: "pause" });
    let started = () => {};
    backend.play = () => new Promise((resolve) => (started = resolve));
    await music.play(entry);
    await open("youtube");
    backend.playback = { ...backend.playback, state: "playing" };
    await backend.setVolume(50); // any message of the app
    started();
    await vi.waitFor(() => expect(now()?.state).toBe("paused"));
    await open("launcher");
    expect(now()?.resume_offer).toBe(true);
  });

  it("refuses music while Jellyfin has the output, but not during YouTube", async () => {
    await open("jellyfin");
    await expect(music.play(entry)).rejects.toMatchObject({ code: "music_busy", status: 409 });
    await expect(music.transport({ command: "play" })).rejects.toMatchObject({ code: "music_busy" });
    await music.transport({ command: "pause" });
    await open("youtube");
    await music.play(entry);
    expect(now()?.state).toBe("playing");
  });

  it("goes on if the app did not start", async () => {
    await arbiter.beforeLaunch("youtube");
    expect(now()?.state).toBe("paused");
    arbiter.launchFailed();
    await vi.advanceTimersByTimeAsync(MUSIC_RESUME_DELAY_MS);
    expect(now()?.state).toBe("playing");
  });

  describe("trailers with sound", () => {
    it("silence the music, which goes on by itself – whatever is set for apps", async () => {
      await settings.patch({ music: { resume_on_return: "never" } });
      trailer("playing", true);
      expect(now()?.state).toBe("playing");
      trailer("playing");
      await vi.waitFor(() => expect(now()?.state).toBe("paused"));
      trailer("cinema");
      trailer("cinema", true);
      await vi.advanceTimersByTimeAsync(PREVIEW_MUTED_MS);
      expect(now()).toMatchObject({ state: "playing", resume_offer: false });
      expect(mutePreview).not.toHaveBeenCalled();
    });

    it("follow each other without music in between", async () => {
      trailer("playing");
      await vi.waitFor(() => expect(now()?.state).toBe("paused"));
      trailer("idle");
      await vi.advanceTimersByTimeAsync(PREVIEW_ENDED_MS - 500);
      trailer("playing");
      await vi.advanceTimersByTimeAsync(PREVIEW_ENDED_MS);
      expect(now()?.state).toBe("paused");
      trailer("idle");
      // Longer than the delay before the next trailer starts.
      await vi.advanceTimersByTimeAsync(settings.get().trailers.debounce_ms);
      expect(now()?.state).toBe("paused");
      await vi.advanceTimersByTimeAsync(PREVIEW_GAP_MS);
      expect(now()?.state).toBe("playing");
    });

    it("are muted when somebody starts music", async () => {
      trailer("playing");
      await vi.waitFor(() => expect(now()?.state).toBe("paused"));
      await music.play({ kind: "song", id: "simulated-2", title: "Nachtzug" });
      expect(mutePreview).toHaveBeenCalledTimes(1);
      trailer("playing", true);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(now()).toMatchObject({ state: "playing", title: "Nachtzug" });
    });

    it("hand over to an app without music in between, even if they end late", async () => {
      trailer("playing");
      await vi.waitFor(() => expect(now()?.state).toBe("paused"));
      await arbiter.beforeLaunch("jellyfin");
      trailer("idle");
      state.setActiveApp("jellyfin");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(now()?.state).toBe("paused");
      await open("launcher");
      expect(now()?.resume_offer).toBe(true);
    });

    it("do not start music that was paused before, and keep the media keys", async () => {
      await music.transport({ command: "pause" });
      trailer("playing");
      expect(arbiter.handleKey("toggle")).toBe(false);
      trailer("idle");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(now()?.state).toBe("paused");
      expect(arbiter.handleKey("toggle")).toBe(true);
    });
  });

  describe("media keys", () => {
    it("control the music in the launcher and the app elsewhere", async () => {
      const injector = new SimulatedInputInjector();
      const press = vi.spyOn(injector, "sendVirtualKey");
      const router = new InputRouter({ injector, onMediaKey: (key) => arbiter.handleKey(key) });
      expect(router.routeKey("PLAY_PAUSE")).toEqual({ kind: "media" });
      await vi.waitFor(() => expect(now()?.state).toBe("paused"));
      router.routeKey("NEXT");
      await vi.waitFor(() => expect(now()).toMatchObject({ state: "playing", title: "Nachtzug" }));
      router.routeKey("STOP");
      await vi.waitFor(() => expect(now()?.state).toBe("paused"));
      expect(press).not.toHaveBeenCalled();
      router.routeKey("UP");
      await open("youtube");
      router.routeKey("PLAY_PAUSE");
      expect(press).toHaveBeenCalledTimes(2);
    });

    it("are left to the launcher without music", async () => {
      await settings.patch({ music: { enabled: false } });
      expect(arbiter.handleKey("toggle")).toBe(false);
    });

    it("of the TV remote tell play from pause", () => {
      const injector = new SimulatedInputInjector();
      const press = vi.spyOn(injector, "sendVirtualKey");
      const onMediaKey = vi.fn((key: string) => key !== "play");
      const cec = new CecSimplinkService(defaultConfig(), { state, injector, onMediaKey });
      for (const key of ["PLAY", "PAUSE", "FORWARD"]) (cec as any).handleKey(key);
      expect(onMediaKey.mock.calls.flat()).toEqual(["play", "pause", "next"]);
      expect(press).toHaveBeenCalledTimes(1);
    });
  });
});
