/**
 * PR 12: PREVIEW_RELEASE / UI_ACK – the daemon asks connected launchers to release their previews before an app
 * starts and waits at most ~300 ms for the acknowledgement (v2 EVENT ui_command / v1 UI_COMMAND + request_id).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { clientMessageSchema, serverMessageSchema } from "@qouchpotato/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  createDaemon,
  DaemonApiServer,
  type DaemonApiDeps,
  loadConfig,
  type QouchPotatoDaemon,
  StateStore,
  UI_ACK_TIMEOUT_MS,
} from "../src/index.js";

const TOKEN = ["preview", "release", "test"].join("-");
const AUTH = { authorization: `Bearer ${TOKEN}` };

interface Client {
  ws: WebSocket;
  messages: any[];
  send(msg: unknown): void;
  next(predicate?: (m: any) => boolean, timeoutMs?: number): Promise<any>;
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
        messages,
        send: (msg) => ws.send(JSON.stringify(msg)),
        next(pred = () => true, timeoutMs = 2000) {
          const i = messages.findIndex(pred);
          if (i >= 0) return Promise.resolve(messages.splice(i, 1)[0]);
          return new Promise((res, rej) => {
            const t = setTimeout(() => rej(new Error("timeout waiting for ws message")), timeoutMs);
            waiters.push({ pred, res: (m) => (clearTimeout(t), res(m)) });
          });
        },
      }),
    );
  });
}

const isPreviewEvent = (m: any) =>
  m.type === "EVENT" && m.name === "ui_command" && m.payload?.command === "PREVIEW_RELEASE";
const settle = () => new Promise((r) => setTimeout(r, 50));

function makeDeps() {
  const state = new StateStore();
  return {
    state,
    apps: { launch: vi.fn(async (app: string) => ({ app, started: true, focused: true, pid: 1 })) },
    input: { routeKey: vi.fn(), sendText: vi.fn() },
    vpn: { connect: vi.fn(), disconnect: vi.fn() },
    ambilight: { enabled: true, applyState: vi.fn(), handleTvStandby: vi.fn(), handleTvWake: vi.fn() },
    cec: { powerOnTv: vi.fn(() => true), standbyTv: vi.fn(() => true) },
    power: { suspend: vi.fn(), reboot: vi.fn(), poweroff: vi.fn() },
  };
}

describe("UI_ACK protocol", () => {
  it("is a valid client message; PREVIEW_RELEASE pushes may carry a request_id", () => {
    expect(clientMessageSchema.safeParse({ type: "UI_ACK", request_id: "r-1" }).success).toBe(true);
    expect(
      clientMessageSchema.safeParse({ type: "UI_ACK", request_id: "r-1", command: "PREVIEW_RELEASE" }).success,
    ).toBe(true);
    expect(clientMessageSchema.safeParse({ type: "UI_ACK" }).success).toBe(false);
    expect(clientMessageSchema.safeParse({ type: "UI_ACK", request_id: "" }).success).toBe(false);
    expect(
      serverMessageSchema.safeParse({ type: "UI_COMMAND", payload: { command: "PREVIEW_RELEASE", request_id: "r-1" } })
        .success,
    ).toBe(true);
    expect(UI_ACK_TIMEOUT_MS).toBe(300);
  });
});

describe("DaemonApiServer.requestUiAck", () => {
  let api: DaemonApiServer;
  let url: string;
  const clients: Client[] = [];
  const open = async () => {
    const c = await connect(url);
    clients.push(c);
    await c.next((m) => m.type === "STATE_UPDATED");
    return c;
  };
  const openV2 = async (kind: string, topics?: string[]) => {
    const c = await open();
    c.send({ type: "HELLO", protocol_version: 2, client_kind: kind });
    await c.next((m) => m.type === "HELLO_ACK");
    c.send({ type: "SUBSCRIBE", ...(topics ? { topics } : {}) });
    if (!topics || topics.includes("state")) await c.next((m) => m.type === "SNAPSHOT");
    else await settle();
    return c;
  };

  beforeEach(async () => {
    api = new DaemonApiServer(
      { server: { host: "127.0.0.1", port: 0, auth_token: TOKEN } },
      makeDeps() as unknown as DaemonApiDeps,
    );
    const info = await api.start({ host: "127.0.0.1", port: 0 });
    url = `ws://127.0.0.1:${info.port}/ws`;
  });
  afterEach(async () => {
    for (const c of clients.splice(0)) c.ws.terminate();
    await api.close();
  });

  it("resolves right away when no launcher is connected", async () => {
    await openV2("remote");
    const t0 = Date.now();
    const r = await api.requestUiAck("PREVIEW_RELEASE");
    expect(r).toMatchObject({ sent: 0, acked: false });
    expect(Date.now() - t0).toBeLessThan(100);
  });

  it("v2 launcher: EVENT ui_command with request_id → UI_ACK resolves quickly", async () => {
    const launcher = await openV2("launcher");
    const remote = await openV2("remote");
    const pending = api.requestUiAck("PREVIEW_RELEASE", { requestId: "req-1", timeoutMs: 1000 });
    const ev = await launcher.next(isPreviewEvent);
    expect(serverMessageSchema.parse(ev)).toMatchObject({
      type: "EVENT",
      name: "ui_command",
      payload: { command: "PREVIEW_RELEASE", request_id: "req-1" },
    });
    launcher.send({ type: "UI_ACK", request_id: "req-1", command: "PREVIEW_RELEASE" });
    const r = await pending;
    expect(r).toMatchObject({ requestId: "req-1", sent: 1, acked: true });
    expect(r.elapsedMs).toBeLessThan(500);
    await settle();
    expect(remote.messages.some(isPreviewEvent)).toBe(false); // only launchers are asked
    expect(launcher.messages.some((m) => m.type === "ERROR")).toBe(false); // UI_ACK has no reply
  });

  it("v1 clients get UI_COMMAND { command, request_id } and may acknowledge as well", async () => {
    const legacy = await open();
    const pending = api.requestUiAck("PREVIEW_RELEASE", { timeoutMs: 1000, fadeMs: 800 });
    const cmd = await legacy.next((m) => m.type === "UI_COMMAND");
    expect(cmd.payload).toEqual({ command: "PREVIEW_RELEASE", request_id: expect.any(String), fade_ms: 800 });
    legacy.send({ type: "UI_ACK", request_id: cmd.payload.request_id });
    await expect(pending).resolves.toMatchObject({ sent: 1, acked: true });
  });

  it("times out after ~300 ms without an ack; foreign, wrong-command and unknown acks are ignored", async () => {
    const launcher = await openV2("launcher");
    const other = await openV2("launcher", ["state"]); // not subscribed to events → not targeted
    const t0 = Date.now();
    const pending = api.requestUiAck("PREVIEW_RELEASE", { requestId: "req-2" });
    await launcher.next(isPreviewEvent);
    other.send({ type: "UI_ACK", request_id: "req-2" }); // not a target
    launcher.send({ type: "UI_ACK", request_id: "req-2", command: "toggle_vpn_overlay" }); // wrong command
    launcher.send({ type: "UI_ACK", request_id: "unknown" });
    const r = await pending;
    expect(r).toMatchObject({ sent: 1, acked: false });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(280);
    expect(Date.now() - t0).toBeLessThan(1500);
    await settle();
    expect(launcher.messages.some((m) => m.type === "ERROR")).toBe(false);
  });

  it("an invalid UI_ACK is answered with ERROR (socket stays open)", async () => {
    const c = await openV2("launcher");
    c.send({ type: "UI_ACK" });
    const err = await c.next((m) => m.type === "ERROR");
    expect(err.payload.error).toBe("validation_error");
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
  });

  it("stop() resolves pending requests (acked: false)", async () => {
    await openV2("launcher");
    const pending = api.requestUiAck("PREVIEW_RELEASE", { timeoutMs: 5000 });
    await settle();
    await api.close();
    await expect(pending).resolves.toMatchObject({ acked: false });
  });

  it("rejects unknown UI commands", async () => {
    await expect(api.requestUiAck("format_c" as never)).rejects.toThrow(TypeError);
  });
});

describe("PREVIEW_RELEASE end to end (createDaemon, simulate)", () => {
  let dir: string;
  let daemon: QouchPotatoDaemon | null = null;
  const clients: Client[] = [];
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "qp-preview-"));
  });
  afterEach(async () => {
    for (const c of clients.splice(0)) c.ws.terminate();
    await daemon?.stop();
    daemon = null;
    rmSync(dir, { recursive: true, force: true });
  });

  const boot = async () => {
    const base = loadConfig();
    daemon = createDaemon({
      config: {
        ...base,
        server: { ...base.server, host: "127.0.0.1", port: 0, auth_token: TOKEN },
        apps: { ...base.apps, launcher: { ...base.apps.launcher, auto_launch: false } },
      },
      simulate: true,
      dataDir: dir,
      env: {},
      staticUi: {},
      logger: { info() {}, warn() {}, error() {} },
      appOptions: { windowTimeoutMs: 200, windowPollMs: 5, autoStartFocusGuard: false },
    });
    const info = await daemon.start();
    const c = await connect(`ws://127.0.0.1:${info.port}/ws`);
    clients.push(c);
    await c.next((m) => m.type === "STATE_UPDATED");
    c.send({ type: "HELLO", protocol_version: 2, client_kind: "launcher" });
    await c.next((m) => m.type === "HELLO_ACK");
    c.send({ type: "SUBSCRIBE" });
    await c.next((m) => m.type === "SNAPSHOT");
    return { url: info.url, launcher: c };
  };

  const launch = (url: string, app: string) =>
    fetch(`${url}/api/v1/apps/launch`, {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({ app }),
    });

  it("a launcher that acknowledges right away does not delay the launch", async () => {
    const { url, launcher } = await boot();
    const acked: boolean[] = [];
    daemon!.appManager.on("preview-release", (r) => acked.push(r.acked));
    const t0 = Date.now();
    const res = launch(url, "youtube");
    const ev = await launcher.next(isPreviewEvent);
    launcher.send({ type: "UI_ACK", request_id: ev.payload.request_id, command: "PREVIEW_RELEASE" });
    expect((await res).status).toBe(200);
    expect(Date.now() - t0).toBeLessThan(UI_ACK_TIMEOUT_MS + 250);
    expect(acked).toEqual([true]);
    expect(daemon!.state.getState().active_app).toBe("youtube");
  });

  it("a launcher that never acknowledges delays the launch by at most ~300 ms", async () => {
    const { url, launcher } = await boot();
    const acked: boolean[] = [];
    daemon!.appManager.on("preview-release", (r) => acked.push(r.acked));
    const t0 = Date.now();
    const res = await launch(url, "jellyfin");
    expect(res.status).toBe(200);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(280);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(acked).toEqual([false]);
    expect(launcher.messages.some(isPreviewEvent)).toBe(true);
    expect(daemon!.state.getState().active_app).toBe("jellyfin");
  });
});
