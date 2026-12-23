import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_BIAS_LIGHT_COLOR,
  HyperionAmbilightService,
  HyperionError,
  StateStore,
  loadConfig,
  parseServerInfo,
  type QouchPotatoConfig,
} from "../src/index.js";

const CONFIG_PATH = fileURLToPath(new URL("../../../config/default.yaml", import.meta.url));

interface Priority {
  priority: number;
  componentId: string;
  visible: boolean;
  owner?: string;
  value?: { RGB: number[] };
}

/** Tiny Hyperion double: stateful serverinfo, records every request. */
class FakeHyperion {
  requests: { url: string; headers: Record<string, string>; body: Record<string, any> }[] = [];
  components: Record<string, boolean> = { ALL: true, LEDDEVICE: true, GRABBER: true };
  brightness = 80;
  priorities: Priority[] = [{ priority: 250, componentId: "GRABBER", visible: true, owner: "DX" }];
  down = false;
  failCommand: string | null = null;

  fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    if (this.down) throw new TypeError("fetch failed");
    const body = JSON.parse(String(init?.body));
    this.requests.push({ url, headers: init?.headers as Record<string, string>, body });
    const reply = (extra: object = {}, success = true) =>
      new Response(JSON.stringify({ command: body.command, success, tan: 0, ...extra }), {
        status: 200,
      });
    if (this.failCommand === body.command) return reply({ error: "Not allowed" }, false);
    switch (body.command) {
      case "serverinfo":
        return reply({
          info: {
            components: Object.entries(this.components).map(([name, enabled]) => ({
              name,
              enabled,
            })),
            adjustment: [{ brightness: this.brightness }],
            priorities: this.priorities,
          },
        });
      case "componentstate":
        this.components[body.componentstate.component] = body.componentstate.state;
        return reply();
      case "adjustment":
        this.brightness = body.adjustment.brightness;
        return reply();
      case "color":
        this.priorities = [
          {
            priority: body.priority,
            componentId: "COLOR",
            visible: true,
            value: { RGB: body.color },
          },
          ...this.priorities.map((p) => ({ ...p, visible: false })),
        ];
        return reply();
      case "effect":
        this.priorities = [
          {
            priority: body.priority,
            componentId: "EFFECT",
            visible: true,
            owner: body.effect.name,
          },
        ];
        return reply();
      case "clear":
        this.priorities = [{ priority: 250, componentId: "GRABBER", visible: true, owner: "DX" }];
        return reply();
      default:
        return reply();
    }
  };

  commands(): string[] {
    return this.requests.map((r) => r.body.command);
  }
  without(command: string): Record<string, any>[] {
    return this.requests.filter((r) => r.body.command !== command).map((r) => r.body);
  }
}

function setup(
  overrides: Partial<QouchPotatoConfig["hyperion"]> = {},
  autoSync: Partial<QouchPotatoConfig["hyperion"]["auto_sync"]> = {},
) {
  const base = loadConfig({ path: CONFIG_PATH });
  const config: QouchPotatoConfig = {
    ...base,
    hyperion: {
      ...base.hyperion,
      ...overrides,
      auto_sync: { ...base.hyperion.auto_sync, ...autoSync },
    },
  };
  const state = new StateStore();
  const server = new FakeHyperion();
  const service = new HyperionAmbilightService(config, {
    state,
    fetch: server.fetch as unknown as typeof fetch,
  });
  return { config, state, server, service };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Hyperion serverinfo parsing", () => {
  it("detects ambilight, bias light, effect and off", () => {
    const comps = (all = true, led = true) => [
      { name: "ALL", enabled: all },
      { name: "LEDDEVICE", enabled: led },
      { name: "GRABBER", enabled: true },
    ];
    expect(
      parseServerInfo({
        components: comps(),
        adjustment: [{ brightness: 42 }],
        priorities: [{ priority: 250, componentId: "GRABBER", visible: true }],
      }),
    ).toEqual({
      enabled: true,
      grabber_active: true,
      brightness: 42,
      mode: "ambilight",
      active_effect: null,
      effects: [],
      color_rgb: null,
    });

    expect(
      parseServerInfo({
        components: comps(),
        priorities: [
          { priority: 250, componentId: "GRABBER", visible: false },
          { priority: 50, componentId: "COLOR", visible: true, value: { RGB: [255, 214, 170] } },
        ],
      }),
    ).toMatchObject({ mode: "bias_light", color_rgb: [255, 214, 170], brightness: 100 });

    expect(
      parseServerInfo({
        components: comps(),
        priorities: [{ priority: 50, componentId: "EFFECT", visible: true, owner: "Rainbow swirl" }],
      }),
    ).toMatchObject({ mode: "effect", active_effect: "Rainbow swirl" });

    expect(parseServerInfo({ components: comps(true, false) })).toMatchObject({
      mode: "off",
      enabled: false,
    });
    expect(parseServerInfo({ components: comps(false, true) })).toMatchObject({
      mode: "off",
      enabled: false,
    });
  });

  it("accepts HyperHDR grabber names and rejects garbage", () => {
    expect(parseServerInfo({ components: [{ name: "VIDEOGRABBER", enabled: true }] }).grabber_active).toBe(true);
    expect(() => parseServerInfo(undefined)).toThrow();
  });
});

describe("HyperionAmbilightService JSON-RPC", () => {
  it("polls serverinfo, sends the token header and maps the state", async () => {
    const { service, server, state } = setup({ token: "secret" });
    const s = await service.refreshStatus();
    expect(server.requests[0]!.url).toBe("http://127.0.0.1:8090/json-rpc");
    expect(server.requests[0]!.headers.Authorization).toBe("token secret");
    expect(server.requests[0]!.body).toEqual({ command: "serverinfo" });
    expect(s).toMatchObject({
      reachable: true,
      enabled: true,
      grabber_active: true,
      brightness: 80,
      mode: "ambilight",
    });
    expect(state.getState().ambilight.brightness).toBe(80);
  });

  it("omits Authorization without a token and supports the bearer scheme", async () => {
    const a = setup({ token: "" });
    await a.service.refreshStatus();
    expect(a.server.requests[0]!.headers.Authorization).toBeUndefined();

    const base = loadConfig({ path: CONFIG_PATH });
    const server = new FakeHyperion();
    const service = new HyperionAmbilightService(
      { hyperion: { ...base.hyperion, token: "t0k" } },
      {
        state: new StateStore(),
        fetch: server.fetch as unknown as typeof fetch,
        authScheme: "bearer",
      },
    );
    await service.refreshStatus();
    expect(server.requests[0]!.headers.Authorization).toBe("Bearer t0k");
  });

  it("switches to the configured instance before commands", async () => {
    const { service, server } = setup({ instance: 2 });
    await service.setBrightness(50);
    expect(server.requests[0]!.body).toEqual({
      command: "instance",
      subcommand: "switchTo",
      instance: 2,
    });
    expect(server.requests[1]!.body).toEqual({
      command: "adjustment",
      adjustment: { brightness: 50 },
    });
    // only once while the connection is healthy
    await service.setBrightness(60);
    expect(server.commands().filter((c) => c === "instance")).toHaveLength(1);
  });

  it("marks Hyperion unreachable on connection errors without throwing", async () => {
    const { service, server, state } = setup();
    await service.refreshStatus();
    expect(state.getState().ambilight.reachable).toBe(true);
    server.down = true;
    const errors: Error[] = [];
    service.on("hyperion_error", (e) => errors.push(e));
    await expect(service.refreshStatus()).resolves.toBeNull();
    expect(state.getState().ambilight.reachable).toBe(false);
    expect(errors[0]).toBeInstanceOf(HyperionError);
    await expect(service.setBrightness(10)).rejects.toMatchObject({ code: "unreachable" });
  });

  it("treats HTTP errors and success:false as errors", async () => {
    const { service, server } = setup();
    server.failCommand = "adjustment";
    await expect(service.setBrightness(10)).rejects.toMatchObject({ code: "rpc_error" });
    await expect(service.setBrightness(10)).rejects.toThrow(/Not allowed/);
  });

  it("polls periodically and stops cleanly", async () => {
    vi.useFakeTimers();
    const { service, server, state } = setup({ poll_interval_ms: 1000 });
    await service.start();
    expect(server.commands()).toEqual(["serverinfo"]);
    await vi.advanceTimersByTimeAsync(2100);
    expect(server.commands()).toEqual(["serverinfo", "serverinfo", "serverinfo"]);

    server.components.LEDDEVICE = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(state.getState().ambilight.mode).toBe("off");

    service.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(server.requests).toHaveLength(4);
  });

  it("keeps polling after Hyperion was unreachable", async () => {
    vi.useFakeTimers();
    const { service, server, state } = setup({ poll_interval_ms: 1000 });
    server.down = true;
    await service.start();
    expect(state.getState().ambilight.reachable).toBe(false);
    server.down = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(state.getState().ambilight.reachable).toBe(true);
    service.dispose();
  });
});

describe("HyperionAmbilightService controls", () => {
  it("toggles via ALL/LEDDEVICE componentstate", async () => {
    const { service, server, state } = setup();
    await service.refreshStatus();
    server.requests.length = 0;
    await service.toggle();
    expect(server.without("serverinfo")).toEqual([
      { command: "componentstate", componentstate: { component: "LEDDEVICE", state: false } },
    ]);
    expect(state.getState().ambilight.enabled).toBe(false);

    server.requests.length = 0;
    await service.toggle();
    expect(server.without("serverinfo")).toEqual([
      { command: "componentstate", componentstate: { component: "ALL", state: true } },
      { command: "componentstate", componentstate: { component: "LEDDEVICE", state: true } },
    ]);
    expect(state.getState().ambilight.enabled).toBe(true);
  });

  it("sets individual components", async () => {
    const { service, server, state } = setup();
    await service.setComponentState("GRABBER", false);
    expect(server.without("serverinfo")).toEqual([
      { command: "componentstate", componentstate: { component: "GRABBER", state: false } },
    ]);
    expect(state.getState().ambilight.grabber_active).toBe(false);
  });

  it("sets brightness and validates the range", async () => {
    const { service, server, state } = setup();
    await service.setBrightness(35);
    expect(server.without("serverinfo")).toEqual([{ command: "adjustment", adjustment: { brightness: 35 } }]);
    expect(state.getState().ambilight.brightness).toBe(35);
    for (const bad of [-1, 101, Number.NaN]) {
      await expect(service.setBrightness(bad)).rejects.toMatchObject({ code: "invalid_argument" });
    }
  });

  it("mode ambilight enables LEDs + grabber and clears our priority", async () => {
    const { service, server, state } = setup();
    server.components = { ALL: true, LEDDEVICE: false, GRABBER: false };
    await service.setMode("ambilight");
    expect(server.without("serverinfo")).toEqual([
      { command: "componentstate", componentstate: { component: "ALL", state: true } },
      { command: "componentstate", componentstate: { component: "LEDDEVICE", state: true } },
      { command: "componentstate", componentstate: { component: "GRABBER", state: true } },
      { command: "clear", priority: 50 },
    ]);
    expect(state.getState().ambilight).toMatchObject({
      mode: "ambilight",
      enabled: true,
      grabber_active: true,
    });
  });

  it("mode bias_light sends a colour (default warm white or custom)", async () => {
    const { service, server, state } = setup();
    await service.setMode("bias_light");
    expect(server.requests.find((r) => r.body.command === "color")!.body).toEqual({
      command: "color",
      color: [...DEFAULT_BIAS_LIGHT_COLOR],
      priority: 50,
      origin: "QouchPotato",
    });
    expect(state.getState().ambilight).toMatchObject({
      mode: "bias_light",
      color_rgb: [255, 214, 170],
    });

    await service.setMode("bias_light", { color_rgb: [10, 20, 30] });
    expect(state.getState().ambilight.color_rgb).toEqual([10, 20, 30]);
    await expect(service.setMode("bias_light", { color_rgb: [300, 0, 0] })).rejects.toMatchObject({
      code: "invalid_argument",
    });
  });

  it("mode effect starts the named effect and requires a name", async () => {
    const { service, server, state } = setup();
    await service.setMode("effect", { effect: "Knight rider" });
    expect(server.requests.find((r) => r.body.command === "effect")!.body).toEqual({
      command: "effect",
      effect: { name: "Knight rider" },
      priority: 50,
      origin: "QouchPotato",
    });
    expect(state.getState().ambilight).toMatchObject({
      mode: "effect",
      active_effect: "Knight rider",
    });
    await expect(service.setMode("effect")).rejects.toMatchObject({ code: "invalid_argument" });
  });

  it("mode off disables the LED device", async () => {
    const { service, server, state } = setup();
    await service.setMode("off");
    expect(server.without("serverinfo")).toEqual([
      { command: "componentstate", componentstate: { component: "LEDDEVICE", state: false } },
    ]);
    expect(state.getState().ambilight).toMatchObject({ mode: "off", enabled: false });
  });

  it("clear sends the clear command", async () => {
    const { service, server } = setup();
    await service.clear();
    await service.clear(-1);
    expect(server.requests.map((r) => r.body)).toEqual([
      { command: "clear", priority: 50 },
      { command: "clear", priority: -1 },
    ]);
  });

  it("applyState combines mode, brightness and enabled", async () => {
    const { service, server, state } = setup();
    await service.applyState({ mode: "bias_light", color_rgb: [1, 2, 3], brightness: 20 });
    expect(server.commands().filter((c) => c !== "serverinfo")).toEqual([
      "componentstate",
      "componentstate",
      "color",
      "adjustment",
    ]);
    expect(state.getState().ambilight).toMatchObject({
      mode: "bias_light",
      brightness: 20,
      color_rgb: [1, 2, 3],
    });

    await service.applyState({ enabled: false, mode: "ambilight", brightness: 60 });
    expect(state.getState().ambilight).toMatchObject({
      enabled: false,
      mode: "off",
      brightness: 60,
    });

    await service.applyState({ enabled: true });
    expect(state.getState().ambilight.enabled).toBe(true);

    await service.applyState({ effect: "Rainbow swirl" });
    expect(state.getState().ambilight).toMatchObject({
      mode: "effect",
      active_effect: "Rainbow swirl",
    });

    await service.applyState({ color_rgb: [9, 9, 9] });
    expect(state.getState().ambilight).toMatchObject({ mode: "bias_light", color_rgb: [9, 9, 9] });
  });

  it("applyState validates before sending anything", async () => {
    const { service, server } = setup();
    await expect(service.applyState({ enabled: true, brightness: 500 })).rejects.toMatchObject({
      code: "invalid_argument",
    });
    await expect(service.applyState({ mode: "effect" })).rejects.toMatchObject({
      code: "invalid_argument",
    });
    expect(server.requests).toHaveLength(0);
  });
});

describe("HyperionAmbilightService auto-sync", () => {
  it("turns off on TV standby and restores the previous lighting on wake", async () => {
    const { service, state, server } = setup();
    await service.setMode("bias_light", { color_rgb: [5, 6, 7] });
    expect(await service.handleTvStandby()).toBe(true);
    expect(state.getState().ambilight.enabled).toBe(false);

    expect(await service.handleTvWake()).toBe(true);
    expect(state.getState().ambilight).toMatchObject({
      enabled: true,
      mode: "bias_light",
      color_rgb: [5, 6, 7],
    });
    expect(server.components.LEDDEVICE).toBe(true);
  });

  it("a repeated handleTvStandby (REST/MQTT sync + CEC <Standby> echo) keeps the saved lighting for the wake", async () => {
    const { service, state } = setup();
    await service.setMode("bias_light", { color_rgb: [5, 6, 7] });
    expect(await service.handleTvStandby()).toBe(true); // immediate sync from REST / MQTT
    expect(state.getState().ambilight).toMatchObject({ enabled: false, mode: "off" });
    expect(await service.handleTvStandby()).toBe(true); // echo from the TV a moment later
    expect(state.getState().ambilight.enabled).toBe(false);

    await service.handleTvWake();
    expect(state.getState().ambilight).toMatchObject({
      enabled: true,
      mode: "bias_light",
      color_rgb: [5, 6, 7],
    });
  });

  it("concurrent handleTvStandby calls restore the pre-standby lighting too", async () => {
    const { service, state } = setup();
    await service.setMode("bias_light", { color_rgb: [8, 9, 10] });
    await Promise.all([service.handleTvStandby(), service.handleTvStandby(), service.handleTvStandby()]);
    expect(state.getState().ambilight.enabled).toBe(false);
    await service.handleTvWake();
    expect(state.getState().ambilight).toMatchObject({
      enabled: true,
      mode: "bias_light",
      color_rgb: [8, 9, 10],
    });
  });

  it("a standby echo after a wake does not resurrect stale saved lighting", async () => {
    const { service, state } = setup();
    await service.setMode("bias_light", { color_rgb: [1, 1, 1] });
    await service.handleTvStandby();
    await service.handleTvWake();
    await service.setMode("bias_light", { color_rgb: [2, 2, 2] });
    await service.handleTvStandby();
    await service.handleTvStandby(); // duplicate
    await service.handleTvWake();
    expect(state.getState().ambilight).toMatchObject({ enabled: true, color_rgb: [2, 2, 2] });
  });

  it("falls back to simply enabling the LEDs on wake", async () => {
    const { service, state, server } = setup();
    server.components.LEDDEVICE = false;
    await service.refreshStatus();
    await service.handleTvWake();
    expect(state.getState().ambilight.enabled).toBe(true);
  });

  it("starts lighting when playback starts, only on the transition", async () => {
    const { service, state, server } = setup();
    server.components.LEDDEVICE = false;
    await service.refreshStatus();
    expect(await service.handleMediaStateChange("paused")).toBe(false);
    expect(await service.handleMediaStateChange("playing")).toBe(true);
    expect(state.getState().ambilight.enabled).toBe(true);
    server.requests.length = 0;
    expect(await service.handleMediaStateChange("playing")).toBe(false);
    expect(server.requests).toHaveLength(0);
  });

  it("does nothing if LEDs are already on during playback", async () => {
    const { service, server } = setup();
    await service.refreshStatus();
    server.requests.length = 0;
    expect(await service.handleMediaStateChange("playing")).toBe(false);
    expect(server.requests).toHaveLength(0);
  });

  it("respects the auto_sync flags", async () => {
    const flags = [
      [{ enabled: false }, ["standby", "wake", "play"]],
      [{ off_on_tv_standby: false }, ["standby"]],
      [{ on_on_tv_wake: false }, ["wake"]],
      [{ on_on_playback: false }, ["play"]],
    ] as const;
    for (const [override, blocked] of flags) {
      const { service, server } = setup({}, override);
      const run = {
        standby: () => service.handleTvStandby(),
        wake: () => service.handleTvWake(),
        play: async () => {
          server.components.LEDDEVICE = false;
          await service.refreshStatus();
          server.requests.length = 0;
          return service.handleMediaStateChange("playing");
        },
      };
      for (const name of blocked) {
        if (name !== "play") server.requests.length = 0;
        expect(await run[name](), `${name} with ${JSON.stringify(override)}`).toBe(false);
        expect(server.requests).toHaveLength(0);
      }
    }
  });

  it("attachCec reacts to tv_standby / tv_wake and detaches on stop()", async () => {
    const { service, state } = setup();
    await service.refreshStatus();
    const cec = new EventEmitter();
    service.attachCec(cec);
    cec.emit("tv_standby");
    await vi.waitFor(() => expect(state.getState().ambilight.enabled).toBe(false));
    cec.emit("tv_wake");
    await vi.waitFor(() => expect(state.getState().ambilight.enabled).toBe(true));

    service.stop();
    expect(cec.listenerCount("tv_standby")).toBe(0);
    expect(cec.listenerCount("tv_wake")).toBe(0);
  });

  it("attachStateStore reacts to media.state = playing and detaches on dispose()", async () => {
    const { service, state, server } = setup();
    server.components.LEDDEVICE = false;
    await service.refreshStatus();
    service.attachStateStore();
    state.updateMedia({ state: "playing", title: "Movie" });
    await vi.waitFor(() => expect(state.getState().ambilight.enabled).toBe(true));

    server.components.LEDDEVICE = false;
    await service.refreshStatus();
    state.updateMedia({ state: "paused" });
    service.dispose();
    server.requests.length = 0;
    state.updateMedia({ state: "playing" });
    await new Promise((r) => setTimeout(r, 10));
    expect(server.requests).toHaveLength(0);
  });

  it("reports hook failures via hyperion_error instead of crashing", async () => {
    const { service, server } = setup();
    await service.refreshStatus();
    const cec = new EventEmitter();
    service.attachCec(cec);
    const errors: Error[] = [];
    service.on("hyperion_error", (e) => errors.push(e));
    server.down = true;
    cec.emit("tv_standby");
    await vi.waitFor(() => expect(errors.length).toBeGreaterThan(0));
  });

  it("applies configured gaming_mode default on entering Steam/ES-DE without overriding manual changes", async () => {
    // 1. Default gaming_mode = "ambilight": turns Ambilight on when entering Steam
    const s1 = setup();
    s1.server.components.LEDDEVICE = false;
    await s1.service.refreshStatus();
    s1.service.attachStateStore();
    s1.state.setActiveApp("steam");
    await vi.waitFor(() => expect(s1.state.getState().ambilight).toMatchObject({ enabled: true, mode: "ambilight" }));

    // Manual user override during gaming stays respected
    await s1.service.setEnabled(false);
    expect(s1.state.getState().ambilight.enabled).toBe(false);
    await new Promise((r) => setTimeout(r, 15));
    expect(s1.state.getState().ambilight.enabled).toBe(false);
    s1.service.dispose();

    // 2. gaming_mode = "off": turns Ambilight off when entering EmulationStation
    const s2 = setup({}, { gaming_mode: "off" });
    await s2.service.refreshStatus();
    s2.service.attachStateStore();
    s2.state.setActiveApp("emulationstation");
    await vi.waitFor(() => expect(s2.state.getState().ambilight.enabled).toBe(false));
    s2.service.dispose();

    // 3. gaming_mode = "keep": does not send any Hyperion commands
    const s3 = setup({}, { gaming_mode: "keep" });
    s3.service.attachStateStore();
    s3.state.setActiveApp("steam");
    await new Promise((r) => setTimeout(r, 15));
    expect(s3.server.requests).toHaveLength(0);
    s3.service.dispose();
  });
});

describe("HyperionAmbilightService disabled mode", () => {
  it("never talks to Hyperion when disabled", async () => {
    const { service, server, state } = setup({ enabled: false });
    state.updateAmbilight({ reachable: true });
    await service.start();
    expect(await service.refreshStatus()).toBeNull();
    expect(state.getState().ambilight.reachable).toBe(false);
    await expect(service.setBrightness(10)).rejects.toMatchObject({ code: "disabled" });
    await expect(service.applyState({ enabled: true })).rejects.toMatchObject({ code: "disabled" });
    expect(await service.handleTvStandby()).toBe(false);
    expect(await service.handleTvWake()).toBe(false);
    expect(await service.handleMediaStateChange("playing")).toBe(false);
    service.stop();
    expect(server.requests).toHaveLength(0);
    expect(service.enabled).toBe(false);
  });
});
