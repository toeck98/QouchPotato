import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DAEMON_URL, useDaemon } from "../src/useDaemon";
import { FakeWebSocket, flushAsync, installDaemonFakes, makeState } from "./support/daemon-fakes";

let fakes: ReturnType<typeof installDaemonFakes>;
beforeEach(() => {
  fakes = installDaemonFakes();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("Launcher useDaemon: connection", () => {
  it("derives REST and WebSocket URLs from the page origin", async () => {
    expect(DAEMON_URL).toBe("http://htpc.local:8080");
    renderHook(() => useDaemon());
    await flushAsync();
    expect(fakes.calls[0]).toMatchObject({
      url: "http://htpc.local:8080/api/v1/state",
      method: "GET",
    });
    expect(FakeWebSocket.last.url).toBe("ws://htpc.local:8080/ws");
  });

  it("uses VITE_DAEMON_URL (trailing slashes stripped) and wss:// for https daemons", async () => {
    vi.stubEnv("VITE_DAEMON_URL", "https://tv.example:8443///");
    vi.resetModules();
    const { renderHook: render } = await import("@testing-library/react");
    const mod = await import("../src/useDaemon");
    expect(mod.DAEMON_URL).toBe("https://tv.example:8443");
    const { unmount } = render(() => mod.useDaemon());
    expect(FakeWebSocket.last.url).toBe("wss://tv.example:8443/ws");
    unmount();
  });

  it("loads the initial state over REST, then follows STATE_UPDATED pushes", async () => {
    const { result } = renderHook(() => useDaemon());
    expect(result.current.state).toBeNull();
    expect(result.current.connected).toBe(false);
    await flushAsync();
    expect(result.current.state?.active_app).toBe("launcher");

    FakeWebSocket.last.serverOpen();
    expect(result.current.connected).toBe(true);
    FakeWebSocket.last.serverSend({
      type: "STATE_UPDATED",
      payload: makeState({ active_app: "jellyfin" }),
    });
    expect(result.current.state?.active_app).toBe("jellyfin");
  });

  it("ignores malformed frames and non-state messages such as ERROR", async () => {
    const { result } = renderHook(() => useDaemon());
    await flushAsync();
    const before = result.current.state;
    FakeWebSocket.last.serverOpen();
    FakeWebSocket.last.serverSend("{not json");
    FakeWebSocket.last.serverSend({ type: "ERROR", payload: { message: "nope" } });
    FakeWebSocket.last.serverSend({ type: "SOMETHING_NEW", payload: {} });
    expect(result.current.state).toBe(before);
  });

  it("keeps the UI alive when the daemon is unreachable", async () => {
    fakes.offline = true;
    const { result } = renderHook(() => useDaemon());
    await flushAsync();
    expect(result.current.state).toBeNull();
    act(() => result.current.launchApp("youtube")); // REST fallback rejects → swallowed
    await flushAsync();
    expect(fakes.posts).toHaveLength(1);
  });

  it("reconnects with exponential backoff capped at 10 s and resets it after a successful open", async () => {
    vi.useFakeTimers();
    renderHook(() => useDaemon());
    const delays: number[] = [];
    for (let i = 0; i < 6; i++) {
      const count = FakeWebSocket.instances.length;
      FakeWebSocket.last.serverClose();
      let waited = 0;
      while (FakeWebSocket.instances.length === count) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(500);
        });
        waited += 500;
      }
      delays.push(waited);
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000, 10000, 10000]);

    FakeWebSocket.last.serverOpen();
    const count = FakeWebSocket.instances.length;
    FakeWebSocket.last.serverClose();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(FakeWebSocket.instances.length).toBe(count + 1);
  });

  it("closes the socket on error and re-fetches the REST state on every reconnect", async () => {
    vi.useFakeTimers();
    renderHook(() => useDaemon());
    FakeWebSocket.last.serverError();
    expect(FakeWebSocket.instances[0]!.readyState).toBe(FakeWebSocket.CLOSED);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(fakes.calls.filter((c) => c.url.endsWith("/api/v1/state"))).toHaveLength(2);
  });

  it("closes the socket and stops reconnecting on unmount", async () => {
    vi.useFakeTimers();
    const { unmount } = renderHook(() => useDaemon());
    FakeWebSocket.last.serverOpen();
    const ws = FakeWebSocket.last;
    unmount();
    expect(ws.readyState).toBe(FakeWebSocket.CLOSED);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it("does not apply a REST state that arrives after unmount", async () => {
    let release!: () => void;
    fakes.fetchMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(new Response(JSON.stringify(makeState({ active_app: "youtube" }))));
        }),
    );
    const { result, unmount } = renderHook(() => useDaemon());
    unmount();
    release();
    await flushAsync();
    expect(result.current.state).toBeNull();
  });
});

describe("Launcher useDaemon: commands", () => {
  it("sends commands over the open WebSocket using the daemon's message schema", async () => {
    const { result } = renderHook(() => useDaemon());
    FakeWebSocket.last.serverOpen();
    const api = result.current;
    act(() => {
      api.launchApp("youtube");
      api.sendKey("BACK");
      api.vpnConnect("Germany");
      api.vpnDisconnect();
      api.ambilight({ mode: "bias_light", color_rgb: [1, 2, 3] });
    });
    expect(FakeWebSocket.last.messages).toEqual([
      { type: "LAUNCH_APP", payload: { app: "youtube" } },
      { type: "INPUT_KEY", payload: { key: "BACK" } },
      { type: "VPN_ACTION", payload: { action: "connect", country: "Germany" } },
      { type: "VPN_ACTION", payload: { action: "disconnect" } },
      { type: "AMBILIGHT_ACTION", payload: { mode: "bias_light", color_rgb: [1, 2, 3] } },
    ]);
    expect(fakes.posts).toEqual([]);
  });

  it("falls back to the REST endpoints while the WebSocket is not open", async () => {
    const { result } = renderHook(() => useDaemon());
    const api = result.current;
    act(() => {
      api.launchApp("jellyfin");
      api.sendKey("UP");
      api.vpnConnect("Austria");
      api.vpnDisconnect();
      api.ambilight({ brightness: 40 });
    });
    await flushAsync();
    expect(FakeWebSocket.last.sent).toEqual([]);
    expect(fakes.posts.map((c) => [c.url.replace(DAEMON_URL, ""), c.body])).toEqual([
      ["/api/v1/apps/launch", { app: "jellyfin" }],
      ["/api/v1/input/key", { key: "UP" }],
      ["/api/v1/vpn/connect", { country: "Austria" }],
      ["/api/v1/vpn/disconnect", {}],
      ["/api/v1/ambilight/state", { brightness: 40 }],
    ]);
  });

  it("always sends power actions via REST (they have no WebSocket message)", async () => {
    const { result } = renderHook(() => useDaemon());
    FakeWebSocket.last.serverOpen();
    act(() => result.current.power("tv_standby"));
    await flushAsync();
    expect(FakeWebSocket.last.sent).toEqual([]);
    expect(fakes.posts).toEqual([
      { url: `${DAEMON_URL}/api/v1/system/power`, method: "POST", body: { action: "tv_standby" } },
    ]);
  });

  it("switches back to REST after the socket dropped", async () => {
    const { result } = renderHook(() => useDaemon());
    FakeWebSocket.last.serverOpen();
    FakeWebSocket.last.serverClose();
    expect(result.current.connected).toBe(false);
    act(() => result.current.sendKey("ENTER"));
    await flushAsync();
    expect(fakes.posts.map((c) => c.body)).toEqual([{ key: "ENTER" }]);
  });
});
