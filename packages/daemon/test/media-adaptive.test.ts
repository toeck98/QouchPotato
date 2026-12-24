import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MediaBridgeService,
  StateStore,
  loadConfig,
  type MediaTelemetryAdapter,
  type MediaTelemetrySnapshot,
  type QouchPotatoConfig,
} from "../src/index.js";

const CONFIG_PATH = fileURLToPath(new URL("../../../config/default.yaml", import.meta.url));

function makeConfig(media: Partial<QouchPotatoConfig["media"]> = {}): QouchPotatoConfig {
  const base = loadConfig({ path: CONFIG_PATH });
  return { ...base, media: { ...base.media, ...media } };
}

const playing = (patch: Partial<MediaTelemetrySnapshot> = {}): MediaTelemetrySnapshot => ({
  state: "playing",
  title: "Song",
  artist_or_series: "Artist",
  position_sec: 10,
  duration_sec: 200,
  ...patch,
});

class FakeAdapter implements MediaTelemetryAdapter {
  polls = 0;
  constructor(
    readonly name: string,
    public snapshot: MediaTelemetrySnapshot | null = null,
  ) {}
  async poll(): Promise<MediaTelemetrySnapshot | null> {
    this.polls++;
    return this.snapshot ? { ...this.snapshot } : null;
  }
}

function setup(adapter: FakeAdapter, media: Partial<QouchPotatoConfig["media"]> = {}) {
  const state = new StateStore();
  const bridge = new MediaBridgeService(makeConfig(media), { state, adapters: [adapter] });
  const updates: MediaTelemetrySnapshot[] = [];
  bridge.on("updated", (s) => updates.push(s));
  return { state, bridge, updates };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("MediaBridgeService: adaptive polling", () => {
  it("polls at the normal interval while media is active", async () => {
    vi.useFakeTimers();
    const a = new FakeAdapter("smtc", playing());
    const ctx = setup(a, { poll_interval_ms: 2000 });
    await ctx.bridge.start();
    expect(ctx.bridge.pollDelayMs()).toBe(2000);
    await vi.advanceTimersByTimeAsync(6000);
    expect(a.polls).toBe(4);
    ctx.bridge.stop();
  });

  it("slows down to 10 s in the idle launcher", async () => {
    vi.useFakeTimers();
    const a = new FakeAdapter("smtc");
    const ctx = setup(a, { poll_interval_ms: 2000 });
    await ctx.bridge.start();
    expect(ctx.bridge.pollDelayMs()).toBe(10_000);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(a.polls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(a.polls).toBe(2);
    ctx.bridge.stop();
  });

  it("throttles to 30 s while gaming without playback and speeds up when a player is launched", async () => {
    vi.useFakeTimers();
    const a = new FakeAdapter("smtc");
    const ctx = setup(a, { poll_interval_ms: 2000 });
    ctx.state.setActiveApp("steam");
    await ctx.bridge.start();
    expect(ctx.bridge.pollDelayMs()).toBe(30_000);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(a.polls).toBe(1);

    ctx.state.setActiveApp("jellyfin"); // reschedules with the normal cadence
    expect(ctx.bridge.pollDelayMs()).toBe(2000);
    await vi.advanceTimersByTimeAsync(2000);
    expect(a.polls).toBe(2);
    ctx.bridge.stop();
  });

  it("never polls faster than the configured interval", () => {
    const ctx = setup(new FakeAdapter("smtc"), { poll_interval_ms: 60_000 });
    expect(ctx.bridge.pollDelayMs()).toBe(60_000);
  });
});

describe("MediaBridgeService: position interpolation", () => {
  it("does not broadcast a normally advancing position", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T12:00:00.000Z"));
    const a = new FakeAdapter("smtc", playing({ position_sec: 10 }));
    const ctx = setup(a);
    await ctx.bridge.pollNow();
    expect(ctx.updates).toHaveLength(1);
    expect(ctx.state.getState().media).toMatchObject({
      position_sec: 10,
      position_at: "2026-01-01T12:00:00.000Z",
      playback_rate: 1,
      source: "smtc",
    });

    let broadcasts = 0;
    ctx.state.subscribe(() => broadcasts++);
    for (let i = 1; i <= 10; i++) {
      vi.advanceTimersByTime(2000);
      a.snapshot = playing({ position_sec: 10 + i * 2 });
      await ctx.bridge.pollNow();
    }
    expect(broadcasts).toBe(0);
    expect(ctx.updates).toHaveLength(1);
    expect(ctx.state.getState().media.position_sec).toBe(10);
    // pollNow still reports the freshest position
    expect((await ctx.bridge.pollNow()).position_sec).toBe(30);
  });

  it("broadcasts a seek (> 3 s from the interpolated position) with a new position_at", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T12:00:00.000Z"));
    const a = new FakeAdapter("smtc", playing({ position_sec: 10 }));
    const ctx = setup(a);
    await ctx.bridge.pollNow();

    vi.advanceTimersByTime(2000);
    a.snapshot = playing({ position_sec: 14 }); // 2 s off → within tolerance
    await ctx.bridge.pollNow();
    expect(ctx.updates).toHaveLength(1);

    vi.advanceTimersByTime(2000);
    a.snapshot = playing({ position_sec: 100 }); // seek forward
    await ctx.bridge.pollNow();
    expect(ctx.updates).toHaveLength(2);
    expect(ctx.state.getState().media).toMatchObject({
      position_sec: 100,
      position_at: "2026-01-01T12:00:04.000Z",
      playback_rate: 1,
      source: "smtc",
    });

    vi.advanceTimersByTime(2000);
    a.snapshot = playing({ position_sec: 5 }); // seek back
    await ctx.bridge.pollNow();
    expect(ctx.updates).toHaveLength(3);
  });

  it("detects slow drift against the last broadcast baseline", async () => {
    vi.useFakeTimers();
    const a = new FakeAdapter("smtc", playing({ position_sec: 0 }));
    const ctx = setup(a);
    await ctx.bridge.pollNow();
    // buffering: the wall clock advances 10 s, the player only 2 s
    vi.advanceTimersByTime(10_000);
    a.snapshot = playing({ position_sec: 2 });
    await ctx.bridge.pollNow();
    expect(ctx.updates).toHaveLength(2);
  });

  it("broadcasts status/title changes and uses playback_rate 0 for paused and idle", async () => {
    vi.useFakeTimers();
    const a = new FakeAdapter("smtc", playing());
    const ctx = setup(a);
    await ctx.bridge.pollNow();

    a.snapshot = playing({ state: "paused" });
    await ctx.bridge.pollNow();
    expect(ctx.state.getState().media).toMatchObject({ state: "paused", playback_rate: 0 });
    expect(ctx.state.getState().media.position_at).not.toBeNull();

    a.snapshot = playing({ state: "paused", title: "Other" });
    await ctx.bridge.pollNow();
    expect(ctx.state.getState().media.title).toBe("Other");

    a.snapshot = playing({ state: "paused", title: "Other", position_sec: 20 }); // seek while paused
    await ctx.bridge.pollNow();
    expect(ctx.state.getState().media.position_sec).toBe(20);

    a.snapshot = playing();
    await ctx.bridge.pollNow();
    expect(ctx.state.getState().media.playback_rate).toBe(1);

    a.snapshot = null;
    await ctx.bridge.pollNow();
    expect(ctx.state.getState().media).toMatchObject({ state: "idle", playback_rate: 0, position_at: null });
    expect(ctx.updates).toHaveLength(6);
  });
});
