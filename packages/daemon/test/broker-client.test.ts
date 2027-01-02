/**
 * PR 12: BrokerClient – NDJSON round trips against a fake broker on a temporary Unix domain socket (Linux/macOS)
 * or named pipe (Windows), local validation, oversized lines, a missing pipe, timeouts and the simulated broker.
 */
import { randomUUID } from "node:crypto";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BROKER_COMMANDS,
  BROKER_MAX_REQUEST_BYTES,
  BROKER_PIPE_PATH,
  BROKER_SERVICE_NAME,
  BrokerError,
  isBrokerUnreachable,
  NamedPipeBrokerClient,
  SimulatedBrokerClient,
} from "../src/index.js";

/** A fresh socket / pipe path per server. */
function socketPath(): string {
  const name = `qp-broker-test-${randomUUID().slice(0, 8)}`;
  return process.platform === "win32" ? `\\\\.\\pipe\\${name}` : path.join(tmpdir(), `${name}.sock`);
}

type Reply = string | object | null | ((socket: net.Socket) => void);

interface FakeBroker {
  path: string;
  /** Every request line received (parsed). */
  requests: Record<string, unknown>[];
  close(): Promise<void>;
}

const servers: FakeBroker[] = [];
const clients: NamedPipeBrokerClient[] = [];

/** Fake broker: answers each request line with `reply(request)` (object → JSON line, string → raw, null → silence). */
async function startBroker(reply: (req: Record<string, unknown>) => Reply): Promise<FakeBroker> {
  const p = socketPath();
  const sockets = new Set<net.Socket>();
  const fake: FakeBroker = {
    path: p,
    requests: [],
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        const req = JSON.parse(line) as Record<string, unknown>;
        fake.requests.push(req);
        const r = reply(req);
        if (typeof r === "function") r(socket);
        else if (typeof r === "string") socket.write(r);
        else if (r !== null) socket.write(`${JSON.stringify(r)}\n`);
        nl = buf.indexOf("\n");
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(p, () => resolve());
  });
  servers.push(fake);
  return fake;
}

function client(p: string, options: ConstructorParameters<typeof NamedPipeBrokerClient>[0] = {}) {
  const c = new NamedPipeBrokerClient({ path: p, requestTimeoutMs: 2000, ...options });
  clients.push(c);
  return c;
}

const serviceStatus = {
  service: BROKER_SERVICE_NAME,
  version: "0.3.0",
  mode: "service",
  uptimeSeconds: 42,
  commands: [...BROKER_COMMANDS],
};

/** Default fake broker behaviour (mirrors the PR 11 DefaultBrokerCommandHandler + a working VPN handler). */
function defaultReply(req: Record<string, unknown>): Reply {
  switch (req["command"]) {
    case "service_status":
      return { id: req["id"], ok: true, result: serviceStatus };
    case "vpn_connect":
      return { id: req["id"], ok: true, result: { connected: true, profile: req["profile"] } };
    case "vpn_disconnect":
      return { id: req["id"], ok: true, result: { connected: false, profile: null } };
    case "vpn_status":
      return { id: req["id"], ok: true, result: { connected: true, profile: "nordlynx-germany" } };
    case "firewall_status":
      return { id: req["id"], ok: true, result: { enabled: true } };
    default:
      return {
        id: req["id"],
        ok: false,
        error: { code: "not_supported", message: `Broker command '${String(req["command"])}' is not implemented.` },
      };
  }
}

const rejection = async (p: Promise<unknown>): Promise<BrokerError> => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(BrokerError);
    return e as BrokerError;
  }
  throw new Error("expected a rejection");
};

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

describe("NamedPipeBrokerClient: NDJSON round trips", () => {
  it("defaults to the PR 11 broker pipe", () => {
    expect(BROKER_PIPE_PATH).toBe("\\\\.\\pipe\\QouchPotato.Broker");
    expect(new NamedPipeBrokerClient().path).toBe(BROKER_PIPE_PATH);
  });

  it("ping() sends exactly {id, command: service_status} and parses the broker status", async () => {
    const broker = await startBroker(defaultReply);
    const c = client(broker.path);
    await expect(c.ping()).resolves.toEqual(serviceStatus);
    await expect(c.isAvailable()).resolves.toBe(true);
    expect(broker.requests[0]).toEqual({ id: 1, command: "service_status" });
    expect(broker.requests[1]).toEqual({ id: 2, command: "service_status" });
  });

  it("vpnConnect / vpnStatus / vpnDisconnect / getFirewallStatus use the whitelisted commands and fields", async () => {
    const broker = await startBroker(defaultReply);
    const c = client(broker.path);
    await expect(c.vpnConnect("nordlynx-germany")).resolves.toMatchObject({
      connected: true,
      profile: "nordlynx-germany",
    });
    await expect(c.vpnStatus()).resolves.toMatchObject({ connected: true });
    await expect(c.vpnDisconnect()).resolves.toMatchObject({ connected: false });
    await expect(c.getFirewallStatus()).resolves.toEqual({ enabled: true });
    await expect(c.getServiceStatus()).resolves.toMatchObject({ service: BROKER_SERVICE_NAME });
    expect(broker.requests.map((r) => r["command"])).toEqual([
      "vpn_connect",
      "vpn_status",
      "vpn_disconnect",
      "firewall_status",
      "service_status",
    ]);
    expect(broker.requests[0]).toEqual({ id: 1, command: "vpn_connect", profile: "nordlynx-germany" });
  });

  it("the firewall commands send nothing but port numbers", async () => {
    const broker = await startBroker((req) => ({ id: req["id"], ok: true, result: { api: true } }));
    const c = client(broker.path);
    await c.getFirewallStatus({ port: 8080 });
    await expect(c.allowLanFirewall({ port: 8080, tlsPort: 8443 })).resolves.toEqual({ api: true });
    expect(broker.requests).toEqual([
      { id: 1, command: "firewall_status", port: 8080 },
      { id: 2, command: "firewall_allow_lan", port: 8080, tlsPort: 8443 },
    ]);
    for (const bad of [{ port: 0 }, { port: 65_536 }, { port: 1.5 }, { port: 8080, tlsPort: -1 }]) {
      expect((await rejection(c.allowLanFirewall(bad))).code).toBe("invalid_params");
    }
    expect(broker.requests).toHaveLength(2);
  });

  it("requestUpdateApply sends only the target version and the daemon PID (no path, URL or executable)", async () => {
    const broker = await startBroker((req) => ({
      id: req["id"],
      ok: true,
      result: { accepted: true, runId: "r1", updaterPid: 77 },
    }));
    const c = client(broker.path);
    await expect(c.requestUpdateApply({ version: "0.3.0", pid: 4242 })).resolves.toEqual({
      accepted: true,
      runId: "r1",
      updaterPid: 77,
    });
    expect(broker.requests[0]).toEqual({ id: 1, command: "update_apply", version: "0.3.0", pid: 4242 });
  });

  it("maps broker error responses (unknown command, not_supported, id-less errors) to BrokerError codes", async () => {
    const broker = await startBroker((req) =>
      req["command"] === "vpn_status"
        ? { id: null, ok: false, error: { code: "request_too_large", message: "too large" } }
        : req["command"] === "firewall_status"
          ? {
              id: req["id"],
              ok: false,
              error: { code: "method_not_found", message: "Unknown or missing broker command." },
            }
          : defaultReply(req),
    );
    const c = client(broker.path);
    expect((await rejection(c.getFirewallStatus())).code).toBe("method_not_found");
    expect((await rejection(c.vpnStatus())).code).toBe("request_too_large");
    const err = await rejection(c.requestUpdateApply({ version: "1.2.3", pid: 10 }));
    expect(err.code).toBe("not_supported");
    expect(isBrokerUnreachable(err)).toBe(false);
  });

  it("processes requests strictly one after another (the broker serves few pipe instances)", async () => {
    let inflight = 0;
    let maxInflight = 0;
    const broker = await startBroker((req) => (socket) => {
      inflight++;
      maxInflight = Math.max(maxInflight, inflight);
      setTimeout(() => {
        inflight--;
        socket.write(`${JSON.stringify(defaultReply(req))}\n`);
      }, 15);
    });
    const c = client(broker.path);
    const results = await Promise.all([c.ping(), c.vpnStatus(), c.ping(), c.getFirewallStatus()]);
    expect(results).toHaveLength(4);
    expect(maxInflight).toBe(1);
    expect(broker.requests.map((r) => r["id"])).toEqual([1, 2, 3, 4]);
  });
});

describe("NamedPipeBrokerClient: validation and limits", () => {
  it("rejects unknown commands and invalid fields locally, without talking to the broker", async () => {
    const broker = await startBroker(defaultReply);
    const c = client(broker.path);
    expect((await rejection(c.send("rm_rf", {}))).code).toBe("method_not_found");
    expect((await rejection(c.vpnConnect("de; shutdown /s"))).code).toBe("invalid_params");
    expect((await rejection(c.vpnConnect("-flag"))).code).toBe("invalid_params");
    expect((await rejection(c.vpnConnect("x".repeat(65)))).code).toBe("invalid_params");
    expect((await rejection(c.requestUpdateApply())).code).toBe("invalid_params");
    for (const bad of [
      { version: "v1.2.3", pid: 1 },
      { version: "1.2.3-beta.1", pid: 1 },
      { version: "1.2", pid: 1 },
      { version: "1.2.3 && calc", pid: 1 },
      { version: "C:\\u\\p.exe", pid: 1 },
      { version: "1.2.3", pid: 0 },
      { version: "1.2.3", pid: -5 },
      { version: "1.2.3", pid: 1.5 },
      { version: "1.2.3", pid: 2 ** 31 },
    ]) {
      expect((await rejection(c.requestUpdateApply(bad))).code).toBe("invalid_params");
    }
    expect((await rejection(c.getServiceStatus("Spooler"))).code).toBe("not_supported");
    expect(broker.requests).toEqual([]);
  });

  it("refuses requests above the broker's 16 KiB line limit", async () => {
    const broker = await startBroker(defaultReply);
    const c = client(broker.path);
    const huge = "a".repeat(BROKER_MAX_REQUEST_BYTES);
    expect((await rejection(c.send("vpn_connect", { profile: huge }))).code).toBe("request_too_large");
    expect(broker.requests).toEqual([]);
  });

  it("drops oversized response lines (1 MiB guard) and stays usable", async () => {
    let first = true;
    const broker = await startBroker((req) => {
      if (first) {
        first = false;
        // 1 MiB + 1 KiB of garbage without a newline in sight.
        return (socket) => socket.write(Buffer.alloc(1024 * 1024 + 1024, 0x61));
      }
      return defaultReply(req);
    });
    const c = client(broker.path);
    expect((await rejection(c.ping())).code).toBe("response_too_large");
    await expect(c.ping()).resolves.toMatchObject({ service: BROKER_SERVICE_NAME });
  });

  it("honours a smaller maxLineBytes", async () => {
    const broker = await startBroker((req) => ({ ...(defaultReply(req) as object), padding: "x".repeat(4096) }));
    const c = client(broker.path, { maxLineBytes: 1024 });
    expect((await rejection(c.ping())).code).toBe("response_too_large");
  });

  it("reports malformed responses and mismatched ids as protocol errors", async () => {
    let n = 0;
    const broker = await startBroker((req) => {
      n++;
      if (n === 1) return "this is not json\n";
      if (n === 2) return { id: 999, ok: true, result: serviceStatus };
      if (n === 3) return { id: req["id"], result: serviceStatus };
      return { id: req["id"], ok: true, result: { nope: true } };
    });
    const c = client(broker.path);
    for (let i = 0; i < 4; i++) expect((await rejection(c.ping())).code).toBe("protocol_error");
  });
});

describe("NamedPipeBrokerClient: graceful degradation", () => {
  it("a missing pipe is 'unavailable' – never a crash", async () => {
    const c = client(socketPath());
    const err = await rejection(c.ping());
    expect(err.code).toBe("unavailable");
    expect(isBrokerUnreachable(err)).toBe(true);
    await expect(c.isAvailable()).resolves.toBe(false);
    expect((await rejection(c.vpnConnect("nordlynx-germany"))).code).toBe("unavailable");
  });

  it("maps denied access to 'permission_denied'", async () => {
    const c = client("\\\\.\\pipe\\denied", {
      connect: () => {
        const s = new net.Socket();
        process.nextTick(() =>
          s.emit("error", Object.assign(new Error("connect EACCES \\\\.\\pipe\\denied"), { code: "EACCES" })),
        );
        return s;
      },
    });
    const err = await rejection(c.ping());
    expect(err.code).toBe("permission_denied");
    expect(isBrokerUnreachable(err)).toBe(true);
  });

  it("a throwing socket factory is reported, not thrown", async () => {
    const c = client("x", {
      connect: () => {
        throw Object.assign(new Error("boom"), { code: "ENOENT" });
      },
    });
    expect((await rejection(c.ping())).code).toBe("unavailable");
  });

  it("times out when the broker never answers", async () => {
    const broker = await startBroker(() => null);
    const c = client(broker.path, { requestTimeoutMs: 80 });
    const started = Date.now();
    expect((await rejection(c.vpnStatus())).code).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(1500);
    // isAvailable() uses its own (short) probe timeout and simply says false.
    const probe = client(broker.path, { probeTimeoutMs: 50 });
    await expect(probe.isAvailable()).resolves.toBe(false);
  });

  it("a connection closed without a response is 'unavailable'", async () => {
    const broker = await startBroker(() => (socket) => socket.end());
    const c = client(broker.path);
    expect((await rejection(c.ping())).code).toBe("unavailable");
  });

  it("close() aborts pending requests and rejects later calls", async () => {
    const broker = await startBroker(() => null);
    const c = client(broker.path, { requestTimeoutMs: 5000 });
    const pending = c.ping();
    const queued = c.vpnStatus();
    await new Promise((r) => setTimeout(r, 30));
    await c.close();
    expect((await rejection(pending)).code).toBe("closed");
    expect((await rejection(queued)).code).toBe("closed");
    expect((await rejection(c.ping())).code).toBe("closed");
    await expect(c.isAvailable()).resolves.toBe(false);
    await c.close(); // idempotent
  });
});

describe("SimulatedBrokerClient", () => {
  it("is deterministic and keeps the VPN profile in memory", async () => {
    const b = new SimulatedBrokerClient();
    await expect(b.isAvailable()).resolves.toBe(true);
    await expect(b.ping()).resolves.toEqual({
      service: BROKER_SERVICE_NAME,
      version: "0.0.0-simulated",
      mode: "simulated",
      uptimeSeconds: 0,
      commands: [...BROKER_COMMANDS],
    });
    await expect(b.vpnStatus()).resolves.toEqual({ connected: false, profile: null });
    await expect(b.vpnConnect("nordlynx-germany")).resolves.toEqual({ connected: true, profile: "nordlynx-germany" });
    expect(b.activeProfile).toBe("nordlynx-germany");
    await expect(b.vpnStatus()).resolves.toEqual({ connected: true, profile: "nordlynx-germany" });
    await expect(b.vpnDisconnect()).resolves.toEqual({ connected: false, profile: null });
    await expect(b.getFirewallStatus()).resolves.toMatchObject({ enabled: true });
    await expect(b.requestUpdateApply({ version: "0.3.0", pid: 4242 })).resolves.toMatchObject({ accepted: true });
    expect(b.calls.at(-1)).toEqual({ command: "update_apply", fields: { version: "0.3.0", pid: 4242 } });
    expect(b.calls.map((c) => c.command)).toEqual([
      "service_status",
      "vpn_status",
      "vpn_connect",
      "vpn_status",
      "vpn_disconnect",
      "firewall_status",
      "update_apply",
    ]);
  });

  it("validates like the real broker and can be switched off / limited", async () => {
    const b = new SimulatedBrokerClient({ unsupported: ["firewall_status"] });
    expect((await rejection(b.vpnConnect("bad profile"))).code).toBe("invalid_params");
    expect((await rejection(b.getFirewallStatus())).code).toBe("not_supported");
    expect((await rejection(b.getServiceStatus("Other"))).code).toBe("not_supported");
    b.setAvailable(false);
    await expect(b.isAvailable()).resolves.toBe(false);
    const err = await rejection(b.ping());
    expect(err.code).toBe("unavailable");
    expect(isBrokerUnreachable(err)).toBe(true);
    b.setAvailable(true);
    await b.close();
    expect((await rejection(b.ping())).code).toBe("closed");
  });
});
