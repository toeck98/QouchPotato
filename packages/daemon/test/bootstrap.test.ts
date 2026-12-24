import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACTION_LAUNCH_JELLYFIN,
  ACTION_LAUNCH_YOUTUBE,
  ACTION_SWITCH_TO_LAUNCHER,
  ACTION_TOGGLE_AMBILIGHT,
  ACTION_TOGGLE_VPN_OVERLAY,
  SimulatedInputInjector,
  SimulatedSystemPowerController,
  SimulatedWindowController,
  createDaemon,
  loadConfig,
  type CreateDaemonOptions,
  type QouchPotatoDaemon,
} from "../src/index.js";
import { testCertificate } from "./helpers/certificate.js";

const quietLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function testConfig() {
  const config = loadConfig();
  return {
    ...config,
    // Wiring tests call the API without a token: explicit insecure opt-in (secure default: api-security.test.ts).
    server: { host: "127.0.0.1", port: 0, allow_insecure_no_auth: true },
    cec: { ...config.cec, enabled: false },
    hyperion: { ...config.hyperion, enabled: false },
    mqtt: { ...config.mqtt, enabled: false },
    vpn: { ...config.vpn, mode: "nordvpn_cli" as const },
  };
}

/** The config does not accept port 0 here. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

describe("createDaemon (simulate mode)", () => {
  const daemons: QouchPotatoDaemon[] = [];
  const make = (opts: CreateDaemonOptions = {}) => {
    const d = createDaemon({
      config: testConfig(),
      simulate: true,
      logger: quietLogger,
      staticUi: {},
      ...opts,
    });
    daemons.push(d);
    return d;
  };
  afterEach(async () => {
    await Promise.all(daemons.splice(0).map((d) => d.stop()));
    vi.restoreAllMocks();
  });

  it("uses simulated platform adapters and seeds the state from the config", () => {
    const d = make();
    expect(d.simulate).toBe(true);
    expect(d.inputInjector).toBeInstanceOf(SimulatedInputInjector);
    expect(d.state.getState().vpn.mode).toBe("nordvpn_cli");
    expect(d.state.getState().ambilight.brightness).toBe(d.config.hyperion.default_brightness);
  });

  it("reconciles the VPN state on start: tunnel still running, ip_insights_url unreachable", async () => {
    const config = testConfig();
    const d = make({
      // "dev" honours the configured vpn.mode on every OS; the Windows default ("user") would route through
      // the NordVPN CLI instead and make this test platform-dependent.
      installMode: "dev",
      config: { ...config, vpn: { ...config.vpn, mode: "wireguard_service" as const } },
      vpnRunner: {
        run: async (command, args) =>
          command === "sc" && args[1] === "WireGuardTunnel$nordlynx-switzerland"
            ? { exitCode: 0, stdout: "        STATE              : 4  RUNNING", stderr: "" }
            : { exitCode: 1060, stdout: "", stderr: "does not exist" },
      },
      vpnFetch: () => Promise.reject(new Error("ETIMEDOUT")),
    });
    expect(d.state.getState().vpn.connected).toBe(false);
    await d.start();
    expect(d.state.getState().vpn).toMatchObject({ connected: true, country: "Switzerland", ip: null });
    expect(d.vpn.activeTunnelName).toBe("nordlynx-switzerland");
  });

  it("simulate mode reconciles deterministically (no tunnel, no network) without failing the start", async () => {
    const d = make();
    await d.start();
    expect(d.state.getState().vpn).toMatchObject({ connected: false, country: null, ip: null });
  });

  it("loads config via loadConfig (configPath) when no config is passed", () => {
    const d = createDaemon({ simulate: true, logger: quietLogger, staticUi: {} });
    daemons.push(d);
    expect(d.config.server.port).toBe(loadConfig().server.port);
  });

  it("starts on port 0, serves /api/v1/state and stops idempotently", async () => {
    const d = make();
    const info = await d.start();
    expect(info.port).toBeGreaterThan(0);
    const res = await fetch(`${info.url}/api/v1/state`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { active_app: string }).active_app).toBe("launcher");
    expect(await d.start()).toBe(info); // start is idempotent too

    await d.stop();
    await expect(d.stop()).resolves.toBeUndefined();
    await expect(fetch(`${info.url}/api/v1/state`)).rejects.toThrow();
    await expect(d.start()).rejects.toThrow(/stopped/);
  });

  it("adds the HTTPS listener to the API and to the diagnostics", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "qp-boot-tls-"));
    try {
      const { cert, key } = testCertificate({ names: ["qp.home.example"] });
      const files = { cert_file: path.join(dir, "cert.pem"), key_file: path.join(dir, "key.pem") };
      writeFileSync(files.cert_file, cert);
      writeFileSync(files.key_file, key);
      const config = testConfig();
      const tls = { enabled: true, port: await freePort(), hostnames: ["qp.home.example"], ...files };
      const d = make({ config: { ...config, server: { ...config.server, tls } } });
      const info = await d.start();
      const status = (await d.diagnostics()).services["tls"];
      expect(status).toMatchObject({ listening: true, error: null, days_left: 89 });
      const headers = { Host: "qp.home.example" };
      const answer = await new Promise<number | undefined>((resolve, reject) => {
        https
          .get({ host: "127.0.0.1", port: Number(status?.["port"]), path: "/health", headers, ca: cert }, (res) => {
            res.resume();
            resolve(res.statusCode);
          })
          .on("error", reject);
      });
      expect(answer).toBe(200);
      expect((await fetch(`${info.url}/health`)).status).toBe(200);
      await d.stop();
      expect((await d.diagnostics()).services["tls"]).toMatchObject({ listening: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serves the built UIs by default when the dist folders exist", async () => {
    const d = createDaemon({ config: testConfig(), simulate: true, logger: quietLogger });
    daemons.push(d);
    const info = await d.start();
    const root = await fetch(`${info.url}/`);
    const remote = await fetch(`${info.url}/remote/`);
    // The dist folders only exist after `pnpm build`; either way nothing may crash.
    expect([200, 404]).toContain(root.status);
    expect([200, 404]).toContain(remote.status);
    expect((await fetch(`${info.url}/api/v1/state`)).status).toBe(200);
  });

  it("uses a simulated power controller that does not touch the host", async () => {
    const d = make();
    const info = await d.start();
    const res = await fetch(`${info.url}/api/v1/system/power`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "poweroff" }),
    });
    expect(res.status).toBe(200);
  });

  it("SimulatedSystemPowerController records and logs actions", async () => {
    const logger = { info: vi.fn() };
    const p = new SimulatedSystemPowerController(logger);
    await p.suspend();
    await p.reboot();
    await p.poweroff();
    expect(p.calls).toEqual(["suspend", "reboot", "poweroff"]);
    expect(logger.info).toHaveBeenCalledTimes(3);
  });

  it("accepts adapter overrides", () => {
    const windows = new SimulatedWindowController();
    const injector = new SimulatedInputInjector();
    const d = make({ windows, injector });
    expect(d.inputInjector).toBe(injector);
  });

  describe("global action wiring", () => {
    const sources = {
      InputRouter: (d: QouchPotatoDaemon, a: string) => d.inputRouter.emit("action", a as never, "remote_key"),
      CEC: (d: QouchPotatoDaemon, a: string) => d.cec.emit("action", a as never, "CEC_TEST"),
    };

    for (const [name, emit] of Object.entries(sources)) {
      describe(`via ${name}`, () => {
        const setup = () => {
          const d = make();
          const launch = vi
            .spyOn(d.appManager, "launch")
            .mockResolvedValue({ app: "launcher", started: false, focused: true } as never);
          const toggle = vi.spyOn(d.hyperion, "toggle").mockResolvedValue(null);
          return { d, launch, toggle };
        };

        it("ACTION_LAUNCH_YOUTUBE launches youtube", () => {
          const { d, launch } = setup();
          emit(d, ACTION_LAUNCH_YOUTUBE);
          expect(launch).toHaveBeenCalledExactlyOnceWith("youtube");
        });

        it("ACTION_LAUNCH_JELLYFIN launches jellyfin", () => {
          const { d, launch } = setup();
          emit(d, ACTION_LAUNCH_JELLYFIN);
          expect(launch).toHaveBeenCalledExactlyOnceWith("jellyfin");
        });

        it("ACTION_SWITCH_TO_LAUNCHER and ACTION_TOGGLE_VPN_OVERLAY bring the launcher forward", () => {
          const { d, launch } = setup();
          emit(d, ACTION_SWITCH_TO_LAUNCHER);
          emit(d, ACTION_TOGGLE_VPN_OVERLAY);
          expect(launch.mock.calls).toEqual([["launcher"], ["launcher"]]);
        });

        it("ACTION_TOGGLE_AMBILIGHT toggles Hyperion, not an app", () => {
          const { d, launch, toggle } = setup();
          emit(d, ACTION_TOGGLE_AMBILIGHT);
          expect(toggle).toHaveBeenCalledOnce();
          expect(launch).not.toHaveBeenCalled();
        });

        it("logs failing toggles and launches instead of throwing", async () => {
          const { d, launch, toggle } = setup();
          toggle.mockRejectedValue(new Error("hyperion down"));
          launch.mockRejectedValue(new Error("no window"));
          expect(() => emit(d, ACTION_TOGGLE_AMBILIGHT)).not.toThrow();
          expect(() => emit(d, ACTION_LAUNCH_YOUTUBE)).not.toThrow();
          await new Promise((r) => setImmediate(r));
          expect(quietLogger.warn).toHaveBeenCalledWith(expect.stringContaining("hyperion down"));
          expect(quietLogger.error).toHaveBeenCalledWith(expect.stringContaining("no window"));
        });
      });
    }

    describe("yellow key of the TV remote (quick settings in the launcher)", () => {
      const YELLOW = "CEC_USER_CONTROL_F4_YELLOW";
      const launcherClient = {
        protocol: 2,
        topics: new Set(["state", "events"] as const),
        clientKind: "launcher",
        role: "master",
        deviceId: null,
      } as const;
      const setup = (clients: ReturnType<QouchPotatoDaemon["api"]["wsClientInfos"]>) => {
        const d = make();
        const toggle = vi.spyOn(d.hyperion, "toggle").mockResolvedValue(null);
        vi.spyOn(d.api, "wsClientInfos").mockReturnValue(clients);
        return { d, toggle };
      };

      it("is left to a connected launcher while the launcher is on screen", () => {
        const { d, toggle } = setup([launcherClient]);
        d.state.setActiveApp("launcher");
        d.cec.emit("action", ACTION_TOGGLE_AMBILIGHT, YELLOW);
        expect(toggle).not.toHaveBeenCalled();
      });

      it("still toggles the Ambilight in every other situation", () => {
        const { d, toggle } = setup([launcherClient]);
        d.state.setActiveApp("jellyfin");
        d.cec.emit("action", ACTION_TOGGLE_AMBILIGHT, YELLOW);
        expect(toggle).toHaveBeenCalledTimes(1);
        d.state.setActiveApp("launcher");
        d.cec.emit("action", ACTION_TOGGLE_AMBILIGHT, "CEC_USER_CONTROL_F2_RED"); // remapped key
        d.inputRouter.emit("action", ACTION_TOGGLE_AMBILIGHT, "remote_key"); // phone remote
        expect(toggle).toHaveBeenCalledTimes(3);
      });

      it("toggles the Ambilight if no launcher is connected", () => {
        const { d, toggle } = setup([{ ...launcherClient, clientKind: "ha" }]);
        d.state.setActiveApp("launcher");
        d.cec.emit("action", ACTION_TOGGLE_AMBILIGHT, YELLOW);
        expect(toggle).toHaveBeenCalledOnce();
      });
    });

    it("routes remote keys (colour buttons) from the REST API to actions", async () => {
      const d = make();
      const launch = vi
        .spyOn(d.appManager, "launch")
        .mockResolvedValue({ app: "youtube", started: true, focused: true } as never);
      const info = await d.start();
      const res = await fetch(`${info.url}/api/v1/input/key`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: "HOME" }),
      });
      expect(res.status).toBe(200);
      expect(launch).toHaveBeenCalledWith("launcher");
    });

    it("forwards hotkey events (e.g. VK_F12) as actions", () => {
      const d = make();
      const launch = vi
        .spyOn(d.appManager, "launch")
        .mockResolvedValue({ app: "launcher", started: false, focused: true } as never);
      const vkF12 = 0x7b;
      expect(d.hotkeyListener.handleKeyEvent({ vk: vkF12, down: true }).intercepted).toBe(true);
      expect(launch).toHaveBeenCalledWith("launcher");
    });
  });
});
