import type { MusicState } from "@qouchpotato/protocol";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  currentSong,
  DaemonClient,
  musicNotice,
  musicPosition,
  musicVolumeAt,
  musicVolumeLabel,
  musicVolumeLevel,
  musicVolumeStep,
  MUSIC_VOLUME_HOLD_MS,
  useMusic,
  useMusicVolume,
} from "../src/index.js";

const AT = "2026-12-24T10:00:00.000Z";
const music = (patch: Partial<MusicState> = {}): MusicState => ({
  status: "ready",
  state: "playing",
  song_id: "abcdefghijk",
  title: "Nachtzug",
  artist: "Die Band",
  album: null,
  artwork_url: null,
  position_sec: 10,
  position_at: AT,
  duration_sec: 60,
  volume: 50,
  muted: false,
  shuffle: false,
  repeat: "none",
  source_label: null,
  resume_offer: false,
  error: null,
  ...patch,
});
const entry = (id: string) => ({ kind: "song" as const, id, title: `Titel ${id}`, subtitle: null });

describe("music state", () => {
  it("counts on while it is playing, up to the end", () => {
    const later = Date.parse(AT) + 5000;
    expect(musicPosition(music(), later)).toBe(15);
    expect(musicPosition(music({ state: "paused" }), later)).toBe(10);
    expect(musicPosition(music(), later + 600_000)).toBe(60);
    expect(musicPosition(music({ duration_sec: 0 }), later + 600_000)).toBe(615);
  });

  it("explains what is missing", () => {
    expect(musicNotice(music())).toBeNull();
    expect(musicNotice(music({ status: "offline" }))).toBeNull();
    expect(musicNotice(music({ status: "not_installed" }))?.text).toContain("Pear Desktop");
    expect(musicNotice(music({ status: "starting" }))?.action).toBeNull();
  });

  it("has ten volume levels above silence, and no level beyond them", () => {
    for (let level = 0; level <= 10; level++) {
      const now = music({ volume: level * 10 });
      expect(musicVolumeLevel(now)).toBe(level);
      expect(musicVolumeStep(now, 1).volume).toBe(Math.min(level + 1, 10) * 10);
      expect(musicVolumeStep(now, -1).volume).toBe(Math.max(level - 1, 0) * 10);
    }
    expect([musicVolumeAt(-3).volume, musicVolumeAt(14).volume]).toEqual([0, 100]);
  });

  it("names the volume and ends a mute when it gets louder", () => {
    expect(musicVolumeLabel(music())).toBe("5 / 10");
    expect(musicVolumeLabel(music({ volume: 0 }))).toBe("Stumm");
    expect(musicVolumeLabel(music({ muted: true }))).toBe("Stumm");
    expect(musicVolumeStep(music({ muted: true }), 1).muted).toBe(false);
    expect(musicVolumeStep(music({ muted: true }), -1).muted).toBeUndefined();
  });

  it("turns the current song into a favourite", () => {
    expect(currentSong(music())).toEqual({ kind: "song", id: "abcdefghijk", title: "Nachtzug", subtitle: "Die Band" });
    expect(currentSong(music({ song_id: null }))).toBeNull();
  });
});

describe("useMusicVolume", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const start = (initial: MusicState, accept = true) => {
    const send = vi.fn(async (_: { volume?: number; muted?: boolean }) => accept);
    const { result, rerender } = renderHook(({ state }) => useMusicVolume(state, send), {
      initialProps: { state: initial },
    });
    return { send, result, follow: (state: MusicState) => rerender({ state }) };
  };
  const sent = (send: ReturnType<typeof start>["send"]) => send.mock.calls.map(([change]) => change.volume);

  it("reaches every level with presses that are faster than the state", async () => {
    const { send, result } = start(music({ volume: 0 }));
    await act(async () => {
      for (let i = 0; i < 11; i++) result.current.step(1);
    });
    expect(sent(send)).toEqual([10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 100]);
    expect(result.current).toMatchObject({ level: 10, label: "10 / 10" });
    await act(async () => {
      for (let i = 0; i < 11; i++) result.current.step(-1);
    });
    expect(sent(send).slice(11)).toEqual([90, 80, 70, 60, 50, 40, 30, 20, 10, 0, 0]);
    expect(result.current).toMatchObject({ level: 0, label: "Stumm" });
  });

  it("is not thrown back by an older state, and follows the daemon afterwards", async () => {
    const { result, follow } = start(music({ volume: 50 }));
    await act(async () => result.current.step(1));
    follow(music({ volume: 20 }));
    expect(result.current.label).toBe("6 / 10");
    await act(() => vi.advanceTimersByTimeAsync(MUSIC_VOLUME_HOLD_MS));
    expect(result.current.label).toBe("2 / 10");
  });

  it("gets louder out of a mute", async () => {
    const { send, result } = start(music({ volume: 30, muted: true }));
    expect(result.current.label).toBe("Stumm");
    await act(async () => result.current.step(1));
    expect(send).toHaveBeenCalledWith({ volume: 40, muted: false });
    expect(result.current.label).toBe("4 / 10");
  });

  it("takes back what was refused", async () => {
    const { result } = start(music({ volume: 50 }), false);
    await act(async () => result.current.set(8));
    expect(result.current.label).toBe("5 / 10");
  });
});

describe("useMusic", () => {
  let calls: { method: string; path: string; body: unknown }[];
  let refuse: boolean;
  const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
  beforeEach(() => {
    calls = [];
    refuse = false;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      calls.push({
        method,
        path: url.pathname.replace("/api/v1/music/", "") + url.search,
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      if (refuse && method !== "GET") {
        return Response.json({ ok: false, error: "music_busy", message: "Belegt." }, { status: 409 });
      }
      if (url.pathname.endsWith("/library")) return Response.json({ ok: true, favorites: [entry("a")], recent: [] });
      if (url.pathname.endsWith("/search")) {
        return Response.json({ ok: true, items: [{ ...entry("r"), artwork_url: null }] });
      }
      return Response.json({ ok: true });
    });
  });
  afterEach(() => vi.unstubAllGlobals());
  const start = async () => {
    const client = new DaemonClient({ baseUrl: "http://htpc.local:8080", token: null });
    const { result } = renderHook(() => useMusic(client));
    await settle();
    calls = [];
    return result;
  };

  it("keeps favourites, also with two presses in a row, and takes back what was refused", async () => {
    const result = await start();
    expect(result.current.isFavorite({ id: "a" })).toBe(true);
    act(() => {
      result.current.toggleFavorite(entry("b"));
      result.current.toggleFavorite(entry("a"));
    });
    await settle();
    expect(calls.map((c) => [c.method, (c.body as any).favorites.map((f: any) => f.id)])).toEqual([
      ["PUT", ["b", "a"]],
      ["PUT", ["b"]],
    ]);
    refuse = true;
    act(() => result.current.toggleFavorite(entry("c")));
    await settle();
    expect(result.current.error).toBe("Belegt.");
    expect(result.current.favorites.map((f) => f.id)).toEqual(["a"]);
  });

  it("searches, and plays a pasted link right away", async () => {
    const result = await start();
    act(() => result.current.search(" nacht "));
    await settle();
    expect(calls[0]?.path).toBe("search?q=nacht");
    expect(result.current.results?.map((r) => r.id)).toEqual(["r"]);
    act(() => result.current.search("https://music.youtube.com/playlist?list=PLabc_123"));
    await settle();
    expect(result.current.results).toBeNull();
    expect(calls.at(-1)).toEqual({ method: "POST", path: "play", body: { kind: "list", id: "PLabc_123" } });
  });

  it("reads the history again after a start", async () => {
    const result = await start();
    act(() => result.current.play({ ...entry("r"), artwork_url: "/x" } as never));
    await settle();
    expect(calls).toMatchObject([{ path: "play", body: entry("r") }, { path: "library" }]);
  });
});
