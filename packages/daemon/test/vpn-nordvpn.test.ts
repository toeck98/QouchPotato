import { describe, expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import {
  NordVpnError,
  NordVpnService,
  StateStore,
  applyLanBypassToConfig,
  buildWireguardConfigPath,
  checkAllowedIps,
  computeAllowedIps,
  countrySlug,
  loadConfig,
  parseIpInsights,
  tunnelNameFromConfigPath,
  wireguardConfigFileName,
  type CommandResult,
  type CommandRunner,
  type QouchPotatoConfig,
} from "../src/index.js";

const CONFIG_PATH = fileURLToPath(new URL("../../../config/default.yaml", import.meta.url));
const WG = "C:\\Program Files\\WireGuard\\wireguard.exe";
const NORD = "C:\\Program Files\\NordVPN\\NordVPN.exe";

class FakeRunner implements CommandRunner {
  calls: { command: string; args: string[] }[] = [];
  results: CommandResult[] = [];
  gate: Promise<void> | null = null;
  async run(command: string, args: readonly string[]): Promise<CommandResult> {
    this.calls.push({ command, args: [...args] });
    if (this.gate) await this.gate;
    return this.results.shift() ?? { exitCode: 0, stdout: "", stderr: "" };
  }
  get lines(): string[] {
    return this.calls.map((c) => [c.command, ...c.args].join(" "));
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const insightsOn = (country = "Germany", ip = "81.1.2.3") => ({
  status: true,
  ip,
  country,
  city: "Frankfurt",
  isp: "M247",
});
const insightsOff = { status: false, ip: "93.0.0.1", country: "Austria", city: "Wien", isp: "A1" };

function setup(
  mode: "wireguard_service" | "nordvpn_cli",
  opts: { fetchImpl?: (url: string) => Promise<Response>; restore?: () => unknown } = {},
) {
  const base = loadConfig({ path: CONFIG_PATH });
  const config: QouchPotatoConfig = { ...base, vpn: { ...base.vpn, mode } };
  const state = new StateStore();
  const runner = new FakeRunner();
  const fetchMock = vi.fn(opts.fetchImpl ?? (async () => jsonResponse(insightsOn())));
  const service = new NordVpnService(config, {
    state,
    runner,
    fetch: fetchMock as unknown as typeof fetch,
    onRestoreFocus: opts.restore,
    settleDelayMs: 0,
    statusRetryDelayMs: 0,
    sleep: async () => {},
  });
  return { config, state, runner, service, fetchMock };
}

describe("NordVpn helpers", () => {
  it("builds country slugs and WireGuard profile paths", () => {
    expect(countrySlug("United States")).toBe("united-states");
    expect(countrySlug("  Österreich ")).toBe("osterreich");
    expect(wireguardConfigFileName("nordlynx-<country>.conf", "United States")).toBe("nordlynx-united-states.conf");
    const { config } = setup("wireguard_service");
    expect(buildWireguardConfigPath(config.vpn.wireguard, "United States")).toBe(
      "C:\\ProgramData\\QouchPotato\\vpn\\nordlynx-united-states.conf",
    );
    expect(tunnelNameFromConfigPath("C:\\ProgramData\\QouchPotato\\vpn\\nordlynx-germany.conf")).toBe(
      "nordlynx-germany",
    );
    expect(tunnelNameFromConfigPath("/etc/wg/nordlynx-germany.conf")).toBe("nordlynx-germany");
  });

  it("computes AllowedIPs without RFC1918 subnets", () => {
    const allowed = computeAllowedIps(["192.168.0.0/16", "10.0.0.0/8", "172.16.0.0/12"]);
    expect(allowed).toEqual([
      "0.0.0.0/5",
      "8.0.0.0/7",
      "11.0.0.0/8",
      "12.0.0.0/6",
      "16.0.0.0/4",
      "32.0.0.0/3",
      "64.0.0.0/2",
      "128.0.0.0/3",
      "160.0.0.0/5",
      "168.0.0.0/6",
      "172.0.0.0/12",
      "172.32.0.0/11",
      "172.64.0.0/10",
      "172.128.0.0/9",
      "173.0.0.0/8",
      "174.0.0.0/7",
      "176.0.0.0/4",
      "192.0.0.0/9",
      "192.128.0.0/11",
      "192.160.0.0/13",
      "192.169.0.0/16",
      "192.170.0.0/15",
      "192.172.0.0/14",
      "192.176.0.0/12",
      "192.192.0.0/10",
      "193.0.0.0/8",
      "194.0.0.0/7",
      "196.0.0.0/6",
      "200.0.0.0/5",
      "208.0.0.0/4",
      "224.0.0.0/3",
    ]);
  });

  it("computes a complete cover when nothing is excluded", () => {
    expect(computeAllowedIps([])).toEqual(["0.0.0.0/0"]);
  });

  it("detects and fixes AllowedIPs that route the LAN into the tunnel", () => {
    const subnets = ["192.168.0.0/16", "10.0.0.0/8", "172.16.0.0/12"];
    const conf =
      "[Interface]\r\nPrivateKey = x\r\n\r\n[Peer]\r\nPublicKey = y\r\nAllowedIPs = 0.0.0.0/0, ::/0\r\nEndpoint = 1.2.3.4:51820\r\n";
    const check = checkAllowedIps(conf, subnets);
    expect(check.ok).toBe(false);
    expect(check.overlapping).toEqual(["0.0.0.0/0"]);

    const fixed = applyLanBypassToConfig(conf, subnets);
    const after = checkAllowedIps(fixed, subnets);
    expect(after.ok).toBe(true);
    expect(after.allowedIps).toContain("::/0");
    expect(after.allowedIps).not.toContain("0.0.0.0/0");
    expect(fixed).toContain("\r\nEndpoint = 1.2.3.4:51820");
    expect(fixed).toContain("PrivateKey = x");

    expect(checkAllowedIps("AllowedIPs = 8.8.8.8/32", subnets).ok).toBe(true);
    expect(checkAllowedIps("[Peer]\nPublicKey = y", subnets).ok).toBe(false);
    expect(checkAllowedIps("AllowedIPs = 192.168.1.5", subnets).overlapping).toEqual(["192.168.1.5"]);
  });

  it("parses IP insights and rejects garbage", () => {
    expect(parseIpInsights(insightsOn())).toEqual({
      protected: true,
      ip: "81.1.2.3",
      country: "Germany",
      city: "Frankfurt",
      isp: "M247",
    });
    expect(parseIpInsights({ status: false, ip: "1.1.1.1" }).protected).toBe(false);
    expect(() => parseIpInsights(null)).toThrow();
    expect(() => parseIpInsights({ foo: 1 })).toThrow();
  });
});

describe("NordVpnService WireGuard mode", () => {
  it("connects via installtunnelservice and updates the state", async () => {
    const { service, runner, state, fetchMock } = setup("wireguard_service");
    const events: string[] = [];
    service.on("connected", (c) => events.push(`connected:${c}`));
    const result = await service.connect("germany");
    expect(runner.lines).toEqual([
      `${WG} /installtunnelservice C:\\ProgramData\\QouchPotato\\vpn\\nordlynx-germany.conf`,
    ]);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://nordvpn.com/wp-admin/admin-ajax.php?action=get_user_info_data",
      expect.anything(),
    );
    expect(result.connected).toBe(true);
    expect(state.getState().vpn).toEqual({
      connected: true,
      provider: "nordvpn",
      mode: "wireguard_service",
      country: "Germany",
      city: "Frankfurt",
      ip: "81.1.2.3",
      isp: "M247",
      countries: [], // seeded from config.vpn.countries by createDaemon(), not by the service
    });
    expect(service.activeTunnelName).toBe("nordlynx-germany");
    expect(events).toEqual(["connected:Germany"]);
  });

  it("uninstalls the active tunnel first when switching country", async () => {
    const { service, runner, fetchMock } = setup("wireguard_service");
    await service.connect("Germany");
    fetchMock.mockImplementation(async () => jsonResponse(insightsOn("United States", "5.5.5.5")));
    await service.connect("United States");
    expect(runner.lines.slice(1)).toEqual([
      `${WG} /uninstalltunnelservice nordlynx-germany`,
      `${WG} /installtunnelservice C:\\ProgramData\\QouchPotato\\vpn\\nordlynx-united-states.conf`,
    ]);
    expect(service.activeTunnelName).toBe("nordlynx-united-states");
  });

  it("does not reinstall an already active tunnel", async () => {
    const { service, runner } = setup("wireguard_service");
    await service.connect("Germany");
    await service.connect("Germany");
    expect(runner.calls).toHaveLength(1);
  });

  it("disconnects via uninstalltunnelservice and clears the state", async () => {
    const { service, runner, state, fetchMock } = setup("wireguard_service");
    await service.connect("Germany");
    fetchMock.mockImplementation(async () => jsonResponse(insightsOff));
    const result = await service.disconnect();
    expect(runner.lines[1]).toBe(`${WG} /uninstalltunnelservice nordlynx-germany`);
    expect(result.connected).toBe(false);
    expect(state.getState().vpn).toMatchObject({
      connected: false,
      country: null,
      city: null,
      ip: "93.0.0.1",
      isp: "A1",
    });
    expect(service.activeTunnelName).toBeNull();
  });

  it("derives the tunnel from the state when disconnecting after a restart", async () => {
    const { service, runner, state } = setup("wireguard_service", {
      fetchImpl: async () => jsonResponse(insightsOff),
    });
    state.updateVpn({ connected: true, country: "Austria" });
    await service.disconnect();
    expect(runner.lines).toEqual([`${WG} /uninstalltunnelservice nordlynx-austria`]);
  });

  it("rejects unknown countries without running anything", async () => {
    const { service, runner } = setup("wireguard_service");
    await expect(service.connect("Narnia")).rejects.toMatchObject({ code: "unknown_country" });
    await expect(service.connect("Narnia")).rejects.toThrow(/Allowed: Germany/);
    expect(runner.calls).toHaveLength(0);
  });

  it("throws NordVpnError and leaves the state untouched when wireguard.exe fails", async () => {
    const { service, runner, state } = setup("wireguard_service");
    runner.results.push({ exitCode: 1, stdout: "", stderr: "access denied" });
    const errors: Error[] = [];
    service.on("vpn_error", (e) => errors.push(e));
    await expect(service.connect("Germany")).rejects.toThrow(/access denied/);
    expect(state.getState().vpn.connected).toBe(false);
    expect(service.activeTunnelName).toBeNull();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(NordVpnError);
  });

  it("can rewrite the profile's AllowedIPs before connecting (ensureLanBypass)", async () => {
    const base = loadConfig({ path: CONFIG_PATH });
    const files = new Map([
      ["C:\\ProgramData\\QouchPotato\\vpn\\nordlynx-germany.conf", "[Peer]\nAllowedIPs = 0.0.0.0/0\n"],
    ]);
    const service = new NordVpnService(base, {
      state: new StateStore(),
      runner: new FakeRunner(),
      fetch: (async () => jsonResponse(insightsOn())) as unknown as typeof fetch,
      fs: {
        readFile: async (p) => files.get(p) ?? "",
        writeFile: async (p, d) => void files.set(p, d),
      },
      ensureLanBypass: true,
      settleDelayMs: 0,
      sleep: async () => {},
    });
    await service.connect("Germany");
    const written = files.get("C:\\ProgramData\\QouchPotato\\vpn\\nordlynx-germany.conf")!;
    expect(checkAllowedIps(written, base.vpn.lan_bypass_subnets).ok).toBe(true);
    const inspect = await service.inspectLanBypass("Germany");
    expect(inspect.ok).toBe(true);
  });
});

describe("NordVpnService CLI fallback mode", () => {
  it("connects with NordVPN.exe -c -g and restores focus afterwards", async () => {
    const order: string[] = [];
    const restore = vi.fn(() => void order.push("restore"));
    const { service, runner } = setup("nordvpn_cli", { restore });
    const orig = runner.run.bind(runner);
    runner.run = async (c, a) => {
      order.push("run");
      return orig(c, a);
    };
    const result = await service.connect("United Kingdom");
    expect(runner.lines).toEqual([`${NORD} -c -g United Kingdom`]);
    expect(runner.calls[0]!.args).toEqual(["-c", "-g", "United Kingdom"]);
    expect(restore).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["run", "restore"]);
    expect(result.mode).toBe("nordvpn_cli");
  });

  it("disconnects with -d and restores focus, also when the command fails", async () => {
    const restore = vi.fn();
    const { service, runner, fetchMock } = setup("nordvpn_cli", { restore });
    fetchMock.mockImplementation(async () => jsonResponse(insightsOff));
    await service.disconnect();
    expect(runner.lines).toEqual([`${NORD} -d`]);
    expect(restore).toHaveBeenCalledTimes(1);

    runner.results.push({ exitCode: 2, stdout: "", stderr: "boom" });
    await expect(service.disconnect()).rejects.toThrow(/boom/);
    expect(restore).toHaveBeenCalledTimes(2);
  });

  it("survives a failing restore callback", async () => {
    const { service } = setup("nordvpn_cli", {
      restore: () => {
        throw new Error("focus failed");
      },
    });
    const errors: Error[] = [];
    service.on("vpn_error", (e) => errors.push(e));
    await expect(service.connect("Germany")).resolves.toMatchObject({ connected: true });
    expect(errors.map((e) => e.message)).toContain("focus failed");
  });

  it("does not call the focus callback in WireGuard mode", async () => {
    const restore = vi.fn();
    const { service } = setup("wireguard_service", { restore });
    await service.connect("Germany");
    expect(restore).not.toHaveBeenCalled();
  });
});

describe("NordVpnService IP insights", () => {
  it("refreshStatus updates the state from the API", async () => {
    const { service, state } = setup("wireguard_service", {
      fetchImpl: async () => jsonResponse(insightsOn("Switzerland", "9.9.9.9")),
    });
    const s = await service.refreshStatus();
    expect(s).toMatchObject({ connected: true, country: "Switzerland", ip: "9.9.9.9" });
    expect(state.getState().vpn.isp).toBe("M247");
  });

  it("returns null and keeps the state on HTTP/parse/network errors", async () => {
    for (const impl of [
      async () => jsonResponse({}, 503),
      async () => new Response("not json", { status: 200 }),
      async () => {
        throw new Error("offline");
      },
    ]) {
      const { service, state } = setup("wireguard_service", { fetchImpl: impl });
      const errors: Error[] = [];
      service.on("vpn_error", (e) => errors.push(e));
      const before = state.getState().vpn;
      expect(await service.refreshStatus()).toBeNull();
      expect(state.getState().vpn).toBe(before);
      expect(errors).toHaveLength(1);
    }
  });

  it("falls back to the executed command when insights are offline", async () => {
    const { service, state, runner } = setup("wireguard_service", {
      fetchImpl: async () => {
        throw new Error("offline");
      },
    });
    service.on("vpn_error", () => {});
    await service.connect("Netherlands");
    expect(state.getState().vpn).toMatchObject({
      connected: true,
      country: "Netherlands",
      ip: null,
    });
    await service.disconnect();
    expect(runner.lines[1]).toContain("/uninstalltunnelservice nordlynx-netherlands");
    expect(state.getState().vpn).toMatchObject({ connected: false, country: null });
  });

  it("retries insights until the protected flag matches", async () => {
    const answers = [insightsOff, insightsOff, insightsOn()];
    const { service, fetchMock } = setup("wireguard_service", {
      fetchImpl: async () => jsonResponse(answers.shift() ?? insightsOn()),
    });
    const result = await service.connect("Germany");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(result.connected).toBe(true);
  });
});

describe("NordVpnService serialization", () => {
  it("runs concurrent connect/disconnect calls strictly in order", async () => {
    const { service, runner } = setup("wireguard_service");
    let release!: () => void;
    runner.gate = new Promise<void>((r) => (release = r));
    const p1 = service.connect("Germany");
    const p2 = service.connect("Austria");
    const p3 = service.disconnect();
    await new Promise((r) => setTimeout(r, 10));
    // only the very first command has started – the others are queued
    expect(runner.calls).toHaveLength(1);
    runner.gate = null;
    release();
    await Promise.all([p1, p2, p3]);
    expect(runner.lines).toEqual([
      `${WG} /installtunnelservice C:\\ProgramData\\QouchPotato\\vpn\\nordlynx-germany.conf`,
      `${WG} /uninstalltunnelservice nordlynx-germany`,
      `${WG} /installtunnelservice C:\\ProgramData\\QouchPotato\\vpn\\nordlynx-austria.conf`,
      `${WG} /uninstalltunnelservice nordlynx-austria`,
    ]);
  });

  it("keeps the queue alive after a failed call", async () => {
    const { service, runner } = setup("wireguard_service");
    runner.results.push({ exitCode: 1, stdout: "", stderr: "x" });
    service.on("vpn_error", () => {});
    const failing = service.connect("Germany");
    const ok = service.connect("Austria");
    await expect(failing).rejects.toBeInstanceOf(NordVpnError);
    await expect(ok).resolves.toMatchObject({ connected: true });
  });

  it("rejects calls after dispose()", async () => {
    const { service } = setup("wireguard_service");
    await service.connect("Germany");
    await service.dispose();
    await expect(service.connect("Germany")).rejects.toMatchObject({ code: "disposed" });
    await expect(service.disconnect()).rejects.toMatchObject({ code: "disposed" });
    await expect(service.refreshStatus()).rejects.toMatchObject({ code: "disposed" });
  });
});

describe("NordVpn startup reconciliation", () => {
  const RUNNING = "SERVICE_NAME: WireGuardTunnel$nordlynx-austria\n        STATE              : 4  RUNNING\n";
  const STOPPED = { exitCode: 1060, stdout: "", stderr: "The specified service does not exist" };

  /** Runner answering `sc query WireGuardTunnel$<tunnel>` only for the given running tunnel. */
  function scRunner(runningTunnel: string | null): FakeRunner {
    const runner = new FakeRunner();
    runner.run = async (command, args) => {
      runner.calls.push({ command, args: [...args] });
      if (runningTunnel !== null && command === "sc" && args[1] === `WireGuardTunnel$${runningTunnel}`) {
        return { exitCode: 0, stdout: RUNNING, stderr: "" };
      }
      return command === "sc" ? STOPPED : { exitCode: 0, stdout: "", stderr: "" };
    };
    return runner;
  }

  function build(
    runner: FakeRunner,
    fetchImpl: () => Promise<Response>,
    mode: "wireguard_service" | "nordvpn_cli" = "wireguard_service",
  ) {
    const base = loadConfig({ path: CONFIG_PATH });
    const config: QouchPotatoConfig = { ...base, vpn: { ...base.vpn, mode } };
    const state = new StateStore();
    const service = new NordVpnService(config, {
      state,
      runner,
      fetch: fetchImpl as unknown as typeof fetch,
      settleDelayMs: 0,
      statusRetryDelayMs: 0,
      sleep: async () => {},
    });
    const errors: Error[] = [];
    service.on("vpn_error", (e) => errors.push(e));
    return { state, service, errors };
  }

  it("adopts an already running tunnel and enriches it with IP insights", async () => {
    const runner = scRunner("nordlynx-austria");
    const { state, service } = build(runner, async () => jsonResponse(insightsOn("Austria", "5.6.7.8")));
    await service.reconcile();
    expect(state.getState().vpn).toMatchObject({ connected: true, country: "Austria", ip: "5.6.7.8" });
    expect(service.activeTunnelName).toBe("nordlynx-austria");
    expect(runner.calls.every((c) => c.command === "sc")).toBe(true);
  });

  it("keeps the tunnel status and leaves ip unknown when ip_insights_url fails", async () => {
    const runner = scRunner("nordlynx-austria");
    const { state, service, errors } = build(runner, async () => {
      throw new Error("ETIMEDOUT");
    });
    await expect(service.reconcile()).resolves.toMatchObject({ connected: true, country: "Austria", ip: null });
    expect(state.getState().vpn).toMatchObject({
      connected: true,
      country: "Austria",
      ip: null,
      city: null,
      isp: null,
    });
    expect(errors.map((e) => e.message)).toContain("ETIMEDOUT");
  });

  it("also survives an HTTP error response from ip_insights_url", async () => {
    const { state, service } = build(scRunner("nordlynx-austria"), async () => jsonResponse({}, 503));
    await service.reconcile();
    expect(state.getState().vpn).toMatchObject({ connected: true, country: "Austria", ip: null });
  });

  it("without a running tunnel and unreachable API the state is untouched (no crash)", async () => {
    const { state, service } = build(scRunner(null), async () => {
      throw new Error("offline");
    });
    await expect(service.reconcile()).resolves.toBeNull();
    expect(state.getState().vpn).toMatchObject({ connected: false, country: null, ip: null });
  });

  it("a disconnect after reconciliation uninstalls the adopted tunnel", async () => {
    const runner = scRunner("nordlynx-austria");
    const { service } = build(runner, async () => jsonResponse(insightsOff));
    await service.reconcile();
    await service.disconnect();
    expect(runner.lines.some((l) => l.includes("/uninstalltunnelservice nordlynx-austria"))).toBe(true);
  });

  it("nordvpn_cli mode relies on IP insights only (no sc queries)", async () => {
    const runner = scRunner(null);
    const { state, service } = build(runner, async () => jsonResponse(insightsOn("Germany")), "nordvpn_cli");
    await service.reconcile();
    expect(runner.calls).toEqual([]);
    expect(state.getState().vpn).toMatchObject({ connected: true, country: "Germany" });
  });

  it("a missing `sc` binary (spawn error) does not crash the reconciliation", async () => {
    const runner = new FakeRunner();
    runner.run = async () => {
      throw new Error("spawn sc ENOENT");
    };
    const { state, service } = build(runner, async () => jsonResponse(insightsOff));
    await service.reconcile();
    expect(state.getState().vpn.connected).toBe(false);
    expect(state.getState().vpn.ip).toBe("93.0.0.1");
  });
});
