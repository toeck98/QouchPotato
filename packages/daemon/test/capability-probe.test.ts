/**
 * PR 12: CapabilityProbe – capability matrix (install mode × broker × native helper × platform), probing with
 * caching / timeouts, and the wiring into GET /api/v1/capabilities, GET /api/v1/diagnostics and WS v2 HELLO_ACK.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  CAPABILITY_KEYS,
  capabilitiesResponseSchema,
  diagnosticsResponseSchema,
  serverMessageSchema,
} from "@qouchpotato/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  BROKER_COMMANDS,
  BrokerError,
  type BrokerProbe,
  CAPABILITY_REASONS,
  CapabilityProbe,
  createDaemon,
  DaemonApiServer,
  type DaemonApiDeps,
  evaluateCapabilities,
  type HelperProbe,
  type InstallMode,
  loadConfig,
  type QouchPotatoDaemon,
  SimulatedBrokerClient,
  SimulatedWinHelper,
  StateStore,
  type WinHelperCapabilities,
} from "../src/index.js";

// Low-entropy, runtime-built test credential.
const TOKEN = ["caps", "probe", "test"].join("-");
const AUTH = { authorization: `Bearer ${TOKEN}` };
const INSTANCE = "22222222-2222-4222-8222-222222222222";

const HELPER_KEYS = [
  "idle_detection",
  "execution_state",
  "audio_endpoints",
  "smtc",
  "steam",
  "display_topology",
  "job_objects",
] as const;
const BROKER_KEYS = ["vpn_elevated", "firewall_status"] as const;

/** PR 15: system installs update through the broker, user installs through the helper, dev never. */
function expectedSelfUpdate(mode: InstallMode, broker: BrokerProbe, helper: HelperProbe) {
  if (mode === "dev") {
    return { available: false, reason: CAPABILITY_REASONS.updatesDevMode, source: "install_mode" };
  }
  if (mode === "user") {
    return helper.state === "ok"
      ? { available: true, source: "win_helper" }
      : { available: false, reason: CAPABILITY_REASONS.helperUnreachable, source: "win_helper" };
  }
  if (broker.state === "ok") return { available: true, source: "broker" };
  return {
    available: false,
    reason: broker.state === "none" ? CAPABILITY_REASONS.brokerNotConfigured : CAPABILITY_REASONS.brokerUnreachable,
    source: "broker",
  };
}

const helperCaps = (overrides: Partial<WinHelperCapabilities> = {}): WinHelperCapabilities => ({
  platform: "win32",
  version: "0.3.0",
  idle: true,
  executionState: true,
  audioEndpoints: true,
  audioVolume: true,
  smtc: true,
  steam: true,
  displayTopology: true,
  jobObjects: true,
  shutdownEvent: true,
  methods: [],
  ...overrides,
});

const brokerOk: BrokerProbe = {
  state: "ok",
  status: {
    service: "QouchPotatoBroker",
    version: "0.3.0",
    mode: "service",
    uptimeSeconds: 1,
    commands: [...BROKER_COMMANDS],
  },
};
const brokerDown: BrokerProbe = { state: "unreachable", error: "pipe not found", code: "unavailable" };
const helperOk: HelperProbe = { state: "ok", capabilities: helperCaps() };
const helperDown: HelperProbe = { state: "unreachable", error: "spawn failed" };

// ---------------------------------------------------------------------------
// Matrix
// ---------------------------------------------------------------------------

describe("evaluateCapabilities: matrix", () => {
  const modes: InstallMode[] = ["system", "user", "dev"];
  const brokers: [string, BrokerProbe][] = [
    ["reachable", brokerOk],
    ["unreachable", brokerDown],
    ["not configured", { state: "none" }],
  ];
  const helpers: [string, HelperProbe][] = [
    ["reachable", helperOk],
    ["unreachable", helperDown],
  ];

  for (const mode of modes) {
    for (const [brokerLabel, broker] of brokers) {
      for (const [helperLabel, helper] of helpers) {
        it(`${mode} · broker ${brokerLabel} · helper ${helperLabel}`, () => {
          const { capabilities: caps, features } = evaluateCapabilities({
            installMode: mode,
            platform: "win32",
            helper,
            broker,
          });
          expect(caps["pairing"]).toEqual({ available: true, source: "daemon" });

          for (const key of BROKER_KEYS) {
            if (mode !== "system") {
              expect(caps[key]).toEqual({
                available: false,
                reason: CAPABILITY_REASONS.systemModeOnly,
                source: "install_mode",
              });
            } else if (broker.state === "ok") {
              expect(caps[key]).toEqual({ available: true, source: "broker" });
            } else {
              expect(caps[key]).toEqual({
                available: false,
                reason:
                  broker.state === "none"
                    ? CAPABILITY_REASONS.brokerNotConfigured
                    : CAPABILITY_REASONS.brokerUnreachable,
                source: "broker",
              });
            }
          }
          for (const key of HELPER_KEYS) {
            expect(caps[key]).toEqual(
              helper.state === "ok"
                ? { available: true, source: "win_helper" }
                : { available: false, reason: CAPABILITY_REASONS.helperUnreachable, source: "win_helper" },
            );
          }
          const selfUpdate = expectedSelfUpdate(mode, broker, helper);
          expect(caps["self_update"]).toEqual(selfUpdate);
          expect(features).toEqual({
            pairing: true,
            broker: broker.state === "ok",
            self_update: selfUpdate.available,
          });
        });
      }
    }
  }

  it("uses the wording the UIs show for system-only functions", () => {
    expect(CAPABILITY_REASONS.systemModeOnly).toBe("Nur im System-Modus mit QouchPotatoBroker verfügbar");
  });

  it("non-Windows hosts: everything native is 'Nur unter Windows verfügbar' (unless simulated)", () => {
    const linux = evaluateCapabilities({
      installMode: "system",
      platform: "linux",
      helper: helperOk,
      broker: brokerOk,
    });
    for (const key of [...BROKER_KEYS, ...HELPER_KEYS, "self_update"]) {
      expect(linux.capabilities[key]).toEqual({
        available: false,
        reason: CAPABILITY_REASONS.windowsOnly,
        source: "platform",
      });
    }
    const simulated = evaluateCapabilities({
      installMode: "system",
      platform: "linux",
      simulate: true,
      helper: helperOk,
      broker: brokerOk,
    });
    expect(simulated.capabilities["vpn_elevated"]?.available).toBe(true);
    expect(simulated.capabilities["smtc"]?.available).toBe(true);
    // Simulated runs never install updates.
    expect(simulated.capabilities["self_update"]).toEqual({
      available: false,
      reason: CAPABILITY_REASONS.updatesSimulated,
      source: "platform",
    });
    expect(simulated.features.self_update).toBe(false);
  });

  it("self_update follows updates.policy (check_only / disabled switch installing off)", () => {
    const base = { installMode: "system" as const, platform: "win32", helper: helperOk, broker: brokerOk };
    expect(evaluateCapabilities({ ...base, updatesPolicy: "enabled" }).features.self_update).toBe(true);
    const checkOnly = evaluateCapabilities({ ...base, updatesPolicy: "check_only" });
    expect(checkOnly.capabilities["self_update"]).toEqual({
      available: false,
      reason: CAPABILITY_REASONS.updatesCheckOnly,
      source: "policy",
    });
    expect(checkOnly.features.self_update).toBe(false);
    const disabled = evaluateCapabilities({ ...base, installMode: "user", updatesPolicy: "disabled" });
    expect(disabled.capabilities["self_update"]).toEqual({
      available: false,
      reason: CAPABILITY_REASONS.updatesDisabled,
      source: "policy",
    });
    // Other broker capabilities are unaffected by the update policy.
    expect(checkOnly.capabilities["vpn_elevated"]?.available).toBe(true);
  });

  it("CapabilityProbe re-reads a dynamic updates policy on every probe", async () => {
    let policy: "enabled" | "check_only" | "disabled" = "enabled";
    const probe = new CapabilityProbe({
      installMode: "system",
      platform: "win32",
      broker: new SimulatedBrokerClient(),
      updatesPolicy: () => policy,
      cacheTtlMs: 0,
    });
    expect((await probe.probe()).features.self_update).toBe(true);
    policy = "disabled";
    expect((await probe.probe({ force: true })).features.self_update).toBe(false);
  });

  it("distinguishes denied broker access, unsupported broker commands and unsupported helper features", () => {
    const r = evaluateCapabilities({
      installMode: "system",
      platform: "win32",
      helper: { state: "ok", capabilities: helperCaps({ smtc: false, jobObjects: false }) },
      broker: { state: "unreachable", error: "EACCES", code: "permission_denied" },
    });
    expect(r.capabilities["self_update"]?.reason).toBe(CAPABILITY_REASONS.brokerAccessDenied);
    expect(r.capabilities["smtc"]).toEqual({
      available: false,
      reason: CAPABILITY_REASONS.helperUnsupported,
      source: "win_helper",
    });
    expect(r.capabilities["idle_detection"]?.available).toBe(true);

    const old = evaluateCapabilities({
      installMode: "system",
      platform: "win32",
      helper: { state: "none" },
      broker: { state: "ok", status: { ...brokerOk.status, commands: ["service_status", "vpn_connect"] } },
    });
    expect(old.capabilities["vpn_elevated"]?.available).toBe(true);
    expect(old.capabilities["self_update"]?.reason).toBe(CAPABILITY_REASONS.brokerUnsupported);
    expect(old.capabilities["smtc"]?.reason).toBe(CAPABILITY_REASONS.helperNotConfigured);
  });

  it("adds the VPN backend (degraded CLI fallback) and extra entries", () => {
    const r = evaluateCapabilities({
      installMode: "user",
      platform: "win32",
      helper: { state: "none" },
      broker: { state: "none" },
      vpn: { backend: "nordvpn_cli", available: true, degraded: true, reason: "CLI" },
      extra: { trailers: { available: false, reason: "Modul nicht installiert" } },
    });
    expect(r.capabilities["vpn"]).toEqual({ available: true, degraded: true, reason: "CLI", source: "nordvpn_cli" });
    expect(r.capabilities["trailers"]).toEqual({ available: false, reason: "Modul nicht installiert" });
  });

  it("covers every well-known capability key", () => {
    const r = evaluateCapabilities({
      installMode: "system",
      platform: "win32",
      helper: helperOk,
      broker: brokerOk,
      vpn: { backend: "broker", available: true, degraded: false },
    });
    expect(Object.keys(r.capabilities).sort()).toEqual([...CAPABILITY_KEYS].sort());
  });
});

// ---------------------------------------------------------------------------
// CapabilityProbe (I/O)
// ---------------------------------------------------------------------------

describe("CapabilityProbe", () => {
  it("probes the simulated broker / helper / VPN and reports versions", async () => {
    const probe = new CapabilityProbe({
      installMode: "system",
      platform: "win32",
      helper: new SimulatedWinHelper(),
      broker: new SimulatedBrokerClient(),
      vpn: { describeBackend: async () => ({ backend: "broker", available: true, degraded: false }) },
    });
    expect(probe.last).toBeNull();
    const r = await probe.probe();
    expect(probe.last).toBe(r);
    expect(r.broker).toEqual({ reachable: true, version: "0.0.0-simulated" });
    expect(r.helper).toEqual({ reachable: true, version: "0.0.0-simulated" });
    expect(r.install_mode).toBe("system");
    expect(r.capabilities["vpn"]).toEqual({ available: true, source: "broker" });
    expect(r.features).toEqual({ pairing: true, broker: true, self_update: true });
  });

  it("an unreachable broker / failing helper only switch their capabilities off", async () => {
    const helper = { getCapabilities: vi.fn(async () => Promise.reject(new Error("helper exited"))) };
    const probe = new CapabilityProbe({
      installMode: "system",
      platform: "win32",
      helper,
      broker: new SimulatedBrokerClient({ available: false }),
    });
    const r = await probe.probe();
    expect(r.broker).toEqual({ reachable: false, error: "Simulated broker is not available." });
    expect(r.helper).toEqual({ reachable: false, error: "helper exited" });
    expect(r.capabilities["vpn_elevated"]?.reason).toBe(CAPABILITY_REASONS.brokerUnreachable);
    expect(r.capabilities["smtc"]?.reason).toBe(CAPABILITY_REASONS.helperUnreachable);
  });

  it("bounds slow sources with the probe timeout", async () => {
    const probe = new CapabilityProbe({
      installMode: "system",
      platform: "win32",
      timeoutMs: 40,
      helper: { getCapabilities: () => new Promise(() => {}) },
      broker: { ping: () => new Promise(() => {}) },
      vpn: { describeBackend: () => new Promise(() => {}) },
    });
    const t0 = Date.now();
    const r = await probe.probe();
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(r.helper.reachable).toBe(false);
    expect(r.broker.reachable).toBe(false);
    expect(r.capabilities["vpn"]).toEqual({
      available: false,
      reason: CAPABILITY_REASONS.vpnUnknown,
      source: "none",
    });
  });

  it("caches results for cacheTtlMs, coalesces concurrent probes and re-probes when forced / expired", async () => {
    let now = 1_000_000;
    const broker = new SimulatedBrokerClient();
    const ping = vi.spyOn(broker, "ping");
    const probe = new CapabilityProbe({
      installMode: "system",
      platform: "win32",
      broker,
      cacheTtlMs: 1000,
      now: () => now,
    });
    const [a, b] = await Promise.all([probe.probe(), probe.probe()]);
    expect(a).toBe(b);
    expect(ping).toHaveBeenCalledTimes(1);
    await probe.probe();
    expect(ping).toHaveBeenCalledTimes(1);
    broker.setAvailable(false);
    await expect(probe.probe({ force: true })).resolves.toMatchObject({ broker: { reachable: false } });
    expect(ping).toHaveBeenCalledTimes(2);
    broker.setAvailable(true);
    now += 1001;
    await expect(probe.probe()).resolves.toMatchObject({ broker: { reachable: true } });
    probe.invalidate();
    await probe.probe();
    expect(ping).toHaveBeenCalledTimes(4);
  });

  it("maps BrokerError codes (permission_denied) into the reason", async () => {
    const probe = new CapabilityProbe({
      installMode: "system",
      platform: "win32",
      broker: { ping: async () => Promise.reject(new BrokerError("permission_denied", "denied")) },
    });
    expect((await probe.probe()).capabilities["firewall_status"]?.reason).toBe(CAPABILITY_REASONS.brokerAccessDenied);
  });
});

// ---------------------------------------------------------------------------
// API wiring
// ---------------------------------------------------------------------------

function makeDeps(probe?: CapabilityProbe) {
  const state = new StateStore();
  return {
    state,
    apps: { launch: vi.fn(async (app: string) => ({ app, started: true, focused: true, pid: 1 })) },
    input: { routeKey: vi.fn(), sendText: vi.fn() },
    vpn: {
      connect: vi.fn(async (country: string) => ({ ...state.getState().vpn, connected: true, country })),
      disconnect: vi.fn(async () => ({ ...state.getState().vpn, connected: false })),
    },
    ambilight: {
      enabled: true,
      applyState: vi.fn(async () => null),
      handleTvStandby: vi.fn(async () => true),
      handleTvWake: vi.fn(async () => true),
    },
    cec: { powerOnTv: vi.fn(() => true), standbyTv: vi.fn(() => true) },
    power: { suspend: vi.fn(async () => {}), reboot: vi.fn(async () => {}), poweroff: vi.fn(async () => {}) },
    identity: { instanceId: INSTANCE, installMode: "system" as const },
    ...(probe ? { capabilityProbe: probe } : {}),
  };
}

interface Client {
  ws: WebSocket;
  send(msg: unknown): void;
  next(predicate?: (m: any) => boolean): Promise<any>;
}

function connect(url: string): Promise<Client> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: AUTH });
    const messages: any[] = [];
    const waiters: { pred: (m: any) => boolean; res: (m: any) => void }[] = [];
    ws.on("message", (d) => {
      const m = JSON.parse(d.toString());
      const w = waiters.findIndex((x) => x.pred(m));
      if (w >= 0) waiters.splice(w, 1)[0]!.res(m);
      else messages.push(m);
    });
    ws.on("error", reject);
    ws.on("open", () =>
      resolve({
        ws,
        send: (msg) => ws.send(JSON.stringify(msg)),
        next(pred = () => true) {
          const i = messages.findIndex(pred);
          if (i >= 0) return Promise.resolve(messages.splice(i, 1)[0]);
          return new Promise((res, rej) => {
            const t = setTimeout(() => rej(new Error("timeout waiting for ws message")), 3000);
            waiters.push({ pred, res: (m) => (clearTimeout(t), res(m)) });
          });
        },
      }),
    );
  });
}

describe("CapabilityProbe wired into the API", () => {
  let api: DaemonApiServer;
  const sockets: WebSocket[] = [];
  afterEach(async () => {
    for (const ws of sockets.splice(0)) ws.terminate();
    await api.close();
  });

  const probe = () =>
    new CapabilityProbe({
      installMode: "system",
      platform: "win32",
      helper: new SimulatedWinHelper(),
      broker: new SimulatedBrokerClient(),
    });

  it("GET /api/v1/capabilities includes the probed entries and flags (schema-valid)", async () => {
    api = new DaemonApiServer(
      { server: { host: "127.0.0.1", port: 0, auth_token: TOKEN } },
      makeDeps(probe()) as unknown as DaemonApiDeps,
    );
    const res = await api.app.inject({ method: "GET", url: "/api/v1/capabilities", headers: AUTH });
    expect(res.statusCode).toBe(200);
    const body = capabilitiesResponseSchema.parse(res.json());
    expect(body.install_mode).toBe("system");
    expect(body.features).toMatchObject({ pairing: true, broker: true, self_update: true, trailers: false });
    expect(body.capabilities?.["vpn_elevated"]).toEqual({ available: true, source: "broker" });
    expect(body.capabilities?.["smtc"]).toEqual({ available: true, source: "win_helper" });
    expect(api.capabilities()).toEqual(body); // the synchronous view now serves the cached probe
  });

  it("explicit identity.features still win over probed flags", async () => {
    const deps = makeDeps(probe());
    api = new DaemonApiServer({ server: { host: "127.0.0.1", port: 0, auth_token: TOKEN } }, {
      ...deps,
      identity: { ...deps.identity, features: { broker: false } },
    } as unknown as DaemonApiDeps);
    const res = await api.app.inject({ method: "GET", url: "/api/v1/capabilities", headers: AUTH });
    expect(res.json().features.broker).toBe(false);
  });

  it("WS v2 HELLO_ACK and REQUEST capabilities.get carry the probed capabilities", async () => {
    api = new DaemonApiServer(
      { server: { host: "127.0.0.1", port: 0, auth_token: TOKEN } },
      makeDeps(probe()) as unknown as DaemonApiDeps,
    );
    const info = await api.start({ host: "127.0.0.1", port: 0 });
    const c = await connect(`ws://127.0.0.1:${info.port}/ws`);
    sockets.push(c.ws);
    await c.next((m) => m.type === "STATE_UPDATED");
    c.send({ type: "HELLO", protocol_version: 2, client_kind: "launcher" });
    const ack = serverMessageSchema.parse(await c.next((m) => m.type === "HELLO_ACK"));
    if (ack.type !== "HELLO_ACK") throw new Error("expected HELLO_ACK");
    expect(ack.capabilities.capabilities?.["firewall_status"]).toEqual({ available: true, source: "broker" });
    expect(ack.capabilities.features.broker).toBe(true);
    c.send({ type: "REQUEST", id: "caps", method: "capabilities.get" });
    const resp = await c.next((m) => m.type === "RESPONSE");
    expect(resp.result).toEqual(ack.capabilities);
  });

  it("HELLO_ACK never waits longer than the probe budget for a hanging source", async () => {
    const hanging = new CapabilityProbe({
      installMode: "system",
      platform: "win32",
      timeoutMs: 100,
      broker: { ping: () => new Promise(() => {}) },
    });
    api = new DaemonApiServer(
      { server: { host: "127.0.0.1", port: 0, auth_token: TOKEN } },
      makeDeps(hanging) as unknown as DaemonApiDeps,
    );
    const info = await api.start({ host: "127.0.0.1", port: 0 });
    const c = await connect(`ws://127.0.0.1:${info.port}/ws`);
    sockets.push(c.ws);
    const t0 = Date.now();
    c.send({ type: "HELLO", protocol_version: 2 });
    const ack = await c.next((m) => m.type === "HELLO_ACK");
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(ack.capabilities.capabilities.vpn_elevated.reason).toBe(CAPABILITY_REASONS.brokerUnreachable);
  });
});

describe("createDaemon wiring (simulate)", () => {
  let dir: string;
  let daemon: QouchPotatoDaemon | null = null;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "qp-caps-"));
  });
  afterEach(async () => {
    await daemon?.stop();
    daemon = null;
    rmSync(dir, { recursive: true, force: true });
  });

  const boot = (installMode: InstallMode, extra: Parameters<typeof createDaemon>[0] = {}) => {
    const base = loadConfig();
    daemon = createDaemon({
      config: {
        ...base,
        server: { ...base.server, host: "127.0.0.1", port: 0, auth_token: TOKEN },
        apps: { ...base.apps, launcher: { ...base.apps.launcher, auto_launch: false } },
      },
      simulate: true,
      installMode,
      dataDir: dir,
      env: {},
      staticUi: {},
      logger: { info() {}, warn() {}, error() {} },
      ...extra,
    });
    return daemon;
  };

  it("system mode: simulated broker → broker capabilities on, diagnostics include capabilities + broker summary", async () => {
    const d = boot("system", { winHelper: new SimulatedWinHelper() });
    expect(d.broker).toBeInstanceOf(SimulatedBrokerClient);
    const info = await d.start();
    const caps = (await (await fetch(`${info.url}/api/v1/capabilities`, { headers: AUTH })).json()) as any;
    expect(capabilitiesResponseSchema.safeParse(caps).success).toBe(true);
    expect(caps.capabilities.vpn_elevated).toEqual({ available: true, source: "broker" });
    expect(caps.capabilities.vpn).toEqual({ available: true, source: "broker" });
    expect(caps.capabilities.audio_endpoints).toEqual({ available: true, source: "win_helper" });

    const diag = (await (await fetch(`${info.url}/api/v1/diagnostics`, { headers: AUTH })).json()) as any;
    expect(diagnosticsResponseSchema.safeParse(diag).success).toBe(true);
    // Simulated runs never self-update (PR 15), even with a reachable (simulated) broker.
    expect(diag.diagnostics.capabilities.self_update).toEqual({
      available: false,
      reason: CAPABILITY_REASONS.updatesSimulated,
      source: "platform",
    });
    expect(diag.diagnostics.services.updates).toMatchObject({ policy: "enabled", state: "unsupported" });
    expect(diag.diagnostics.services.broker).toEqual({ configured: true, reachable: true, version: "0.0.0-simulated" });
    expect(diag.diagnostics.services.win_helper).toMatchObject({ configured: true, reachable: true });
  });

  it("user mode: broker functions are explained, VPN falls back to the CLI", async () => {
    const d = boot("user");
    const info = await d.start();
    const caps = (await (await fetch(`${info.url}/api/v1/capabilities`, { headers: AUTH })).json()) as any;
    expect(caps.install_mode).toBe("user");
    expect(caps.capabilities.vpn_elevated).toEqual({
      available: false,
      reason: CAPABILITY_REASONS.systemModeOnly,
      source: "install_mode",
    });
    expect(caps.capabilities.vpn).toMatchObject({ available: true, degraded: true, source: "nordvpn_cli" });
    expect(caps.capabilities.smtc.reason).toBe(CAPABILITY_REASONS.helperNotConfigured);
    expect(caps.features.self_update).toBe(false);
  });

  it("an explicitly disabled broker (null) in system mode is reported as not configured", async () => {
    const d = boot("system", { broker: null });
    const r = await d.capabilities.probe();
    expect(r.capabilities["firewall_status"]?.reason).toBe(CAPABILITY_REASONS.brokerNotConfigured);
    expect(d.broker).toBeNull();
  });
});
