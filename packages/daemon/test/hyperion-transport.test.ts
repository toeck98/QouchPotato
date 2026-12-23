import { afterEach, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import {
  HttpHyperionTransport,
  HyperionAmbilightService,
  HyperionError,
  StateStore,
  WebSocketHyperionTransport,
  grabberComponentNames,
  loadConfig,
  parseEffects,
  parseServerInfo,
  toWebSocketUrl,
  type QouchPotatoConfig,
} from "../src/index.js";

const CONFIG_PATH = fileURLToPath(new URL("../../../config/default.yaml", import.meta.url));

interface Received {
  conn: number;
  body: Record<string, any>;
}

/** Minimal Hyperion WebSocket double: one session per connection, `instance/switchTo` is per session. */
class FakeHyperionWs {
  readonly wss: WebSocketServer;
  readonly received: Received[] = [];
  readonly sockets: WebSocket[] = [];
  readonly sessionInstance = new Map<number, number>();
  components: { name: string; enabled: boolean }[] = [
    { name: "ALL", enabled: true },
    { name: "LEDDEVICE", enabled: true },
    { name: "SYSTEMGRABBER", enabled: true },
  ];
  effects: unknown[] = [{ name: "Knight rider" }, { name: "Rainbow swirl" }];
  rejectLogin = false;
  private conns = 0;
  readonly headers: Record<string, string | string[] | undefined>[] = [];

  private constructor(wss: WebSocketServer) {
    this.wss = wss;
    wss.on("connection", (ws, req) => {
      const conn = ++this.conns;
      this.headers.push(req.headers);
      this.sockets.push(ws);
      ws.on("message", (raw) => {
        const body = JSON.parse(raw.toString()) as Record<string, any>;
        this.received.push({ conn, body });
        const reply = (extra: object = {}, success = true) =>
          ws.send(JSON.stringify({ command: body.command, success, tan: body.tan, ...extra }));
        if (body.command === "authorize") return reply({ error: "bad token" }, !this.rejectLogin);
        if (body.command === "instance") {
          this.sessionInstance.set(conn, body.instance);
          return reply();
        }
        if (body.command === "serverinfo") {
          ws.send(JSON.stringify({ command: "components-update", data: {} })); // unsolicited broadcast
          return reply({
            info: {
              components: this.components,
              effects: this.effects,
              adjustment: [{ brightness: 55 }],
              priorities: [],
            },
          });
        }
        reply();
      });
    });
  }

  static async start(): Promise<FakeHyperionWs> {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => wss.once("listening", () => r()));
    return new FakeHyperionWs(wss);
  }

  get url(): string {
    return `ws://127.0.0.1:${(this.wss.address() as AddressInfo).port}/`;
  }

  get httpUrl(): string {
    return `http://127.0.0.1:${(this.wss.address() as AddressInfo).port}/json-rpc`;
  }

  commands(conn?: number): string[] {
    return this.received.filter((r) => conn === undefined || r.conn === conn).map((r) => r.body.command);
  }

  /** Drops all client connections (simulates a Hyperion restart / network loss). */
  dropClients(): void {
    for (const s of this.sockets.splice(0)) s.terminate();
  }

  async stop(): Promise<void> {
    this.dropClients();
    await new Promise<void>((r) => this.wss.close(() => r()));
  }
}

const until = async (cond: () => boolean, timeoutMs = 3000): Promise<void> => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 10));
  }
};

function config(overrides: Partial<QouchPotatoConfig["hyperion"]> = {}): QouchPotatoConfig {
  const base = loadConfig({ path: CONFIG_PATH });
  return { ...base, hyperion: { ...base.hyperion, enabled: true, ...overrides } };
}

describe("Hyperion helpers", () => {
  it("derives the WebSocket URL from json_rpc_url", () => {
    expect(toWebSocketUrl("http://192.168.1.5:8090/json-rpc")).toBe("ws://192.168.1.5:8090/");
    expect(toWebSocketUrl("https://hyperion.lan/json-rpc")).toBe("wss://hyperion.lan/");
    expect(toWebSocketUrl("http://h:8090/custom")).toBe("ws://h:8090/custom");
  });

  it("detects grabber components dynamically (Hyperion.NG vs HyperHDR)", () => {
    expect(
      grabberComponentNames({
        components: [
          { name: "ALL", enabled: true },
          { name: "GRABBER", enabled: false },
          { name: "V4L", enabled: true },
          { name: "SYSTEMGRABBER", enabled: true },
          { name: "FLATBUFSERVER", enabled: true },
        ],
      }),
    ).toEqual(["GRABBER", "V4L", "SYSTEMGRABBER"]);
    expect(grabberComponentNames({})).toEqual([]);
    for (const name of ["GRABBER", "SYSTEMGRABBER", "VIDEOGRABBER", "V4L"]) {
      expect(
        parseServerInfo({
          components: [
            { name: "ALL", enabled: true },
            { name, enabled: true },
          ],
        }).grabber_active,
      ).toBe(true);
    }
    expect(parseServerInfo({ components: [{ name: "SYSTEMGRABBER", enabled: false }] }).grabber_active).toBe(false);
  });

  it("parses serverinfo.effects (objects or strings, de-duplicated)", () => {
    expect(parseEffects([{ name: "A" }, "B", { name: "A" }, { nope: 1 }, { name: " " }])).toEqual(["A", "B"]);
    expect(parseEffects(undefined)).toEqual([]);
    expect(parseServerInfo({ effects: [{ name: "Aurora" }] }).effects).toEqual(["Aurora"]);
  });
});

describe("WebSocketHyperionTransport", () => {
  let server: FakeHyperionWs;
  const cleanups: (() => void)[] = [];

  afterEach(async () => {
    for (const c of cleanups.splice(0)) c();
    await server?.stop();
  });

  async function make(
    cfg: Partial<QouchPotatoConfig["hyperion"]> = {},
    deps: { reconnectDelayMs?: number } = { reconnectDelayMs: 20 },
  ) {
    server = await FakeHyperionWs.start();
    const state = new StateStore();
    const service = new HyperionAmbilightService(config({ ...cfg, json_rpc_url: server.httpUrl }), {
      state,
      requestTimeoutMs: 1000,
      ...deps,
    });
    const errors: Error[] = [];
    service.on("hyperion_error", (e) => errors.push(e));
    cleanups.push(() => service.dispose());
    return { service, state, errors };
  }

  it("is the default transport and reads serverinfo over one persistent connection", async () => {
    const { service, state } = await make();
    expect(service.transportKind).toBe("websocket");
    await service.refreshStatus();
    await service.refreshStatus();
    await service.refreshStatus();
    expect(server.wss.clients.size).toBe(1);
    expect(new Set(server.received.map((r) => r.conn))).toEqual(new Set([1]));
    expect(state.getState().ambilight).toMatchObject({ reachable: true, brightness: 55, grabber_active: true });
  });

  it("stores the effect list of serverinfo in state.ambilight.effects", async () => {
    const { service, state } = await make();
    await service.refreshStatus();
    expect(state.getState().ambilight.effects).toEqual(["Knight rider", "Rainbow swirl"]);
    server.effects = [{ name: "Aurora" }];
    await service.refreshStatus();
    expect(state.getState().ambilight.effects).toEqual(["Aurora"]);
  });

  it("selects the configured instance once per session and again after a reconnect", async () => {
    const { service } = await make({ instance: 2 });
    await service.refreshStatus();
    await service.refreshStatus();
    expect(server.received.filter((r) => r.body.command === "instance")).toHaveLength(1);
    expect(server.received[0]!.body).toMatchObject({ command: "instance", subcommand: "switchTo", instance: 2 });
    expect(server.received[1]!.body.command).toBe("serverinfo"); // session setup precedes the first command

    server.dropClients();
    await until(() => server.sessionInstance.has(2)); // transport reconnects on its own and re-selects
    expect(server.sessionInstance.get(2)).toBe(2);
    await service.refreshStatus();
    expect(server.commands(2)).toEqual(["instance", "serverinfo"]);
  });

  it("does not switch the instance for the default instance 0", async () => {
    const { service } = await make({ instance: 0 });
    await service.refreshStatus();
    expect(server.commands()).toEqual(["serverinfo"]);
  });

  it("authorizes the session with the configured token", async () => {
    const { service } = await make({ token: "s3cret" });
    await service.refreshStatus();
    expect(server.commands()).toEqual(["authorize", "serverinfo"]);
    expect(server.received[0]!.body).toMatchObject({ subcommand: "login", token: "s3cret" });
    expect(server.headers[0]!.authorization).toBe("token s3cret");
  });

  it("reports a rejected login as unreachable/rpc_error and keeps the state unreachable", async () => {
    const { service, state, errors } = await make({ token: "bad" });
    server.rejectLogin = true;
    await expect(service.refreshStatus()).resolves.toBeNull();
    expect(state.getState().ambilight.reachable).toBe(false);
    expect(errors[0]).toBeInstanceOf(HyperionError);
  });

  it("uses the grabber component names reported by serverinfo for ambilight mode (HyperHDR)", async () => {
    const { service } = await make();
    await service.refreshStatus();
    await service.setMode("ambilight");
    const components = server.received
      .filter((r) => r.body.command === "componentstate")
      .map((r) => `${r.body.componentstate.component}=${r.body.componentstate.state}`);
    expect(components).toEqual(["ALL=true", "LEDDEVICE=true", "SYSTEMGRABBER=true"]);
  });

  it("falls back to GRABBER when serverinfo lists no grabber component", async () => {
    const { service } = await make();
    server.components = [
      { name: "ALL", enabled: true },
      { name: "LEDDEVICE", enabled: true },
    ];
    await service.refreshStatus();
    await service.setMode("ambilight");
    expect(
      server.received.filter((r) => r.body.command === "componentstate").map((r) => r.body.componentstate.component),
    ).toEqual(["ALL", "LEDDEVICE", "GRABBER"]);
  });

  it("reconnects automatically with backoff after the connection was lost", async () => {
    const { service, state } = await make();
    await service.refreshStatus();
    server.dropClients();
    await until(() => server.sockets.length === 1); // background reconnect, no request needed
    await service.refreshStatus();
    expect(state.getState().ambilight.reachable).toBe(true);
    expect(new Set(server.received.map((r) => r.conn)).size).toBe(2);
  });

  it("keeps retrying with backoff while the server is down and recovers when it is back", async () => {
    server = await FakeHyperionWs.start();
    const port = (server.wss.address() as AddressInfo).port;
    const errors: Error[] = [];
    let connects = 0;
    const t = new WebSocketHyperionTransport({
      url: server.url,
      token: "",
      timeoutMs: 500,
      reconnectDelayMs: 10,
      maxReconnectDelayMs: 40,
      onError: (e) => errors.push(e),
      onConnected: () => connects++,
    });
    cleanups.push(() => t.close());
    await t.request({ command: "serverinfo" });
    expect(connects).toBe(1);
    await server.stop();
    await until(() => errors.length >= 3); // background attempts fail while nothing listens
    const revived = await new Promise<WebSocketServer>((resolve, reject) => {
      const w: WebSocketServer = new WebSocketServer({ host: "127.0.0.1", port }, () => resolve(w));
      w.once("error", reject);
    });
    cleanups.push(() => revived.close());
    await until(() => connects === 2, 4000);
    expect(revived.clients.size).toBe(1);
    server = await FakeHyperionWs.start(); // so afterEach has something to stop
  });

  it("fails fast (unreachable) when nothing listens and never throws out of refreshStatus", async () => {
    const { service, state } = await make();
    await server.stop();
    await expect(service.refreshStatus()).resolves.toBeNull();
    expect(state.getState().ambilight.reachable).toBe(false);
    server = await FakeHyperionWs.start(); // so afterEach has something to stop
  });

  it("stop()/dispose() close the socket and cancel reconnect timers", async () => {
    const { service } = await make();
    await service.refreshStatus();
    expect(server.wss.clients.size).toBe(1);
    service.stop();
    await until(() => server.wss.clients.size === 0);
    await new Promise((r) => setTimeout(r, 120)); // longer than the reconnect delay
    expect(server.wss.clients.size).toBe(0);
    service.dispose();
    await expect(service.rpc({ command: "serverinfo" })).rejects.toMatchObject({ code: "disposed" });
  });

  it("times out a request that never gets an answer", async () => {
    server = await FakeHyperionWs.start();
    server.wss.removeAllListeners("connection");
    server.wss.on("connection", () => {
      /* never answers */
    });
    const t = new WebSocketHyperionTransport({ url: server.url, token: "", timeoutMs: 80 });
    cleanups.push(() => t.close());
    await expect(t.request({ command: "serverinfo" })).rejects.toMatchObject({ code: "unreachable" });
  });
});

describe("HTTP fallback transport", () => {
  it("is selected when a fetch implementation is injected and stays fully functional", async () => {
    const calls: Record<string, any>[] = [];
    const fetchImpl = async (_url: string, init?: RequestInit): Promise<Response> => {
      const body = JSON.parse(String(init?.body));
      calls.push(body);
      return new Response(
        JSON.stringify({
          success: true,
          info: {
            components: [
              { name: "ALL", enabled: true },
              { name: "LEDDEVICE", enabled: true },
              { name: "VIDEOGRABBER", enabled: true },
            ],
            effects: [{ name: "Http Effect" }],
          },
        }),
      );
    };
    const state = new StateStore();
    const service = new HyperionAmbilightService(config({ instance: 1 }), { state, fetch: fetchImpl });
    expect(service.transportKind).toBe("http");
    await service.refreshStatus();
    await service.refreshStatus();
    expect(calls.map((c) => c.command)).toEqual(["instance", "serverinfo", "serverinfo"]);
    expect(state.getState().ambilight.effects).toEqual(["Http Effect"]);
    expect(state.getState().ambilight.grabber_active).toBe(true);
    service.dispose();
  });

  it("can be forced explicitly and maps failures to HyperionError", async () => {
    const t = new HttpHyperionTransport({
      url: "http://127.0.0.1:1/json-rpc",
      token: "",
      fetch: () => Promise.reject(new TypeError("fetch failed")),
    });
    await expect(t.request({ command: "serverinfo" })).rejects.toMatchObject({ code: "unreachable" });
    const state = new StateStore();
    const service = new HyperionAmbilightService(config(), { state, transport: "http" });
    expect(service.transportKind).toBe("http");
    service.dispose();
  });
});
