/** PR 37: when the screensaver starts and ends, and what it does to light, display and TV. */
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ActivityTracker,
  AmbientService,
  DaemonApiServer,
  type HardInhibitor,
  HyperionAmbilightService,
  type HyperionTransport,
  loadConfig,
  SettingsStore,
  StateStore,
} from "../src/index.js";

const MIN = 60_000;
const TOKEN = ["test", "token", "value"].join("-");

describe("AmbientService", () => {
  let now: number;
  let dir: string;
  let tick: () => void;
  let state: StateStore;
  let settings: SettingsStore;
  let activity: ActivityTracker;
  let ambient: AmbientService;
  const hyperion = { borrow: vi.fn(async () => {}), giveBack: vi.fn(async () => {}) };
  const helper = { setExecutionState: vi.fn(async (r: object) => ({ supported: true, ...r }) as never) };
  const tvStandby = vi.fn(async () => true);
  const showLauncher = vi.fn(async () => void state.setActiveApp("launcher"));
  const releasePreviews = vi.fn(async (_fadeMs: number) => {});
  const block = () => state.getState().ambient;
  /** What the launcher reports about its trailer. */
  const trailer = (phase: "idle" | "playing" | "cinema") => {
    state.setPreview({ phase, item_id: phase === "idle" ? null : "steam:1", muted: true, since: at() });
    activity.setSoftInhibitor("preview_playing", phase === "playing");
    activity.setSoftInhibitor("cinema_mode", phase === "cinema");
  };
  const at = () => new Date(now).toISOString();
  const wait = (ms: number) => {
    now += ms;
    tick();
  };

  beforeEach(() => {
    vi.clearAllMocks();
    now = Date.parse("2026-12-24T18:00:00Z");
    dir = mkdtempSync(path.join(tmpdir(), "qp-ambient-"));
    state = new StateStore();
    state.setActiveApp("launcher");
    settings = new SettingsStore({ file: path.join(dir, "settings.json"), debounceMs: 0 });
    activity = new ActivityTracker({
      now: () => now,
      onActivity: () => ambient.onActivity(),
      hardSources: { active_app_not_launcher: () => state.getState().active_app !== "launcher" },
    });
    ambient = new AmbientService({
      settings,
      state,
      activity,
      hyperion,
      helper,
      showLauncher,
      tvStandby,
      releasePreviews,
      now: () => now,
      setInterval: (fn) => {
        tick = fn;
        return 1 as never;
      },
      clearInterval: () => {},
    });
    ambient.start();
  });
  afterEach(async () => {
    await ambient.dispose();
    await settings.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("stays away from the Windows desktop, also with `only_in_launcher` off", async () => {
    await settings.patch({ ambient: { only_in_launcher: false } });
    state.setActiveApp("desktop");
    wait(10 * MIN);
    expect(block()).toMatchObject({ active: false, inhibited_by: ["desktop"] });
    await expect(ambient.begin()).rejects.toThrow("Desktop");
    expect(showLauncher).not.toHaveBeenCalled();

    state.setActiveApp("launcher");
    wait(1_000);
    expect(block()).toMatchObject({ active: true });
    state.setActiveApp("desktop");
    wait(1_000);
    expect(block()).toMatchObject({ active: false });
  });

  it("starts after the idle time and ends with the next input", () => {
    wait(10 * MIN - 1);
    expect(block()).toEqual({ active: false, reason: null, since: null, inhibited_by: [] });
    wait(1);
    expect(block()).toMatchObject({ active: true, reason: "idle", since: "2026-12-24T18:10:00.000Z" });
    expect(helper.setExecutionState).toHaveBeenLastCalledWith({ keepAwake: true, keepDisplayOn: true });
    expect(hyperion.borrow).toHaveBeenCalledWith("ambilight");
    now += 5000;
    activity.recordActivity("cec");
    expect(block()?.active).toBe(false);
    expect(helper.setExecutionState).toHaveBeenLastCalledWith({ keepAwake: false, keepDisplayOn: false });
    expect(hyperion.giveBack).toHaveBeenCalledTimes(1);
    wait(9 * MIN);
    expect(block()?.active).toBe(false);
    wait(MIN);
    expect(block()?.active).toBe(true);
  });

  const hard: HardInhibitor[] = ["gaming", "foreground_media", "tv_standby", "manual", "pairing", "steam_switch"];
  it.each(hard)("does not start by itself during %s, and ends when it begins", (kind) => {
    activity.setInhibitor(kind, true);
    wait(30 * MIN);
    expect(block()).toMatchObject({ active: false, inhibited_by: [kind] });
    activity.setInhibitor(kind, false);
    wait(1);
    expect(block()?.active).toBe(true);
    activity.setInhibitor(kind, true);
    wait(1);
    expect(block()?.active).toBe(false);
  });

  describe("with a trailer", () => {
    beforeEach(() => {
      now += 9 * MIN;
      trailer("cinema");
      wait(2 * MIN);
    });

    it("lets it end and rests for a moment", () => {
      expect(block()).toMatchObject({ active: false, inhibited_by: ["cinema_mode"] });
      trailer("idle");
      wait(3700);
      expect(block()?.active).toBe(false);
      wait(100);
      expect(block()?.active).toBe(true);
      expect(releasePreviews).not.toHaveBeenCalled();
    });

    it("asks it to make room after five minutes", () => {
      wait(3 * MIN - 1);
      expect(releasePreviews).not.toHaveBeenCalled();
      wait(1);
      expect(releasePreviews).toHaveBeenCalledExactlyOnceWith(800);
      expect(block()?.active).toBe(false);
      now += 100;
      trailer("idle");
      wait(3700);
      expect(block()?.active).toBe(false);
      wait(100);
      expect(block()?.active).toBe(true);
    });

    it("starts even if the launcher does not react", async () => {
      releasePreviews.mockRejectedValueOnce(new Error("gone"));
      wait(3 * MIN);
      await Promise.resolve();
      wait(1000);
      expect(block()?.active).toBe(false);
      wait(2800);
      expect(block()?.active).toBe(true);
      expect(releasePreviews).toHaveBeenCalledTimes(1);
    });

    it("stays away if somebody comes back meanwhile", () => {
      wait(3 * MIN);
      activity.recordActivity("ui");
      wait(4000);
      expect(block()?.active).toBe(false);
      // The next time it asks again.
      wait(10 * MIN);
      expect(releasePreviews).toHaveBeenCalledTimes(2);
    });

    it("fades it out at once when started by hand", async () => {
      let done = () => {};
      const faded = new Promise<void>((resolve) => {
        done = resolve;
      });
      releasePreviews.mockReturnValueOnce(faded);
      const started = ambient.begin();
      await Promise.resolve();
      expect(releasePreviews).toHaveBeenCalledWith(800);
      expect(block()?.active).toBe(false);
      done();
      await started;
      expect(block()).toMatchObject({ active: true, reason: "manual" });
    });
  });

  it("follows the settings", async () => {
    await settings.patch({ ambient: { enabled: false } });
    wait(60 * MIN);
    expect(block()?.active).toBe(false);
    await settings.patch({ ambient: { enabled: true, idle_start_minutes: 90 } });
    wait(20 * MIN);
    expect(block()?.active).toBe(false);
    wait(10 * MIN);
    expect(block()?.active).toBe(true);
  });

  it("covers idle apps only if asked to", async () => {
    state.setActiveApp("youtube");
    wait(30 * MIN);
    expect(block()).toMatchObject({ active: false, inhibited_by: ["active_app_not_launcher"] });
    await settings.patch({ ambient: { only_in_launcher: false } });
    showLauncher.mockRejectedValueOnce(new Error("no window"));
    wait(1);
    expect(showLauncher).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setImmediate(resolve));
    // Not every two seconds.
    wait(2000);
    expect(showLauncher).toHaveBeenCalledTimes(1);
    wait(MIN);
    await vi.waitFor(() => expect(block()?.active).toBe(true));
    expect(state.getState().active_app).toBe("launcher");
  });

  it("puts the TV into standby once after a long time", async () => {
    wait(10 * MIN);
    wait(119 * MIN);
    expect(tvStandby).not.toHaveBeenCalled();
    wait(MIN);
    wait(MIN);
    expect(tvStandby).toHaveBeenCalledTimes(1);
    await ambient.finish();
    await settings.patch({ ambient: { tv_standby_after_min: 0 } });
    wait(10 * MIN);
    wait(1000 * MIN);
    expect(block()?.active).toBe(true);
    expect(tvStandby).toHaveBeenCalledTimes(1);
  });

  it("starts by hand, from any app and despite the block", async () => {
    activity.setInhibitor("manual", true);
    state.setActiveApp("youtube");
    await ambient.begin();
    expect(showLauncher).toHaveBeenCalledTimes(1);
    expect(block()).toMatchObject({ active: true, reason: "manual" });
    // The key is released.
    now += 200;
    activity.recordActivity("ui");
    wait(1000);
    expect(block()?.active).toBe(true);
    now += 2000;
    activity.recordActivity("ui");
    expect(block()?.active).toBe(false);
  });

  it.each(["gaming", "foreground_media", "tv_standby", "pairing", "steam_switch"] as const)(
    "refuses a start by hand during %s",
    async (kind) => {
      activity.setInhibitor(kind, true);
      await expect(ambient.begin()).rejects.toMatchObject({ status: 409, code: "ambient_blocked" });
      expect(block()?.active).toBe(false);
    },
  );

  it.each([
    ["bias_light", [["bias_light"]]],
    ["off", [["off"]]],
    ["keep", []],
    ["palette", [["bias_light", { color_rgb: [10, 20, 30] }]]],
  ] as const)("light: %s", async (ambilight, calls) => {
    await settings.patch({ ambient: { ambilight } });
    await ambient.setColor([1, 1, 1]);
    await ambient.begin();
    await ambient.setColor([10, 20, 30]);
    expect(hyperion.borrow.mock.calls).toEqual(calls);
  });

  it("does not care about a light that fails", async () => {
    hyperion.borrow.mockRejectedValueOnce(new Error("offline"));
    hyperion.giveBack.mockRejectedValueOnce(new Error("offline"));
    await ambient.begin();
    await ambient.finish();
    expect(block()?.active).toBe(false);
  });

  it("REST: start, colour and stop do not count as somebody else's input", async () => {
    const api = new DaemonApiServer(
      { server: { host: "127.0.0.1", port: 0, auth_token: TOKEN } } as never,
      { state, ambient, activity } as never,
    );
    const post = async (url: string, payload: object) => {
      const headers = { authorization: `Bearer ${TOKEN}`, host: "localhost" };
      const res = await api.app.inject({ method: "POST", url, headers, payload });
      return { status: res.statusCode, ...res.json() };
    };
    expect(await post("/api/v1/ambient", { action: "start" })).toMatchObject({
      status: 200,
      ambient: { active: true },
    });
    now += 10_000;
    expect((await post("/api/v1/ambient/color", { color_rgb: [1, 2, 3] })).status).toBe(200);
    expect((await post("/api/v1/ambient/color", { color_rgb: [1, 2, 300] })).status).toBe(400);
    expect(await post("/api/v1/ambient", { action: "start" })).toMatchObject({ ambient: { active: true } });
    expect(block()?.active).toBe(true);
    expect(await post("/api/v1/ambient", { action: "stop" })).toMatchObject({ ambient: { active: false } });
    // From here on the idle time counts again.
    expect(activity.getSnapshot().idle_ms).toBe(0);
    activity.setInhibitor("gaming", true);
    expect(await post("/api/v1/ambient", { action: "start" })).toMatchObject({
      status: 409,
      error: "ambient_blocked",
      message: "Gerade läuft ein Spiel.",
    });
    await api.stop();
  });
});

describe("HyperionAmbilightService: light on loan", () => {
  const RED = [255, 0, 0];
  let hyperion: HyperionAmbilightService;
  let on: boolean;
  let color: number[] | null;

  beforeEach(async () => {
    on = true;
    color = RED;
    const transport = Object.assign(new EventEmitter(), {
      kind: "http",
      close: () => {},
      request: async (body: Record<string, any>) => {
        await Promise.resolve();
        if (body["command"] === "color") color = body["color"];
        if (body["command"] === "clear") color = null;
        if (body["componentstate"]?.component === "LEDDEVICE") on = body["componentstate"].state;
        const priorities = color ? [{ priority: 50, componentId: "COLOR", visible: true, value: { RGB: color } }] : [];
        return { info: { components: [{ name: "LEDDEVICE", enabled: on }], priorities } };
      },
    }) as unknown as HyperionTransport;
    const { hyperion: config } = loadConfig();
    hyperion = new HyperionAmbilightService(
      { hyperion: { ...config, enabled: true, auto_sync: { ...config.auto_sync, enabled: true } } },
      { state: new StateStore(), hyperionTransport: transport },
    );
    await hyperion.refreshStatus();
  });
  afterEach(() => hyperion.dispose());

  it("comes back as it was before the first change", async () => {
    await hyperion.borrow("bias_light", { color_rgb: [1, 1, 1] });
    await hyperion.borrow("bias_light", { color_rgb: [2, 2, 2] });
    expect(color).toEqual([2, 2, 2]);
    await hyperion.giveBack();
    expect(color).toEqual(RED);
    color = null;
    await hyperion.giveBack();
    expect(color).toBeNull();
  });

  it("stays off if it was off", async () => {
    await hyperion.setEnabled(false);
    await hyperion.borrow("ambilight");
    await hyperion.giveBack();
    expect(on).toBe(false);
  });

  it("is switched on again if the loan switched it off", async () => {
    await hyperion.borrow("off");
    expect(on).toBe(false);
    await hyperion.giveBack();
    expect([on, color]).toEqual([true, RED]);
  });

  it("TV standby keeps the light from before", async () => {
    await hyperion.borrow("bias_light", { color_rgb: [1, 1, 1] });
    await hyperion.handleTvStandby();
    await hyperion.giveBack();
    expect(on).toBe(false);
    await hyperion.handleTvWake();
    expect([on, color]).toEqual([true, RED]);
  });

  it("a command given meanwhile wins", async () => {
    await hyperion.borrow("ambilight");
    const back = hyperion.giveBack();
    await hyperion.applyState({ color_rgb: [0, 0, 9] });
    await back;
    expect(color).toEqual([0, 0, 9]);
  });
});
