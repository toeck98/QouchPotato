import { describe, expect, it, vi } from "vitest";
import { StateStore, type StateChangeEvent } from "../src/index.js";

describe("StateStore", () => {
  it("starts with the /api/v1/state schema defaults", () => {
    const s = new StateStore().getState();
    expect(Object.keys(s).sort()).toEqual(["active_app", "ambilight", "bluetooth", "media", "tv_cec_connected", "vpn"]);
    expect(s.active_app).toBe("launcher");
    expect(s.tv_cec_connected).toBe(false);
    expect(s.media).toEqual({
      state: "idle",
      title: null,
      artist_or_series: null,
      position_sec: 0,
      duration_sec: 0,
      position_at: null,
      playback_rate: 0,
      source: "none",
    });
    expect(s.vpn.provider).toBe("nordvpn");
    expect(s.vpn.connected).toBe(false);
    expect(s.ambilight.mode).toBe("off");
    expect(s.ambilight.color_rgb).toBeNull();
  });

  it("accepts an initial partial state", () => {
    const store = new StateStore({ active_app: "youtube", vpn: { mode: "nordvpn_cli" } });
    expect(store.getState().active_app).toBe("youtube");
    expect(store.getState().vpn.mode).toBe("nordvpn_cli");
    expect(store.getState().vpn.provider).toBe("nordvpn");
  });

  it("returns deeply frozen snapshots", () => {
    const store = new StateStore();
    const snap = store.getState() as any;
    expect(Object.isFrozen(snap)).toBe(true);
    expect(Object.isFrozen(snap.media)).toBe(true);
    expect(() => {
      snap.active_app = "youtube";
    }).toThrow(TypeError);
    expect(() => {
      snap.media.title = "x";
    }).toThrow(TypeError);
    expect(store.getState().active_app).toBe("launcher");
  });

  it("keeps old snapshots unchanged after updates", () => {
    const store = new StateStore();
    const before = store.getState();
    store.setActiveApp("jellyfin");
    expect(before.active_app).toBe("launcher");
    expect(store.getState().active_app).toBe("jellyfin");
    expect(store.getState()).not.toBe(before);
  });

  it("shares untouched sub-trees structurally", () => {
    const store = new StateStore();
    const before = store.getState();
    store.updateMedia({ state: "playing" });
    expect(store.getState().vpn).toBe(before.vpn);
    expect(store.getState().media).not.toBe(before.media);
  });

  it("returns the same snapshot reference while nothing changes", () => {
    const store = new StateStore();
    expect(store.getState()).toBe(store.getState());
    const snap = store.getState();
    store.setActiveApp("launcher");
    expect(store.getState()).toBe(snap);
  });

  it("emits previous, new state and diff on change", () => {
    const store = new StateStore();
    const events: StateChangeEvent[] = [];
    store.subscribe((e) => events.push(e));
    const before = store.getState();

    const diff = store.updateMedia({ state: "playing", title: "Dune", position_sec: 12 });

    expect(events).toHaveLength(1);
    const [e] = events;
    expect(e!.previous).toBe(before);
    expect(e!.state).toBe(store.getState());
    expect(e!.state.media.title).toBe("Dune");
    expect(e!.diff).toEqual({ media: { state: "playing", title: "Dune", position_sec: 12 } });
    expect(diff).toEqual(e!.diff);
  });

  it("setMedia replaces the whole media block and resets cleanly to idle", () => {
    const store = new StateStore();
    const listener = vi.fn();
    store.subscribe(listener);
    const media = {
      state: "playing",
      title: "Dune",
      artist_or_series: "2021",
      position_sec: 3,
      duration_sec: 9,
      position_at: "2026-01-01T00:00:00.000Z",
      playback_rate: 1,
      source: "smtc",
    } as const;
    expect(store.setMedia(media)).toEqual({ media });
    expect(store.setMedia(media)).toBeNull(); // unchanged → no event
    const idle = {
      state: "idle",
      title: null,
      artist_or_series: null,
      position_sec: 0,
      duration_sec: 0,
      position_at: null,
      playback_rate: 0,
      source: "none",
    } as const;
    expect(store.setMedia(idle)).toEqual({ media: idle });
    expect(store.getState().media).toEqual(idle);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("only includes effectively changed fields in the diff", () => {
    const store = new StateStore();
    store.updateMedia({ state: "playing", title: "A" });
    const listener = vi.fn();
    store.subscribe(listener);
    store.updateMedia({ state: "playing", title: "B" });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0]![0].diff).toEqual({ media: { title: "B" } });
  });

  it("does not emit when nothing effectively changed", () => {
    const store = new StateStore();
    const listener = vi.fn();
    store.subscribe(listener);
    expect(store.setActiveApp("launcher")).toBeNull();
    expect(store.setTvCecConnected(false)).toBeNull();
    expect(store.updateMedia({})).toBeNull();
    expect(store.updateMedia({ state: "idle", title: null })).toBeNull();
    expect(store.updateVpn({ provider: "nordvpn" })).toBeNull();
    expect(store.update({})).toBeNull();
    expect(listener).not.toHaveBeenCalled();
  });

  it("ignores undefined values in patches", () => {
    const store = new StateStore();
    const listener = vi.fn();
    store.subscribe(listener);
    store.updateMedia({ title: undefined });
    expect(listener).not.toHaveBeenCalled();
  });

  it("allows clearing nullable fields with null", () => {
    const store = new StateStore();
    store.updateVpn({ country: "Germany", ip: "1.2.3.4" });
    const diff = store.updateVpn({ country: null });
    expect(diff).toEqual({ vpn: { country: null } });
    expect(store.getState().vpn.country).toBeNull();
    expect(store.getState().vpn.ip).toBe("1.2.3.4");
  });

  it("compares tuple values (color_rgb) by value", () => {
    const store = new StateStore();
    const listener = vi.fn();
    store.updateAmbilight({ color_rgb: [255, 200, 100] });
    store.subscribe(listener);
    store.updateAmbilight({ color_rgb: [255, 200, 100] });
    expect(listener).not.toHaveBeenCalled();
    store.updateAmbilight({ color_rgb: [255, 200, 101] });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0]![0].diff).toEqual({ ambilight: { color_rgb: [255, 200, 101] } });
  });

  it("does not alias caller-provided arrays", () => {
    const store = new StateStore();
    const rgb: [number, number, number] = [1, 2, 3];
    store.updateAmbilight({ color_rgb: rgb });
    rgb[0] = 99;
    expect(store.getState().ambilight.color_rgb).toEqual([1, 2, 3]);
  });

  it("supports a combined multi-domain update with a single event", () => {
    const store = new StateStore();
    const listener = vi.fn();
    store.subscribe(listener);
    store.update({
      active_app: "youtube",
      tv_cec_connected: true,
      ambilight: { enabled: true, brightness: 40 },
    });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0]![0].diff).toEqual({
      active_app: "youtube",
      tv_cec_connected: true,
      ambilight: { enabled: true, brightness: 40 },
    });
  });

  it("provides typed domain helpers", () => {
    const store = new StateStore();
    store.setActiveApp("youtube");
    store.setTvCecConnected(true);
    store.updateVpn({ connected: true, country: "Germany", mode: "nordvpn_cli" });
    store.updateAmbilight({ reachable: true, mode: "bias_light" });
    const s = store.getState();
    expect(s.active_app).toBe("youtube");
    expect(s.tv_cec_connected).toBe(true);
    expect(s.vpn).toMatchObject({ connected: true, country: "Germany", mode: "nordvpn_cli" });
    expect(s.ambilight).toMatchObject({ reachable: true, mode: "bias_light" });
  });

  it("rejects unknown fields without changing state", () => {
    const store = new StateStore();
    const snap = store.getState();
    expect(() => store.update({ bogus: 1 } as any)).toThrowError(/Unknown state field "bogus"/);
    expect(() => store.update({ media: { nope: 1 } } as any)).toThrowError(/media\.nope/);
    expect(store.getState()).toBe(snap);
  });

  it("supports unsubscribe", () => {
    const store = new StateStore();
    const listener = vi.fn();
    const off = store.subscribe(listener);
    store.setActiveApp("youtube");
    off();
    store.setActiveApp("jellyfin");
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("isolates failing listeners", () => {
    const store = new StateStore();
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const good = vi.fn();
    store.subscribe(() => {
      throw new Error("boom");
    });
    store.subscribe(good);
    expect(() => store.setActiveApp("youtube")).not.toThrow();
    expect(good).toHaveBeenCalledTimes(1);
    expect(store.getState().active_app).toBe("youtube");
    spy.mockRestore();
  });

  it("lets listeners read the new state and trigger follow-up updates", () => {
    const store = new StateStore();
    const seen: string[] = [];
    store.subscribe((e) => {
      seen.push(e.state.active_app);
      if (e.state.active_app === "youtube") store.setActiveApp("jellyfin");
    });
    store.setActiveApp("youtube");
    expect(seen).toEqual(["youtube", "jellyfin"]);
    expect(store.getState().active_app).toBe("jellyfin");
  });
});
