import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DaemonClient,
  type DaemonEvent,
  DaemonHttp,
  DaemonHttpError,
  DaemonRequestError,
  DaemonTimeoutError,
  DaemonUnreachableError,
  ambilightEffectsOf,
  daemonWsUrl,
  vpnCountriesOf,
} from "../src/index.js";
import { FakeWebSocket, capabilities, flushAsync, installFakes, makeState } from "./support.js";

const BASE = "http://htpc.local:8080";
const TOKEN = ["ui", "core", "test"].join("-");

let fakes: ReturnType<typeof installFakes>;
let client: DaemonClient;
let events: DaemonEvent[];

function startClient(options: Partial<ConstructorParameters<typeof DaemonClient>[0]> = {}): DaemonClient {
  client = new DaemonClient({ baseUrl: BASE, token: TOKEN, clientName: "test", clientKind: "other", ...options });
  events = [];
  client.onEvent((e) => events.push(e));
  client.start();
  return client;
}

/** Opens the socket and completes HELLO → HELLO_ACK → SUBSCRIBE → SNAPSHOT { seq }. */
function handshake(seq = 5, state = makeState()): FakeWebSocket {
  const ws = FakeWebSocket.last;
  ws.serverOpen();
  ws.serverSend({ type: "STATE_UPDATED", payload: state }); // v1 greeting before negotiation
  ws.serverSend({
    type: "HELLO_ACK",
    protocol_version: 2,
    instance_id: capabilities.instance_id,
    server_version: "0.2.2",
    capabilities,
  });
  ws.serverSend({ type: "SNAPSHOT", seq, state });
  return ws;
}

beforeEach(() => {
  fakes = installFakes();
});
afterEach(() => {
  client?.stop();
  vi.useRealTimers();
});

describe("DaemonClient: WebSocket v2 handshake", () => {
  it("HELLO → HELLO_ACK → SUBSCRIBE → SNAPSHOT → PATCH", async () => {
    startClient({ clientVersion: "1.0.0" });
    const ws = FakeWebSocket.last;
    expect(ws.url).toBe(`ws://htpc.local:8080/ws?token=${TOKEN}`);
    ws.serverOpen();
    expect(client.getSnapshot().connected).toBe(true);
    expect(ws.messages).toEqual([
      { type: "HELLO", protocol_version: 2, client_name: "test", client_version: "1.0.0", client_kind: "other" },
    ]);

    ws.serverSend({ type: "HELLO_ACK", protocol_version: 2, instance_id: "x", server_version: "0.2.2", capabilities });
    expect(client.getSnapshot()).toMatchObject({ protocol: 2, capabilities });
    expect(ws.messages.at(-1)).toEqual({ type: "SUBSCRIBE", topics: ["state", "events"] });

    ws.serverSend({ type: "SNAPSHOT", seq: 5, state: makeState({ active_app: "steam" }) });
    expect(client.getSnapshot()).toMatchObject({ seq: 5, state: { active_app: "steam" } });

    const before = client.getSnapshot().state!;
    ws.serverSend({
      type: "PATCH",
      seq: 6,
      base_seq: 5,
      ops: [
        { op: "replace", path: "/media/state", value: "playing" },
        { op: "replace", path: "/media/title", value: "Film" },
      ],
    });
    const after = client.getSnapshot().state!;
    expect(client.getSnapshot().seq).toBe(6);
    expect(after.media).toMatchObject({ state: "playing", title: "Film" });
    // structural sharing: untouched sub-trees keep their identity
    expect(after.vpn).toBe(before.vpn);
    expect(after.ambilight).toBe(before.ambilight);
    expect(after.media).not.toBe(before.media);
    await flushAsync();
  });

  it("loads the REST state first (Bearer token) and lets the push win the race", async () => {
    startClient();
    await flushAsync();
    expect(fakes.fetchMock.mock.calls[0]).toEqual([
      `${BASE}/api/v1/state`,
      { headers: { Authorization: `Bearer ${TOKEN}` }, signal: expect.any(AbortSignal) },
    ]);
    expect(client.getSnapshot().state?.active_app).toBe("launcher");
    handshake(1, makeState({ active_app: "jellyfin" }));
    expect(client.getSnapshot().state?.active_app).toBe("jellyfin");
  });

  it("uses the configured topics", () => {
    startClient({ topics: ["state"] });
    handshake();
    expect(FakeWebSocket.last.messages.find((m) => m.type === "SUBSCRIBE")).toEqual({
      type: "SUBSCRIBE",
      topics: ["state"],
    });
  });
});

describe("DaemonClient: seq gap recovery", () => {
  it("a PATCH with an unexpected base_seq drops seq and re-SUBSCRIBEs; later patches wait for the SNAPSHOT", () => {
    startClient();
    const ws = handshake(5);
    const subscribes = () => ws.messages.filter((m) => m.type === "SUBSCRIBE").length;
    expect(subscribes()).toBe(1);

    ws.serverSend({
      type: "PATCH",
      seq: 8,
      base_seq: 7,
      ops: [{ op: "replace", path: "/active_app", value: "steam" }],
    });
    expect(client.getSnapshot().seq).toBeNull();
    expect(client.getSnapshot().state?.active_app).toBe("launcher");
    expect(subscribes()).toBe(2);
    expect(events).toContainEqual({ type: "resync", reason: "gap" });

    // still waiting: further patches are ignored and no SUBSCRIBE storm
    ws.serverSend({
      type: "PATCH",
      seq: 9,
      base_seq: 8,
      ops: [{ op: "replace", path: "/active_app", value: "youtube" }],
    });
    expect(subscribes()).toBe(2);
    expect(client.getSnapshot().state?.active_app).toBe("launcher");

    ws.serverSend({ type: "SNAPSHOT", seq: 9, state: makeState({ active_app: "youtube" }) });
    expect(client.getSnapshot()).toMatchObject({ seq: 9, state: { active_app: "youtube" } });
    ws.serverSend({
      type: "PATCH",
      seq: 10,
      base_seq: 9,
      ops: [{ op: "replace", path: "/active_app", value: "steam" }],
    });
    expect(client.getSnapshot()).toMatchObject({ seq: 10, state: { active_app: "steam" } });
  });

  it("an unappliable PATCH triggers a resync as well", () => {
    startClient();
    const ws = handshake(1);
    ws.serverSend({ type: "PATCH", seq: 2, base_seq: 1, ops: [{ op: "remove", path: "/does/not/exist" }] });
    expect(client.getSnapshot().seq).toBeNull();
    expect(events).toContainEqual({ type: "resync", reason: "invalid_patch" });
  });

  it("reconnects after too many resyncs without recovery", async () => {
    vi.useFakeTimers();
    startClient({ maxResyncAttempts: 1 });
    const ws = handshake(1);
    ws.serverSend({ type: "PATCH", seq: 3, base_seq: 2, ops: [] }); // resync #1
    ws.serverSend({ type: "SNAPSHOT", seq: 3, state: makeState() });
    ws.serverSend({ type: "PATCH", seq: 5, base_seq: 4, ops: [] }); // resync #2 → give up, reconnect
    expect(ws.readyState).toBe(FakeWebSocket.CLOSED);
    expect(client.getSnapshot().connected).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });
});

describe("DaemonClient: BYE, v1 fallback and events", () => {
  it("surfaces BYE and reconnects; protocol_mismatch disables HELLO for later connections", async () => {
    vi.useFakeTimers();
    startClient();
    const ws = handshake();
    ws.serverSend({ type: "BYE", reason: "shutdown" });
    expect(events).toContainEqual({ type: "bye", reason: "shutdown" });
    ws.serverClose();
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    FakeWebSocket.last.serverOpen();
    expect(FakeWebSocket.last.messages[0].type).toBe("HELLO");

    FakeWebSocket.last.serverSend({ type: "BYE", reason: "protocol_mismatch", message: "too new" });
    expect(events).toContainEqual({ type: "bye", reason: "protocol_mismatch", message: "too new" });
    FakeWebSocket.last.serverClose();
    await vi.advanceTimersByTimeAsync(1000);
    FakeWebSocket.last.serverOpen();
    expect(FakeWebSocket.last.messages).toEqual([]);
    expect(client.getSnapshot().protocol).toBe(1);

    FakeWebSocket.last.serverSend({ type: "BYE", reason: "made-up" });
    expect(events.filter((e) => e.type === "bye")).toHaveLength(2);
  });

  it("falls back to v1 when an old daemon answers HELLO with ERROR unknown_type", () => {
    startClient();
    const ws = FakeWebSocket.last;
    ws.serverOpen();
    ws.serverSend({ type: "STATE_UPDATED", payload: makeState() });
    ws.serverSend({ type: "ERROR", payload: { error: "unknown_type", message: 'Unknown message type "HELLO"' } });
    expect(events).toEqual([]);
    expect(client.getSnapshot()).toMatchObject({ protocol: 1, seq: null });
    ws.serverSend({ type: "STATE_UPDATED", payload: makeState({ active_app: "steam" }) });
    expect(client.getSnapshot().state?.active_app).toBe("steam");
    ws.serverSend({ type: "UI_COMMAND", payload: { command: "toggle_vpn_overlay" } });
    ws.serverSend({ type: "ERROR", payload: { error: "unknown_type", message: "later errors are real" } });
    expect(events).toEqual([
      { type: "ui_command", command: "toggle_vpn_overlay" },
      { type: "error", error: "unknown_type", message: "later errors are real" },
    ]);
  });

  it("keeps the state object when a v1 STATE_UPDATED carries no change", () => {
    startClient({ protocolVersion: 1 });
    const ws = FakeWebSocket.last;
    ws.serverOpen();
    expect(ws.messages).toEqual([]);
    expect(client.getSnapshot().protocol).toBe(1);
    ws.serverSend({ type: "STATE_UPDATED", payload: makeState() });
    const first = client.getSnapshot();
    ws.serverSend({ type: "STATE_UPDATED", payload: makeState() });
    expect(client.getSnapshot()).toBe(first);
  });

  it("maps v2 EVENTs: ui_command and generic events; ignores malformed frames", () => {
    startClient();
    const ws = handshake();
    ws.serverSend("{not json");
    ws.serverSend({ type: "EVENT", name: "ui_command", payload: { command: "toggle_vpn_overlay" }, ts: "x" });
    ws.serverSend({ type: "EVENT", name: "ui_command", payload: { command: "self_destruct" }, ts: "x" });
    ws.serverSend({ type: "EVENT", name: "update_available", payload: { version: "1.0.0" }, ts: "x" });
    ws.serverSend({ type: "SOMETHING_NEW" });
    expect(events).toEqual([
      { type: "ui_command", command: "toggle_vpn_overlay" },
      { type: "event", name: "update_available", payload: { version: "1.0.0" } },
    ]);
  });
});

describe("DaemonClient: requests and lifecycle", () => {
  it("request() resolves with RESPONSE.result, rejects RESPONSE errors and requires v2", async () => {
    startClient();
    await expect(client.request("state.get")).rejects.toBeInstanceOf(DaemonUnreachableError);
    const ws = handshake();
    const ok = client.request("apps.launch", { app: "steam" });
    const sent = ws.messages.at(-1);
    expect(sent).toMatchObject({ type: "REQUEST", method: "apps.launch", params: { app: "steam" } });
    ws.serverSend({ type: "RESPONSE", id: sent.id, ok: true, result: { started: true } });
    await expect(ok).resolves.toEqual({ started: true });

    const bad = client.request("nope");
    ws.serverSend({
      type: "RESPONSE",
      id: ws.messages.at(-1).id,
      ok: false,
      error: { code: "unknown_method", message: "x" },
    });
    await expect(bad).rejects.toEqual(new DaemonRequestError("unknown_method", "x"));

    const dropped = client.request("state.get");
    ws.serverClose();
    await expect(dropped).rejects.toBeInstanceOf(DaemonUnreachableError);
  });

  it("request() times out", async () => {
    vi.useFakeTimers();
    startClient({ timeoutMs: 500 });
    handshake();
    const p = client.request("state.get");
    const assertion = expect(p).rejects.toBeInstanceOf(DaemonTimeoutError);
    await vi.advanceTimersByTimeAsync(500);
    await assertion;
  });

  it("stop() closes the socket, aborts the REST fetch and leaves no timers behind", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    startClient();
    FakeWebSocket.last.serverClose(); // reconnect timer pending
    expect(vi.getTimerCount()).toBe(1);
    client.stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(client.getSnapshot().connected).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1); // no reconnect after stop()
    client.start(); // restartable (React StrictMode mounts twice)
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it("reconnectNow() reconnects immediately only when the socket is closed", () => {
    startClient();
    client.reconnectNow();
    expect(FakeWebSocket.instances).toHaveLength(1); // still CONNECTING
    FakeWebSocket.last.serverClose();
    client.reconnectNow();
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it("reports a 401 on the state fetch as `unauthorized`", async () => {
    fakes.fetchMock.mockImplementation(async () => new Response("{}", { status: 401 }));
    startClient();
    await flushAsync();
    expect(events).toEqual([{ type: "unauthorized" }]);
  });

  it("fetchCapabilities() uses HELLO_ACK data or GET /api/v1/capabilities", async () => {
    startClient();
    await expect(client.fetchCapabilities()).resolves.toEqual(capabilities);
    expect(fakes.fetchMock.mock.calls.map((c) => String(c[0]))).toContain(`${BASE}/api/v1/capabilities`);
    expect(client.getSnapshot().capabilities).toEqual(capabilities);
  });
});

describe("DaemonHttp", () => {
  const http = () => new DaemonHttp({ baseUrl: `${BASE}//`, token: TOKEN, timeoutMs: 1000 });

  it("posts JSON with the Bearer token and returns the parsed body", async () => {
    await expect(http().post("/api/v1/input/key", { key: "UP" })).resolves.toEqual({ ok: true });
    const [url, init] = fakes.fetchMock.mock.calls[0]!;
    expect(url).toBe(`${BASE}/api/v1/input/key`);
    expect(init).toMatchObject({
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ key: "UP" }),
    });
  });

  it("throws typed errors: 401 needs pairing, body message/code, unreachable", async () => {
    fakes.fetchMock.mockImplementationOnce(
      async () =>
        new Response(JSON.stringify({ ok: false, error: "unauthorized", message: "Missing token" }), { status: 401 }),
    );
    const err = (await http()
      .get("/api/v1/state")
      .catch((e: unknown) => e)) as DaemonHttpError;
    expect(err).toBeInstanceOf(DaemonHttpError);
    expect(err).toMatchObject({ status: 401, code: "unauthorized", message: "Missing token", needsPairing: true });

    fakes.fetchMock.mockImplementationOnce(async () => new Response("boom", { status: 500 }));
    await expect(http().get("/x")).rejects.toMatchObject({ status: 500, code: "http_500", message: "HTTP 500" });

    fakes.offline = true;
    await expect(http().get("/x")).rejects.toBeInstanceOf(DaemonUnreachableError);
  });

  it("aborts after the timeout and on an external signal", async () => {
    fakes.fetchMock.mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const timedOut = expect(http().get("/slow")).rejects.toBeInstanceOf(DaemonTimeoutError);
    await vi.advanceTimersByTimeAsync(1000);
    await timedOut;

    const controller = new AbortController();
    const aborted = http().get("/slow", { signal: controller.signal, timeoutMs: 0 });
    controller.abort();
    await expect(aborted).rejects.toMatchObject({ name: "DaemonAbortError" });
  });
});

describe("helpers", () => {
  it("builds ws/wss URLs with an encoded token", () => {
    expect(daemonWsUrl("https://tv.example:8443", "a b&c")).toBe("wss://tv.example:8443/ws?token=a+b%26c");
    expect(daemonWsUrl("http://h:1", null)).toBe("ws://h:1/ws");
  });

  it("uses the daemon's VPN countries and effects, falling back only when absent or empty", () => {
    const s = makeState();
    expect(vpnCountriesOf(s)).toEqual(["Germany", "Austria"]);
    expect(ambilightEffectsOf(s)).toEqual(["Rainbow Swirl"]);
    const { countries: _c, ...oldVpn } = s.vpn;
    expect(vpnCountriesOf({ ...s, vpn: oldVpn })).toContain("United Kingdom");
    expect(vpnCountriesOf(null)).toHaveLength(6);
    expect(ambilightEffectsOf({ ...s, ambilight: { ...s.ambilight, effects: [] } })).toEqual([
      "Knight Rider",
      "Rainbow Swirl",
    ]);
  });
});
