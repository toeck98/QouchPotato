import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  HomeAssistantMqttService,
  StateStore,
  ambilightToHaLight,
  haLightCommandToPatch,
  type MqttClientLike,
  type MqttConnectOptions,
  type MqttCommandHandlers,
} from "../src/index.js";

class FakeMqttClient implements MqttClientLike {
  published: { topic: string; payload: string; retain?: boolean }[] = [];
  subscribed: string[] = [];
  ended = false;
  private listeners = new Map<string, ((...a: any[]) => void)[]>();
  publish(topic: string, payload: string, options: { retain?: boolean }, cb?: (e?: Error | null) => void) {
    this.published.push({ topic, payload, retain: options.retain });
    cb?.(null);
  }
  subscribe(topic: string | string[], cb?: (e: Error | null) => void) {
    this.subscribed.push(...(Array.isArray(topic) ? topic : [topic]));
    cb?.(null);
  }
  on(event: string, l: (...a: any[]) => void) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), l]);
  }
  end(_f?: boolean, _o?: object, cb?: () => void) {
    this.ended = true;
    cb?.();
  }
  emit(event: string, ...args: any[]) {
    for (const l of this.listeners.get(event) ?? []) l(...args);
  }
  last(topic: string) {
    return [...this.published].reverse().find((p) => p.topic === topic);
  }
  json(topic: string) {
    return JSON.parse(this.last(topic)!.payload);
  }
}

const baseConfig = (enabled = true) =>
  ({
    mqtt: {
      enabled,
      broker_url: "mqtt://broker:1883",
      username: "",
      password: "",
      client_id: "qp-test",
      availability_topic: "qouchpotato/status",
      home_assistant: { discovery_prefix: "homeassistant", node_id: "qouchpotato_win11" },
    },
    vpn: {
      countries: ["Germany", "United States", "Switzerland", "Netherlands", "United Kingdom", "Austria"],
      default_country: "Germany",
    },
  }) as any;

function setup(enabled = true) {
  const state = new StateStore();
  const client = new FakeMqttClient();
  let options!: MqttConnectOptions;
  let url = "";
  const factory = vi.fn((u: string, o: MqttConnectOptions) => {
    url = u;
    options = o;
    return client;
  });
  const handlers = {
    launchApp: vi.fn(),
    connectVpn: vi.fn(),
    disconnectVpn: vi.fn(),
    applyAmbilight: vi.fn(),
    sendKey: vi.fn(),
    tvStandby: vi.fn(),
  } satisfies MqttCommandHandlers;
  const svc = new HomeAssistantMqttService(baseConfig(enabled), {
    state,
    handlers,
    clientFactory: factory,
  });
  const errors: Error[] = [];
  svc.on("mqtt_error", (e) => errors.push(e));
  return { state, client, factory, handlers, svc, errors, opts: () => options, url: () => url };
}

const connected = () => {
  const s = setup();
  s.svc.start();
  s.client.emit("connect");
  return s;
};

describe("Mqtt disabled mode", () => {
  it("never creates a client", async () => {
    const s = setup(false);
    s.svc.start();
    expect(s.factory).not.toHaveBeenCalled();
    expect(s.svc.status).toBe("disabled");
    s.state.setActiveApp("youtube");
    await expect(s.svc.stop()).resolves.toBeUndefined();
    await expect(s.svc.dispose()).resolves.toBeUndefined();
  });
});

describe("Mqtt connection & availability", () => {
  it("connects with LWT on the availability topic", () => {
    const s = setup();
    s.svc.start();
    expect(s.url()).toBe("mqtt://broker:1883");
    expect(s.opts().clientId).toBe("qp-test");
    expect(s.opts().will).toMatchObject({
      topic: "qouchpotato/status",
      payload: "offline",
      retain: true,
    });
    expect(s.opts().username).toBeUndefined();
  });

  it("passes credentials when configured", () => {
    const state = new StateStore();
    const cfg = baseConfig();
    cfg.mqtt.username = "u";
    cfg.mqtt.password = "p";
    let o!: MqttConnectOptions;
    new HomeAssistantMqttService(cfg, {
      state,
      handlers: {} as any,
      clientFactory: (_u, opts) => {
        o = opts;
        return new FakeMqttClient();
      },
    }).start();
    expect(o).toMatchObject({ username: "u", password: "p" });
  });

  it("publishes retained 'online' and subscribes to all command topics on connect", () => {
    const s = connected();
    expect(s.client.last("qouchpotato/status")).toEqual({
      topic: "qouchpotato/status",
      payload: "online",
      retain: true,
    });
    expect(s.client.subscribed).toEqual(
      expect.arrayContaining([
        "qouchpotato/app/set",
        "qouchpotato/vpn/set",
        "qouchpotato/vpn/country/set",
        "qouchpotato/ambilight/set",
        "qouchpotato/input/key",
        "qouchpotato/media/set",
        "qouchpotato/media/volume/set",
        "qouchpotato/media/mute/set",
        "qouchpotato/media/source/set",
        "homeassistant/status",
      ]),
    );
    expect(s.svc.status).toBe("connected");
  });

  it("publishes offline on stop() and ends the client", async () => {
    const s = connected();
    await s.svc.stop();
    expect(s.client.last("qouchpotato/status")?.payload).toBe("offline");
    expect(s.client.last("qouchpotato/status")?.retain).toBe(true);
    expect(s.client.ended).toBe(true);
    const n = s.client.published.length;
    s.state.setActiveApp("youtube");
    expect(s.client.published.length).toBe(n); // unsubscribed
    await expect(s.svc.stop()).resolves.toBeUndefined();
  });

  it("reports client errors via mqtt_error instead of throwing", () => {
    const s = setup();
    s.svc.start();
    expect(() => s.client.emit("error", new Error("ECONNREFUSED"))).not.toThrow();
    expect(s.errors[0]!.message).toBe("ECONNREFUSED");
  });

  it("reports factory failures and publish failures via mqtt_error", () => {
    const state = new StateStore();
    const svc = new HomeAssistantMqttService(baseConfig(), {
      state,
      handlers: {} as any,
      clientFactory: () => {
        throw new Error("bad url");
      },
    });
    const errs: Error[] = [];
    svc.on("mqtt_error", (e) => errs.push(e));
    expect(() => svc.start()).not.toThrow();
    expect(errs[0]!.message).toBe("bad url");

    const s = connected();
    s.client.publish = () => {
      throw new Error("boom");
    };
    expect(() => s.state.setActiveApp("youtube")).not.toThrow();
    expect(s.errors.some((e) => e.message === "boom")).toBe(true);
  });
});

describe("Mqtt auto-discovery", () => {
  let s: ReturnType<typeof connected>;
  beforeEach(() => {
    s = connected();
  });
  const cfg = (component: string, id: string) =>
    s.client.json(`homeassistant/${component}/qouchpotato_win11/${id}/config`);

  it("publishes all 6 entities retained under <prefix>/<component>/<node>/<object>/config", () => {
    const topics = s.client.published.filter((p) => p.topic.endsWith("/config"));
    expect(topics.map((t) => t.topic).sort()).toEqual(
      [
        "homeassistant/select/qouchpotato_win11/active_app/config",
        "homeassistant/switch/qouchpotato_win11/nordvpn/config",
        "homeassistant/select/qouchpotato_win11/nordvpn_country/config",
        "homeassistant/sensor/qouchpotato_win11/nordvpn_ip/config",
        "homeassistant/light/qouchpotato_win11/ambilight/config",
        "homeassistant/button/qouchpotato_win11/key_home/config",
      ].sort(),
    );
    expect(topics.every((t) => t.retain === true)).toBe(true);
  });

  it("uses a common device block, unique ids and availability", () => {
    const all = s.client.published.filter((p) => p.topic.endsWith("/config")).map((p) => JSON.parse(p.payload));
    for (const p of all) {
      expect(p.device).toMatchObject({ identifiers: ["qouchpotato_win11"], name: "QouchPotato" });
      expect(p.availability_topic).toBe("qouchpotato/status");
      expect(p.payload_available).toBe("online");
      expect(p.payload_not_available).toBe("offline");
    }
    expect(new Set(all.map((p) => p.unique_id)).size).toBe(6);
  });

  it("never emits a media_player discovery message (Home Assistant has no such MQTT platform)", () => {
    s.client.emit("message", "homeassistant/status", Buffer.from("online"));
    s.state.setActiveApp("youtube");
    expect(s.client.published.filter((p) => p.topic.includes("media_player"))).toEqual([]);
    // The plain state / command topics stay available for existing automations.
    expect(s.client.published.some((p) => p.topic === "qouchpotato/media/state")).toBe(true);
  });

  it("offers no update command: neither discovery nor a subscribed topic mentions updates", () => {
    expect(s.svc.buildDiscovery().filter((d) => /update|install/i.test(JSON.stringify(d)))).toEqual([]);
    expect(s.client.subscribed.filter((t) => /update|install/i.test(t))).toEqual([]);
  });

  it("active_app select", () => {
    expect(cfg("select", "active_app")).toMatchObject({
      name: "QouchPotato Active App",
      options: [
        "launcher",
        "youtube",
        "jellyfin",
        "twitch",
        "steam",
        "emulationstation",
        "moonlight",
        "steam_game",
        "desktop",
      ],
      state_topic: "qouchpotato/app/state",
      command_topic: "qouchpotato/app/set",
    });
  });

  it("nordvpn switch", () => {
    expect(cfg("switch", "nordvpn")).toMatchObject({
      name: "QouchPotato NordVPN",
      state_topic: "qouchpotato/vpn/connected",
      command_topic: "qouchpotato/vpn/set",
    });
  });

  it("nordvpn_country select uses configured countries", () => {
    expect(cfg("select", "nordvpn_country")).toMatchObject({
      options: baseConfig().vpn.countries,
      state_topic: "qouchpotato/vpn/country",
      command_topic: "qouchpotato/vpn/country/set",
    });
  });

  it("nordvpn_ip sensor", () => {
    expect(cfg("sensor", "nordvpn_ip")).toMatchObject({
      name: "QouchPotato Public IP",
      state_topic: "qouchpotato/vpn/ip",
    });
  });

  it("ambilight JSON light", () => {
    expect(cfg("light", "ambilight")).toMatchObject({
      name: "QouchPotato Ambilight (Hyperion)",
      schema: "json",
      brightness: true,
      brightness_scale: 100,
      effect: true,
      effect_list: ["Ambilight (Screen Grabber)", "Cinema Bias Light", "Knight Rider", "Rainbow Swirl"],
      state_topic: "qouchpotato/ambilight/state",
      command_topic: "qouchpotato/ambilight/set",
    });
  });

  it("home button", () => {
    expect(cfg("button", "key_home")).toMatchObject({
      name: "QouchPotato Home Button",
      command_topic: "qouchpotato/input/key",
      payload_press: "HOME",
    });
  });
});

describe("Mqtt state synchronisation", () => {
  it("publishes the initial state on connect", () => {
    const s = connected();
    expect(s.client.last("qouchpotato/app/state")?.payload).toBe("launcher");
    expect(s.client.last("qouchpotato/vpn/connected")?.payload).toBe("OFF");
    expect(s.client.last("qouchpotato/vpn/ip")?.payload).toBe("unknown");
    expect(s.client.json("qouchpotato/ambilight/state").state).toBe("OFF");
    expect(s.client.last("qouchpotato/app/state")?.retain).toBe(true);
  });

  it("publishes StateStore updates to the state topics", () => {
    const s = connected();
    s.state.setActiveApp("jellyfin");
    expect(s.client.last("qouchpotato/app/state")?.payload).toBe("jellyfin");
    s.state.updateVpn({ connected: true, country: "Austria", ip: "1.2.3.4" });
    expect(s.client.last("qouchpotato/vpn/connected")?.payload).toBe("ON");
    expect(s.client.last("qouchpotato/vpn/country")?.payload).toBe("Austria");
    expect(s.client.last("qouchpotato/vpn/ip")?.payload).toBe("1.2.3.4");
    s.state.updateMedia({ state: "playing", title: "Movie" });
    expect(s.client.json("qouchpotato/media/state")).toMatchObject({
      state: "playing",
      title: "Movie",
      source: "Jellyfin",
    });
  });

  it("does not republish unrelated topics", () => {
    const s = connected();
    s.state.setActiveApp("youtube");
    s.client.published.length = 0;
    s.state.updateVpn({ ip: "9.9.9.9" });
    expect(s.client.published.map((p) => p.topic)).not.toContain("qouchpotato/app/state");
  });

  it("maps AmbilightState to the HA JSON light schema", () => {
    const base = {
      reachable: true,
      enabled: true,
      grabber_active: true,
      brightness: 70,
      active_effect: null,
      effects: [] as string[],
      color_rgb: null,
    };
    expect(ambilightToHaLight({ ...base, mode: "ambilight" })).toEqual({
      state: "ON",
      brightness: 70,
      color_mode: "rgb",
      effect: "Ambilight (Screen Grabber)",
    });
    expect(ambilightToHaLight({ ...base, mode: "bias_light", color_rgb: [255, 214, 170] })).toEqual({
      state: "ON",
      brightness: 70,
      color_mode: "rgb",
      color: { r: 255, g: 214, b: 170 },
      effect: "Cinema Bias Light",
    });
    expect(ambilightToHaLight({ ...base, mode: "effect", active_effect: "Knight Rider" }).effect).toBe("Knight Rider");
    expect(ambilightToHaLight({ ...base, mode: "off", enabled: false })).toMatchObject({
      state: "OFF",
    });
    expect(ambilightToHaLight({ ...base, mode: "ambilight", enabled: false }).state).toBe("OFF");
  });

  it("publishes ambilight changes as JSON light state", () => {
    const s = connected();
    s.state.updateAmbilight({
      enabled: true,
      mode: "bias_light",
      brightness: 55,
      color_rgb: [1, 2, 3],
    });
    expect(s.client.json("qouchpotato/ambilight/state")).toEqual({
      state: "ON",
      brightness: 55,
      color_mode: "rgb",
      color: { r: 1, g: 2, b: 3 },
      effect: "Cinema Bias Light",
    });
  });

  it("does not publish state while disconnected", () => {
    const s = setup();
    s.svc.start();
    s.state.setActiveApp("youtube");
    expect(s.client.published).toEqual([]);
  });
});

describe("Mqtt command topics", () => {
  it("app/set launches apps (case-insensitive) and rejects unknown", () => {
    const s = connected();
    s.client.emit("message", "qouchpotato/app/set", Buffer.from("youtube"));
    s.client.emit("message", "qouchpotato/app/set", Buffer.from("Jellyfin"));
    expect(s.handlers.launchApp.mock.calls).toEqual([["youtube"], ["jellyfin"]]);
    s.client.emit("message", "qouchpotato/app/set", Buffer.from("netflix"));
    expect(s.errors).toHaveLength(1);
    expect(s.handlers.launchApp).toHaveBeenCalledTimes(2);
  });

  it("vpn/set ON connects (default country), OFF disconnects", () => {
    const s = connected();
    s.svc.handleMessage("qouchpotato/vpn/set", "ON");
    expect(s.handlers.connectVpn).toHaveBeenLastCalledWith("Germany");
    s.svc.handleMessage("qouchpotato/vpn/set", "OFF");
    expect(s.handlers.disconnectVpn).toHaveBeenCalled();
    s.svc.handleMessage("qouchpotato/vpn/set", "MAYBE");
    expect(s.errors).toHaveLength(1);
  });

  it("vpn/country/set remembers the country while disconnected, switches while connected", () => {
    const s = connected();
    s.svc.handleMessage("qouchpotato/vpn/country/set", "austria");
    expect(s.handlers.connectVpn).not.toHaveBeenCalled();
    expect(s.client.last("qouchpotato/vpn/country")?.payload).toBe("Austria");
    s.svc.handleMessage("qouchpotato/vpn/set", "ON");
    expect(s.handlers.connectVpn).toHaveBeenLastCalledWith("Austria");
    s.state.updateVpn({ connected: true, country: "Austria" });
    s.svc.handleMessage("qouchpotato/vpn/country/set", "Switzerland");
    expect(s.handlers.connectVpn).toHaveBeenLastCalledWith("Switzerland");
    s.svc.handleMessage("qouchpotato/vpn/country/set", "Mars");
    expect(s.errors).toHaveLength(1);
  });

  it("ambilight/set translates the HA JSON light command", () => {
    const s = connected();
    const send = (o: unknown) => s.svc.handleMessage("qouchpotato/ambilight/set", JSON.stringify(o));
    send({ state: "OFF" });
    send({ state: "ON" });
    send({ state: "ON", brightness: 30 });
    send({ state: "ON", effect: "Ambilight (Screen Grabber)" });
    send({ state: "ON", effect: "Cinema Bias Light" });
    send({ state: "ON", effect: "Knight Rider", brightness: 80 });
    send({ state: "ON", color: { r: 255, g: 0, b: 128 } });
    expect(s.handlers.applyAmbilight.mock.calls.map((c) => c[0])).toEqual([
      { enabled: false },
      { enabled: true },
      { brightness: 30, enabled: true },
      { mode: "ambilight" },
      { mode: "bias_light" },
      { brightness: 80, mode: "effect", effect: "Knight Rider" },
      { color_rgb: [255, 0, 128] },
    ]);
    expect(s.errors).toEqual([]);
  });

  it("ambilight/set ignores brightness on OFF and reports invalid payloads", () => {
    expect(haLightCommandToPatch({ state: "OFF", brightness: 10 })).toEqual({ enabled: false });
    expect(
      haLightCommandToPatch({
        state: "ON",
        effect: "Cinema Bias Light",
        color: { r: 1, g: 2, b: 3 },
      }),
    ).toEqual({
      mode: "bias_light",
      color_rgb: [1, 2, 3],
    });
    const s = connected();
    s.svc.handleMessage("qouchpotato/ambilight/set", "not json");
    s.svc.handleMessage("qouchpotato/ambilight/set", JSON.stringify({ state: "DIM" }));
    s.svc.handleMessage("qouchpotato/ambilight/set", JSON.stringify({ state: "ON", color: { r: 1 } }));
    expect(s.errors).toHaveLength(3);
    expect(s.handlers.applyAmbilight).not.toHaveBeenCalled();
  });

  it("input/key presses remote keys (button payload HOME)", () => {
    const s = connected();
    s.svc.handleMessage("qouchpotato/input/key", "HOME");
    s.svc.handleMessage("qouchpotato/input/key", "vol_up");
    expect(s.handlers.sendKey.mock.calls).toEqual([["HOME"], ["VOL_UP"]]);
    s.svc.handleMessage("qouchpotato/input/key", "POWER");
    expect(s.errors).toHaveLength(1);
  });

  it("media player commands", () => {
    const s = connected();
    const m = (t: string, p: string) => s.svc.handleMessage(`qouchpotato/media/${t}`, p);
    m("set", "PLAY");
    m("set", "PAUSE");
    m("set", "STOP");
    m("set", "NEXT");
    m("set", "PREVIOUS");
    m("mute/set", "true");
    m("source/set", "YouTube");
    m("volume/set", "80");
    m("volume/set", "20");
    m("volume/set", "20");
    m("set", "TURN_OFF");
    expect(s.handlers.sendKey.mock.calls.map((c) => c[0])).toEqual([
      "PLAY_PAUSE",
      "PLAY_PAUSE",
      "STOP",
      "NEXT",
      "PREV",
      "MUTE",
      "VOL_UP",
      "VOL_DOWN",
    ]);
    expect(s.handlers.launchApp).toHaveBeenCalledWith("youtube");
    expect(s.handlers.tvStandby).toHaveBeenCalled();
    m("set", "EXPLODE");
    m("volume/set", "loud");
    expect(s.errors).toHaveLength(2);
  });

  describe("mediaTransport handler (direct player control with key fallback)", () => {
    const withTransport = (mediaTransport: NonNullable<MqttCommandHandlers["mediaTransport"]>) => {
      const s = setup();
      const handlers = { ...s.handlers, mediaTransport } satisfies MqttCommandHandlers;
      const svc = new HomeAssistantMqttService(baseConfig(true), {
        state: s.state,
        handlers,
        clientFactory: s.factory,
      });
      const errors: Error[] = [];
      svc.on("mqtt_error", (e) => errors.push(e));
      svc.start();
      s.client.emit("connect");
      const send = async (payload: string): Promise<void> => {
        svc.handleMessage("qouchpotato/media/set", payload);
        await new Promise((r) => setTimeout(r, 0));
      };
      return { ...s, svc, errors, send };
    };

    const COMMANDS: [string, string, string][] = [
      ["PLAY", "play", "PLAY_PAUSE"],
      ["pause", "pause", "PLAY_PAUSE"],
      ["PLAY_PAUSE", "play_pause", "PLAY_PAUSE"],
      ["STOP", "stop", "STOP"],
      ["NEXT", "next", "NEXT"],
      ["NEXT_TRACK", "next", "NEXT"],
      ["PREV", "prev", "PREV"],
      ["PREVIOUS", "prev", "PREV"],
      ["PREVIOUS_TRACK", "prev", "PREV"],
    ];

    it.each(COMMANDS)("%s uses the transport first and skips the key when it succeeds", async (payload, cmd) => {
      const transport = vi.fn(async () => true);
      const s = withTransport(transport);
      await s.send(payload);
      expect(transport).toHaveBeenCalledWith(cmd);
      expect(s.handlers.sendKey).not.toHaveBeenCalled();
      expect(s.errors).toEqual([]);
    });

    it.each(COMMANDS)("%s falls back to the key when the transport declines (false)", async (payload, cmd, key) => {
      const transport = vi.fn(() => false);
      const s = withTransport(transport);
      await s.send(payload);
      expect(transport).toHaveBeenCalledWith(cmd);
      expect(s.handlers.sendKey.mock.calls).toEqual([[key]]);
      expect(s.errors).toEqual([]);
    });

    it("falls back to the key when the transport rejects or throws", async () => {
      const rejecting = withTransport(async () => {
        throw new Error("PowerShell failed");
      });
      await rejecting.send("PLAY");
      expect(rejecting.handlers.sendKey.mock.calls).toEqual([["PLAY_PAUSE"]]);
      expect(rejecting.errors).toEqual([]);

      const throwing = withTransport(() => {
        throw new Error("sync failure");
      });
      await throwing.send("STOP");
      expect(throwing.handlers.sendKey.mock.calls).toEqual([["STOP"]]);
      expect(throwing.errors).toEqual([]);
    });

    it("keeps the sync key path without a transport handler", () => {
      const s = connected();
      s.svc.handleMessage("qouchpotato/media/set", "NEXT");
      expect(s.handlers.sendKey).toHaveBeenCalledTimes(1); // no await needed
    });

    it("still reports a failing key fallback and leaves mute / turn_off / unknown commands alone", async () => {
      const transport = vi.fn(async () => false);
      const s = withTransport(transport);
      s.handlers.sendKey.mockImplementationOnce(() => {
        throw new Error("injector down");
      });
      await s.send("PLAY");
      expect(s.errors.map((e) => e.message)).toEqual(["injector down"]);

      await s.send("MUTE");
      await s.send("TURN_OFF");
      await s.send("EXPLODE");
      expect(transport).toHaveBeenCalledTimes(1);
      expect(s.handlers.sendKey).toHaveBeenLastCalledWith("MUTE");
      expect(s.handlers.tvStandby).toHaveBeenCalled();
      expect(s.errors.map((e) => e.message)).toEqual(["injector down", 'Unknown media command "EXPLODE"']);
    });
  });

  it("homeassistant/status online republishes discovery and state (birth message)", () => {
    const s = connected();
    s.client.published.length = 0;
    s.client.emit("message", "homeassistant/status", Buffer.from("offline"));
    expect(s.client.published).toEqual([]);
    s.client.emit("message", "homeassistant/status", Buffer.from("online"));
    const topics = s.client.published.map((p) => p.topic);
    expect(topics.filter((t) => t.endsWith("/config"))).toHaveLength(6);
    expect(topics).toEqual(
      expect.arrayContaining(["qouchpotato/status", "qouchpotato/app/state", "qouchpotato/ambilight/state"]),
    );
  });

  it("converts rejected handler promises and thrown errors into mqtt_error", async () => {
    const s = connected();
    s.handlers.launchApp.mockImplementationOnce(() => Promise.reject(new Error("async fail")));
    s.handlers.sendKey.mockImplementationOnce(() => {
      throw new Error("sync fail");
    });
    s.svc.handleMessage("qouchpotato/app/set", "youtube");
    s.svc.handleMessage("qouchpotato/input/key", "UP");
    await new Promise((r) => setTimeout(r, 0));
    expect(s.errors.map((e) => e.message).sort()).toEqual(["async fail", "sync fail"]);
  });

  it("ignores foreign topics", () => {
    const s = connected();
    expect(() => s.svc.handleMessage("other/topic", "x")).not.toThrow();
    expect(s.errors).toEqual([]);
  });
});
