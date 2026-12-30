import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import {
  ACTION_LAUNCH_JELLYFIN,
  ACTION_LAUNCH_YOUTUBE,
  ACTION_SWITCH_TO_LAUNCHER,
  ACTION_TOGGLE_AMBILIGHT,
  ACTION_TOGGLE_VPN_OVERLAY,
  BACK_HOLD_MS,
  CecSimplinkService,
  SimulatedInputInjector,
  StateStore,
  VK,
  buildCecClientArgs,
  loadConfig,
  normalizeCecKeyName,
  parseCecLine,
  type CecProcess,
  type CecProcessRunner,
  type CecSimplinkDeps,
  type GlobalAction,
  type ProcessExit,
  type QouchPotatoConfig,
} from "../src/index.js";

const CONFIG_PATH = fileURLToPath(new URL("../../../config/default.yaml", import.meta.url));

class FakeCecProcess implements CecProcess {
  readonly stdin: string[] = [];
  killed = false;
  private out = new Set<(l: string) => void>();
  private err = new Set<(l: string) => void>();
  private exits = new Set<(e: ProcessExit) => void>();
  /** Exit gracefully when `q` is received (like cec-client). */
  quitOnQ = true;
  write(line: string): void {
    this.stdin.push(line);
    if (line === "q" && this.quitOnQ) this.exit({ code: 0, signal: null });
  }
  kill(): void {
    this.killed = true;
    this.exit({ code: null, signal: "SIGTERM" });
  }
  onStdout(l: (line: string) => void): () => void {
    this.out.add(l);
    return () => this.out.delete(l);
  }
  onStderr(l: (line: string) => void): () => void {
    this.err.add(l);
    return () => this.err.delete(l);
  }
  onExit(l: (e: ProcessExit) => void): () => void {
    this.exits.add(l);
    return () => this.exits.delete(l);
  }
  stdout(line: string): void {
    for (const l of [...this.out]) l(line);
  }
  stderr(line: string): void {
    for (const l of [...this.err]) l(line);
  }
  exit(e: ProcessExit): void {
    for (const l of [...this.exits]) l(e);
  }
}

class FakeCecRunner implements CecProcessRunner {
  readonly spawned: { command: string; args: readonly string[]; proc: FakeCecProcess }[] = [];
  throwOnSpawn = false;
  spawn(command: string, args: readonly string[]): CecProcess {
    if (this.throwOnSpawn) throw new Error("spawn ENOENT");
    const proc = new FakeCecProcess();
    this.spawned.push({ command, args, proc });
    return proc;
  }
  get last(): FakeCecProcess {
    return this.spawned.at(-1)!.proc;
  }
}

function makeConfig(cec: Partial<QouchPotatoConfig["cec"]> = {}): QouchPotatoConfig {
  const config = loadConfig({ path: CONFIG_PATH });
  return { ...config, cec: { ...config.cec, ...cec } };
}

function setup(cec: Partial<QouchPotatoConfig["cec"]> = {}, deps: Partial<CecSimplinkDeps> = {}) {
  const config = makeConfig(cec);
  const state = new StateStore();
  const injector = new SimulatedInputInjector();
  const runner = new FakeCecRunner();
  const service = new CecSimplinkService(config, { state, injector, runner, ...deps });
  const actions: [GlobalAction, string][] = [];
  const events: string[] = [];
  service.on("action", (a, t) => actions.push([a, t]));
  service.on("tv_standby", () => events.push("tv_standby"));
  service.on("tv_wake", () => events.push("tv_wake"));
  return { config, state, injector, runner, service, actions, events };
}

/** Starts the service and lets cec-client report readiness. */
function startReady(ctx: ReturnType<typeof setup>): FakeCecProcess {
  ctx.service.start();
  ctx.runner.last.stdout("waiting for input");
  return ctx.runner.last;
}

describe("Cec: argument building", () => {
  it("builds cec-client args from config.cec", () => {
    const { cec } = makeConfig({
      com_port: "COM3",
      osd_name: "Couch",
      hdmi_port: 2,
      base_device: 0,
    });
    expect(buildCecClientArgs(cec)).toEqual(["-t", "p", "-p", "2", "-b", "0", "-o", "Couch", "-d", "15", "COM3"]);
  });

  it("falls back to the legacy device_name only when osd_name is blank", () => {
    const { cec } = makeConfig({ osd_name: "  ", device_name: "Legacy" });
    expect(buildCecClientArgs(cec)).toContain("Legacy");
    const both = makeConfig({ osd_name: "Couch", device_name: "Legacy" }).cec;
    expect(buildCecClientArgs(both)).toContain("Couch");
    expect(buildCecClientArgs(both)).not.toContain("Legacy");
    const none = makeConfig({ osd_name: " ", device_name: undefined }).cec;
    expect(buildCecClientArgs(none)).toContain("QouchPotato");
  });

  it("omits the com port for auto-detection", () => {
    const { cec } = makeConfig({ com_port: "" });
    const args = buildCecClientArgs(cec);
    expect(args.at(-1)).toBe("15");
    expect(args).toContain("QouchPotato");
  });

  it("spawns the configured executable", () => {
    const ctx = setup({ com_port: "COM4" });
    ctx.service.start();
    expect(ctx.runner.spawned).toHaveLength(1);
    expect(ctx.runner.spawned[0]!.command).toBe(ctx.config.cec.client_executable);
    expect(ctx.runner.spawned[0]!.args.at(-1)).toBe("COM4");
    expect(ctx.service.status).toBe("starting");
  });
});

describe("Cec: stdout line parsing", () => {
  it("normalises key names", () => {
    expect(normalizeCecKeyName("F1 (blue)")).toBe("F1_BLUE");
    expect(normalizeCecKeyName("root menu")).toBe("ROOT_MENU");
    expect(normalizeCecKeyName("Return")).toBe("AN_RETURN");
    expect(normalizeCecKeyName("back")).toBe("AN_RETURN");
  });

  it("parses key press lines incl. log prefixes", () => {
    expect(parseCecLine("DEBUG:   [   12345]\tkey pressed: select (0)")).toEqual({
      type: "key",
      pressed: true,
      token: "SELECT",
      name: "select",
      code: 0,
    });
    expect(parseCecLine("key released: select (0)")).toMatchObject({ type: "key", pressed: false });
    expect(parseCecLine("key pressed: volume up (41) current(0)")).toMatchObject({
      token: "VOLUME_UP",
      code: 0x41,
    });
  });

  it("falls back to the key code for unknown names", () => {
    expect(parseCecLine("key pressed: unknown (91)")).toMatchObject({ token: "AN_RETURN" });
  });

  it("ignores unrelated lines and our own traffic", () => {
    expect(parseCecLine("NOTICE: [ 100] CEC Parser created")).toBeNull();
    expect(parseCecLine("TRAFFIC: [ 100]\t<< 10:36")).toBeNull();
    expect(parseCecLine("TRAFFIC: [ 100]\t>> 01:44:41")).toBeNull();
    expect(parseCecLine("")).toBeNull();
  });

  it("parses power transitions", () => {
    expect(parseCecLine("TV (0): power status changed from 'on' to 'standby'")).toEqual({
      type: "power",
      state: "standby",
      transition: true,
    });
    expect(parseCecLine("TV (0): power status changed from 'standby' to 'on'")).toEqual({
      type: "power",
      state: "on",
      transition: true,
    });
    expect(parseCecLine("power status changed from 'on' to 'in transition from on to standby'")).toEqual({
      type: "power",
      state: "standby",
      transition: true,
    });
  });

  it("marks 'power status changed' without a known or different origin as no transition", () => {
    // unknown origin state
    expect(parseCecLine("power status changed from 'unknown' to 'on'")).toEqual({
      type: "power",
      state: "on",
      transition: false,
    });
    // same state on both sides
    expect(parseCecLine("power status changed from 'on' to 'on'")).toEqual({
      type: "power",
      state: "on",
      transition: false,
    });
  });

  it("parses plain 'power status:' answers as snapshots (no transition)", () => {
    expect(parseCecLine("power status: on")).toEqual({
      type: "power",
      state: "on",
      transition: false,
    });
    expect(parseCecLine("power status: standby")).toEqual({
      type: "power",
      state: "standby",
      transition: false,
    });
  });

  it("parses CEC standby / report-power-status opcodes only from the TV", () => {
    expect(parseCecLine("TRAFFIC: [ 5]\t>> 0f:36")).toEqual({
      type: "power",
      state: "standby",
      transition: true,
    });
    expect(parseCecLine("TRAFFIC: [ 5]\t>> 0f:90:00")).toEqual({
      type: "power",
      state: "on",
      transition: false,
    });
    expect(parseCecLine("TRAFFIC: [ 5]\t>> 0f:90:01")).toEqual({
      type: "power",
      state: "standby",
      transition: false,
    });
    expect(parseCecLine("TRAFFIC: [ 5]\t>> 4f:36")).toBeNull(); // not from the TV
  });

  it("detects readiness and adapter failures", () => {
    expect(parseCecLine("waiting for input")).toEqual({ type: "ready" });
    expect(parseCecLine("ERROR: unable to open the device on port COM3")).toMatchObject({
      type: "failure",
    });
  });
});

describe("Cec: LG SIMPLINK key handling", () => {
  it("maps LG AN_RETURN / return / back to VK_ESCAPE", () => {
    const ctx = setup();
    const proc = startReady(ctx);
    proc.stdout("key pressed: AN_RETURN (91)");
    proc.stdout("key pressed: return (91)");
    proc.stdout("key pressed: back (0)");
    proc.stdout("key pressed: unknown (91)");
    expect(ctx.injector.virtualKeys).toEqual([VK.VK_ESCAPE, VK.VK_ESCAPE, VK.VK_ESCAPE, VK.VK_ESCAPE]);
  });

  it("maps all four colour buttons to actions without injecting", () => {
    const ctx = setup();
    const proc = startReady(ctx);
    proc.stdout("key pressed: F1 (blue) (71)");
    proc.stdout("key pressed: F2 (red) (72)");
    proc.stdout("key pressed: F3 (green) (73)");
    proc.stdout("key pressed: F4 (yellow) (74)");
    expect(ctx.actions).toEqual([
      [ACTION_TOGGLE_VPN_OVERLAY, "CEC_USER_CONTROL_F1_BLUE"],
      [ACTION_LAUNCH_YOUTUBE, "CEC_USER_CONTROL_F2_RED"],
      [ACTION_LAUNCH_JELLYFIN, "CEC_USER_CONTROL_F3_GREEN"],
      [ACTION_TOGGLE_AMBILIGHT, "CEC_USER_CONTROL_F4_YELLOW"],
    ]);
    expect(ctx.injector.calls).toEqual([]);
  });

  it("maps root menu to the launcher action", () => {
    const ctx = setup();
    startReady(ctx).stdout("key pressed: root menu (9)");
    expect(ctx.actions).toEqual([[ACTION_SWITCH_TO_LAUNCHER, "CEC_USER_CONTROL_ROOT_MENU"]]);
  });

  it("injects navigation and media keys", () => {
    const ctx = setup();
    const proc = startReady(ctx);
    const keys = [
      "up (1)",
      "down (2)",
      "left (3)",
      "right (4)",
      "select (0)",
      "exit (d)",
      "play (44)",
      "pause (46)",
      "stop (45)",
    ];
    for (const k of keys) proc.stdout(`key pressed: ${k}`);
    expect(ctx.injector.virtualKeys).toEqual([
      VK.VK_UP,
      VK.VK_DOWN,
      VK.VK_LEFT,
      VK.VK_RIGHT,
      VK.VK_RETURN,
      VK.VK_ESCAPE,
      VK.VK_MEDIA_PLAY_PAUSE,
      VK.VK_MEDIA_PLAY_PAUSE,
      VK.VK_MEDIA_STOP,
    ]);
  });

  it("emits exactly one event per press and ignores key releases", () => {
    const ctx = setup();
    const proc = startReady(ctx);
    const keyEvents = vi.fn();
    ctx.service.on("key", keyEvents);
    proc.stdout("key pressed: up (1)");
    proc.stdout("key released: up (1)");
    proc.stdout("key pressed: F2 (red) (72)");
    proc.stdout("key released: F2 (red) (72)");
    expect(ctx.injector.virtualKeys).toEqual([VK.VK_UP]);
    expect(keyEvents).toHaveBeenCalledTimes(1);
    expect(keyEvents).toHaveBeenCalledWith({ token: "CEC_USER_CONTROL_UP", vk: VK.VK_UP });
    expect(ctx.actions).toHaveLength(1);
  });

  it("reports keys without mapping and survives injector errors", () => {
    const ctx = setup();
    const proc = startReady(ctx);
    const unmapped = vi.fn();
    const errors = vi.fn();
    ctx.service.on("unmapped_key", unmapped);
    ctx.service.on("cec_error", errors);
    proc.stdout("key pressed: rewind (48)");
    expect(unmapped).toHaveBeenCalledWith("CEC_USER_CONTROL_REWIND");
    ctx.injector.sendVirtualKey = () => {
      throw new Error("blocked");
    };
    proc.stdout("key pressed: up (1)");
    expect(errors).toHaveBeenCalledTimes(1);
  });

  it("honours custom keymaps", () => {
    const base = makeConfig();
    const config: QouchPotatoConfig = {
      ...base,
      keymaps: {
        global_intercept_keys: { CEC_USER_CONTROL_UP: ACTION_TOGGLE_AMBILIGHT },
        navigation_and_media_keys: {
          CEC_USER_CONTROL_DOWN: "VK_F5",
          CEC_USER_CONTROL_LEFT: "VK_BOGUS",
        },
      },
    };
    const state = new StateStore();
    const injector = new SimulatedInputInjector();
    const runner = new FakeCecRunner();
    const service = new CecSimplinkService(config, { state, injector, runner });
    const actions: GlobalAction[] = [];
    const unmapped: string[] = [];
    service.on("action", (a) => actions.push(a));
    service.on("unmapped_key", (t) => unmapped.push(t));
    service.start();
    runner.last.stdout("key pressed: up (1)");
    runner.last.stdout("key pressed: down (2)");
    runner.last.stdout("key pressed: left (3)");
    expect(actions).toEqual([ACTION_TOGGLE_AMBILIGHT]);
    expect(injector.virtualKeys).toEqual([VK.VK_F5]);
    expect(unmapped).toEqual(["CEC_USER_CONTROL_LEFT"]);
  });
});

describe("Cec: TV power and StateStore", () => {
  it("emits tv_standby / tv_wake and updates tv_cec_connected", () => {
    const ctx = setup();
    const proc = startReady(ctx);
    proc.stdout("TV (0): power status changed from 'standby' to 'on'");
    expect(ctx.events).toEqual(["tv_wake"]);
    expect(ctx.state.getState().tv_cec_connected).toBe(true);
    proc.stdout("TV (0): power status changed from 'on' to 'standby'");
    expect(ctx.events).toEqual(["tv_wake", "tv_standby"]);
    expect(ctx.state.getState().tv_cec_connected).toBe(false);
    expect(ctx.service.tvPowerState).toBe("standby");
  });

  it("detects standby from CEC opcodes and dedupes with the log line", () => {
    const ctx = setup();
    const proc = startReady(ctx);
    proc.stdout("power status changed from 'on' to 'standby'");
    proc.stdout("TRAFFIC: [ 9]\t>> 0f:36");
    expect(ctx.events).toEqual(["tv_standby"]);
  });

  it("queries the initial TV power state after start", () => {
    const ctx = setup();
    const proc = startReady(ctx);
    expect(proc.stdin).toEqual(["pow 0"]);
    proc.stdout("power status: on");
    // Initial status snapshot: tv_cec_connected is synced, but the LEDs must not be switched on by a "wake".
    expect(ctx.events).toEqual([]);
    expect(ctx.state.getState().tv_cec_connected).toBe(true);
  });

  it("the initial `pow 0` answer via REPORT_POWER_STATUS does not fire tv_wake either", () => {
    const ctx = setup();
    const proc = startReady(ctx);
    proc.stdout("TRAFFIC: [ 9]\t>> 0f:90:00");
    expect(ctx.events).toEqual([]);
    expect(ctx.state.getState().tv_cec_connected).toBe(true);
  });

  it("an initial standby snapshot does not fire tv_standby", () => {
    const ctx = setup();
    const proc = startReady(ctx);
    proc.stdout("power status: standby");
    expect(ctx.events).toEqual([]);
    expect(ctx.state.getState().tv_cec_connected).toBe(false);
    expect(ctx.service.tvPowerState).toBe("standby");
  });

  it("a real standby → on transition after the initial snapshot fires tv_wake", () => {
    const ctx = setup();
    const proc = startReady(ctx);
    proc.stdout("power status: on");
    proc.stdout("TV (0): power status changed from 'on' to 'standby'");
    proc.stdout("TV (0): power status changed from 'standby' to 'on'");
    expect(ctx.events).toEqual(["tv_standby", "tv_wake"]);
  });

  it("a status snapshot after a known standby still counts as wake-up (transition was missed)", () => {
    const ctx = setup();
    const proc = startReady(ctx);
    proc.stdout("power status: on");
    proc.stdout("TRAFFIC: [ 9]\t>> 0f:36");
    proc.stdout("power status: on");
    expect(ctx.events).toEqual(["tv_standby", "tv_wake"]);
  });

  it("a status snapshot of standby after a known on fires tv_standby", () => {
    const ctx = setup();
    const proc = startReady(ctx);
    proc.stdout("power status: on");
    proc.stdout("power status: standby");
    expect(ctx.events).toEqual(["tv_standby"]);
  });

  it("a cec-client reconnect re-learns the power state without firing tv_wake, but later wake-ups work", () => {
    vi.useFakeTimers();
    try {
      const ctx = setup({}, { reconnectDelayMs: 100 });
      const first = startReady(ctx);
      first.stdout("power status: on");
      expect(ctx.events).toEqual([]);

      first.exit({ code: 1, signal: null });
      expect(ctx.state.getState().tv_cec_connected).toBe(false);
      vi.advanceTimersByTime(100);
      expect(ctx.runner.spawned).toHaveLength(2);
      ctx.runner.last.stdout("waiting for input");
      ctx.runner.last.stdout("power status: on");
      expect(ctx.state.getState().tv_cec_connected).toBe(true);
      expect(ctx.events).toEqual([]);

      ctx.runner.last.stdout("TV (0): power status changed from 'on' to 'standby'");
      ctx.runner.last.stdout("TV (0): power status changed from 'standby' to 'on'");
      expect(ctx.events).toEqual(["tv_standby", "tv_wake"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("notifies state subscribers about tv_cec_connected diffs", () => {
    const ctx = setup();
    const diffs: unknown[] = [];
    ctx.state.subscribe((e) => diffs.push(e.diff));
    const proc = startReady(ctx);
    proc.stdout("power status: on");
    proc.stdout("power status: standby");
    expect(diffs).toEqual([{ tv_cec_connected: true }, { tv_cec_connected: false }]);
  });

  it("marks the TV as not connected when cec-client reports a failure", () => {
    const ctx = setup();
    const proc = startReady(ctx);
    proc.stdout("power status: on");
    const errors = vi.fn();
    ctx.service.on("cec_error", errors);
    proc.stdout("ERROR: unable to open the device on port COM3");
    expect(errors).toHaveBeenCalledTimes(1);
    expect(ctx.state.getState().tv_cec_connected).toBe(false);
  });
});

describe("Cec: control commands", () => {
  it("writes on/standby/as to cec-client stdin", () => {
    const ctx = setup();
    const proc = startReady(ctx);
    expect(ctx.service.powerOnTv()).toBe(true);
    expect(ctx.service.standbyTv()).toBe(true);
    expect(ctx.service.setActiveSource()).toBe(true);
    expect(proc.stdin).toEqual(["pow 0", "on 0", "standby 0", "as"]);
  });

  it("sends volume keys to the TV / AV receiver", () => {
    const ctx = setup();
    const proc = startReady(ctx);
    for (const key of ["VOL_UP", "VOL_DOWN", "MUTE"] as const) expect(ctx.service.sendVolumeKey(key)).toBe(true);
    expect(proc.stdin).toEqual(["pow 0", "volup", "voldown", "mute"]);
  });

  it("refuses commands while not running", () => {
    const ctx = setup();
    expect(ctx.service.sendVolumeKey("MUTE")).toBe(false);
    expect(ctx.service.powerOnTv()).toBe(false);
    ctx.service.start(); // spawned but not ready yet
    expect(ctx.service.standbyTv()).toBe(false);
    expect(ctx.runner.last.stdin).toEqual([]);
  });

  it("powers on the TV and claims the active source on start if configured", () => {
    const ctx = setup({ power_on_tv_on_start: true });
    expect(startReady(ctx).stdin).toEqual(["pow 0", "on 0", "as"]);
  });

  it("sends standby on stop if configured and quits cec-client", async () => {
    const ctx = setup({ standby_tv_on_stop: true });
    const proc = startReady(ctx);
    await ctx.service.stop();
    expect(proc.stdin).toEqual(["pow 0", "standby 0", "q"]);
    expect(ctx.service.status).toBe("stopped");
    expect(ctx.state.getState().tv_cec_connected).toBe(false);
  });
});

describe("Cec: lifecycle", () => {
  it("starts cleanly in disabled mode without spawning", async () => {
    const ctx = setup({ enabled: false });
    const statuses: string[] = [];
    ctx.service.on("status", (s) => statuses.push(s));
    expect(ctx.service.status).toBe("disabled");
    ctx.service.start();
    expect(ctx.runner.spawned).toHaveLength(0);
    expect(ctx.service.status).toBe("disabled");
    expect(ctx.service.powerOnTv()).toBe(false);
    await ctx.service.stop();
    await ctx.service.dispose();
    expect(statuses).toEqual([]);
  });

  it("transitions to running when cec-client is ready", () => {
    const ctx = setup();
    const ready = vi.fn();
    ctx.service.on("ready", ready);
    startReady(ctx);
    ctx.runner.last.stdout("waiting for input"); // duplicate marker is harmless
    expect(ctx.service.status).toBe("running");
    expect(ready).toHaveBeenCalledTimes(1);
  });

  it("stop kills a hanging cec-client after the timeout", async () => {
    vi.useFakeTimers();
    try {
      const ctx = setup({}, { stopTimeoutMs: 500 });
      const proc = startReady(ctx);
      proc.quitOnQ = false;
      const stopped = ctx.service.stop();
      await vi.advanceTimersByTimeAsync(500);
      await stopped;
      expect(proc.killed).toBe(true);
      expect(ctx.service.status).toBe("stopped");
    } finally {
      vi.useRealTimers();
    }
  });

  it("dispose stops the process and removes listeners", async () => {
    const ctx = setup();
    const proc = startReady(ctx);
    await ctx.service.dispose();
    expect(proc.stdin.at(-1)).toBe("q");
    expect(ctx.service.listenerCount("action")).toBe(0);
  });

  describe("reconnect", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("restarts cec-client with backoff after an unexpected exit", () => {
      const ctx = setup({}, { reconnectDelayMs: 1000 });
      const errors = vi.fn();
      ctx.service.on("cec_error", errors);
      const first = startReady(ctx);
      first.stdout("power status: on");
      first.exit({ code: 1, signal: null });
      expect(errors).toHaveBeenCalledTimes(1);
      expect(ctx.service.status).toBe("reconnecting");
      expect(ctx.state.getState().tv_cec_connected).toBe(false);

      vi.advanceTimersByTime(999);
      expect(ctx.runner.spawned).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(ctx.runner.spawned).toHaveLength(2);

      // second failure doubles the delay
      ctx.runner.last.exit({ code: 1, signal: null });
      vi.advanceTimersByTime(1999);
      expect(ctx.runner.spawned).toHaveLength(2);
      vi.advanceTimersByTime(1);
      expect(ctx.runner.spawned).toHaveLength(3);

      // a successful connection resets the backoff
      ctx.runner.last.stdout("waiting for input");
      expect(ctx.service.status).toBe("running");
      ctx.runner.last.exit({ code: 1, signal: null });
      vi.advanceTimersByTime(1000);
      expect(ctx.runner.spawned).toHaveLength(4);
    });

    it("never gives up: backs off 1s..60s, then retries every 5 minutes until connected", () => {
      const ctx = setup({});
      ctx.runner.throwOnSpawn = true;
      const errors = vi.fn();
      ctx.service.on("cec_error", errors);
      ctx.service.start();
      expect(errors).toHaveBeenCalledTimes(1);
      let expectedErrors = 1;
      for (const d of [1000, 2000, 4000, 8000, 16000, 32000, 60000]) {
        vi.advanceTimersByTime(d - 1);
        expect(errors).toHaveBeenCalledTimes(expectedErrors);
        vi.advanceTimersByTime(1);
        expect(errors).toHaveBeenCalledTimes(++expectedErrors);
        expect(ctx.service.status).toBe("reconnecting");
      }
      // after the 7 backoff attempts: every 300 s, never "error"
      for (let i = 0; i < 3; i++) {
        vi.advanceTimersByTime(299_999);
        expect(errors).toHaveBeenCalledTimes(expectedErrors);
        vi.advanceTimersByTime(1);
        expect(errors).toHaveBeenCalledTimes(++expectedErrors);
        expect(ctx.service.status).toBe("reconnecting");
      }
      ctx.runner.throwOnSpawn = false;
      vi.advanceTimersByTime(300_000);
      ctx.runner.last.stdout("waiting for input");
      expect(ctx.service.status).toBe("running");

      // the counter was reset: the next failure uses the 1 s backoff again
      ctx.runner.last.exit({ code: 1, signal: null });
      vi.advanceTimersByTime(1000);
      expect(ctx.runner.spawned).toHaveLength(2);
    });

    it("stop() clears the long-term reconnect timer", async () => {
      const ctx = setup({}, { reconnectDelayMs: 10, maxReconnectAttempts: 1 });
      ctx.runner.throwOnSpawn = true;
      ctx.service.start();
      vi.advanceTimersByTime(10); // second attempt fails -> 300 s timer armed
      expect(vi.getTimerCount()).toBe(1);
      await ctx.service.stop();
      expect(vi.getTimerCount()).toBe(0);
      ctx.runner.throwOnSpawn = false;
      vi.advanceTimersByTime(900_000);
      expect(ctx.runner.spawned).toHaveLength(0);
      expect(ctx.service.status).toBe("stopped");
    });

    it("does not reconnect after stop()", async () => {
      const ctx = setup();
      startReady(ctx);
      await ctx.service.stop();
      vi.advanceTimersByTime(120_000);
      expect(ctx.runner.spawned).toHaveLength(1);
    });
  });
});

describe("Cec: holding BACK leaves the app", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  /** A remote that has already shown that it reports releases. */
  function readyWithReleases() {
    const ctx = setup();
    const proc = startReady(ctx);
    proc.stdout("key pressed: up (1)");
    proc.stdout("key released: up (1)");
    ctx.injector.reset();
    return { ...ctx, proc };
  }

  it.each(["AN_RETURN (91)", "exit (d)"])("passes a short press of %s to the app only", (key) => {
    const { proc, injector, actions } = readyWithReleases();
    proc.stdout(`key pressed: ${key}`);
    vi.advanceTimersByTime(BACK_HOLD_MS - 1);
    proc.stdout(`key released: ${key}`);
    vi.advanceTimersByTime(BACK_HOLD_MS);
    expect(injector.virtualKeys).toEqual([VK.VK_ESCAPE]);
    expect(actions).toEqual([]);
  });

  it("brings the launcher forward once after the hold time, ignoring auto-repeats", () => {
    const { proc, injector, actions } = readyWithReleases();
    proc.stdout("key pressed: AN_RETURN (91)");
    vi.advanceTimersByTime(BACK_HOLD_MS / 2);
    proc.stdout("key pressed: AN_RETURN (91)");
    vi.advanceTimersByTime(BACK_HOLD_MS * 2);
    proc.stdout("key pressed: AN_RETURN (91)");
    expect(injector.virtualKeys).toEqual([VK.VK_ESCAPE]);
    expect(actions).toEqual([[ACTION_SWITCH_TO_LAUNCHER, "CEC_USER_CONTROL_AN_RETURN"]]);

    proc.stdout("key released: AN_RETURN (91)");
    proc.stdout("key pressed: AN_RETURN (91)");
    expect(injector.virtualKeys).toEqual([VK.VK_ESCAPE, VK.VK_ESCAPE]);
  });

  it("marks only the held BACK as a wish to leave the app", () => {
    const { proc, service } = readyWithReleases();
    const held: (boolean | undefined)[] = [];
    service.on("action", (_action, _token, flag) => held.push(flag));
    proc.stdout("key pressed: root menu (9)");
    proc.stdout("key pressed: AN_RETURN (91)");
    vi.advanceTimersByTime(BACK_HOLD_MS);
    expect(held).toEqual([undefined, true]);
  });

  it.each(["key auto-released: AN_RETURN (91)", "key released: something new (ff)"])(
    "ends the hold on '%s'",
    (line) => {
      const { proc, actions } = readyWithReleases();
      proc.stdout("key pressed: AN_RETURN (91)");
      proc.stdout(line);
      vi.advanceTimersByTime(BACK_HOLD_MS);
      expect(actions).toEqual([]);
    },
  );

  it("ends the hold when another key is pressed or the service stops", async () => {
    const { proc, service, actions } = readyWithReleases();
    proc.stdout("key pressed: AN_RETURN (91)");
    proc.stdout("key pressed: up (1)");
    vi.advanceTimersByTime(BACK_HOLD_MS);
    proc.stdout("key pressed: AN_RETURN (91)");
    await service.stop();
    vi.advanceTimersByTime(BACK_HOLD_MS);
    expect(actions).toEqual([]);
  });

  it("does not take a press for a hold on a remote that never reports releases", () => {
    const ctx = setup();
    startReady(ctx).stdout("key pressed: AN_RETURN (91)");
    vi.advanceTimersByTime(BACK_HOLD_MS * 2);
    expect(ctx.actions).toEqual([]);
  });
});
