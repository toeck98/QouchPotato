/**
 * PR 09: protocol v2 on the daemon side – persistent instance id, GET /api/v1/capabilities and the WebSocket v2
 * negotiation (HELLO/HELLO_ACK/SUBSCRIBE/SNAPSHOT/PATCH/REQUEST/RESPONSE/EVENT/BYE) next to unchanged v1 clients.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  applyJsonPatch,
  capabilitiesResponseSchema,
  diagnosticsReportSchema,
  serverMessageSchema,
} from "@qouchpotato/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  DaemonApiServer,
  FileSecretStore,
  INSTANCE_ID_FILE_NAME,
  StateStore,
  bootstrapDaemon,
  createDaemon,
  isInstanceId,
  loadConfig,
  loadOrCreateInstanceId,
  type DaemonApiDeps,
  type QouchPotatoDaemon,
} from "../src/index.js";

// Low-entropy, runtime-built test credential (never a realistic secret in the git history).
const TOKEN = ["proto", "v2", "test"].join("-");
const AUTH = { authorization: `Bearer ${TOKEN}` };
const INSTANCE = "11111111-1111-4111-8111-111111111111";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "qp-proto-v2-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function makeDeps() {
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
    identity: { instanceId: INSTANCE, installMode: "user" as const },
  };
}

// ---------------------------------------------------------------------------
// WebSocket test client
// ---------------------------------------------------------------------------

interface Client {
  ws: WebSocket;
  messages: any[];
  closed: Promise<{ code: number; reason: string }>;
  send(msg: unknown): void;
  next(predicate?: (m: any) => boolean): Promise<any>;
}

function connect(url: string, headers: Record<string, string> = AUTH): Promise<Client> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const messages: any[] = [];
    const waiters: { pred: (m: any) => boolean; res: (m: any) => void }[] = [];
    const closed = new Promise<{ code: number; reason: string }>((res) =>
      ws.on("close", (code, reason) => res({ code, reason: reason.toString() })),
    );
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
        messages,
        closed,
        send: (msg) => ws.send(typeof msg === "string" ? msg : JSON.stringify(msg)),
        next(pred = () => true) {
          const i = messages.findIndex(pred);
          if (i >= 0) return Promise.resolve(messages.splice(i, 1)[0]);
          return new Promise((res, rej) => {
            const t = setTimeout(() => rej(new Error("timeout waiting for ws message")), 2000);
            waiters.push({ pred, res: (m) => (clearTimeout(t), res(m)) });
          });
        },
      }),
    );
  });
}

const settle = () => new Promise((r) => setTimeout(r, 50));
const ofType = (type: string) => (m: any) => m.type === type;

// ---------------------------------------------------------------------------
// instance id
// ---------------------------------------------------------------------------

describe("instance id", () => {
  it("is generated once, stored atomically and reused", async () => {
    const file = path.join(dir, "state", INSTANCE_ID_FILE_NAME);
    const first = await loadOrCreateInstanceId(file);
    expect(first.source).toBe("generated");
    expect(isInstanceId(first.id)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(`${first.id}\n`);
    const second = await loadOrCreateInstanceId(file);
    expect(second).toEqual({ id: first.id, source: "file", warnings: [] });
  });

  it("replaces an invalid file and falls back to an ephemeral id when it cannot be written", async () => {
    const file = path.join(dir, INSTANCE_ID_FILE_NAME);
    writeFileSync(file, "not-a-uuid\n");
    const replaced = await loadOrCreateInstanceId(file);
    expect(replaced.source).toBe("generated");
    expect(replaced.warnings.join()).toContain("invalid instance id");
    expect(readFileSync(file, "utf8").trim()).toBe(replaced.id);

    // A regular file where the parent directory should be: mkdir/write fail → ephemeral id, no throw.
    const blocked = path.join(dir, "blocker");
    writeFileSync(blocked, "x");
    const ephemeral = await loadOrCreateInstanceId(path.join(blocked, "state", INSTANCE_ID_FILE_NAME));
    expect(ephemeral.source).toBe("ephemeral");
    expect(isInstanceId(ephemeral.id)).toBe(true);
  });

  const bootOptions = (store?: FileSecretStore) => {
    const base = loadConfig();
    return {
      config: {
        ...base,
        server: { ...base.server, host: "127.0.0.1", port: 0, auth_token: TOKEN },
        cec: { ...base.cec, enabled: false },
        hyperion: { ...base.hyperion, enabled: false },
        mqtt: { ...base.mqtt, enabled: false },
        vpn: { ...base.vpn, mode: "nordvpn_cli" as const },
      },
      simulate: true,
      autoLaunch: false,
      staticUi: {},
      dataDir: path.join(dir, "data"),
      env: {},
      logger: { info() {}, warn() {}, error() {} },
      ...(store ? { secretStore: store } : {}),
    };
  };

  it("bootstrapDaemon persists it in <dataDir>/state/instance-id and reuses it across restarts", async () => {
    const daemons: QouchPotatoDaemon[] = [];
    try {
      const store = () => new FileSecretStore(path.join(dir, "data", "secrets"));
      const first = await bootstrapDaemon(bootOptions(store()));
      daemons.push(first);
      const file = path.join(dir, "data", "state", INSTANCE_ID_FILE_NAME);
      expect(readFileSync(file, "utf8").trim()).toBe(first.instanceId);
      const info = await first.start();
      const caps = (await (await fetch(`${info.url}/api/v1/capabilities`, { headers: AUTH })).json()) as any;
      expect(caps.instance_id).toBe(first.instanceId);
      const diag = (await (await fetch(`${info.url}/api/v1/diagnostics`, { headers: AUTH })).json()) as any;
      expect(diag.diagnostics.instance_id).toBe(first.instanceId);
      expect(diagnosticsReportSchema.safeParse(diag.diagnostics).success).toBe(true);
      await first.stop();

      const second = await bootstrapDaemon(bootOptions(store()));
      daemons.push(second);
      expect(second.instanceId).toBe(first.instanceId);
    } finally {
      await Promise.all(daemons.map((d) => d.stop()));
    }
  });

  it("is ephemeral (nothing written) with the memory-only secret store of simulate runs", async () => {
    const a = await bootstrapDaemon(bootOptions());
    const b = await bootstrapDaemon(bootOptions());
    try {
      expect(a.secrets.backend).toBe("memory");
      expect(isInstanceId(a.instanceId)).toBe(true);
      expect(b.instanceId).not.toBe(a.instanceId);
      expect(existsSync(path.join(dir, "data", "state", INSTANCE_ID_FILE_NAME))).toBe(false);
    } finally {
      await Promise.all([a.stop(), b.stop()]);
    }
  });

  it("createDaemon() reuses a stored id, persists a new one on start() and accepts an injected one", async () => {
    const opts = { ...bootOptions(new FileSecretStore(path.join(dir, "data", "secrets"))) };
    const fresh = createDaemon(opts);
    const file = path.join(dir, "data", "state", INSTANCE_ID_FILE_NAME);
    expect(existsSync(file)).toBe(false); // no side effects before start()
    await fresh.start();
    await fresh.stop();
    expect(readFileSync(file, "utf8").trim()).toBe(fresh.instanceId);

    const again = createDaemon(opts);
    expect(again.instanceId).toBe(fresh.instanceId);
    await again.stop();

    const injected = createDaemon({ ...opts, instanceId: INSTANCE });
    expect(injected.instanceId).toBe(INSTANCE);
    expect(injected.api.capabilities().instance_id).toBe(INSTANCE);
    await injected.stop();
  });
});

// ---------------------------------------------------------------------------
// GET /api/v1/capabilities
// ---------------------------------------------------------------------------

describe("GET /api/v1/capabilities", () => {
  let api: DaemonApiServer;
  afterEach(async () => {
    await api.close();
  });

  it("requires the API token like every /api/v1 route", async () => {
    api = new DaemonApiServer(
      { server: { host: "127.0.0.1", port: 0, auth_token: TOKEN } },
      makeDeps() as unknown as DaemonApiDeps,
    );
    const res = await api.app.inject({ method: "GET", url: "/api/v1/capabilities" });
    expect(res.statusCode).toBe(401);
  });

  it("reports protocol v2, the instance id, install mode, pairing on (PR 10) and the other flags off", async () => {
    api = new DaemonApiServer(
      { server: { host: "127.0.0.1", port: 0, auth_token: TOKEN } },
      makeDeps() as unknown as DaemonApiDeps,
    );
    const res = await api.app.inject({ method: "GET", url: "/api/v1/capabilities", headers: AUTH });
    expect(res.statusCode).toBe(200);
    const body = capabilitiesResponseSchema.parse(res.json());
    expect(body).toEqual({
      protocol_version: 2,
      instance_id: INSTANCE,
      version: expect.stringMatching(/^\d+\.\d+\.\d+/),
      install_mode: "user",
      platform: process.platform,
      auth_required: true,
      features: {
        pairing: true,
        self_update: false,
        broker: false,
        trailers: false,
        immich: false,
        ambient: false,
        ytmusic: false,
        twitch: false,
      },
    });
  });

  it("reports auth_required: false only with the explicit insecure opt-out", async () => {
    api = new DaemonApiServer(
      { server: { host: "127.0.0.1", port: 0, allow_insecure_no_auth: true } },
      makeDeps() as unknown as DaemonApiDeps,
    );
    const res = await api.app.inject({ method: "GET", url: "/api/v1/capabilities" });
    expect(res.json().auth_required).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// WebSocket v2
// ---------------------------------------------------------------------------

describe("WebSocket protocol v2", () => {
  let deps: ReturnType<typeof makeDeps>;
  let api: DaemonApiServer;
  let wsUrl: string;
  const clients: Client[] = [];

  const open = async (headers?: Record<string, string>) => {
    const c = await connect(wsUrl, headers);
    clients.push(c);
    return c;
  };

  /** Connects and completes HELLO → HELLO_ACK → SUBSCRIBE → SNAPSHOT. */
  const openV2 = async (topics?: string[]) => {
    const c = await open();
    expect((await c.next()).type).toBe("STATE_UPDATED"); // v1 greeting before negotiation
    c.send({ type: "HELLO", protocol_version: 2, client_name: "test", client_kind: "other" });
    const ack = await c.next();
    c.send({ type: "SUBSCRIBE", ...(topics ? { topics } : {}) });
    const snapshot = topics && !topics.includes("state") ? null : await c.next(ofType("SNAPSHOT"));
    return { c, ack, snapshot };
  };

  beforeEach(async () => {
    deps = makeDeps();
    api = new DaemonApiServer(
      { server: { host: "127.0.0.1", port: 0, auth_token: TOKEN } },
      deps as unknown as DaemonApiDeps,
    );
    const info = await api.start({ host: "127.0.0.1", port: 0 });
    wsUrl = `ws://127.0.0.1:${info.port}/ws`;
  });
  afterEach(async () => {
    for (const c of clients.splice(0)) c.ws.terminate();
    await api.close();
  });

  it("tells whether a launcher has rendered its first page (UI_READY)", async () => {
    const status = async () =>
      (await api.app.inject({ url: "/api/v1/apps/launcher", headers: { ...AUTH, host: "127.0.0.1" } })).json();
    expect(await status()).toEqual({ connected: false, ui_ready: false, window: "front" });

    const other = await open();
    await other.next();
    other.send({ type: "UI_READY" });
    expect(await other.next(ofType("ERROR"))).toMatchObject({ payload: { error: "hello_required" } });

    const launcher = await open();
    await launcher.next();
    launcher.send({ type: "HELLO", protocol_version: 2, client_kind: "launcher" });
    await launcher.next(ofType("HELLO_ACK"));
    expect(await status()).toEqual({ connected: true, ui_ready: false, window: "front" });
    launcher.send({ type: "UI_READY" });
    await settle();
    expect(api.launcherUiReady()).toBe(true);

    launcher.ws.close();
    await launcher.closed;
    await settle();
    expect(api.launcherUiReady()).toBe(false);
  });

  it("negotiates v2: HELLO_ACK with capabilities, SUBSCRIBE → SNAPSHOT, then RFC 6902 PATCHes", async () => {
    const { c, ack, snapshot } = await openV2();
    expect(serverMessageSchema.parse(ack)).toEqual({
      type: "HELLO_ACK",
      protocol_version: 2,
      instance_id: INSTANCE,
      server_version: ack.capabilities.version,
      capabilities: api.capabilities(),
    });
    expect(serverMessageSchema.parse(snapshot).type).toBe("SNAPSHOT");
    expect(snapshot.state).toEqual(JSON.parse(JSON.stringify(deps.state.getState())));

    let doc = snapshot.state;
    let seq = snapshot.seq;
    deps.state.setActiveApp("youtube");
    deps.state.updateMedia({ state: "playing", title: "Trailer" });
    for (let i = 0; i < 2; i++) {
      const patch = serverMessageSchema.parse(await c.next()) as any;
      expect(patch.type).toBe("PATCH");
      expect(patch.base_seq).toBe(seq);
      expect(patch.seq).toBe(seq + 1);
      doc = applyJsonPatch(doc, patch.ops);
      seq = patch.seq;
    }
    expect(doc).toEqual(JSON.parse(JSON.stringify(deps.state.getState())));
    await settle();
    expect(c.messages.filter((m) => m.type === "STATE_UPDATED")).toEqual([]);
  });

  it("sends minimal ops (only the changed leaves)", async () => {
    const { c } = await openV2();
    deps.state.updateVpn({ connected: true, country: "Austria" });
    const patch = await c.next(ofType("PATCH"));
    expect(patch.ops).toEqual([
      { op: "replace", path: "/vpn/connected", value: true },
      { op: "replace", path: "/vpn/country", value: "Austria" },
    ]);
  });

  it("keeps v1 clients (no HELLO) on STATE_UPDATED next to v2 clients", async () => {
    const v1 = await open();
    expect((await v1.next()).type).toBe("STATE_UPDATED");
    const { c: v2 } = await openV2();
    deps.state.setActiveApp("steam");
    const legacy = await v1.next();
    expect(legacy).toEqual({ type: "STATE_UPDATED", payload: JSON.parse(JSON.stringify(deps.state.getState())) });
    expect((await v2.next()).type).toBe("PATCH");
    await settle();
    expect(v1.messages.filter((m) => ["PATCH", "SNAPSHOT", "HELLO_ACK", "BYE"].includes(m.type))).toEqual([]);
  });

  it("a re-SUBSCRIBE answers with a fresh SNAPSHOT (gap recovery)", async () => {
    const { c, snapshot } = await openV2();
    deps.state.setActiveApp("jellyfin");
    await c.next(ofType("PATCH"));
    c.send({ type: "SUBSCRIBE", topics: ["state", "events"] });
    const resync = await c.next(ofType("SNAPSHOT"));
    expect(resync.seq).toBe(snapshot.seq + 1);
    expect(resync.state.active_app).toBe("jellyfin");
  });

  it("without the state topic no SNAPSHOT/PATCH is sent", async () => {
    const { c } = await openV2(["events"]);
    deps.state.setActiveApp("steam");
    await settle();
    expect(c.messages.filter((m) => m.type === "PATCH" || m.type === "SNAPSHOT")).toEqual([]);
  });

  it("delivers UI commands as EVENT to v2 clients and as UI_COMMAND to v1 clients", async () => {
    const v1 = await open();
    await v1.next();
    const { c: v2 } = await openV2();
    expect(api.broadcastUiCommand("toggle_vpn_overlay")).toBe(2);
    expect(await v1.next()).toEqual({ type: "UI_COMMAND", payload: { command: "toggle_vpn_overlay" } });
    const event = serverMessageSchema.parse(await v2.next(ofType("EVENT"))) as any;
    expect(event).toMatchObject({ name: "ui_command", payload: { command: "toggle_vpn_overlay" } });
    expect(Number.isNaN(Date.parse(event.ts))).toBe(false);
  });

  it("answers REQUESTs with RESPONSE (ok, error, unknown method, invalid params)", async () => {
    const { c } = await openV2();
    c.send({ type: "REQUEST", id: "s", method: "state.get" });
    expect((await c.next(ofType("RESPONSE"))).result.active_app).toBe("launcher");
    c.send({ type: "REQUEST", id: 2, method: "apps.launch", params: { app: "youtube" } });
    expect(await c.next(ofType("RESPONSE"))).toMatchObject({ id: 2, ok: true, result: { app: "youtube" } });
    expect(deps.apps.launch).toHaveBeenCalledWith("youtube");
    c.send({ type: "REQUEST", id: "k", method: "input.key", params: { key: "UP" } });
    expect(await c.next(ofType("RESPONSE"))).toEqual({ type: "RESPONSE", id: "k", ok: true });
    expect(deps.input.routeKey).toHaveBeenCalledWith("UP");
    c.send({ type: "REQUEST", id: "x", method: "does.not.exist" });
    expect(await c.next(ofType("RESPONSE"))).toMatchObject({ id: "x", ok: false, error: { code: "unknown_method" } });
    c.send({ type: "REQUEST", id: "bad", method: "apps.launch", params: { app: "netflix" } });
    expect(await c.next(ofType("RESPONSE"))).toMatchObject({
      id: "bad",
      ok: false,
      error: { code: "validation_error" },
    });
    c.send({ type: "REQUEST", id: "caps", method: "capabilities.get" });
    expect((await c.next(ofType("RESPONSE"))).result).toEqual(api.capabilities());
  });

  it("v1 command messages keep working after the v2 handshake", async () => {
    const { c } = await openV2();
    c.send({ type: "INPUT_KEY", payload: { key: "BACK" } });
    await settle();
    expect(deps.input.routeKey).toHaveBeenCalledWith("BACK");
    expect(c.messages.filter((m) => m.type === "ERROR")).toEqual([]);
  });

  it("rejects invalid envelopes with ERROR without closing the socket or breaking the server", async () => {
    const c = await open();
    await c.next();
    c.send({ type: "SUBSCRIBE" });
    expect((await c.next(ofType("ERROR"))).payload.error).toBe("hello_required");
    c.send({ type: "REQUEST", id: 1, method: "state.get" });
    expect((await c.next(ofType("ERROR"))).payload.error).toBe("hello_required");
    c.send({ type: "HELLO" });
    expect((await c.next(ofType("ERROR"))).payload.error).toBe("validation_error");
    c.send({ type: "HELLO", protocol_version: "two" });
    expect((await c.next(ofType("ERROR"))).payload.error).toBe("validation_error");
    c.send({ type: "SUBSCRIBE", topics: "state" });
    expect((await c.next(ofType("ERROR"))).payload.error).toBe("hello_required");
    c.send("{not json");
    expect((await c.next(ofType("ERROR"))).payload.error).toBe("invalid_json");
    c.send({ type: "PATCH", ops: [] }); // server → client type sent by a client
    expect((await c.next(ofType("ERROR"))).payload.error).toBe("unknown_type");
    expect(c.ws.readyState).toBe(WebSocket.OPEN);

    // Still a working v1 connection, and v2 can be negotiated afterwards.
    deps.state.setActiveApp("steam");
    expect((await c.next(ofType("STATE_UPDATED"))).payload.active_app).toBe("steam");
    c.send({ type: "HELLO", protocol_version: 2 });
    expect((await c.next(ofType("HELLO_ACK"))).protocol_version).toBe(2);
    c.send({ type: "SUBSCRIBE", topics: ["state", "bogus-topic"] });
    expect((await c.next(ofType("SNAPSHOT"))).state.active_app).toBe("steam");
    expect(api.wsClientInfos()[0]?.topics).toEqual(new Set(["state"]));
  });

  it("answers PING with PONG", async () => {
    const { c } = await openV2();
    c.send({ type: "PING", ts: 42 });
    expect(await c.next(ofType("PONG"))).toEqual({ type: "PONG", ts: 42 });
  });

  it("negotiates down (v3 → v2), stays on v1 for protocol_version 1 and says BYE to version 0", async () => {
    const future = await open();
    await future.next();
    future.send({ type: "HELLO", protocol_version: 3 });
    expect((await future.next(ofType("HELLO_ACK"))).protocol_version).toBe(2);

    const legacy = await open();
    await legacy.next();
    legacy.send({ type: "HELLO", protocol_version: 1 });
    expect((await legacy.next(ofType("HELLO_ACK"))).protocol_version).toBe(1);
    deps.state.setActiveApp("youtube");
    expect((await legacy.next(ofType("STATE_UPDATED"))).payload.active_app).toBe("youtube");

    const ancient = await open();
    await ancient.next();
    ancient.send({ type: "HELLO", protocol_version: 0 });
    expect(await ancient.next(ofType("BYE"))).toMatchObject({ type: "BYE", reason: "protocol_mismatch" });
    expect((await ancient.closed).code).toBe(1002);
    expect(future.ws.readyState).toBe(WebSocket.OPEN);
  });

  it("closeWithBye() sends BYE to the selected v2 clients only and closes them", async () => {
    const v1 = await open();
    await v1.next();
    const { c: launcher } = await openV2();
    const remote = await open();
    await remote.next();
    remote.send({ type: "HELLO", protocol_version: 2, client_kind: "remote" });
    await remote.next(ofType("HELLO_ACK"));

    const n = await api.closeWithBye("token_revoked", {
      message: "pairing removed",
      filter: (c) => c.clientKind === "remote",
    });
    expect(n).toBe(1);
    expect(await remote.next(ofType("BYE"))).toEqual({
      type: "BYE",
      reason: "token_revoked",
      message: "pairing removed",
    });
    expect((await remote.closed).code).toBe(1008);
    expect(launcher.ws.readyState).toBe(WebSocket.OPEN);
    expect(v1.ws.readyState).toBe(WebSocket.OPEN);
  });

  it("stop() says BYE { reason: shutdown } to v2 clients and closes v1 clients", async () => {
    const v1 = await open();
    await v1.next();
    const { c: v2 } = await openV2();
    await api.stop();
    expect(await v2.next(ofType("BYE"))).toEqual({ type: "BYE", reason: "shutdown" });
    expect((await v2.closed).code).toBe(1001);
    await v1.closed;
    expect(v1.messages.filter((m) => m.type === "BYE")).toEqual([]);
  });

  it("keeps the security defaults: no token → 401 on the upgrade, oversized frames close with 1009", async () => {
    await expect(connect(wsUrl, {})).rejects.toThrow(/401/);
    const { c } = await openV2();
    c.ws.send("x".repeat(64 * 1024 + 1));
    // On Windows loopback the client may observe RST (1006) before the 1009 close frame
    // (same tolerance as api-security.test.ts); the server's maxPayload stays 64 KiB.
    expect([1009, 1006]).toContain((await c.closed).code);
  });
});
