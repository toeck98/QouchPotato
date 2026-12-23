/**
 * PR 12: install-mode aware NordVpnService – `system` routes the WireGuard tunnel through the QouchPotatoBroker,
 * `user` (or an unusable broker) falls back to the non-elevated NordVPN CLI, and without either it degrades with a
 * clear reason instead of asking for elevation.
 */
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  type BrokerClient,
  BrokerError,
  type CommandResult,
  type CommandRunner,
  type InstallMode,
  loadConfig,
  mapError,
  NordVpnError,
  NordVpnService,
  type QouchPotatoConfig,
  SimulatedBrokerClient,
  StateStore,
  VPN_REASON_BROKER_DOWN,
  VPN_REASON_NO_BACKEND,
  VPN_REASON_USER_MODE,
} from "../src/index.js";

const CONFIG_PATH = fileURLToPath(new URL("../../../config/default.yaml", import.meta.url));
const NORD = "C:\\Program Files\\NordVPN\\NordVPN.exe";
const WG = "C:\\Program Files\\WireGuard\\wireguard.exe";

class FakeRunner implements CommandRunner {
  calls: { command: string; args: string[] }[] = [];
  async run(command: string, args: readonly string[]): Promise<CommandResult> {
    this.calls.push({ command, args: [...args] });
    if (command === "sc") return { exitCode: 1060, stdout: "", stderr: "does not exist" };
    return { exitCode: 0, stdout: "", stderr: "" };
  }
  get lines(): string[] {
    return this.calls.map((c) => [c.command, ...c.args].join(" "));
  }
}

const insights = (on: boolean) =>
  new Response(
    JSON.stringify(
      on
        ? { status: true, ip: "81.1.2.3", country: "Germany", city: "Frankfurt", isp: "M247" }
        : { status: false, ip: "93.0.0.1", country: "Austria", city: "Wien", isp: "A1" },
    ),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );

function setup(opts: {
  installMode?: InstallMode;
  broker?: BrokerClient | null;
  cli?: boolean;
  mode?: QouchPotatoConfig["vpn"]["mode"];
}) {
  const base = loadConfig({ path: CONFIG_PATH });
  const config: QouchPotatoConfig = { ...base, vpn: { ...base.vpn, mode: opts.mode ?? "wireguard_service" } };
  const state = new StateStore();
  const runner = new FakeRunner();
  let connected = false;
  const fetchMock = vi.fn(async () => insights(connected));
  const restore = vi.fn();
  const errors: Error[] = [];
  const service = new NordVpnService(config, {
    state,
    runner,
    fetch: fetchMock as unknown as typeof fetch,
    onRestoreFocus: restore,
    settleDelayMs: 0,
    statusRetryDelayMs: 0,
    statusAttempts: 1,
    sleep: async () => {},
    ...(opts.installMode ? { installMode: opts.installMode } : {}),
    ...(opts.broker !== undefined ? { broker: opts.broker } : {}),
    cliAvailable: () => opts.cli ?? true,
  });
  service.on("vpn_error", (e) => errors.push(e));
  return {
    config,
    state,
    runner,
    service,
    restore,
    errors,
    setConnected: (v: boolean) => {
      connected = v;
    },
  };
}

describe("NordVpnService: system mode with QouchPotatoBroker", () => {
  it("connects / disconnects the WireGuard tunnel through the broker (no wireguard.exe, no CLI)", async () => {
    const broker = new SimulatedBrokerClient();
    const t = setup({ installMode: "system", broker });
    t.setConnected(true);
    const vpn = await t.service.connect("germany");
    expect(vpn).toMatchObject({ connected: true, country: "Germany", ip: "81.1.2.3" });
    expect(broker.calls).toEqual([{ command: "vpn_connect", fields: { profile: "nordlynx-germany" } }]);
    expect(t.service.activeBackend).toBe("broker");
    expect(t.service.activeTunnelName).toBe("nordlynx-germany");
    t.setConnected(false);
    await expect(t.service.disconnect()).resolves.toMatchObject({ connected: false });
    expect(broker.calls.at(-1)).toEqual({ command: "vpn_disconnect", fields: {} });
    expect(t.runner.calls).toEqual([]);
    expect(t.restore).not.toHaveBeenCalled();
    await expect(t.service.describeBackend()).resolves.toEqual({
      backend: "broker",
      available: true,
      degraded: false,
    });
  });

  it("reconcile() adopts the tunnel reported by broker vpn_status", async () => {
    const broker = new SimulatedBrokerClient();
    await broker.vpnConnect("nordlynx-switzerland");
    const t = setup({ installMode: "system", broker });
    const vpn = await t.service.reconcile();
    expect(vpn).toMatchObject({ connected: true, country: "Switzerland" });
    expect(t.service.activeTunnelName).toBe("nordlynx-switzerland");
    expect(t.runner.calls).toEqual([]); // no `sc query` when the broker answered
  });

  it("falls back to the NordVPN CLI when the broker is unreachable", async () => {
    const broker = new SimulatedBrokerClient({ available: false });
    const t = setup({ installMode: "system", broker });
    t.setConnected(true);
    await expect(t.service.connect("Germany")).resolves.toMatchObject({ connected: true });
    expect(t.runner.lines).toEqual([`${NORD} -c -g Germany`]);
    expect(t.restore).toHaveBeenCalledTimes(1);
    expect(t.service.activeBackend).toBe("nordvpn_cli");
    expect(t.errors.some((e) => /falling back to the NordVPN CLI/.test(e.message))).toBe(true);
    await expect(t.service.describeBackend()).resolves.toEqual({
      backend: "nordvpn_cli",
      available: true,
      degraded: true,
      reason: VPN_REASON_BROKER_DOWN,
    });
    // reconcile: broker down → the non-elevated service query is used instead
    await t.service.reconcile();
    expect(t.runner.calls.some((c) => c.command === "sc")).toBe(true);
  });

  it("falls back to the CLI when this broker build does not implement vpn_connect (not_supported)", async () => {
    const broker = new SimulatedBrokerClient({ unsupported: ["vpn_connect", "vpn_disconnect"] });
    const t = setup({ installMode: "system", broker });
    await t.service.connect("Germany");
    expect(t.runner.lines).toEqual([`${NORD} -c -g Germany`]);
    // A CLI connection is also torn down by the CLI (the broker is not asked again).
    await t.service.disconnect();
    expect(t.runner.lines).toEqual([`${NORD} -c -g Germany`, `${NORD} -d`]);
    expect(broker.calls.map((c) => c.command)).toEqual(["vpn_connect"]);
  });

  it("other broker failures are real errors (no silent CLI fallback)", async () => {
    const broker: BrokerClient = Object.assign(new SimulatedBrokerClient(), {
      vpnConnect: async () => {
        throw new BrokerError("failed", "tunnel service failed to start");
      },
    });
    const t = setup({ installMode: "system", broker });
    const err = await t.service.connect("Germany").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NordVpnError);
    expect((err as NordVpnError).code).toBe("command_failed");
    expect((err as NordVpnError).message).toMatch(/tunnel service failed to start/);
    expect(t.runner.calls).toEqual([]);
  });

  it("without broker AND without CLI it degrades with a clear reason (503 unavailable)", async () => {
    const t = setup({ installMode: "system", broker: new SimulatedBrokerClient({ available: false }), cli: false });
    const err = await t.service.connect("Germany").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NordVpnError);
    expect((err as NordVpnError).code).toBe("unavailable");
    expect((err as NordVpnError).message).toBe(VPN_REASON_NO_BACKEND);
    expect(mapError(err)).toMatchObject({ status: 503, code: "unavailable" });
    expect(t.runner.calls).toEqual([]);
    await expect(t.service.describeBackend()).resolves.toEqual({
      backend: "none",
      available: false,
      degraded: false,
      reason: VPN_REASON_NO_BACKEND,
    });
  });
});

describe("NordVpnService: user mode", () => {
  it("uses the non-elevated NordVPN CLI even though vpn.mode is wireguard_service", async () => {
    const broker = new SimulatedBrokerClient();
    const t = setup({ installMode: "user", broker });
    t.setConnected(true);
    await expect(t.service.connect("Austria")).resolves.toMatchObject({ connected: true });
    t.setConnected(false);
    await t.service.disconnect();
    expect(t.runner.lines).toEqual([`${NORD} -c -g Austria`, `${NORD} -d`]);
    expect(t.runner.lines.some((l) => l.startsWith(WG))).toBe(false); // never needs elevation
    expect(broker.calls).toEqual([]); // the broker is a system-mode feature
    expect(t.restore).toHaveBeenCalledTimes(2);
    await expect(t.service.describeBackend()).resolves.toEqual({
      backend: "nordvpn_cli",
      available: true,
      degraded: true,
      reason: VPN_REASON_USER_MODE,
    });
  });

  it("without the CLI it reports 'unavailable' instead of trying wireguard.exe", async () => {
    const t = setup({ installMode: "user", cli: false });
    const err = await t.service.disconnect().catch((e: unknown) => e);
    expect((err as NordVpnError).code).toBe("unavailable");
    expect((err as NordVpnError).message).toMatch(/NordVPN-App wurde nicht gefunden/);
    expect(t.runner.calls).toEqual([]);
    expect(t.errors.some((e) => e instanceof NordVpnError && e.code === "unavailable")).toBe(true);
  });

  it("reconcile() only asks IP insights (no service manager query)", async () => {
    const t = setup({ installMode: "user" });
    t.setConnected(true);
    await expect(t.service.reconcile()).resolves.toMatchObject({ connected: true, country: "Germany" });
    expect(t.runner.calls).toEqual([]);
  });
});

describe("NordVpnService: dev mode / no install mode keep the configured behaviour", () => {
  it.each([["dev" as const], [undefined]])("installMode=%s → wireguard.exe tunnel service", async (installMode) => {
    const broker = new SimulatedBrokerClient();
    const t = setup({ ...(installMode ? { installMode } : {}), broker });
    await t.service.connect("Germany");
    expect(t.runner.lines).toEqual([
      `${WG} /installtunnelservice C:\\ProgramData\\QouchPotato\\vpn\\nordlynx-germany.conf`,
    ]);
    expect(broker.calls).toEqual([]);
    expect(t.service.activeBackend).toBe("wireguard_service");
    await expect(t.service.describeBackend()).resolves.toMatchObject({ backend: "wireguard_service", available: true });
  });

  it("nordvpn_cli mode stays on the CLI in system mode (the broker only drives the WireGuard service)", async () => {
    const broker = new SimulatedBrokerClient();
    const t = setup({ installMode: "system", broker, mode: "nordvpn_cli" });
    await t.service.connect("Germany");
    expect(t.runner.lines).toEqual([`${NORD} -c -g Germany`]);
    expect(broker.calls).toEqual([]);
  });
});
