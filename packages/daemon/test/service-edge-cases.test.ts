import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AppManager,
  CecSimplinkService,
  GlobalHotkeyListener,
  HomeAssistantMqttService,
  HyperionAmbilightService,
  HyperionError,
  InputRouter,
  NordVpnError,
  NordVpnService,
  SimulatedInputInjector,
  SimulatedWindowController,
  StateStore,
  VK,
  ACTION_TOGGLE_AMBILIGHT,
  applyLanBypassToConfig,
  buildTextEvents,
  checkAllowedIps,
  cidrToRange,
  computeAllowedIps,
  deepMerge,
  haLightCommandToPatch,
  loadConfig,
  parseCecLine,
  parseIpInsights,
  parseServerInfo,
  resolveVirtualKey,
  type MqttCommandHandlers,
} from "../src/index.js";
import {
  CONFIG_PATH,
  FakeAppRunner,
  FakeCecRunner,
  FakeCommandRunner,
  FakeHyperion,
  FakeIpInsights,
  FakeMqttClient,
  defaultConfig,
  fakeMqttFactory,
  flush,
} from "./helpers/fakes.js";

afterEach(() => {
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// StateStore
// ---------------------------------------------------------------------------

describe("StateStore edge cases", () => {
  it("rejects inherited Object.prototype keys as unknown fields (no silent writes)", () => {
    const store = new StateStore();
    const before = store.getState();
    for (const key of ["constructor", "toString", "hasOwnProperty"]) {
      expect(() => store.update({ [key]: 1 } as never)).toThrow(`Unknown state field "${key}"`);
      expect(() => store.update({ vpn: { [key]: 1 } } as never)).toThrow(`Unknown state field "vpn.${key}"`);
    }
    expect(store.getState()).toBe(before);
  });

  it("rejects a JSON __proto__ patch without touching the snapshot's prototype", () => {
    const store = new StateStore();
    const patch = JSON.parse('{"__proto__": {"polluted": true}}');
    expect(() => store.update(patch)).toThrow('Unknown state field "__proto__"');
    expect(Object.getPrototypeOf(store.getState())).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("rejects type confusion between objects and scalars in both directions", () => {
    const store = new StateStore();
    expect(() => store.update({ media: "playing" } as never)).toThrow('State field "media" expects an object');
    expect(() => store.update({ media: ["x"] } as never)).toThrow('State field "media" expects an object');
    expect(() => new StateStore({ vpn: null } as never)).toThrow();
  });

  it("does not emit for a re-applied tuple with equal values and keeps snapshots frozen after updates", () => {
    const store = new StateStore({ ambilight: { color_rgb: [1, 2, 3] } });
    const listener = vi.fn();
    store.subscribe(listener);
    expect(store.updateAmbilight({ color_rgb: [1, 2, 3] })).toBeNull();
    store.updateAmbilight({ color_rgb: [1, 2, 4] });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(Object.isFrozen(store.getState().ambilight.color_rgb)).toBe(true);
  });

  it("unsubscribing during dispatch does not skip other listeners of the same event", () => {
    const store = new StateStore();
    const calls: string[] = [];
    const offA = store.subscribe(() => {
      calls.push("a");
      offA();
    });
    store.subscribe(() => calls.push("b"));
    store.setActiveApp("youtube");
    store.setActiveApp("jellyfin");
    expect(calls).toEqual(["a", "b", "b"]);
  });
});

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

describe("Config edge cases", () => {
  let dir: string;
  const write = (name: string, text: string): string => {
    dir ??= mkdtempSync(join(tmpdir(), "qp-config-"));
    const file = join(dir, name);
    writeFileSync(file, text, "utf8");
    return file;
  };
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined as unknown as string;
  });

  it("deep-merges nested overrides and keeps untouched siblings", () => {
    const cfg = loadConfig({
      path: write("o.yaml", "hyperion:\n  auto_sync:\n    on_on_playback: false\n"),
    });
    expect(cfg.hyperion.auto_sync).toEqual({
      enabled: true,
      off_on_tv_standby: true,
      on_on_tv_wake: true,
      on_on_playback: false,
      gaming_mode: "ambilight",
    });
    expect(cfg.hyperion.json_rpc_url).toBe("http://127.0.0.1:8090/json-rpc");
  });

  it("an override can switch the VPN to the CLI fallback and narrow the countries consistently", () => {
    const cfg = loadConfig({
      path: write("o.yaml", 'vpn:\n  mode: nordvpn_cli\n  countries: ["Austria"]\n  default_country: Austria\n'),
    });
    expect(cfg.vpn).toMatchObject({
      mode: "nordvpn_cli",
      countries: ["Austria"],
      default_country: "Austria",
    });
  });

  it("narrowing countries without adapting default_country is rejected", () => {
    expect(() => loadConfig({ path: write("o.yaml", 'vpn:\n  countries: ["Austria"]\n') })).toThrow(
      /vpn\.default_country: default_country must be listed in countries/,
    );
  });

  it("rejects out-of-range ports, poll intervals and brightness values with their paths", () => {
    const file = write(
      "o.yaml",
      "server:\n  port: 70000\nhyperion:\n  poll_interval_ms: 10\n  default_brightness: 101\ncec:\n  hdmi_port: 0\n",
    );
    try {
      loadConfig({ path: file });
      expect.unreachable();
    } catch (err) {
      const issues = (err as { issues: string[] }).issues.join("\n");
      expect(issues).toContain("server.port");
      expect(issues).toContain("hyperion.poll_interval_ms");
      expect(issues).toContain("hyperion.default_brightness");
      expect(issues).toContain("cec.hdmi_port");
    }
  });

  it("rejects an invalid MQTT node_id (would break HA discovery topics)", () => {
    expect(() =>
      loadConfig({
        path: write("o.yaml", "mqtt:\n  home_assistant:\n    node_id: 'living room/tv'\n"),
      }),
    ).toThrow(/node_id may only contain/);
  });

  it("rejects a YAML __proto__ key like any other unknown key (no silent prototype swap)", () => {
    const file = write("o.yaml", "__proto__:\n  injected: true\n");
    expect(() => loadConfig({ path: file })).toThrow(/__proto__/);
    expect(({} as Record<string, unknown>).injected).toBeUndefined();
  });

  it("deepMerge keeps __proto__ as an own key and ignores inherited base keys", () => {
    const merged = deepMerge({ a: 1 }, JSON.parse('{"__proto__": {"x": 1}, "constructor": 2}')) as Record<
      string,
      unknown
    >;
    expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
    expect(Object.keys(merged).sort()).toEqual(["__proto__", "a", "constructor"]);
    expect(merged.constructor).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// NordVPN
// ---------------------------------------------------------------------------

function vpnSetup(mode: "wireguard_service" | "nordvpn_cli" = "wireguard_service") {
  const config = defaultConfig();
  config.vpn.mode = mode;
  const state = new StateStore();
  const runner = new FakeCommandRunner();
  const insights = new FakeIpInsights();
  runner.onRun = (_c, args) => {
    if (args[0] === "/installtunnelservice" || args[0] === "-c") insights.protected_ = true;
    if (args[0] === "/uninstalltunnelservice" || args[0] === "-d") insights.protected_ = false;
  };
  const errors: Error[] = [];
  const service = new NordVpnService(config, {
    state,
    runner,
    fetch: insights.fetch as unknown as typeof fetch,
    settleDelayMs: 0,
    statusRetryDelayMs: 0,
    sleep: async () => {},
  });
  service.on("vpn_error", (e) => errors.push(e));
  return { config, state, runner, insights, service, errors };
}

describe("NordVpn edge cases", () => {
  it("a failed install after uninstalling the old tunnel does not leave a stale 'connected' state", async () => {
    const { state, runner, service } = vpnSetup();
    await service.connect("Germany");
    expect(state.getState().vpn).toMatchObject({ connected: true, country: "Germany" });

    runner.results.push({ exitCode: 0, stdout: "", stderr: "" }); // uninstall Germany ok
    runner.results.push({ exitCode: 1, stdout: "", stderr: "tunnel service failed" }); // install US fails
    await expect(service.connect("United States")).rejects.toMatchObject({
      code: "command_failed",
    });

    expect(service.activeTunnelName).toBeNull();
    expect(state.getState().vpn).toMatchObject({ connected: false, country: null, ip: null });
  });

  it("a failing first install (nothing uninstalled) keeps the previous state untouched", async () => {
    const { state, runner, service } = vpnSetup();
    runner.results.push({ exitCode: 1, stdout: "", stderr: "denied" });
    const before = state.getState();
    await expect(service.connect("Germany")).rejects.toBeInstanceOf(NordVpnError);
    expect(state.getState()).toBe(before);
  });

  it("resolves countries case-insensitively and with surrounding whitespace", () => {
    const { service } = vpnSetup();
    expect(service.resolveCountry("  united KINGDOM ")).toBe("United Kingdom");
    expect(service.wireguardConfigPath("austria")).toBe("C:\\ProgramData\\QouchPotato\\vpn\\nordlynx-austria.conf");
    expect(() => service.resolveCountry("")).toThrow(NordVpnError);
  });

  it("reports insights that never confirm the tunnel as disconnected instead of claiming success", async () => {
    const { state, runner, insights, service } = vpnSetup();
    runner.onRun = () => {}; // tunnel installs, but the public IP never becomes "protected"
    insights.protected_ = false;
    const result = await service.connect("Germany");
    expect(result).toMatchObject({ connected: false, country: null, ip: "93.0.0.1" });
    expect(state.getState().vpn.connected).toBe(false);
    expect(insights.requests).toBe(3); // bounded retries
  });

  it("disconnect without a known tunnel only refreshes the state (no wireguard.exe call)", async () => {
    const { runner, service } = vpnSetup();
    const result = await service.disconnect();
    expect(runner.calls).toEqual([]);
    expect(result.connected).toBe(false);
  });

  it("disconnect after a restart with an unknown/foreign country in the state does not guess a tunnel", async () => {
    const { state, runner, service } = vpnSetup();
    state.updateVpn({ connected: true, country: "Japan" });
    await service.disconnect();
    expect(runner.calls).toEqual([]);
  });

  it("emits vpn_error for spawn failures and maps them to command_failed", async () => {
    const { config, state } = vpnSetup();
    const runner = { run: vi.fn(async () => Promise.reject(new Error("spawn ENOENT"))) };
    const service = new NordVpnService(config, {
      state,
      runner,
      fetch: (async () => new Response("{}")) as unknown as typeof fetch,
      settleDelayMs: 0,
      sleep: async () => {},
    });
    const errors: Error[] = [];
    service.on("vpn_error", (e) => errors.push(e));
    await expect(service.connect("Germany")).rejects.toMatchObject({
      code: "command_failed",
      message: expect.stringContaining("spawn ENOENT"),
    });
    expect(errors[0]).toBeInstanceOf(NordVpnError);
  });

  it("CLI mode restores focus even when NordVPN.exe cannot be spawned", async () => {
    const { config, state } = vpnSetup("nordvpn_cli");
    const restore = vi.fn();
    const service = new NordVpnService(config, {
      state,
      runner: { run: async () => Promise.reject(new Error("ENOENT")) },
      fetch: (async () => new Response("{}")) as unknown as typeof fetch,
      onRestoreFocus: restore,
      settleDelayMs: 0,
      sleep: async () => {},
    });
    await expect(service.connect("Germany")).rejects.toBeInstanceOf(NordVpnError);
    expect(restore).toHaveBeenCalledTimes(1);
  });

  it("refreshStatus keeps the last state when insights return garbage", async () => {
    const { config, state } = vpnSetup();
    const service = new NordVpnService(config, {
      state,
      fetch: (async () => new Response(JSON.stringify(["nope"]))) as unknown as typeof fetch,
    });
    service.on("vpn_error", () => {});
    expect(await service.refreshStatus()).toBeNull();
    expect(state.getState().vpn.connected).toBe(false);
  });

  it("dispose() lets the running call finish but rejects queued ones with 'disposed'", async () => {
    const { runner, service } = vpnSetup();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const orig = runner.run.bind(runner);
    let running = 0;
    runner.run = async (c, a) => {
      running++;
      await gate;
      return orig(c, a);
    };
    const first = service.connect("Germany");
    const second = service.disconnect();
    await flush(); // `first` is now running (blocked inside wireguard.exe)
    expect(running).toBe(1);
    const disposed = service.dispose();
    release();
    await expect(first).resolves.toMatchObject({ connected: true });
    await expect(second).rejects.toMatchObject({ code: "disposed" });
    await disposed;
  });
});

describe("NordVpn LAN bypass math", () => {
  it("normalises host bits and rejects malformed CIDRs", () => {
    expect(cidrToRange("192.168.1.77/24")).toEqual(cidrToRange("192.168.1.0/24"));
    for (const bad of ["192.168.1.0", "192.168.1.0/33", "192.168.1/24", "300.1.1.1/8", "1.2.3.4/8/1", "a.b.c.d/8"]) {
      expect(() => cidrToRange(bad), bad).toThrow();
    }
  });

  it("handles overlapping, nested and adjacent exclusions", () => {
    const covered = (cidrs: string[]) => cidrs.reduce((n, c) => n + (cidrToRange(c)[1] - cidrToRange(c)[0] + 1), 0);
    const nested = computeAllowedIps(["10.0.0.0/8", "10.1.0.0/16"]);
    expect(nested).toEqual(computeAllowedIps(["10.0.0.0/8"]));
    const adjacent = computeAllowedIps(["10.0.0.0/9", "10.128.0.0/9"]);
    expect(adjacent).toEqual(computeAllowedIps(["10.0.0.0/8"]));
    expect(covered(computeAllowedIps(["192.168.0.0/16", "10.0.0.0/8", "172.16.0.0/12"]))).toBe(
      2 ** 32 - 2 ** 16 - 2 ** 24 - 2 ** 20,
    );
  });

  it("excluding everything yields an empty list, excluding a single host splits around it", () => {
    expect(computeAllowedIps(["0.0.0.0/0"])).toEqual([]);
    const around = computeAllowedIps(["255.255.255.255/32"]);
    expect(around.at(-1)).toBe("255.255.255.254/32");
    expect(around[0]).toBe("0.0.0.0/1");
    expect(computeAllowedIps(["0.0.0.0/32"])[0]).toBe("0.0.0.1/32");
  });

  it("keeps non-overlapping custom routes and IPv6 entries, collapses multiple AllowedIPs lines", () => {
    const conf = "[Peer]\nAllowedIPs = 0.0.0.0/0\nAllowedIPs = 8.8.8.8/32, ::/0\nEndpoint = x:1\n";
    const out = applyLanBypassToConfig(conf, ["192.168.0.0/16"]);
    expect(out.match(/AllowedIPs/g)).toHaveLength(1);
    expect(out).toContain("8.8.8.8/32");
    expect(out).toContain("::/0");
    expect(out).toContain("\nEndpoint = x:1\n");
    expect(checkAllowedIps(out, ["192.168.0.0/16"]).ok).toBe(true);
  });

  it("flags single-host AllowedIPs inside the LAN and configs without AllowedIPs", () => {
    expect(checkAllowedIps("AllowedIPs = 192.168.1.10", ["192.168.0.0/16"])).toMatchObject({
      ok: false,
      overlapping: ["192.168.1.10"],
    });
    expect(checkAllowedIps("[Peer]\n", ["192.168.0.0/16"]).ok).toBe(false);
    expect(() => applyLanBypassToConfig("[Peer]\n", ["192.168.0.0/16"])).toThrow("no AllowedIPs line");
  });

  it("parses IP insights from either `status` or `protected` and normalises blank strings", () => {
    expect(parseIpInsights({ protected: true, ip: "1.1.1.1", country: " ", city: "", isp: 5 })).toEqual({
      protected: true,
      ip: "1.1.1.1",
      country: null,
      city: null,
      isp: null,
    });
    expect(parseIpInsights({ status: false })).toMatchObject({ protected: false, ip: null });
    expect(() => parseIpInsights(null)).toThrow();
    expect(() => parseIpInsights({ country: "DE" })).toThrow();
  });
});

// ---------------------------------------------------------------------------
// Hyperion
// ---------------------------------------------------------------------------

function hyperionSetup(patch: (c: ReturnType<typeof defaultConfig>) => void = () => {}) {
  const config = defaultConfig();
  patch(config);
  const state = new StateStore();
  const server = new FakeHyperion();
  const service = new HyperionAmbilightService(config, {
    state,
    fetch: server.fetch as unknown as typeof fetch,
  });
  const errors: Error[] = [];
  service.on("hyperion_error", (e) => errors.push(e));
  return { config, state, server, service, errors };
}

describe("Hyperion edge cases", () => {
  it("TV wake restores an effect whose name Hyperion did not report by simply enabling the LEDs", async () => {
    const { state, server, service } = hyperionSetup();
    server.priorities = [{ priority: 50, componentId: "EFFECT", visible: true }]; // no owner → no effect name
    await service.refreshStatus();
    expect(state.getState().ambilight).toMatchObject({
      mode: "effect",
      active_effect: null,
      enabled: true,
    });

    await service.handleTvStandby();
    expect(state.getState().ambilight.enabled).toBe(false);
    await expect(service.handleTvWake()).resolves.toBe(true);
    expect(state.getState().ambilight.enabled).toBe(true);
  });

  it("a second standby (e.g. after a cec-client reconnect) keeps the lighting saved by the first one", async () => {
    const { state, service } = hyperionSetup();
    await service.setMode("bias_light", { color_rgb: [1, 2, 3] });
    await service.handleTvStandby();
    await service.handleTvStandby();
    await service.handleTvWake();
    expect(state.getState().ambilight).toMatchObject({
      enabled: true,
      mode: "bias_light",
      color_rgb: [1, 2, 3],
    });
  });

  it("standby while Hyperion is unreachable rejects with 'unreachable' and marks the state", async () => {
    const { state, server, service } = hyperionSetup();
    await service.refreshStatus();
    server.down = true;
    await expect(service.handleTvStandby()).rejects.toMatchObject({ code: "unreachable" });
    await service.refreshStatus();
    expect(state.getState().ambilight.reachable).toBe(false);
  });

  it("reports HTTP errors, invalid JSON and non-object bodies with the right error codes", async () => {
    const make = (res: () => Response) => {
      const state = new StateStore();
      return new HyperionAmbilightService(defaultConfig(), {
        state,
        fetch: (async () => res()) as unknown as typeof fetch,
      });
    };
    await expect(make(() => new Response("x", { status: 401 })).rpc({ command: "serverinfo" })).rejects.toMatchObject({
      code: "unreachable",
      message: "Hyperion HTTP 401",
    });
    await expect(make(() => new Response("<html>")).rpc({ command: "serverinfo" })).rejects.toMatchObject({
      code: "rpc_error",
    });
    await expect(make(() => new Response("[1,2]")).rpc({ command: "serverinfo" })).rejects.toMatchObject({
      code: "rpc_error",
    });
  });

  it("applyState with enabled=false wins over mode/effect and still applies the brightness", async () => {
    const { state, server, service } = hyperionSetup();
    await service.applyState({
      enabled: false,
      mode: "effect",
      effect: "Rainbow Swirl",
      brightness: 30,
    });
    const cmds = server.commands().map((c) => c.command);
    expect(cmds).not.toContain("effect");
    expect(state.getState().ambilight).toMatchObject({ enabled: false, brightness: 30 });
  });

  it("applyState rejects invalid input before talking to Hyperion", async () => {
    const { server, service } = hyperionSetup();
    for (const patch of [
      { brightness: -1 },
      { brightness: Number.NaN },
      { color_rgb: [1, 2] },
      { color_rgb: [1, 2, 256] },
      { color_rgb: [1.5, 2, 3] },
      { mode: "effect" as const, effect: "   " },
    ]) {
      await expect(service.applyState(patch), JSON.stringify(patch)).rejects.toBeInstanceOf(HyperionError);
    }
    expect(server.requests).toEqual([]);
  });

  it("an unknown mode passed by a JS caller is rejected as invalid_argument", async () => {
    const { service } = hyperionSetup();
    await expect(service.setMode("disco" as never)).rejects.toMatchObject({
      code: "invalid_argument",
    });
  });

  it("re-selects a non-default instance after a connection loss", async () => {
    const { server, service } = hyperionSetup((c) => {
      c.hyperion.instance = 2;
    });
    await service.rpc({ command: "serverinfo" });
    await service.rpc({ command: "serverinfo" });
    server.down = true;
    await expect(service.rpc({ command: "serverinfo" })).rejects.toMatchObject({
      code: "unreachable",
    });
    server.down = false;
    await service.rpc({ command: "serverinfo" });
    expect(server.requests.map((r) => r.command)).toEqual([
      "instance",
      "serverinfo",
      "serverinfo",
      "instance",
      "serverinfo",
    ]);
  });

  it("disposed services reject commands and ignore auto-sync hooks", async () => {
    const { server, service } = hyperionSetup();
    service.dispose();
    await expect(service.rpc({ command: "serverinfo" })).rejects.toMatchObject({
      code: "disposed",
    });
    await expect(service.handleTvStandby()).resolves.toBe(false);
    await expect(service.handleMediaStateChange("playing")).resolves.toBe(false);
    expect(server.requests).toEqual([]);
  });

  it("parseServerInfo clamps values and picks the lowest visible priority", () => {
    const parsed = parseServerInfo({
      components: [
        { name: "ALL", enabled: true },
        { name: "LEDDEVICE", enabled: true },
        { name: "SYSTEMGRABBER", enabled: true },
        "junk",
      ],
      adjustment: [{ brightness: 250 }],
      priorities: [
        { priority: 240, componentId: "SYSTEMGRABBER", visible: true },
        { priority: 50, componentId: "COLOR", visible: true, value: { RGB: [300, -5, 12.6] } },
        { priority: 1, componentId: "EFFECT", visible: false, owner: "hidden" },
      ],
    });
    expect(parsed).toEqual({
      enabled: true,
      grabber_active: true,
      brightness: 100,
      mode: "bias_light",
      active_effect: null,
      effects: [],
      color_rgb: [255, 0, 13],
    });
    expect(parseServerInfo({ components: [{ name: "ALL", enabled: false }] }).mode).toBe("off");
  });
});

// ---------------------------------------------------------------------------
// CEC
// ---------------------------------------------------------------------------

function cecSetup(patch: (c: ReturnType<typeof defaultConfig>) => void = () => {}) {
  const config = defaultConfig();
  patch(config);
  const state = new StateStore();
  const injector = new SimulatedInputInjector();
  const runner = new FakeCecRunner();
  const service = new CecSimplinkService(config, {
    state,
    injector,
    runner,
    reconnectDelayMs: 100,
    maxReconnectAttempts: 2,
    stopTimeoutMs: 50,
  });
  const statuses: string[] = [];
  const errors: Error[] = [];
  service.on("status", (s) => statuses.push(s));
  service.on("cec_error", (e) => errors.push(e));
  return { config, state, injector, runner, service, statuses, errors };
}

describe("Cec edge cases", () => {
  it("parses 'in transition' power reports and key lines with the current(...) suffix", () => {
    expect(parseCecLine("power status: in transition from standby to on")).toEqual({
      type: "power",
      state: "on",
      transition: false,
    });
    expect(parseCecLine("power status: in transition from on to standby")).toEqual({
      type: "power",
      state: "standby",
      transition: false,
    });
    expect(parseCecLine("key pressed: right (4) current(0)")).toMatchObject({
      token: "RIGHT",
      code: 4,
    });
    expect(parseCecLine("TRAFFIC: [ 5]\t>> 0f:90:02")).toEqual({
      type: "power",
      state: "standby",
      transition: false,
    });
    expect(parseCecLine("TRAFFIC: [ 5]\t>> 0f:90:03")).toEqual({
      type: "power",
      state: "on",
      transition: false,
    });
    expect(parseCecLine("TRAFFIC: [ 5]\t>> 0f:90")).toBeNull();
    expect(parseCecLine("key pressed: unknown (ee)")).toBeNull();
  });

  it("a synchronous spawn failure keeps scheduling reconnects (never ends in 'error')", async () => {
    vi.useFakeTimers();
    const ctx = cecSetup();
    ctx.runner.throwOnSpawn = true;
    ctx.service.start();
    expect(ctx.service.status).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(200);
    expect(ctx.service.status).toBe("reconnecting");
    expect(ctx.errors).toHaveLength(3);
    expect(ctx.statuses).toEqual(["starting", "reconnecting", "starting", "reconnecting", "starting", "reconnecting"]);
  });

  it("start() after stop() resets the attempt counter", async () => {
    vi.useFakeTimers();
    const ctx = cecSetup();
    ctx.runner.throwOnSpawn = true;
    ctx.service.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(ctx.service.status).toBe("reconnecting");
    await ctx.service.stop();
    expect(ctx.service.status).toBe("stopped");
    ctx.runner.throwOnSpawn = false;
    ctx.service.start();
    ctx.runner.last.stdout("waiting for input");
    expect(ctx.service.status).toBe("running");
  });

  it("stop() during a pending reconnect cancels it", async () => {
    vi.useFakeTimers();
    const ctx = cecSetup();
    ctx.service.start();
    ctx.runner.last.exit({ code: 1, signal: null });
    expect(ctx.service.status).toBe("reconnecting");
    await ctx.service.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ctx.runner.spawned).toHaveLength(1);
    expect(ctx.service.status).toBe("stopped");
  });

  it("start() is idempotent while running and does not spawn twice", () => {
    const ctx = cecSetup();
    ctx.service.start();
    ctx.service.start();
    expect(ctx.runner.spawned).toHaveLength(1);
  });

  it("after a cec-client restart the TV power is re-learned (snapshot syncs state, only real wake-ups fire tv_wake)", async () => {
    vi.useFakeTimers();
    const ctx = cecSetup();
    const wakes = vi.fn();
    ctx.service.on("tv_wake", wakes);
    ctx.service.start();
    ctx.runner.last.stdout("waiting for input");
    ctx.runner.last.stdout("power status: on");
    expect(ctx.state.getState().tv_cec_connected).toBe(true);
    expect(wakes).not.toHaveBeenCalled(); // initial snapshot

    ctx.runner.last.exit({ code: 1, signal: null });
    expect(ctx.state.getState().tv_cec_connected).toBe(false);
    expect(ctx.service.tvPowerState).toBeNull();
    await vi.advanceTimersByTimeAsync(100);
    ctx.runner.last.stdout("waiting for input");
    ctx.runner.last.stdout("power status: on");
    expect(ctx.state.getState().tv_cec_connected).toBe(true);
    expect(ctx.service.tvPowerState).toBe("on");
    expect(wakes).not.toHaveBeenCalled(); // reconnect: still no spurious wake

    ctx.runner.last.stdout("power status changed from 'on' to 'standby'");
    ctx.runner.last.stdout("power status changed from 'standby' to 'on'");
    expect(wakes).toHaveBeenCalledTimes(1);
  });

  it("ignores lines from an old process after it was replaced", async () => {
    vi.useFakeTimers();
    const ctx = cecSetup();
    ctx.service.start();
    const old = ctx.runner.last;
    old.exit({ code: 1, signal: null });
    await vi.advanceTimersByTimeAsync(100);
    old.stdout("key pressed: up (1)");
    old.exit({ code: 0, signal: null });
    expect(ctx.injector.calls).toEqual([]);
    expect(ctx.runner.spawned).toHaveLength(2);
  });

  it("does not send standby on stop if the adapter never became ready", async () => {
    const ctx = cecSetup((c) => {
      c.cec.standby_tv_on_stop = true;
    });
    ctx.service.start();
    await ctx.service.stop();
    expect(ctx.runner.last.stdin).toEqual(["q"]);
  });

  it("keymap entries pointing to unknown VK names or actions are reported as unmapped", () => {
    const ctx = cecSetup((c) => {
      c.keymaps.navigation_and_media_keys.CEC_USER_CONTROL_UP = "VK_DOES_NOT_EXIST";
      c.keymaps.global_intercept_keys.CEC_USER_CONTROL_F2_RED = "ACTION_DOES_NOT_EXIST";
    });
    const unmapped: string[] = [];
    ctx.service.on("unmapped_key", (t) => unmapped.push(t));
    ctx.service.start();
    ctx.runner.last.stdout("waiting for input");
    ctx.runner.last.stdout("key pressed: up (1)");
    ctx.runner.last.stdout("key pressed: F2 (red) (72)");
    expect(unmapped).toEqual(["CEC_USER_CONTROL_UP", "CEC_USER_CONTROL_F2_RED"]);
    expect(ctx.injector.calls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

describe("Input edge cases", () => {
  it("resolveVirtualKey enforces the 1..254 range and integer codes", () => {
    expect(resolveVirtualKey(1)).toBe(1);
    expect(resolveVirtualKey(254)).toBe(254);
    for (const bad of [0, 255, 1.5, -1, Number.NaN]) expect(() => resolveVirtualKey(bad)).toThrow(RangeError);
    expect(() => resolveVirtualKey("toString")).toThrow(RangeError); // no prototype lookups
  });

  it("buildTextEvents types a lone CR or LF as Enter and handles CRLF pairs once", () => {
    const enters = (t: string) =>
      buildTextEvents(t).filter((e) => e.vk === VK.VK_RETURN && (e.flags & 0x2) === 0).length;
    expect(enters("a\rb")).toBe(1);
    expect(enters("a\nb")).toBe(1);
    expect(enters("a\r\n\r\nb")).toBe(2);
    expect(enters("a\n\rb")).toBe(2);
  });

  it("GlobalHotkeyListener fires again after the key was released", () => {
    const l = new GlobalHotkeyListener({ VK_F10: ACTION_TOGGLE_AMBILIGHT });
    const fired = vi.fn();
    l.on("action", fired);
    l.handleKeyEvent({ vk: VK.VK_F10, down: true });
    l.handleKeyEvent({ vk: VK.VK_F10, down: false });
    l.handleKeyEvent({ vk: VK.VK_F10, down: true });
    expect(fired).toHaveBeenCalledTimes(2);
  });

  it("a key-up without key-down for an intercepted key is swallowed without an action", () => {
    const l = new GlobalHotkeyListener({ VK_F10: ACTION_TOGGLE_AMBILIGHT });
    expect(l.handleKeyEvent({ vk: VK.VK_F10, down: false })).toEqual({
      intercepted: true,
      action: null,
    });
  });

  it("InputRouter with custom keyActions injects HOME instead of routing it", () => {
    const injector = new SimulatedInputInjector();
    const router = new InputRouter({ injector, keyActions: {} });
    expect(router.routeKey("HOME")).toEqual({ kind: "key", vk: VK.VK_BROWSER_HOME });
    expect(() => router.routeKey("RED")).toThrow("has no virtual-key mapping");
    expect(injector.virtualKeys).toEqual([VK.VK_BROWSER_HOME]);
  });
});

// ---------------------------------------------------------------------------
// MQTT
// ---------------------------------------------------------------------------

function mqttSetup() {
  const config = defaultConfig();
  config.mqtt.enabled = true;
  const state = new StateStore();
  const client = new FakeMqttClient();
  const { factory } = fakeMqttFactory(client);
  const handlers = {
    launchApp: vi.fn(),
    connectVpn: vi.fn(),
    disconnectVpn: vi.fn(),
    applyAmbilight: vi.fn(),
    sendKey: vi.fn(),
  } satisfies MqttCommandHandlers;
  const svc = new HomeAssistantMqttService(config, { state, handlers, clientFactory: factory });
  const errors: Error[] = [];
  svc.on("mqtt_error", (e) => errors.push(e));
  return { config, state, client, handlers, svc, errors };
}

describe("Mqtt edge cases", () => {
  it("stops publishing on broker loss and republishes everything after reconnect", () => {
    const { state, client, svc } = mqttSetup();
    const events: string[] = [];
    svc.on("connected", () => events.push("connected"));
    svc.on("disconnected", () => events.push("disconnected"));
    svc.start();
    client.emit("connect");
    client.emit("close");
    expect(svc.status).toBe("connecting");
    const before = client.published.length;
    state.setActiveApp("youtube");
    expect(client.published).toHaveLength(before);

    client.emit("connect");
    expect(events).toEqual(["connected", "disconnected", "connected"]);
    expect(client.last("qouchpotato/app/state")).toBe("youtube");
    expect(client.last("qouchpotato/status")).toBe("online");
  });

  it("publishes the media state with the new source when only the active app changes", () => {
    const { state, client, svc } = mqttSetup();
    svc.start();
    client.emit("connect");
    state.setActiveApp("jellyfin");
    expect(JSON.parse(client.last("qouchpotato/media/state")!)).toMatchObject({
      source: "Jellyfin",
      state: "idle",
    });
  });

  it("volume_set steps relative to the last requested volume and ignores repeated values", () => {
    const { client, handlers, svc, errors } = mqttSetup();
    svc.start();
    client.emit("connect");
    for (const v of ["60", "60", "10", "150", "-5", "abc"]) svc.handleMessage("qouchpotato/media/volume/set", v);
    expect(handlers.sendKey.mock.calls.map((c) => c[0])).toEqual(["VOL_UP", "VOL_DOWN", "VOL_UP", "VOL_DOWN"]);
    expect(errors.map((e) => e.message)).toEqual(['Invalid volume "abc"']);
  });

  it("ignores birth messages other than 'online' and media TURN_OFF without a TV handler", () => {
    const { client, svc, errors } = mqttSetup();
    svc.start();
    client.emit("connect");
    const before = client.published.length;
    svc.handleMessage("homeassistant/status", "offline");
    svc.handleMessage("qouchpotato/media/set", "turn_off");
    expect(client.published).toHaveLength(before);
    expect(errors).toEqual([]);
  });

  it("stop() before the broker ever connected skips the offline message and still ends the client", async () => {
    const { client, svc } = mqttSetup();
    svc.start();
    await svc.stop();
    expect(client.published).toEqual([]);
    expect(client.ended).toBe(true);
    expect(svc.status).toBe("stopped");
  });

  it("stop() survives a client whose end() throws", async () => {
    const { client, svc } = mqttSetup();
    client.end = () => {
      throw new Error("socket gone");
    };
    svc.start();
    client.emit("connect");
    await expect(svc.stop()).resolves.toBeUndefined();
  });

  it("haLightCommandToPatch edge cases", () => {
    expect(haLightCommandToPatch({ state: "on" })).toEqual({ enabled: true });
    expect(haLightCommandToPatch({ state: "OFF", brightness: 50, effect: "Rainbow Swirl" })).toEqual({
      enabled: false,
    });
    expect(haLightCommandToPatch({ brightness: 250 })).toEqual({ brightness: 100 });
    expect(haLightCommandToPatch({ color: { r: 300, g: -1, b: 10.4 } })).toEqual({
      color_rgb: [255, 0, 10],
    });
    expect(haLightCommandToPatch({ effect: "Cinema Bias Light", color: { r: 1, g: 2, b: 3 } })).toEqual({
      mode: "bias_light",
      color_rgb: [1, 2, 3],
    });
    expect(haLightCommandToPatch({ state: "ON", effect: "Ambilight (Screen Grabber)" })).toEqual({
      mode: "ambilight",
    });
    expect(() => haLightCommandToPatch({ state: "BLINK" })).toThrow("invalid light state");
    expect(() => haLightCommandToPatch({ color: { r: 1, g: 2 } })).toThrow("invalid color");
    expect(() => haLightCommandToPatch({ effect: " " })).toThrow("invalid effect");
    expect(() => haLightCommandToPatch({ brightness: "50" as never })).toThrow("invalid brightness");
    expect(() => haLightCommandToPatch([] as never)).toThrow("JSON object");
    expect(() => haLightCommandToPatch(null as never)).toThrow("JSON object");
  });
});

// ---------------------------------------------------------------------------
// AppManager
// ---------------------------------------------------------------------------

function appSetup(options: ConstructorParameters<typeof AppManager>[0]["options"] = {}) {
  const config = loadConfig({ path: CONFIG_PATH });
  const state = new StateStore();
  const windows = new SimulatedWindowController();
  const runner = new FakeAppRunner(windows);
  const mgr = new AppManager({
    config,
    state,
    windows,
    runner,
    options: { windowTimeoutMs: 30, windowPollMs: 5, autoStartFocusGuard: false, ...options },
  });
  return { config, state, windows, runner, mgr };
}

describe("AppManager edge cases", () => {
  let ctx: ReturnType<typeof appSetup>;
  afterEach(async () => {
    await ctx?.mgr.dispose();
  });

  it("re-resolves the window after the cached one was destroyed (e.g. Chromium re-created it)", async () => {
    ctx = appSetup();
    await ctx.mgr.launch("youtube");
    const pid = ctx.mgr.getPid("youtube")!;
    ctx.windows.removeWindowsOfPid(pid);
    const recreated = ctx.windows.addWindow({ pid, title: "YouTube on TV" });
    const res = await ctx.mgr.launch("youtube");
    expect(res).toMatchObject({ started: false, focused: true });
    expect(ctx.windows.getForegroundWindow()).toBe(recreated);
  });

  it("closeOthersOnSwitch never closes the launcher", async () => {
    ctx = appSetup({ closeOthersOnSwitch: true });
    await ctx.mgr.launch("launcher");
    await ctx.mgr.launch("youtube");
    await ctx.mgr.launch("jellyfin");
    expect(ctx.mgr.isRunning("launcher")).toBe(true);
    expect(ctx.mgr.isRunning("youtube")).toBe(false);
    expect(ctx.state.getState().active_app).toBe("jellyfin");
  });

  it("launcher crash budget refills after the restart window has passed", async () => {
    ctx = appSetup({ maxLauncherRestarts: 1, launcherRestartWindowMs: 40 });
    await ctx.mgr.launch("launcher");
    const crash = async () => {
      ctx.runner.procOf(ctx.mgr.getPid("launcher")).exit({ code: 1, signal: null });
      await flush();
      await ctx.mgr.restoreFocus().catch(() => undefined);
    };
    await crash();
    expect(ctx.mgr.isRunning("launcher")).toBe(true); // 1st restart allowed
    const spawnedAfterFirst = ctx.runner.spawned.length;

    await new Promise((r) => setTimeout(r, 60));
    await crash();
    expect(ctx.runner.spawned.length).toBe(spawnedAfterFirst + 1); // budget refilled → restarted again
  });

  it("restartLauncherOnCrash=false leaves the launcher down", async () => {
    ctx = appSetup({ restartLauncherOnCrash: false });
    await ctx.mgr.launch("launcher");
    ctx.runner.procOf(ctx.mgr.getPid("launcher")).exit({ code: 1, signal: null });
    await flush();
    expect(ctx.mgr.isRunning("launcher")).toBe(false);
    expect(ctx.runner.spawned).toHaveLength(1);
  });

  it("a process exit after stop() is not treated as a crash", async () => {
    ctx = appSetup();
    const crashed = vi.fn();
    ctx.mgr.on("crashed", crashed);
    await ctx.mgr.launch("jellyfin");
    const proc = ctx.runner.procOf(ctx.mgr.getPid("jellyfin"));
    await ctx.mgr.stop("jellyfin");
    proc.exit({ code: 0, signal: null }); // late exit event
    await flush();
    expect(crashed).not.toHaveBeenCalled();
  });

  it("a failing launch does not poison the queue for later launches", async () => {
    ctx = appSetup();
    const origSpawn = ctx.runner.spawn.bind(ctx.runner);
    let fail = true;
    ctx.runner.spawn = (c, a) => {
      if (fail) throw new Error("ENOENT msedge.exe");
      return origSpawn(c, a);
    };
    const errors = vi.fn();
    ctx.mgr.on("launch-error", errors);
    await expect(ctx.mgr.launch("youtube")).rejects.toThrow("ENOENT");
    fail = false;
    await expect(ctx.mgr.launch("jellyfin")).resolves.toMatchObject({
      app: "jellyfin",
      started: true,
    });
    expect(errors).toHaveBeenCalledTimes(1);
  });

  it("foreground denied by Windows is reported as focused=false while the app is still tracked", async () => {
    ctx = appSetup();
    ctx.windows.denyForeground = true;
    const res = await ctx.mgr.launch("youtube");
    expect(res).toMatchObject({ started: true, focused: false });
    expect(ctx.state.getState().active_app).toBe("youtube");
  });
});
