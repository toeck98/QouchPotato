import { describe, expect, it, vi } from "vitest";
import {
  allowLanScript,
  API_RULE,
  BrokerLanFirewall,
  DISCOVERY_RULE,
  ElevatedLanFirewall,
  evaluateFirewallRules,
  type FirewallPowerShell,
  LanFirewallError,
  NoLanFirewall,
  SimulatedBrokerClient,
} from "../src/index.js";

const NODE = "C:\\Users\\Jürgen O'Neil\\AppData\\Local\\Programs\\QouchPotato\\node.exe";
const HTTP = { port: 8080 };
const HTTPS = { port: 8080, tlsPort: 8443 };
const rule = (action = "Allow", fields = "Protocol=6|Profile=Domain|Profile=Private|LPort=8080", app = NODE) =>
  `v2.33|Action=${action}|Active=TRUE|Dir=In|${fields}|RA4=LocalSubnet|App=${app}|Name=x|`;
const failure = async (p: Promise<unknown>): Promise<LanFirewallError> => {
  const error = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(LanFirewallError);
  return error as LanFirewallError;
};

describe("evaluateFirewallRules", () => {
  const api = (rules: string[], ports = HTTP as { port: number; tlsPort?: number }) =>
    evaluateFirewallRules(rules, NODE, ports, { LOCALAPPDATA: "C:\\Users\\Jürgen O'Neil\\AppData\\Local" }).api;

  it("accepts rules that open every port in private networks", () => {
    expect(api([rule()])).toBe(true);
    expect(api([rule("Allow", "Protocol=6|LPort2_10=8000-8100")])).toBe(true);
    expect(api([rule("Allow", "Profile=Private")])).toBe(true);
    expect(api([rule("Allow", "Protocol=6", "%LOCALAPPDATA%\\Programs\\QouchPotato\\node.exe")])).toBe(true);
    expect(api(["v2.33|Action=Allow|Active=TRUE|Dir=In|Protocol=6|LPort=8080|Name=by hand|"])).toBe(true);
    expect(api([rule("Allow", "Protocol=6|LPort=8080|LPort=8443")], HTTPS)).toBe(true);
  });

  it.each([
    ["nothing", []],
    ["an inactive rule", [rule().replace("Active=TRUE", "Active=FALSE")]],
    ["an outbound rule", [rule().replace("Dir=In", "Dir=Out")]],
    ["another program", [rule("Allow", "Protocol=6", "C:\\other\\node.exe")]],
    ["UDP", [rule("Allow", "Protocol=17|LPort=8080")]],
    ["another port", [rule("Allow", "Protocol=6|LPort=80")]],
    ["public networks only", [rule("Allow", "Protocol=6|Profile=Public|LPort=8080")]],
    ["a service", [rule("Allow", "Protocol=6|LPort=8080|Svc=iphlpsvc")]],
  ])("is not satisfied with %s", (_, rules) => {
    expect(api(rules)).toBe(false);
  });

  it("needs the HTTPS port as well", () => {
    expect(api([rule()], HTTPS)).toBe(false);
  });

  it("lets a block rule win", () => {
    const blocked = (fields: string) => evaluateFirewallRules([rule(), rule("Block", fields)], NODE, HTTP);
    expect(blocked("Protocol=6|Profile=Private")).toEqual({ api: false, blocked: true });
    expect(blocked("Protocol=6|Profile=Public")).toEqual({ api: true, blocked: false });
  });
});

describe("allowLanScript", () => {
  it("only contains fixed texts, the ports and the program as Base64", () => {
    const script = allowLanScript(NODE, HTTPS);
    expect(script).not.toContain('"');
    expect(script).not.toContain("Neil");
    expect(script).toContain(Buffer.from(NODE, "utf8").toString("base64"));
    const rules = script.split(";").filter((s) => s.startsWith("New-NetFirewallRule"));
    expect(rules).toHaveLength(2);
    expect(rules[0]).toContain(`'${API_RULE}'`);
    expect(rules[0]).toContain("-Protocol TCP -LocalPort 8080,8443 ");
    expect(rules[1]).toContain(`'${DISCOVERY_RULE}'`);
    for (const r of rules) expect(r).toContain("-Profile Private,Domain -RemoteAddress LocalSubnet -Program $p");
    expect(script).not.toMatch(/Any|Public/);
  });

  it.each([0, 65_536, 1.5, Number.NaN, "80; calc" as unknown as number])("refuses port %s", (port) => {
    expect(() => allowLanScript(NODE, { port })).toThrow(LanFirewallError);
  });
});

describe("ElevatedLanFirewall", () => {
  function setup(options: { code?: number | null; rules?: string[]; after?: string[] } = {}) {
    let rules = options.rules ?? ["v2.33|Action=Allow|Active=TRUE|Dir=In|Protocol=17|App=C:\\x.exe|Name=other|"];
    const run = vi.fn<FirewallPowerShell>(async (_script, { env }) => {
      if (!env) return { code: 0, stdout: rules.map((r, i) => `{${i}}\t${r}`).join("\r\n") };
      rules = options.after ?? rules;
      return { code: options.code ?? 0, stdout: "" };
    });
    const firewall = new ElevatedLanFirewall({ ports: () => HTTP, program: NODE, run, env: {} });
    return { firewall, run, prompts: () => run.mock.calls.filter(([, o]) => o.env).length };
  }

  it("reads the status without asking Windows for rights", async () => {
    const { firewall, prompts } = setup();
    expect(await firewall.status()).toEqual({ status: "missing", method: "uac" });
    expect(await setup({ rules: [rule()] }).firewall.status()).toEqual({ status: "active", method: "uac" });
    expect(prompts()).toBe(0);
  });

  it("does not know the status if the rules cannot be read", async () => {
    expect((await setup({ rules: [] }).firewall.status()).status).toBe("unknown");
  });

  it("asks once, even for two requests, and checks the result", async () => {
    const { firewall, run, prompts } = setup({ after: [rule()] });
    const both = await Promise.all([firewall.allow(), firewall.allow()]);
    expect(both).toEqual([
      { status: "active", method: "uac" },
      { status: "active", method: "uac" },
    ]);
    expect(prompts()).toBe(1);
    const args = run.mock.calls.find(([, o]) => o.env)?.[1].env?.["QP_ELEVATED_ARGS"];
    expect(args).toBe(`-NoProfile -NonInteractive -Command "${allowLanScript(NODE, HTTP)}"`);
    await firewall.allow();
    expect(prompts()).toBe(1);
  });

  it("tells a declined prompt, a block rule and other failures apart", async () => {
    expect((await failure(setup({ code: 1223 }).firewall.allow())).code).toBe("firewall_declined");
    const blocked = setup({ after: [rule(), rule("Block", "Protocol=6")] });
    expect((await failure(blocked.firewall.allow())).code).toBe("firewall_blocked");
    expect((await failure(setup({ code: 1 }).firewall.allow())).code).toBe("firewall_failed");
    // Success is not taken on trust.
    expect((await failure(setup({ code: 0 }).firewall.allow())).code).toBe("firewall_failed");
  });
});

describe("BrokerLanFirewall", () => {
  const setup = (options: ConstructorParameters<typeof SimulatedBrokerClient>[0]) => {
    const broker = new SimulatedBrokerClient(options);
    return { broker, firewall: new BrokerLanFirewall(broker, { ports: () => HTTPS }) };
  };

  it("passes on the ports and nothing else", async () => {
    const { broker, firewall } = setup({ firewall: { api: false, discovery: false } });
    expect(await firewall.status()).toEqual({ status: "missing", method: "broker" });
    expect(await firewall.allow()).toEqual({ status: "active", method: "broker" });
    expect(await firewall.status()).toEqual({ status: "active", method: "broker" });
    expect(broker.calls[1]).toEqual({ command: "firewall_allow_lan", fields: HTTPS });
  });

  it("does not fail without a broker", async () => {
    const { firewall } = setup({ available: false });
    expect((await firewall.status()).status).toBe("unknown");
    const error = await failure(firewall.allow());
    expect(error.code).toBe("firewall_failed");
    expect(error.message).toContain("QouchPotatoBroker");
  });

  it("reports a block rule", async () => {
    const { firewall } = setup({ firewall: { api: false, blocked: true } });
    expect((await failure(firewall.allow())).code).toBe("firewall_blocked");
  });
});

it("there is nothing to do without a Windows firewall", async () => {
  expect(await new NoLanFirewall().status()).toEqual({ status: "unsupported", method: null });
  expect((await failure(new NoLanFirewall().allow())).code).toBe("firewall_unsupported");
});
