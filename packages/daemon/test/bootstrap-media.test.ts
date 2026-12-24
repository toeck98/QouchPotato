import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import {
  JellyfinMediaAdapter,
  MediaBridgeService,
  SimulatedInputInjector,
  SimulatedMediaAdapter,
  VK,
  WindowsSmtcAdapter,
  applyConfigDefaults,
  createDaemon,
  defaultMediaAdapters,
  loadConfig,
  type CreateDaemonOptions,
  type MediaTelemetryAdapter,
  type MediaTelemetrySnapshot,
  type MediaTransportCommand,
  type QouchPotatoConfig,
  type QouchPotatoDaemon,
} from "../src/index.js";
import { FakeCecRunner, FakeHyperion, FakeMqttClient, fakeMqttFactory, waitFor } from "./helpers/fakes.js";

/** Bootstrap wiring of the media bridge, the Jellyfin key override, MQTT transport and TV-standby sync. */

class ScriptedAdapter implements MediaTelemetryAdapter {
  snapshot: MediaTelemetrySnapshot | null = null;
  error: Error | null = null;
  transportResult = true;
  disposed = false;
  polls = 0;
  readonly commands: MediaTransportCommand[] = [];
  constructor(readonly name: string = "scripted") {}
  async poll(): Promise<MediaTelemetrySnapshot | null> {
    this.polls++;
    if (this.error) throw this.error;
    return this.snapshot ? { ...this.snapshot } : null;
  }
  async sendTransport(command: MediaTransportCommand): Promise<boolean> {
    this.commands.push(command);
    return this.transportResult;
  }
  dispose(): void {
    this.disposed = true;
  }
}

const PLAYING: MediaTelemetrySnapshot = {
  state: "playing",
  title: "Dune",
  artist_or_series: "2021",
  position_sec: 5,
  duration_sec: 9000,
};

type LogFn = Mock<(message: string) => void>;
type Log = { info: LogFn; warn: LogFn; error: LogFn };

function baseConfig(patch: Partial<QouchPotatoConfig> = {}): QouchPotatoConfig {
  const config = loadConfig();
  return {
    ...config,
    // Media wiring tests talk to the API without a token: explicit insecure opt-in.
    server: { ...config.server, host: "127.0.0.1", port: 0, allow_insecure_no_auth: true },
    cec: { ...config.cec, enabled: false },
    hyperion: { ...config.hyperion, enabled: false },
    mqtt: { ...config.mqtt, enabled: false },
    vpn: { ...config.vpn, mode: "nordvpn_cli" as const },
    ...patch,
  };
}

const daemons: QouchPotatoDaemon[] = [];
afterEach(async () => {
  await Promise.all(daemons.splice(0).map((d) => d.stop()));
  vi.restoreAllMocks();
});

function make(opts: CreateDaemonOptions = {}): { d: QouchPotatoDaemon; log: Log } {
  const log: Log = {
    info: vi.fn<(m: string) => void>(),
    warn: vi.fn<(m: string) => void>(),
    error: vi.fn<(m: string) => void>(),
  };
  const d = createDaemon({
    config: baseConfig(),
    simulate: true,
    logger: log,
    staticUi: {},
    env: {},
    autoLaunch: false,
    ...opts,
  });
  daemons.push(d);
  return { d, log };
}

const allLogs = (log: Log): string =>
  [...log.info.mock.calls, ...log.warn.mock.calls, ...log.error.mock.calls].flat().join("\n");

describe("defaultMediaAdapters", () => {
  const withMedia = (patch: Partial<QouchPotatoConfig["media"]["jellyfin"]>, smtc = true): QouchPotatoConfig => {
    const c = loadConfig();
    return {
      ...c,
      media: { ...c.media, smtc: { enabled: smtc }, jellyfin: { ...c.media.jellyfin, ...patch } },
    };
  };

  it("simulate mode uses exactly one idle simulated adapter, whatever the config says", async () => {
    const adapters = defaultMediaAdapters(withMedia({ enabled: true, server_url: "http://jf:8096" }), false);
    expect(adapters).toHaveLength(1);
    expect(adapters[0]).toBeInstanceOf(SimulatedMediaAdapter);
    expect(await adapters[0]!.poll()).toBeNull();
  });

  it("native mode: Jellyfin (when enabled + server_url) first, then SMTC", () => {
    const adapters = defaultMediaAdapters(withMedia({ enabled: true, server_url: "http://jf:8096" }), true);
    expect(adapters.map((a) => a.name)).toEqual(["jellyfin", "smtc"]);
    expect(adapters[0]).toBeInstanceOf(JellyfinMediaAdapter);
    expect(adapters[1]).toBeInstanceOf(WindowsSmtcAdapter);
  });

  it("native mode: only SMTC by default, nothing when both are off", () => {
    expect(defaultMediaAdapters(withMedia({}), true).map((a) => a.name)).toEqual(["smtc"]);
    // enabled but no server_url / url but not enabled → no Jellyfin adapter
    expect(defaultMediaAdapters(withMedia({ enabled: true, server_url: "" }), true).map((a) => a.name)).toEqual([
      "smtc",
    ]);
    expect(
      defaultMediaAdapters(withMedia({ enabled: false, server_url: "http://jf" }), true).map((a) => a.name),
    ).toEqual(["smtc"]);
    expect(
      defaultMediaAdapters(withMedia({ enabled: true, server_url: "http://jf" }, false), true).map((a) => a.name),
    ).toEqual(["jellyfin"]);
    expect(defaultMediaAdapters(withMedia({}, false), true)).toEqual([]);
  });
});

describe("createDaemon: media bridge wiring", () => {
  it("exposes the MediaBridgeService with a simulated, idle adapter in simulate mode", async () => {
    const { d } = make();
    expect(d.media).toBeInstanceOf(MediaBridgeService);
    await d.start();
    expect(d.state.getState().media).toEqual({
      state: "idle",
      title: null,
      artist_or_series: null,
      position_sec: 0,
      duration_sec: 0,
      position_at: null,
      playback_rate: 0,
      source: "none",
    });
    expect(d.media.activeSource).toBeNull();
  });

  it("fills a missing `media` section of a hand-built config with the defaults", () => {
    const { media: _omitted, ...legacy } = baseConfig();
    const { d } = make({ config: legacy });
    expect(d.config.media).toEqual(loadConfig().media);
    expect(applyConfigDefaults(legacy).media.enabled).toBe(true);
  });

  it("uses options.mediaAdapters, polls on start and mirrors playback into the state", async () => {
    const adapter = new ScriptedAdapter();
    adapter.snapshot = PLAYING;
    const { d } = make({ mediaAdapters: [adapter] });
    expect(adapter.polls).toBe(0); // no side effects before start()
    await d.start();
    expect(adapter.polls).toBeGreaterThanOrEqual(1);
    expect(d.state.getState().media).toMatchObject({
      state: "playing",
      title: "Dune",
      artist_or_series: "2021",
    });
    const info = await d.start();
    const res = (await (await fetch(`${info.url}/api/v1/state`)).json()) as {
      media: { title: string };
    };
    expect(res.media.title).toBe("Dune");
  });

  it("logs media_error as a warning (never the whole daemon failing) and keeps running", async () => {
    const adapter = new ScriptedAdapter("smtc");
    adapter.error = new Error("PowerShell SMTC command failed: boom");
    const { d, log } = make({ mediaAdapters: [adapter] });
    await expect(d.start()).resolves.toMatchObject({ port: expect.any(Number) });
    expect(log.warn).toHaveBeenCalledWith("[media] [smtc] PowerShell SMTC command failed: boom");
    expect(log.error).not.toHaveBeenCalled();
  });

  it("a media start failure is only a warning", async () => {
    const { d, log } = make({ mediaAdapters: [] });
    vi.spyOn(d.media, "start").mockRejectedValueOnce(new Error("kaputt"));
    await expect(d.start()).resolves.toBeDefined();
    expect(log.warn).toHaveBeenCalledWith("[media] start failed: kaputt");
  });

  it("stop() disposes the adapters and ends polling; a second stop() is a no-op", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const adapter = new ScriptedAdapter();
      const { d } = make({ mediaAdapters: [adapter] });
      await d.start();
      const polls = adapter.polls;
      await d.stop();
      expect(adapter.disposed).toBe(true);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(adapter.polls).toBe(polls);
      await expect(d.stop()).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("media.enabled=false never polls the adapters", async () => {
    const adapter = new ScriptedAdapter();
    adapter.snapshot = PLAYING;
    const config = baseConfig();
    const { d } = make({
      config: { ...config, media: { ...config.media, enabled: false } },
      mediaAdapters: [adapter],
    });
    await d.start();
    expect(adapter.polls).toBe(0);
    expect(d.state.getState().media.state).toBe("idle");
  });

  it("starting playback switches the ambilight on through the existing auto-sync", async () => {
    const hyperion = new FakeHyperion();
    hyperion.components["LEDDEVICE"] = false;
    const config = baseConfig();
    const adapter = new ScriptedAdapter();
    const { d } = make({
      config: { ...config, hyperion: { ...config.hyperion, enabled: true } },
      hyperionFetch: hyperion.fetch as unknown as typeof fetch,
      mediaAdapters: [adapter],
    });
    await d.start();
    expect(d.state.getState().ambilight.enabled).toBe(false);
    expect(hyperion.commands()).toEqual([]); // idle boot: no spurious auto-sync

    adapter.snapshot = PLAYING;
    await d.media.pollNow();
    await waitFor(() => d.state.getState().ambilight.enabled);
    expect(hyperion.components["LEDDEVICE"]).toBe(true);
  });
});

describe("createDaemon: QOUCHPOTATO_JELLYFIN_API_KEY", () => {
  const KEY = "super-secret-jellyfin-key";

  it("overrides media.jellyfin.api_key (trimmed) without mutating the caller's config", async () => {
    const config = baseConfig();
    const before = structuredClone(config);
    const { d, log } = make({ config, env: { QOUCHPOTATO_JELLYFIN_API_KEY: `  ${KEY}\n` } });
    expect(d.config.media.jellyfin.api_key).toBe(KEY);
    expect(d.config.media.jellyfin.server_url).toBe(config.media.jellyfin.server_url);
    expect(d.config.media.smtc).toEqual(config.media.smtc);
    expect(config).toEqual(before);
    await d.start();
    expect(allLogs(log)).not.toContain(KEY);
  });

  it("keeps the configured key when the variable is unset or blank", () => {
    const config = baseConfig();
    config.media.jellyfin.api_key = "from-config";
    expect(make({ config, env: {} }).d.config.media.jellyfin.api_key).toBe("from-config");
    expect(make({ config, env: { QOUCHPOTATO_JELLYFIN_API_KEY: "   " } }).d.config.media.jellyfin.api_key).toBe(
      "from-config",
    );
  });

  it("the env key wins over the configured one", () => {
    const config = baseConfig();
    config.media.jellyfin.api_key = "from-config";
    const { d } = make({ config, env: { QOUCHPOTATO_JELLYFIN_API_KEY: KEY } });
    expect(d.config.media.jellyfin.api_key).toBe(KEY);
  });

  it("never appears in the logs even when the Jellyfin adapter fails", async () => {
    const adapter = new ScriptedAdapter("jellyfin");
    adapter.error = new Error("Jellyfin /Sessions failed: HTTP 401");
    const { d, log } = make({
      env: { QOUCHPOTATO_JELLYFIN_API_KEY: KEY },
      mediaAdapters: [adapter],
    });
    await d.start();
    expect(log.warn).toHaveBeenCalledWith("[media] [jellyfin] Jellyfin /Sessions failed: HTTP 401");
    expect(allLogs(log)).not.toContain(KEY);
  });
});

describe("createDaemon: Home Assistant MQTT ↔ media bridge / TV standby", () => {
  function makeMqtt(opts: CreateDaemonOptions = {}): {
    d: QouchPotatoDaemon;
    log: Log;
    mqtt: FakeMqttClient;
    injector: SimulatedInputInjector;
  } {
    const config = baseConfig();
    const mqtt = new FakeMqttClient();
    const injector = new SimulatedInputInjector();
    const { d, log } = make({
      config: { ...config, mqtt: { ...config.mqtt, enabled: true } },
      mqttClientFactory: fakeMqttFactory(mqtt).factory,
      injector,
      ...opts,
    });
    return { d, log, mqtt, injector };
  }
  const send = (mqtt: FakeMqttClient, topic: string, payload: string): void =>
    mqtt.emit("message", `qouchpotato/${topic}`, Buffer.from(payload));

  it.each([
    ["PLAY", "play"],
    ["PAUSE", "pause"],
    ["PLAY_PAUSE", "play_pause"],
    ["STOP", "stop"],
    ["NEXT", "next"],
    ["PREVIOUS", "prev"],
  ] as const)("media/set %s goes to the media bridge (%s) and no key is injected", async (payload, command) => {
    const adapter = new ScriptedAdapter();
    adapter.snapshot = PLAYING;
    const { d, mqtt, injector } = makeMqtt({ mediaAdapters: [adapter] });
    await d.start();
    mqtt.emit("connect");
    send(mqtt, "media/set", payload);
    await waitFor(() => adapter.commands.length > 0);
    expect(adapter.commands).toEqual([command]);
    expect(injector.virtualKeys).toEqual([]);
  });

  it("falls back to the keyboard media key when the bridge cannot handle the command", async () => {
    const adapter = new ScriptedAdapter();
    adapter.transportResult = false;
    const { d, mqtt, injector } = makeMqtt({ mediaAdapters: [adapter] });
    await d.start();
    mqtt.emit("connect");
    send(mqtt, "media/set", "PLAY");
    send(mqtt, "media/set", "NEXT");
    await waitFor(() => injector.virtualKeys.length === 2);
    expect(adapter.commands).toEqual(["play", "next"]);
    expect(injector.virtualKeys).toEqual([VK.VK_MEDIA_PLAY_PAUSE, VK.VK_MEDIA_NEXT_TRACK]);
  });

  it("falls back to the key when the transport itself fails", async () => {
    const adapter = new ScriptedAdapter();
    adapter.sendTransport = async () => {
      throw new Error("SMTC exploded");
    };
    const { d, mqtt, injector } = makeMqtt({ mediaAdapters: [adapter] });
    await d.start();
    mqtt.emit("connect");
    send(mqtt, "media/set", "STOP");
    await waitFor(() => injector.virtualKeys.length === 1);
    expect(injector.virtualKeys).toEqual([VK.VK_MEDIA_STOP]);
  });

  describe("tvStandby (MQTT turn_off) behaves like REST tv_standby", () => {
    function withCec(hyperion: FakeHyperion): ReturnType<typeof makeMqtt> & { cecRunner: FakeCecRunner } {
      const config = baseConfig();
      const cecRunner = new FakeCecRunner();
      const ctx = makeMqtt({
        config: {
          ...config,
          cec: { ...config.cec, enabled: true },
          hyperion: { ...config.hyperion, enabled: true },
          mqtt: { ...config.mqtt, enabled: true },
        },
        cecRunner,
        hyperionFetch: hyperion.fetch as unknown as typeof fetch,
      });
      return { ...ctx, cecRunner };
    }

    it("sends `standby 0` and switches the LEDs off right away, restoring them on wake", async () => {
      const hyperion = new FakeHyperion();
      const { d, mqtt, cecRunner } = withCec(hyperion);
      await d.start();
      mqtt.emit("connect");
      cecRunner.last.stdout("waiting for input");
      await d.hyperion.setMode("bias_light", { color_rgb: [3, 4, 5] });

      send(mqtt, "media/set", "TURN_OFF");
      await waitFor(() => d.state.getState().ambilight.enabled === false);
      expect(cecRunner.last.stdin).toContain("standby 0");

      // the TV's own <Standby> echo must not clobber the saved lighting
      cecRunner.last.stdout("TRAFFIC: [ 99]\t>> 0f:36");
      await new Promise((r) => setTimeout(r, 20));
      expect(d.state.getState().ambilight.enabled).toBe(false);

      cecRunner.last.stdout("TV (0): power status changed from 'standby' to 'on'");
      await waitFor(() => d.state.getState().ambilight.enabled);
      expect(d.state.getState().ambilight).toMatchObject({
        mode: "bias_light",
        color_rgb: [3, 4, 5],
      });
    });

    it("a failing Hyperion only produces a warning", async () => {
      const hyperion = new FakeHyperion();
      const { d, log, mqtt, cecRunner } = withCec(hyperion);
      const errors: Error[] = [];
      d.mqtt.on("mqtt_error", (e) => errors.push(e));
      await d.start();
      mqtt.emit("connect");
      cecRunner.last.stdout("waiting for input");

      hyperion.down = true;
      send(mqtt, "media/set", "TURN_OFF");
      await waitFor(() => cecRunner.last.stdin.includes("standby 0"));
      await waitFor(() => log.warn.mock.calls.some((c) => String(c[0]).startsWith("[hyperion] standby sync failed")));
      expect(errors).toEqual([]);
    });

    it("does not touch Hyperion when the TV could not be reached (cec-client not running)", async () => {
      const hyperion = new FakeHyperion();
      const { d, mqtt, cecRunner } = withCec(hyperion);
      cecRunner.throwOnSpawn = true; // cec-client missing → standbyTv() returns false
      await d.start();
      mqtt.emit("connect");
      hyperion.requests.length = 0;
      send(mqtt, "media/set", "TURN_OFF");
      await new Promise((r) => setTimeout(r, 30));
      expect(hyperion.commands()).toEqual([]);
      expect(d.state.getState().ambilight.enabled).toBe(true);
    });
  });
});
