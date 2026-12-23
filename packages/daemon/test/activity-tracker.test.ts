/**
 * PR 13: ActivityTracker (idle time, hard/soft inhibitors, OS input polling) and its wiring into the API server
 * (REST control requests, WS v2 `UI_ACTIVITY`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  ActivityTracker,
  DaemonApiServer,
  HARD_INHIBITORS,
  SOFT_INHIBITORS,
  StateStore,
  WinHelperError,
  createDaemon,
  loadConfig,
  type DaemonApiDeps,
  type HardInhibitor,
  type SoftInhibitor,
} from "../src/index.js";

const IDLE = 60_000;
const MAX_DEFER = 300_000;

// Low-entropy, runtime-built test credential.
const TOKEN = ["activity", "test"].join("-");
const AUTH = { authorization: `Bearer ${TOKEN}` };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});
afterEach(() => {
  vi.useRealTimers();
});

const make = (options: ConstructorParameters<typeof ActivityTracker>[0] = {}) =>
  new ActivityTracker({ pollIntervalMs: 1_000, ...options });

/** Idle long enough for every threshold in the tests. */
const goIdle = (ms = IDLE) => vi.setSystemTime(Date.now() + ms);

describe("idle time", () => {
  it("starts with a startup activity and tracks idle_ms", () => {
    const t = make();
    expect(t.getSnapshot()).toMatchObject({ last_source: "startup", idle_ms: 0, last_activity_at: 1_000_000 });
    expect(t.isIdleFor(IDLE)).toBe(false);
    goIdle(IDLE - 1);
    expect(t.isIdleFor(IDLE)).toBe(false);
    goIdle(1);
    expect(t.isIdleFor(IDLE)).toBe(true);
    expect(t.canAutoUpdateIdle(IDLE)).toBe(true);
    expect(t.canStartAmbient(IDLE)).toBe(true);
    t.recordActivity("cec");
    expect(t.getSnapshot()).toMatchObject({ last_source: "cec", idle_ms: 0 });
    expect(t.canAutoUpdateIdle(IDLE)).toBe(false);
    expect(t.canStartAmbient(IDLE)).toBe(false);
  });

  it("accepts explicit timestamps, never moves backwards and clamps the future", () => {
    const t = make();
    t.recordActivity("hotkey", 1_000_000 - 5_000);
    expect(t.getSnapshot().last_source).toBe("startup");
    t.recordActivity("mqtt", Date.now() + 99_000);
    expect(t.getSnapshot().last_activity_at).toBe(Date.now());
    expect(t.getSnapshot().last_source).toBe("mqtt");
  });

  it("evaluates isIdleFor / can* against an explicit nowMs", () => {
    const t = make();
    expect(t.isIdleFor(IDLE, Date.now() + IDLE)).toBe(true);
    expect(t.canAutoUpdateIdle(IDLE, Date.now() + IDLE)).toBe(true);
    expect(t.getSnapshot(Date.now() + 5_000).idle_ms).toBe(5_000);
  });
});

describe("UI_ACTIVITY throttling", () => {
  it("counts the first ui event and ignores ui events within 1 s of the previous one", () => {
    const t = make();
    goIdle(10_000);
    t.recordActivity("ui");
    const first = t.getSnapshot().last_activity_at;
    expect(first).toBe(Date.now());
    vi.advanceTimersByTime(999);
    t.recordActivity("ui");
    expect(t.getSnapshot().last_activity_at).toBe(first);
    vi.advanceTimersByTime(1);
    t.recordActivity("ui");
    expect(t.getSnapshot().last_activity_at).toBe(first + 1_000);
  });

  it("does not throttle other sources and does not let them reset the ui window", () => {
    const t = make();
    t.recordActivity("ui");
    vi.advanceTimersByTime(500);
    t.recordActivity("api");
    expect(t.getSnapshot()).toMatchObject({ last_source: "api" });
    vi.advanceTimersByTime(100);
    t.recordActivity("ui"); // 600 ms after the previous ui event: still throttled
    expect(t.getSnapshot().last_source).toBe("api");
  });
});

describe("hard inhibitors", () => {
  it("has exactly the 7 documented kinds", () => {
    expect([...HARD_INHIBITORS]).toEqual([
      "active_app_not_launcher",
      "gaming",
      "foreground_media",
      "tv_standby",
      "manual",
      "pairing",
      "steam_switch",
    ]);
  });

  it.each(HARD_INHIBITORS.map((k) => [k]))("%s blocks auto-update and ambient until cleared", (kind) => {
    const t = make();
    goIdle();
    expect(t.canAutoUpdateIdle(IDLE)).toBe(true);
    t.setInhibitor(kind, true, "because");
    expect(t.canAutoUpdateIdle(IDLE)).toBe(false);
    expect(t.canStartAmbient(IDLE)).toBe(false);
    expect(t.getSnapshot()).toMatchObject({
      can_auto_update_idle: false,
      can_start_ambient: false,
      hard_inhibitors: [{ kind, reason: "because", since: Date.now() }],
    });
    t.setInhibitor(kind, false);
    expect(t.canAutoUpdateIdle(IDLE)).toBe(true);
    expect(t.canStartAmbient(IDLE)).toBe(true);
    expect(t.getSnapshot().hard_inhibitors).toEqual([]);
  });

  it.each(HARD_INHIBITORS.map((k) => [k]))("derived source for %s blocks while it returns true", (kind) => {
    let on = false;
    const t = make({ hardSources: { [kind]: () => on } });
    goIdle();
    expect(t.canAutoUpdateIdle(IDLE)).toBe(true);
    on = true;
    expect(t.canAutoUpdateIdle(IDLE)).toBe(false);
    expect(t.canStartAmbient(IDLE)).toBe(false);
    expect(t.getSnapshot().hard_inhibitors.map((h) => h.kind)).toEqual([kind]);
    on = false;
    expect(t.canAutoUpdateIdle(IDLE)).toBe(true);
  });

  it("requires ALL hard inhibitors to be cleared and keeps the original since on re-activation", () => {
    const t = make();
    goIdle();
    t.setInhibitor("gaming", true, undefined, 42);
    t.setInhibitor("pairing", true);
    t.setInhibitor("gaming", true); // keeps since = 42
    expect(t.getSnapshot().hard_inhibitors.find((h) => h.kind === "gaming")?.since).toBe(42);
    t.setInhibitor("gaming", false);
    expect(t.canAutoUpdateIdle(IDLE)).toBe(false);
    t.setInhibitor("pairing", false);
    expect(t.canAutoUpdateIdle(IDLE)).toBe(true);
  });

  it("ignores a throwing derived source", () => {
    const t = make({
      hardSources: {
        manual: () => {
          throw new Error("boom");
        },
      },
    });
    goIdle();
    expect(t.canAutoUpdateIdle(IDLE)).toBe(true);
  });
});

describe("soft inhibitors", () => {
  it.each(SOFT_INHIBITORS.map((k) => [k]))("%s blocks before max_defer_ms and allows after it", (kind) => {
    const t = make({ softMaxDeferMs: MAX_DEFER });
    goIdle(); // idle is satisfied; only the inhibitor decides
    t.setSoftInhibitor(kind, true, "playing");
    expect(t.canAutoUpdateIdle(IDLE)).toBe(false);
    expect(t.canStartAmbient(IDLE)).toBe(false);
    expect(t.getSnapshot().effective_soft_inhibitors).toEqual([kind]);

    vi.advanceTimersByTime(MAX_DEFER - 1);
    expect(t.canAutoUpdateIdle(IDLE)).toBe(false);
    expect(t.canStartAmbient(IDLE)).toBe(false);

    vi.advanceTimersByTime(1);
    expect(t.canAutoUpdateIdle(IDLE)).toBe(true);
    expect(t.canStartAmbient(IDLE)).toBe(true);
    const snap = t.getSnapshot();
    expect(snap.effective_soft_inhibitors).toEqual([]);
    expect(snap.soft_inhibitors).toEqual([
      { kind, reason: "playing", since: expect.any(Number), max_defer_ms: MAX_DEFER, expired: true },
    ]);
  });

  it("defaults to 5 minutes and supports per-inhibitor and per-activation overrides", () => {
    const t = make({ softMaxDeferOverrides: { cinema_mode: 10_000 } });
    goIdle();
    t.setSoftInhibitor("preview_playing", true);
    t.setSoftInhibitor("cinema_mode", true);
    const byKind = (k: SoftInhibitor) => t.getSnapshot().soft_inhibitors.find((s) => s.kind === k)?.max_defer_ms;
    expect(byKind("preview_playing")).toBe(300_000);
    expect(byKind("cinema_mode")).toBe(10_000);
    vi.advanceTimersByTime(10_000);
    expect(t.getSnapshot().effective_soft_inhibitors).toEqual(["preview_playing"]);
    t.setSoftInhibitor("cinema_mode", false);
    t.setSoftInhibitor("cinema_mode", true, undefined, undefined, 1_000);
    expect(byKind("cinema_mode")).toBe(1_000);
  });

  it("does not refresh the defer budget when re-activated, and clears properly", () => {
    const t = make({ softMaxDeferMs: MAX_DEFER });
    goIdle(MAX_DEFER + IDLE);
    t.setSoftInhibitor("preview_playing", true, undefined, Date.now() - MAX_DEFER);
    t.setSoftInhibitor("preview_playing", true); // still the original since
    expect(t.canAutoUpdateIdle(IDLE)).toBe(true);
    t.setSoftInhibitor("preview_playing", false);
    expect(t.getSnapshot().soft_inhibitors).toEqual([]);
  });

  it("combinations: an expired soft inhibitor does not hide an active hard one", () => {
    const t = make({ softMaxDeferMs: MAX_DEFER });
    goIdle();
    t.setSoftInhibitor("cinema_mode", true, undefined, Date.now() - MAX_DEFER);
    expect(t.canAutoUpdateIdle(IDLE)).toBe(true);
    t.setInhibitor("manual", true);
    expect(t.canAutoUpdateIdle(IDLE)).toBe(false);
    expect(t.canStartAmbient(IDLE)).toBe(false);
    t.setInhibitor("manual", false);
    t.setSoftInhibitor("preview_playing", true); // fresh soft one blocks again
    expect(t.canAutoUpdateIdle(IDLE)).toBe(false);
  });
});

describe("OS input polling", () => {
  const helper = (impl: () => Promise<{ supported: boolean; idleMs?: number | null; reason?: string | null }>) => ({
    getIdleMs: vi.fn(impl),
  });

  it("advances lastActivityAt when OS input is fresher and ignores older OS input", async () => {
    let idleMs = 0;
    const h = helper(async () => ({ supported: true, idleMs }));
    const t = make({ idleSource: h });
    goIdle(30_000);
    idleMs = 2_000; // input 2 s ago
    await t.pollOsIdle();
    expect(t.getSnapshot()).toMatchObject({ last_source: "os_input", last_activity_at: Date.now() - 2_000 });

    // Older than the recorded activity: ignored.
    t.recordActivity("api");
    const at = t.getSnapshot().last_activity_at;
    idleMs = 50_000;
    await t.pollOsIdle();
    expect(t.getSnapshot()).toMatchObject({ last_source: "api", last_activity_at: at });
  });

  it("polls on the configured interval after start() and stops on stop()", async () => {
    const h = helper(async () => ({ supported: true, idleMs: 100_000 }));
    const t = make({ idleSource: h, pollIntervalMs: 1_000 });
    t.start();
    t.start(); // idempotent
    await vi.advanceTimersByTimeAsync(3_000);
    const calls = h.getIdleMs.mock.calls.length;
    expect(calls).toBeGreaterThanOrEqual(3);
    t.stop();
    t.stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.getIdleMs.mock.calls.length).toBe(calls);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("unrefs its timer", () => {
    const unref = vi.fn();
    const t = make({
      idleSource: helper(async () => ({ supported: true, idleMs: 1e9 })),
      setInterval: () => ({ unref }) as unknown as ReturnType<typeof setInterval>,
      clearInterval: () => {},
    });
    t.start();
    expect(unref).toHaveBeenCalled();
    t.stop();
  });

  it("falls back gracefully when the helper reports supported:false", async () => {
    const h = helper(async () => ({ supported: false, reason: "no session" }));
    const t = make({ idleSource: h });
    t.start();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.getIdleMs).toHaveBeenCalledTimes(1); // polling disabled after the first answer
    expect(vi.getTimerCount()).toBe(0);
    expect(t.getSnapshot().last_source).toBe("startup");
  });

  it("falls back gracefully on a not_supported rejection", async () => {
    const h = helper(async () => {
      throw new WinHelperError("not_supported", "idle not supported");
    });
    const onWarning = vi.fn();
    const t = make({ idleSource: h, onWarning });
    t.start();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.getIdleMs).toHaveBeenCalledTimes(1);
    expect(onWarning).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps polling (and warns) after other rejected helper calls, ignoring junk values", async () => {
    const answers: (() => Promise<{ supported: boolean; idleMs?: number | null }>)[] = [
      async () => {
        throw new Error("pipe closed");
      },
      async () => ({ supported: true, idleMs: null }),
      async () => ({ supported: true, idleMs: -5 }),
      async () => ({ supported: true, idleMs: Number.NaN }),
    ];
    let i = 0;
    const h = helper(() => (answers[i++] ?? answers[3]!)());
    const onWarning = vi.fn();
    const t = make({ idleSource: h, onWarning });
    t.start();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(h.getIdleMs.mock.calls.length).toBeGreaterThanOrEqual(4);
    expect(onWarning).toHaveBeenCalledTimes(1);
    expect(t.getSnapshot().last_source).toBe("startup");
    t.stop();
  });

  it("works without a helper (no polling, no timers)", () => {
    const t = make();
    t.start();
    expect(vi.getTimerCount()).toBe(0);
    t.stop();
  });
});

// ---------------------------------------------------------------------------
// wiring: REST + WS
// ---------------------------------------------------------------------------

function makeDeps(activity: ActivityTracker) {
  const state = new StateStore();
  return {
    state,
    apps: { launch: vi.fn(async (app: string) => ({ app, started: true, focused: true, pid: 1 })) },
    input: { routeKey: vi.fn(), sendText: vi.fn() },
    vpn: { connect: vi.fn(), disconnect: vi.fn() },
    ambilight: {
      enabled: true,
      applyState: vi.fn(async () => null),
      handleTvStandby: vi.fn(async () => true),
      handleTvWake: vi.fn(async () => true),
    },
    cec: { powerOnTv: vi.fn(() => true), standbyTv: vi.fn(() => true) },
    power: { suspend: vi.fn(), reboot: vi.fn(), poweroff: vi.fn() },
    diagnostics: vi.fn(async () => ({}) as never),
    activity,
  };
}

describe("API wiring", () => {
  let api: DaemonApiServer;
  let tracker: ActivityTracker;

  beforeEach(() => {
    // Fastify's inject needs real timers; only the clock is faked here.
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    tracker = make();
    api = new DaemonApiServer(
      { server: { host: "127.0.0.1", port: 0, auth_token: TOKEN } },
      makeDeps(tracker) as unknown as DaemonApiDeps,
    );
  });
  afterEach(async () => {
    await api.close();
  });

  it("polling GETs do not reset the idle timer, control POSTs do", async () => {
    const start = tracker.getSnapshot().last_activity_at;
    vi.setSystemTime(start + 120_000);
    for (const url of ["/health", "/api/v1/state", "/api/v1/diagnostics", "/api/v1/capabilities"]) {
      const res = await api.app.inject({ method: "GET", url, headers: AUTH });
      expect(res.statusCode).toBe(200);
    }
    expect(tracker.getSnapshot()).toMatchObject({ last_activity_at: start, last_source: "startup" });
    expect(tracker.isIdleFor(IDLE)).toBe(true);

    const res = await api.app.inject({
      method: "POST",
      url: "/api/v1/apps/launch",
      headers: AUTH,
      payload: { app: "youtube" },
    });
    expect(res.statusCode).toBe(200);
    expect(tracker.getSnapshot()).toMatchObject({ last_activity_at: Date.now(), last_source: "api" });
    expect(tracker.isIdleFor(IDLE)).toBe(false);
  });

  it("unauthenticated or rejected control requests do not count as activity", async () => {
    const start = tracker.getSnapshot().last_activity_at;
    vi.setSystemTime(start + 120_000);
    const res = await api.app.inject({ method: "POST", url: "/api/v1/apps/launch", payload: { app: "youtube" } });
    expect(res.statusCode).toBe(401);
    expect(tracker.getSnapshot().last_source).toBe("startup");
  });
});

describe("WebSocket UI_ACTIVITY", () => {
  let api: DaemonApiServer;
  let tracker: ActivityTracker;
  let ws: WebSocket;

  beforeEach(async () => {
    // Real timers: the ws transport needs them. The tracker clock stays controllable.
    vi.useRealTimers();
    tracker = make({ now: () => clock });
    clock = 1_000_000;
    api = new DaemonApiServer(
      { server: { host: "127.0.0.1", port: 0, auth_token: TOKEN } },
      makeDeps(tracker) as unknown as DaemonApiDeps,
    );
    const info = await api.start({ host: "127.0.0.1", port: 0 });
    ws = new WebSocket(`ws://127.0.0.1:${info.port}/ws`, { headers: AUTH });
    await new Promise<void>((res, rej) => {
      ws.once("open", () => res());
      ws.once("error", rej);
    });
  });
  afterEach(async () => {
    ws.terminate();
    await api.close();
  });

  let clock = 0;
  const received: unknown[] = [];
  const settle = () => new Promise((r) => setTimeout(r, 50));
  const collect = () => ws.on("message", (d) => received.push(JSON.parse(d.toString())));

  it("records throttled ui activity from a v2 connection", async () => {
    received.length = 0;
    collect();
    ws.send(JSON.stringify({ type: "HELLO", protocol_version: 2 }));
    await settle();

    clock += 30_000;
    ws.send(JSON.stringify({ type: "UI_ACTIVITY" }));
    await settle();
    expect(tracker.getSnapshot()).toMatchObject({ last_source: "ui", last_activity_at: clock });

    const first = clock;
    clock += 500;
    ws.send(JSON.stringify({ type: "UI_ACTIVITY" }));
    await settle();
    expect(tracker.getSnapshot().last_activity_at).toBe(first); // throttled (1/s)

    clock += 500;
    ws.send(JSON.stringify({ type: "UI_ACTIVITY" }));
    await settle();
    expect(tracker.getSnapshot().last_activity_at).toBe(clock);
    expect(received.filter((m) => (m as { type?: string }).type === "ERROR")).toEqual([]);
  });

  it("rejects UI_ACTIVITY before HELLO (v1 connection) without recording activity", async () => {
    received.length = 0;
    collect();
    await settle();
    clock += 30_000;
    ws.send(JSON.stringify({ type: "UI_ACTIVITY" }));
    await settle();
    expect(tracker.getSnapshot().last_source).toBe("startup");
    expect(received).toContainEqual(
      expect.objectContaining({ type: "ERROR", payload: expect.objectContaining({ error: "hello_required" }) }),
    );
  });
});

describe("daemon wiring", () => {
  const makeDaemon = () => {
    const config = loadConfig();
    return createDaemon({
      config: {
        ...config,
        server: { host: "127.0.0.1", port: 0, allow_insecure_no_auth: true },
        cec: { ...config.cec, enabled: false },
        hyperion: { ...config.hyperion, enabled: false },
        mqtt: { ...config.mqtt, enabled: false },
      },
      simulate: true,
      autoLaunch: false,
      logger: { info() {}, warn() {}, error() {} },
      staticUi: {},
    });
  };

  it("exposes the tracker, derives inhibitors from daemon state and reports it in diagnostics", async () => {
    const daemon = makeDaemon();
    try {
      expect(daemon.activity).toBeInstanceOf(ActivityTracker);
      goIdle();
      const kinds = () => daemon.activity.getSnapshot().hard_inhibitors.map((h) => h.kind);
      expect(kinds()).toEqual([]);

      daemon.state.update({ active_app: "steam" });
      expect(kinds()).toEqual(["active_app_not_launcher", "gaming"]);
      daemon.state.update({ active_app: "jellyfin", media: { ...daemon.state.getState().media, state: "playing" } });
      expect(kinds()).toEqual(["active_app_not_launcher", "foreground_media"]);
      daemon.state.update({ active_app: "launcher", media: { ...daemon.state.getState().media, state: "idle" } });
      expect(kinds()).toEqual([]);

      daemon.pairing.start();
      expect(kinds()).toEqual(["pairing"]);
      daemon.pairing.cancel();
      expect(kinds()).toEqual([]);

      daemon.cec.emit("tv_standby");
      expect(kinds()).toEqual(["tv_standby"]);
      daemon.cec.emit("tv_wake");
      expect(kinds()).toEqual([]);
      expect(daemon.activity.getSnapshot().last_source).toBe("cec");

      const report = await daemon.diagnostics();
      expect(report.services["activity"]).toMatchObject({ last_source: "cec", hard_inhibitors: null });
    } finally {
      await daemon.stop();
    }
  });
});

// Keep the HardInhibitor type exercised by the compiler.
const _kind: HardInhibitor = "manual";
void _kind;
