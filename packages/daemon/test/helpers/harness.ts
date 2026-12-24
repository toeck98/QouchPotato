/**
 * Wires the *real* daemon services together the way a daemon bootstrap would:
 *
 *   CEC / Bluetooth hotkeys / REST / WS / MQTT
 *        → InputRouter / CecSimplinkService (actions)
 *        → AppManager / NordVpnService / HyperionAmbilightService
 *        → StateStore
 *        → DaemonApiServer (WebSocket broadcast) + HomeAssistantMqttService (state topics)
 *
 * Only the outermost side effects are faked (processes, windows, HTTP, files, MQTT broker).
 * Note: `src/index.ts` currently only re-exports modules – there is no production bootstrap yet. This
 * harness documents the intended wiring and is the reference for such an entrypoint.
 */
import type { LightMyRequestResponse } from "fastify";
import { WebSocket } from "ws";
import {
  ACTION_LAUNCH_JELLYFIN,
  ACTION_LAUNCH_TWITCH,
  ACTION_LAUNCH_YOUTUBE,
  ACTION_SWITCH_TO_LAUNCHER,
  ACTION_TOGGLE_AMBILIGHT,
  ACTION_TOGGLE_VPN_OVERLAY,
  AppManager,
  CecSimplinkService,
  DaemonApiServer,
  GlobalHotkeyListener,
  HomeAssistantMqttService,
  HyperionAmbilightService,
  InputRouter,
  NordVpnService,
  SimulatedInputInjector,
  SimulatedWindowController,
  StateStore,
  countrySlug,
  type AppManagerOptions,
  type GlobalAction,
  type QouchPotatoConfig,
} from "../../src/index.js";
import {
  FakeAppRunner,
  FakeCecRunner,
  FakeCommandRunner,
  FakeHyperion,
  FakeIpInsights,
  FakeMqttClient,
  MemoryFs,
  defaultConfig,
  fakeMqttFactory,
} from "./fakes.js";

export interface HarnessOptions {
  vpnMode?: QouchPotatoConfig["vpn"]["mode"];
  ensureLanBypass?: boolean;
  appOptions?: AppManagerOptions;
  configure?: (config: QouchPotatoConfig) => void;
}

export type Harness = Awaited<ReturnType<typeof createHarness>>;

export async function createHarness(opts: HarnessOptions = {}) {
  const config = defaultConfig();
  config.mqtt.enabled = true;
  config.vpn.mode = opts.vpnMode ?? "wireguard_service";
  opts.configure?.(config);

  const state = new StateStore();
  const windows = new SimulatedWindowController();
  const appRunner = new FakeAppRunner(windows);
  const apps = new AppManager({
    config,
    state,
    windows,
    runner: appRunner,
    options: {
      windowTimeoutMs: 50,
      windowPollMs: 5,
      autoStartFocusGuard: false,
      ...opts.appOptions,
    },
  });

  const injector = new SimulatedInputInjector();
  const hotkeys = new GlobalHotkeyListener(config.keymaps.global_intercept_keys);
  const router = new InputRouter({ injector, hotkeys });

  const cecRunner = new FakeCecRunner();
  const cec = new CecSimplinkService(config, {
    state,
    injector,
    runner: cecRunner,
    reconnectDelayMs: 5,
    stopTimeoutMs: 50,
  });

  const hyperion = new FakeHyperion();
  const ambilight = new HyperionAmbilightService(config, {
    state,
    fetch: hyperion.fetch as unknown as typeof fetch,
  });

  // wireguard.exe / NordVPN.exe flip the (fake) public IP insights like the real tunnel would.
  const vpnRunner = new FakeCommandRunner();
  const insights = new FakeIpInsights();
  const vpnFs = new MemoryFs();
  vpnRunner.onRun = (_command, args) => {
    if (args[0] === "/installtunnelservice") {
      insights.protected_ = true;
      const slug = String(args[1]).match(/nordlynx-(.+)\.conf$/)?.[1];
      insights.country = config.vpn.countries.find((c) => countrySlug(c) === slug) ?? "?";
    } else if (args[0] === "/uninstalltunnelservice" || args[0] === "-d") {
      insights.protected_ = false;
    } else if (args[0] === "-c") {
      insights.protected_ = true;
      insights.country = String(args[2]);
    }
  };
  const vpn = new NordVpnService(config, {
    state,
    runner: vpnRunner,
    fetch: insights.fetch as unknown as typeof fetch,
    fs: vpnFs,
    onRestoreFocus: () => apps.restoreFocus(),
    ensureLanBypass: opts.ensureLanBypass ?? false,
    settleDelayMs: 0,
    statusRetryDelayMs: 0,
    sleep: async () => {},
  });

  // ---- global actions (colour keys, HOME, Bluetooth hotkeys) -------------------------------------
  const actions: { action: GlobalAction; source: string }[] = [];
  const pending: Promise<unknown>[] = [];
  const errors: Error[] = [];
  const dispatch = (action: GlobalAction, source: string): void => {
    actions.push({ action, source });
    const run = (): Promise<unknown> => {
      switch (action) {
        case ACTION_LAUNCH_YOUTUBE:
          return apps.launch("youtube");
        case ACTION_LAUNCH_JELLYFIN:
          return apps.launch("jellyfin");
        case ACTION_LAUNCH_TWITCH:
          return apps.launch("twitch");
        case ACTION_SWITCH_TO_LAUNCHER:
          return apps.launch("launcher");
        case ACTION_TOGGLE_AMBILIGHT:
          return ambilight.toggle();
        case ACTION_TOGGLE_VPN_OVERLAY:
          // The overlay lives in the launcher UI: bring the launcher to the front.
          return apps.launch("launcher");
      }
    };
    pending.push(run().catch((e: unknown) => errors.push(e instanceof Error ? e : new Error(String(e)))));
  };
  router.on("action", (a, source) => dispatch(a, source));
  cec.on("action", (a) => dispatch(a, "cec"));

  // ---- Hyperion auto-sync ------------------------------------------------------------------------
  ambilight.attachCec(cec);
  ambilight.attachStateStore();
  ambilight.on("hyperion_error", (e) => errors.push(e));

  // ---- Home Assistant -----------------------------------------------------------------------------
  const mqttClient = new FakeMqttClient();
  const mqttFactory = fakeMqttFactory(mqttClient);
  const mqtt = new HomeAssistantMqttService(config, {
    state,
    clientFactory: mqttFactory.factory,
    handlers: {
      launchApp: (app) => apps.launch(app),
      connectVpn: (country) => vpn.connect(country),
      disconnectVpn: () => vpn.disconnect(),
      applyAmbilight: (patch) => ambilight.applyState(patch),
      sendKey: (key) => router.routeKey(key),
      // Mirrors bootstrap.ts: same behaviour as REST `tv_standby` (TV off + eager, best-effort Hyperion sync).
      tvStandby: async () => {
        const ok = cec.standbyTv();
        if (ok) await ambilight.handleTvStandby().catch(() => false);
        return ok;
      },
    },
  });
  mqtt.on("mqtt_error", (e) => errors.push(e));

  // ---- REST / WebSocket ---------------------------------------------------------------------------
  const power = { suspend: async () => {}, reboot: async () => {}, poweroff: async () => {} };
  // Integration flows exercise the wiring, not auth/rate limiting (covered in api-security.test.ts): the
  // insecure mode is opted into explicitly and the route budgets are generous so no flow trips a 429.
  const api = new DaemonApiServer(
    { server: { host: "127.0.0.1", port: 0, allow_insecure_no_auth: true } },
    {
      state,
      apps,
      input: router,
      vpn,
      ambilight,
      cec,
      power,
      rateLimit: { power: 10_000, input: 10_000, bluetooth: 10_000 },
    },
  );

  const sockets: WebSocket[] = [];

  return {
    config,
    state,
    windows,
    appRunner,
    apps,
    injector,
    hotkeys,
    router,
    cecRunner,
    cec,
    hyperion,
    ambilight,
    vpnRunner,
    insights,
    vpnFs,
    vpn,
    mqttClient,
    mqttFactory,
    mqtt,
    api,
    actions,
    errors,

    /** Awaits all actions dispatched so far (they run asynchronously like in the daemon). */
    async settle(): Promise<void> {
      for (let i = 0; i < pending.length; i++) await pending[i];
    },

    /** Starts cec-client and reports readiness. */
    startCec() {
      cec.start();
      const proc = cecRunner.last;
      proc.stdout("waiting for input");
      return proc;
    },

    /** Starts MQTT and lets the fake broker accept the connection. */
    connectMqtt(): FakeMqttClient {
      mqtt.start();
      mqttClient.emit("connect");
      return mqttClient;
    },

    post(url: string, payload?: unknown): Promise<LightMyRequestResponse> {
      return api.app.inject({ method: "POST", url, payload: payload as object });
    },

    /** Opens a real WebSocket against a listening server and collects all messages. */
    async openWs() {
      const info = api.address ?? (await api.start({ host: "127.0.0.1", port: 0 }));
      const ws = new WebSocket(`ws://127.0.0.1:${info.port}/ws`);
      sockets.push(ws);
      const messages: any[] = [];
      ws.on("message", (d) => messages.push(JSON.parse(d.toString())));
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });
      return {
        ws,
        messages,
        send: (msg: unknown) => ws.send(JSON.stringify(msg)),
        states: () => messages.filter((m) => m.type === "STATE_UPDATED").map((m) => m.payload),
        errors: () => messages.filter((m) => m.type === "ERROR").map((m) => m.payload.message as string),
      };
    },

    async dispose(): Promise<void> {
      for (const s of sockets) s.terminate();
      await api.close();
      await mqtt.dispose();
      ambilight.dispose();
      await cec.dispose();
      await vpn.dispose();
      router.dispose();
      await apps.dispose();
    },
  };
}
