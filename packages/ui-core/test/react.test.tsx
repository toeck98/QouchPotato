import { act, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DAEMON_UNAUTHORIZED,
  DaemonClient,
  type DaemonSnapshot,
  useCapabilities,
  useDaemon,
  useDaemonSelector,
} from "../src/index.js";
import { FakeWebSocket, capabilities, flushAsync, installFakes, makeState } from "./support.js";

const BASE = "http://htpc.local:8080";

let fakes: ReturnType<typeof installFakes>;
beforeEach(() => {
  fakes = installFakes();
});
afterEach(() => {
  vi.useRealTimers();
});

function v2Handshake(seq = 1): FakeWebSocket {
  const ws = FakeWebSocket.last;
  ws.serverOpen();
  ws.serverSend({ type: "HELLO_ACK", protocol_version: 2, instance_id: "i", server_version: "0.2.2", capabilities });
  ws.serverSend({ type: "SNAPSHOT", seq, state: makeState() });
  return ws;
}

describe("useDaemonSelector", () => {
  it("re-renders only the components whose selected slice changed", () => {
    const client = new DaemonClient({ baseUrl: BASE });
    const renders = { media: 0, vpn: 0 };
    const selectMedia = (s: DaemonSnapshot) => s.state?.media;
    const selectVpnCountry = (s: DaemonSnapshot) => s.state?.vpn.country ?? "none";
    function Media() {
      const media = useDaemonSelector(client, selectMedia);
      renders.media++;
      return <p>media:{media?.state ?? "?"}</p>;
    }
    function Vpn() {
      const country = useDaemonSelector(client, selectVpnCountry);
      renders.vpn++;
      return <p>vpn:{country}</p>;
    }
    render(
      <>
        <Media />
        <Vpn />
      </>,
    );
    client.start();
    const ws = v2Handshake(1);
    expect(screen.getByText("media:idle")).toBeTruthy();
    const base = { ...renders };

    ws.serverSend({
      type: "PATCH",
      seq: 2,
      base_seq: 1,
      ops: [{ op: "replace", path: "/vpn/country", value: "Austria" }],
    });
    expect(screen.getByText("vpn:Austria")).toBeTruthy();
    expect(renders.media).toBe(base.media); // media object kept its identity → no re-render
    expect(renders.vpn).toBe(base.vpn + 1);

    ws.serverSend({ type: "PATCH", seq: 3, base_seq: 2, ops: [{ op: "replace", path: "/vpn/ip", value: "1.2.3.4" }] });
    expect(renders.vpn).toBe(base.vpn + 1); // selected primitive unchanged

    ws.serverSend({
      type: "PATCH",
      seq: 4,
      base_seq: 3,
      ops: [{ op: "replace", path: "/media/state", value: "playing" }],
    });
    expect(screen.getByText("media:playing")).toBeTruthy();
    expect(renders.media).toBe(base.media + 1);
    expect(renders.vpn).toBe(base.vpn + 1);
    client.stop();
  });

  it("supports a custom equality function", () => {
    const client = new DaemonClient({ baseUrl: BASE });
    client.start();
    v2Handshake(1);
    const { result } = renderHook(() =>
      useDaemonSelector(
        client,
        (s) => ({ app: s.state?.active_app }),
        (a, b) => a.app === b.app,
      ),
    );
    const first = result.current;
    FakeWebSocket.last.serverSend({
      type: "PATCH",
      seq: 2,
      base_seq: 1,
      ops: [{ op: "replace", path: "/tv_cec_connected", value: false }],
    });
    expect(result.current).toBe(first);
    client.stop();
  });
});

describe("useCapabilities", () => {
  it("fetches GET /api/v1/capabilities when no HELLO_ACK delivered them", async () => {
    const client = new DaemonClient({ baseUrl: BASE });
    const { result } = renderHook(() => useCapabilities(client));
    expect(result.current.loading).toBe(true);
    await flushAsync();
    expect(result.current).toEqual({ capabilities, error: null, loading: false });
  });

  it("reports fetch errors", async () => {
    fakes.offline = true;
    const client = new DaemonClient({ baseUrl: BASE });
    const { result } = renderHook(() => useCapabilities(client));
    await flushAsync();
    expect(result.current.loading).toBe(false);
    expect(result.current.error?.name).toBe("DaemonUnreachableError");
  });
});

describe("useDaemon", () => {
  it("speaks v2 and exposes state, connection and the client", async () => {
    const { result } = renderHook(() => useDaemon({ baseUrl: BASE, token: null, clientKind: "launcher" }));
    await flushAsync();
    expect(result.current.state?.active_app).toBe("launcher");
    const ws = v2Handshake(3);
    expect(ws.messages[0]).toMatchObject({ type: "HELLO", protocol_version: 2, client_kind: "launcher" });
    expect(result.current.connected).toBe(true);
    ws.serverSend({
      type: "PATCH",
      seq: 4,
      base_seq: 3,
      ops: [{ op: "replace", path: "/active_app", value: "steam" }],
    });
    expect(result.current.state?.active_app).toBe("steam");
    expect(result.current.client.getSnapshot().protocol).toBe(2);
  });

  it("delivers UI commands from v2 EVENTs and v1 UI_COMMAND pushes", () => {
    const onUiCommand = vi.fn();
    renderHook(() => useDaemon({ baseUrl: BASE, token: null, onUiCommand }));
    const ws = v2Handshake();
    ws.serverSend({ type: "EVENT", name: "ui_command", payload: { command: "toggle_vpn_overlay" }, ts: "t" });
    ws.serverSend({ type: "UI_COMMAND", payload: { command: "toggle_vpn_overlay" } });
    expect(onUiCommand).toHaveBeenCalledTimes(2);
  });

  it("shows the pairing hint for a 401 and for BYE token_revoked", async () => {
    const hint = "Bitte koppeln";
    fakes.fetchMock.mockImplementationOnce(async () => new Response("{}", { status: 401 }));
    const { result } = renderHook(() => useDaemon({ baseUrl: BASE, token: null, unauthorizedMessage: hint }));
    await flushAsync();
    expect(result.current.lastError).toBe(hint);
    act(() => result.current.clearError());
    const ws = v2Handshake();
    ws.serverSend({ type: "BYE", reason: "token_revoked" });
    expect(result.current.lastError).toBe(hint);
  });

  it("defaults the unauthorized text", async () => {
    fakes.fetchMock.mockImplementationOnce(async () => new Response("{}", { status: 401 }));
    const { result } = renderHook(() => useDaemon({ baseUrl: BASE, token: null }));
    await flushAsync();
    expect(result.current.lastError).toBe(DAEMON_UNAUTHORIZED);
  });

  it("reconnects on visibilitychange only when asked to", () => {
    const visible = () => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
    };
    const a = renderHook(() => useDaemon({ baseUrl: BASE, token: null }));
    FakeWebSocket.last.serverClose();
    visible();
    expect(FakeWebSocket.instances).toHaveLength(1);
    a.unmount();

    FakeWebSocket.instances = [];
    renderHook(() => useDaemon({ baseUrl: BASE, token: null, reconnectOnVisible: true }));
    FakeWebSocket.last.serverClose();
    visible();
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it("sends commands as v1 command messages over the socket (also on v2) and via REST otherwise", async () => {
    const { result } = renderHook(() => useDaemon({ baseUrl: BASE, token: null }));
    act(() => result.current.sendText("hi", true));
    await flushAsync();
    expect(fakes.fetchMock.mock.calls.some(([url]) => String(url).endsWith("/api/v1/input/text"))).toBe(true);
    const ws = v2Handshake();
    act(() => result.current.sendKey("UP"));
    expect(ws.messages.at(-1)).toEqual({ type: "INPUT_KEY", payload: { key: "UP" } });
  });
});
