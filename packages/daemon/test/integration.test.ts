import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VK, checkAllowedIps, type SystemState } from "../src/index.js";
import { waitFor } from "./helpers/fakes.js";
import { createHarness, type Harness } from "./helpers/harness.js";

/**
 * Cross-service integration flows. All describe blocks start with "Integration" so they can be selected via
 * `pnpm --filter @qouchpotato/daemon test -- --grep Integration`.
 */

let h: Harness;
afterEach(async () => {
  await h?.dispose();
});

const lastState = (states: SystemState[]): SystemState | undefined => states.at(-1);
const youtubePid = () => h.apps.getPid("youtube");
const windowOf = (pid: number | undefined) => h.windows.findWindowByPid(pid!);

describe("Integration: input → AppManager → StateStore → WebSocket & MQTT", () => {
  beforeEach(async () => {
    h = await createHarness();
  });

  it("LG SIMPLINK red/green/root-menu keys switch apps and every client sees the new state", async () => {
    const mqtt = h.connectMqtt();
    const client = await h.openWs();
    const cec = h.startCec();

    cec.stdout("key pressed: F2 (red) (72)");
    await h.settle();
    expect(h.state.getState().active_app).toBe("youtube");
    const yt = h.appRunner.spawned.at(-1)!;
    expect(yt.command).toBe(h.config.apps.youtube.executable);
    expect(yt.args).toContain("--kiosk");
    expect(h.windows.getForegroundWindow()).toBe(windowOf(yt.proc.pid));

    cec.stdout("key pressed: F3 (green) (73)");
    await h.settle();
    expect(h.state.getState().active_app).toBe("jellyfin");
    expect(h.appRunner.spawned.at(-1)!.args).toEqual(expect.arrayContaining(["--tv", "--fullscreen"]));

    cec.stdout("key pressed: root menu (09)");
    await h.settle();
    expect(h.state.getState().active_app).toBe("launcher");

    await waitFor(() => client.states().length >= 4);
    expect(client.states().map((s) => s.active_app)).toEqual(["launcher", "youtube", "jellyfin", "launcher"]);
    expect(mqtt.published.filter((p) => p.topic === "qouchpotato/app/state").map((p) => p.payload)).toEqual([
      "launcher",
      "youtube",
      "jellyfin",
      "launcher",
    ]);
    expect(JSON.parse(mqtt.last("qouchpotato/media/state")!).source).toBe("Launcher");
    expect(h.errors).toEqual([]);
  });

  it("re-pressing the colour key of the running app re-focuses it instead of spawning a second instance", async () => {
    const cec = h.startCec();
    cec.stdout("key pressed: F2 (red) (72)");
    await h.settle();
    const stolen = h.windows.addWindow({ pid: 4242, title: "Windows Update" });
    h.windows.stealFocus(stolen);

    cec.stdout("key released: F2 (red) (72)");
    cec.stdout("key pressed: F2 (red) (72)");
    await h.settle();
    expect(h.appRunner.spawned.filter((s) => s.command === h.config.apps.youtube.executable)).toHaveLength(1);
    expect(h.windows.getForegroundWindow()).toBe(windowOf(youtubePid()));
  });

  it("CEC navigation keys are injected into the foreground app, not routed as actions", async () => {
    const cec = h.startCec();
    cec.stdout("key pressed: up (1)");
    cec.stdout("key pressed: select (0)");
    cec.stdout("key pressed: AN_RETURN (91)");
    expect(h.injector.virtualKeys).toEqual([VK.VK_UP, VK.VK_RETURN, VK.VK_ESCAPE]);
    expect(h.actions).toEqual([]);
  });

  it("REST /input/key routes colour keys and HOME through the InputRouter to the AppManager", async () => {
    expect((await h.post("/api/v1/input/key", { key: "RED" })).statusCode).toBe(200);
    await h.settle();
    expect(h.state.getState().active_app).toBe("youtube");

    await h.post("/api/v1/input/key", { key: "HOME" });
    await h.settle();
    expect(h.state.getState().active_app).toBe("launcher");

    await h.post("/api/v1/input/key", { key: "DOWN" });
    expect(h.injector.virtualKeys).toEqual([VK.VK_DOWN]);
    expect(h.actions.map((a) => [a.action, a.source])).toEqual([
      ["ACTION_LAUNCH_YOUTUBE", "remote_key"],
      ["ACTION_SWITCH_TO_LAUNCHER", "remote_key"],
    ]);
  });

  it("a Bluetooth remote HOME key is swallowed by the hotkey listener and switches to the launcher", async () => {
    await h.apps.launch("jellyfin");
    const down = h.hotkeys.handleKeyEvent({ vk: VK.VK_BROWSER_HOME, down: true });
    const repeat = h.hotkeys.handleKeyEvent({ vk: VK.VK_BROWSER_HOME, down: true });
    const up = h.hotkeys.handleKeyEvent({ vk: VK.VK_BROWSER_HOME, down: false });
    await h.settle();
    expect([down.intercepted, repeat.intercepted, up.intercepted]).toEqual([true, true, true]);
    expect(h.actions).toEqual([{ action: "ACTION_SWITCH_TO_LAUNCHER", source: "hotkey" }]);
    expect(h.state.getState().active_app).toBe("launcher");
  });

  it("WebSocket LAUNCH_APP and INPUT_TEXT reach the AppManager and the injector", async () => {
    const client = await h.openWs();
    client.send({ type: "LAUNCH_APP", payload: { app: "youtube" } });
    await waitFor(() => lastState(client.states())?.active_app === "youtube");
    client.send({ type: "INPUT_TEXT", payload: { text: "Tatort", submit: true } });
    await waitFor(() => h.injector.calls.length > 0);
    expect(h.injector.calls).toEqual([{ fn: "sendText", text: "Tatort", submit: true }]);
    expect(client.errors()).toEqual([]);
  });

  it("concurrent app switches from different inputs are serialized: one process per app, last one wins", async () => {
    const client = await h.openWs();
    const cec = h.startCec();
    client.send({ type: "LAUNCH_APP", payload: { app: "youtube" } });
    cec.stdout("key pressed: F2 (red) (72)");
    const rest = h.post("/api/v1/apps/launch", { app: "jellyfin" });
    expect((await rest).statusCode).toBe(200);
    await waitFor(() => h.appRunner.spawned.length === 2);
    await h.settle();
    await h.apps.restoreFocus(); // drains the AppManager queue

    const commands = h.appRunner.spawned.map((s) => s.command);
    expect(commands.filter((c) => c === h.config.apps.youtube.executable)).toHaveLength(1);
    expect(commands.filter((c) => c === h.config.apps.jellyfin.executable)).toHaveLength(1);
    expect(h.windows.getForegroundWindow()).toBe(windowOf(h.apps.getPid(h.state.getState().active_app)));
  });

  it("a crash of the active app falls back to the launcher and is broadcast to WebSocket and MQTT", async () => {
    const mqtt = h.connectMqtt();
    const client = await h.openWs();
    await h.apps.launch("youtube");
    const recovered = new Promise((r) => h.apps.once("recovered", r));

    h.appRunner.procOf(youtubePid()).exit({ code: -1073741819, signal: null }); // access violation
    await recovered;

    expect(h.state.getState().active_app).toBe("launcher");
    expect(h.apps.isRunning("youtube")).toBe(false);
    expect(h.windows.getForegroundWindow()).toBe(windowOf(h.apps.getPid("launcher")));
    await waitFor(() => lastState(client.states())?.active_app === "launcher");
    expect(mqtt.last("qouchpotato/app/state")).toBe("launcher");
  });
});

describe("Integration: Hyperion TV-standby sync (CEC ↔ Hyperion ↔ StateStore ↔ clients)", () => {
  beforeEach(async () => {
    h = await createHarness();
    await h.ambilight.refreshStatus();
  });

  it("TV standby turns the LEDs off and TV wake restores the previous bias light colour", async () => {
    const mqtt = h.connectMqtt();
    const client = await h.openWs();
    const cec = h.startCec();
    cec.stdout("power status: on"); // initial `pow 0` answer: syncs tv_cec_connected but is not a wake-up
    await waitFor(() => h.state.getState().tv_cec_connected);
    expect(h.hyperion.commands()).toEqual([]);

    const res = await h.post("/api/v1/ambilight/state", {
      mode: "bias_light",
      color_rgb: [10, 20, 30],
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().ambilight).toMatchObject({
      enabled: true,
      mode: "bias_light",
      color_rgb: [10, 20, 30],
    });

    cec.stdout("TV (0): power status changed from 'on' to 'standby'");
    await waitFor(() => h.state.getState().ambilight.enabled === false);
    expect(h.state.getState().tv_cec_connected).toBe(false);
    expect(JSON.parse(mqtt.last("qouchpotato/ambilight/state")!)).toMatchObject({ state: "OFF" });
    await waitFor(() => lastState(client.states())?.ambilight.enabled === false);

    cec.stdout("TV (0): power status changed from 'standby' to 'on'");
    await waitFor(() => h.state.getState().ambilight.enabled === true);
    expect(h.state.getState()).toMatchObject({
      tv_cec_connected: true,
      ambilight: { mode: "bias_light", color_rgb: [10, 20, 30] },
    });
    expect(JSON.parse(mqtt.last("qouchpotato/ambilight/state")!)).toMatchObject({
      state: "ON",
      effect: "Cinema Bias Light",
      color: { r: 10, g: 20, b: 30 },
    });
    expect(h.errors).toEqual([]);
  });

  it("raw CEC <Standby> broadcast from the TV is enough to switch the LEDs off", async () => {
    const cec = h.startCec();
    cec.stdout("TRAFFIC: [ 1234]\t>> 0f:36");
    await waitFor(() => h.state.getState().ambilight.enabled === false);
    expect(h.hyperion.commands().at(-1)).toMatchObject({
      command: "componentstate",
      componentstate: { component: "LEDDEVICE", state: false },
    });
  });

  it("POST /system/power tv_standby commands the TV via cec-client and syncs Hyperion in one request", async () => {
    const cec = h.startCec();
    const res = await h.post("/api/v1/system/power", { action: "tv_standby" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, action: "tv_standby", ambilight_synced: true });
    expect(cec.stdin).toContain("standby 0");
    expect(h.state.getState().ambilight.enabled).toBe(false);

    const on = await h.post("/api/v1/system/power", { action: "tv_on" });
    expect(on.json()).toEqual({ ok: true, action: "tv_on", ambilight_synced: true });
    expect(cec.stdin).toContain("on 0");
    expect(h.state.getState().ambilight.enabled).toBe(true);
  });

  it("TV power commands fail with 503 before cec-client is ready, without touching Hyperion", async () => {
    h.cec.start(); // spawned but no "waiting for input" yet
    const before = h.hyperion.commands().length;
    const res = await h.post("/api/v1/system/power", { action: "tv_on" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ ok: false, error: "cec_unavailable" });
    expect(h.hyperion.commands()).toHaveLength(before);
  });

  it("an unreachable Hyperion does not break TV standby (ambilight_synced=false, state marked unreachable)", async () => {
    h.startCec();
    h.hyperion.down = true;
    const res = await h.post("/api/v1/system/power", { action: "tv_standby" });
    expect(res.statusCode).toBe(200);
    expect(res.json().ambilight_synced).toBe(false);
    await h.ambilight.refreshStatus();
    expect(h.state.getState().ambilight.reachable).toBe(false);
  });

  it("playback start (media.state → playing) switches the LEDs back on", async () => {
    await h.ambilight.setEnabled(false);
    h.state.updateMedia({ state: "playing", title: "Dune" });
    await waitFor(() => h.state.getState().ambilight.enabled === true);
    h.state.updateMedia({ state: "paused" });
    h.state.updateMedia({ state: "playing" }); // LEDs already on → no extra commands
    const count = h.hyperion.commands().length;
    await new Promise((r) => setTimeout(r, 20));
    expect(h.hyperion.commands()).toHaveLength(count);
  });

  it("the YELLOW key toggles Ambilight through InputRouter → Hyperion", async () => {
    await h.post("/api/v1/input/key", { key: "YELLOW" });
    await h.settle();
    expect(h.state.getState().ambilight.enabled).toBe(false);
    await h.post("/api/v1/input/key", { key: "YELLOW" });
    await h.settle();
    expect(h.state.getState().ambilight.enabled).toBe(true);
  });
});

describe("Integration: NordVPN (LAN bypass, CLI fallback & focus restore)", () => {
  it("CLI fallback: NordVPN.exe steals focus, the AppManager pulls the active app back to the front", async () => {
    h = await createHarness({ vpnMode: "nordvpn_cli" });
    const mqtt = h.connectMqtt();
    await h.apps.launch("youtube");
    h.vpnRunner.onRun = ((orig) => (command: string, args: readonly string[]) => {
      orig?.(command, args);
      h.windows.stealFocus(h.windows.addWindow({ pid: 7777, title: "NordVPN" }));
    })(h.vpnRunner.onRun);

    const res = await h.post("/api/v1/vpn/connect", { country: "  switzerland " });
    expect(res.statusCode).toBe(200);
    expect(res.json().vpn).toMatchObject({
      connected: true,
      country: "Switzerland",
      mode: "nordvpn_cli",
    });
    expect(h.vpnRunner.lines).toEqual([`${h.config.vpn.cli.executable} -c -g Switzerland`]);
    expect(h.windows.getForegroundWindow()).toBe(windowOf(youtubePid()));
    expect(mqtt.last("qouchpotato/vpn/connected")).toBe("ON");
    expect(mqtt.last("qouchpotato/vpn/country")).toBe("Switzerland");
    expect(mqtt.last("qouchpotato/vpn/ip")).toBe("185.1.2.3");

    const off = await h.post("/api/v1/vpn/disconnect");
    expect(off.json().vpn).toMatchObject({ connected: false, country: null });
    expect(h.windows.getForegroundWindow()).toBe(windowOf(youtubePid()));
    expect(mqtt.last("qouchpotato/vpn/connected")).toBe("OFF");
  });

  it("WireGuard: the profile's AllowedIPs are rewritten to bypass the LAN before the tunnel service is installed", async () => {
    h = await createHarness({ ensureLanBypass: true });
    const path = h.vpn.wireguardConfigPath("Germany");
    h.vpnFs.files.set(
      path,
      "[Interface]\r\nPrivateKey = x\r\nAddress = 10.5.0.2/32\r\n\r\n[Peer]\r\nPublicKey = y\r\nAllowedIPs = 0.0.0.0/0, ::/0\r\nEndpoint = de1.nordvpn.com:51820\r\n",
    );
    const client = await h.openWs();
    client.send({ type: "VPN_ACTION", payload: { action: "connect", country: "Germany" } });
    await waitFor(() => lastState(client.states())?.vpn.connected === true);

    expect(h.vpnFs.writes).toEqual([path]);
    const conf = h.vpnFs.files.get(path)!;
    expect(checkAllowedIps(conf, h.config.vpn.lan_bypass_subnets)).toMatchObject({
      ok: true,
      overlapping: [],
    });
    expect(conf).toMatch(/AllowedIPs = .*::\/0/);
    expect(conf).toContain("Endpoint = de1.nordvpn.com:51820\r\n");
    expect(h.vpnRunner.lines).toEqual([`${h.config.vpn.wireguard.executable} /installtunnelservice ${path}`]);
    expect(client.errors()).toEqual([]);
  });

  it("Home Assistant country select switches the running tunnel (uninstall old → install new)", async () => {
    h = await createHarness();
    const mqtt = h.connectMqtt();
    await h.vpn.connect("Germany");
    mqtt.emit("message", "qouchpotato/vpn/country/set", Buffer.from("United States"));
    await waitFor(() => h.state.getState().vpn.country === "United States");

    expect(h.vpnRunner.lines.slice(1)).toEqual([
      `${h.config.vpn.wireguard.executable} /uninstalltunnelservice nordlynx-germany`,
      `${h.config.vpn.wireguard.executable} /installtunnelservice ${h.vpn.wireguardConfigPath("United States")}`,
    ]);
    expect(h.vpn.activeTunnelName).toBe("nordlynx-united-states");
    expect(mqtt.last("qouchpotato/vpn/country")).toBe("United States");
  });

  it("Home Assistant VPN switch ON uses the remembered country, OFF tears the tunnel down", async () => {
    h = await createHarness();
    const mqtt = h.connectMqtt();
    mqtt.emit("message", "qouchpotato/vpn/country/set", "Austria"); // disconnected → only remembered
    expect(h.vpnRunner.calls).toEqual([]);
    expect(mqtt.last("qouchpotato/vpn/country")).toBe("Austria");

    mqtt.emit("message", "qouchpotato/vpn/set", "ON");
    await waitFor(() => h.state.getState().vpn.connected);
    expect(h.state.getState().vpn.country).toBe("Austria");

    mqtt.emit("message", "qouchpotato/vpn/set", "OFF");
    await waitFor(() => !h.state.getState().vpn.connected);
    expect(h.vpnRunner.lines.at(-1)).toBe(
      `${h.config.vpn.wireguard.executable} /uninstalltunnelservice nordlynx-austria`,
    );
    expect(mqtt.last("qouchpotato/vpn/connected")).toBe("OFF");
  });

  it("without IP insights the state follows the executed command (ip unknown on MQTT)", async () => {
    h = await createHarness();
    const mqtt = h.connectMqtt();
    h.insights.down = true;
    const res = await h.post("/api/v1/vpn/connect", { country: "Netherlands" });
    expect(res.json().vpn).toMatchObject({ connected: true, country: "Netherlands", ip: null });
    expect(mqtt.last("qouchpotato/vpn/ip")).toBe("unknown");
    expect(mqtt.last("qouchpotato/vpn/connected")).toBe("ON");
  });

  it("a failing wireguard.exe is reported as 502 (REST) / ERROR (WS) and the state stays disconnected", async () => {
    h = await createHarness();
    const client = await h.openWs();
    h.vpnRunner.results.push({ exitCode: 1, stdout: "", stderr: "Access denied" });
    const res = await h.post("/api/v1/vpn/connect", { country: "Germany" });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ ok: false, error: "command_failed" });
    expect(res.json().message).toContain("Access denied");

    h.vpnRunner.results.push({ exitCode: 1, stdout: "", stderr: "Access denied" });
    client.send({ type: "VPN_ACTION", payload: { action: "connect", country: "Germany" } });
    await waitFor(() => client.errors().length === 1);
    expect(client.errors()[0]).toContain("Access denied");
    expect(h.state.getState().vpn.connected).toBe(false);
  });

  it("unknown countries are rejected (400) before any command runs", async () => {
    h = await createHarness();
    const res = await h.post("/api/v1/vpn/connect", { country: "Atlantis" });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("unknown_country");
    expect(h.vpnRunner.calls).toEqual([]);
  });
});

describe("Integration: Home Assistant MQTT commands drive the real services", () => {
  beforeEach(async () => {
    h = await createHarness();
    await h.ambilight.refreshStatus();
  });

  it("app select, source select and the HOME button switch apps", async () => {
    const mqtt = h.connectMqtt();
    mqtt.emit("message", "qouchpotato/app/set", "jellyfin");
    await waitFor(() => h.state.getState().active_app === "jellyfin");
    mqtt.emit("message", "qouchpotato/media/source/set", "YouTube");
    await waitFor(() => h.state.getState().active_app === "youtube");
    mqtt.emit("message", "qouchpotato/input/key", "HOME");
    await h.settle();
    await waitFor(() => h.state.getState().active_app === "launcher");
    expect(mqtt.published.filter((p) => p.topic === "qouchpotato/app/state").map((p) => p.payload)).toEqual([
      "launcher",
      "jellyfin",
      "youtube",
      "launcher",
    ]);
  });

  it("the JSON light command sets effect + brightness on Hyperion and echoes the new light state", async () => {
    const mqtt = h.connectMqtt();
    mqtt.emit(
      "message",
      "qouchpotato/ambilight/set",
      JSON.stringify({ state: "ON", effect: "Rainbow Swirl", brightness: 40 }),
    );
    await waitFor(() => h.state.getState().ambilight.brightness === 40);
    expect(h.hyperion.commands().map((c) => c.command)).toEqual(expect.arrayContaining(["effect", "adjustment"]));
    expect(JSON.parse(mqtt.last("qouchpotato/ambilight/state")!)).toEqual({
      state: "ON",
      brightness: 40,
      color_mode: "rgb",
      effect: "Rainbow Swirl",
    });
  });

  it("media player transport commands become injected media keys; turn_off puts the TV in standby", async () => {
    const mqtt = h.connectMqtt();
    const cec = h.startCec();
    mqtt.emit("message", "qouchpotato/media/set", "PLAY");
    mqtt.emit("message", "qouchpotato/media/set", "next_track");
    mqtt.emit("message", "qouchpotato/media/volume/set", "0.9"); // HA volume_set (lower than last) → VOL_DOWN
    mqtt.emit("message", "qouchpotato/media/set", "TURN_OFF");
    expect(h.injector.virtualKeys).toEqual([VK.VK_MEDIA_PLAY_PAUSE, VK.VK_MEDIA_NEXT_TRACK, VK.VK_VOLUME_DOWN]);
    expect(cec.stdin).toContain("standby 0");

    // Like REST `tv_standby`, the MQTT path syncs Hyperion right away (best effort) …
    await waitFor(() => h.state.getState().ambilight.enabled === false);
    // … and the CEC <Standby> echo that follows keeps the lighting saved for the next wake-up.
    cec.stdout("TRAFFIC: [ 99]\t>> 0f:36");
    await new Promise((r) => setTimeout(r, 10));
    expect(h.state.getState().ambilight.enabled).toBe(false);
    expect(h.errors).toEqual([]);
  });

  it("invalid commands are reported via mqtt_error and never reach the services", async () => {
    const mqtt = h.connectMqtt();
    mqtt.emit("message", "qouchpotato/app/set", "netflix");
    mqtt.emit("message", "qouchpotato/ambilight/set", "{not json");
    mqtt.emit("message", "qouchpotato/vpn/country/set", "Atlantis");
    expect(h.errors.map((e) => e.message)).toEqual([
      'Unknown app "netflix"',
      "Invalid ambilight command JSON",
      'Unknown VPN country "Atlantis"',
    ]);
    expect(h.appRunner.spawned).toEqual([]);
    expect(h.vpnRunner.calls).toEqual([]);
  });
});
