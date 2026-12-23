import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { haptic, useDaemon } from "../src/useDaemon";
import { FakeWebSocket, flushAsync, installDaemonFakes, makeState } from "./support/daemon-fakes";

const ORIGIN = "http://htpc.local:8080";
let fakes: ReturnType<typeof installDaemonFakes>;

beforeEach(() => {
  fakes = installDaemonFakes();
});
afterEach(() => {
  vi.useRealTimers();
  setVisibility("visible");
});

function setVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
}
function becomeVisible(): void {
  setVisibility("visible");
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

describe("Remote useDaemon: connection", () => {
  it("talks to the daemon that serves the PWA (origin, not the /remote/ path)", async () => {
    renderHook(() => useDaemon());
    await flushAsync();
    expect(fakes.calls[0]?.url).toBe(`${ORIGIN}/api/v1/state`);
    expect(FakeWebSocket.last.url).toBe("ws://htpc.local:8080/ws");
  });

  it("honours VITE_DAEMON_URL for a remote dev server", async () => {
    vi.stubEnv("VITE_DAEMON_URL", "https://htpc.example/");
    vi.resetModules();
    const { renderHook: render } = await import("@testing-library/react");
    const mod = await import("../src/useDaemon");
    const { unmount } = render(() => mod.useDaemon());
    expect(FakeWebSocket.last.url).toBe("wss://htpc.example/ws");
    unmount();
  });

  it("tracks connection state and STATE_UPDATED pushes", async () => {
    const { result } = renderHook(() => useDaemon());
    await flushAsync();
    expect(result.current.state?.active_app).toBe("launcher");
    FakeWebSocket.last.serverOpen();
    expect(result.current.connected).toBe(true);
    FakeWebSocket.last.serverSend({
      type: "STATE_UPDATED",
      payload: makeState({ active_app: "youtube" }),
    });
    expect(result.current.state?.active_app).toBe("youtube");
    FakeWebSocket.last.serverSend("garbage");
    expect(result.current.state?.active_app).toBe("youtube");
    FakeWebSocket.last.serverClose();
    expect(result.current.connected).toBe(false);
  });

  it("reconnects immediately when the phone brings the PWA back to the foreground", async () => {
    vi.useFakeTimers();
    renderHook(() => useDaemon());
    FakeWebSocket.last.serverOpen();
    FakeWebSocket.last.serverClose(); // OS suspended the socket in the background
    expect(FakeWebSocket.instances).toHaveLength(1);

    becomeVisible(); // no need to wait for the 1 s backoff
    expect(FakeWebSocket.instances).toHaveLength(2);

    // the cancelled backoff timer must not open a third socket
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it("resets the backoff on visibility reconnect", async () => {
    vi.useFakeTimers();
    renderHook(() => useDaemon());
    for (let i = 0; i < 3; i++) {
      FakeWebSocket.last.serverClose();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
    }
    FakeWebSocket.last.serverClose();
    becomeVisible();
    const count = FakeWebSocket.instances.length;
    FakeWebSocket.last.serverClose();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000); // retry counter back to 0 → 1 s
    });
    expect(FakeWebSocket.instances.length).toBe(count + 1);
  });

  it("does not open a second socket when becoming visible while connected or connecting", () => {
    renderHook(() => useDaemon());
    becomeVisible(); // CONNECTING
    FakeWebSocket.last.serverOpen();
    becomeVisible(); // OPEN
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it("ignores visibility changes to hidden and after unmount", () => {
    const { unmount } = renderHook(() => useDaemon());
    FakeWebSocket.last.serverClose();
    setVisibility("hidden");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(FakeWebSocket.instances).toHaveLength(1);
    unmount();
    becomeVisible();
    expect(FakeWebSocket.instances).toHaveLength(1);
  });
});

describe("Remote useDaemon: commands", () => {
  it("sends every command type over an open WebSocket", () => {
    const { result } = renderHook(() => useDaemon());
    FakeWebSocket.last.serverOpen();
    const d = result.current;
    act(() => {
      d.launchApp("jellyfin");
      d.sendKey("VOL_UP");
      d.sendText("Breaking Bad", true);
      d.vpnConnect("Netherlands");
      d.vpnDisconnect();
      d.ambilight({ brightness: 12 });
    });
    expect(FakeWebSocket.last.messages).toEqual([
      { type: "LAUNCH_APP", payload: { app: "jellyfin" } },
      { type: "INPUT_KEY", payload: { key: "VOL_UP" } },
      { type: "INPUT_TEXT", payload: { text: "Breaking Bad", submit: true } },
      { type: "VPN_ACTION", payload: { action: "connect", country: "Netherlands" } },
      { type: "VPN_ACTION", payload: { action: "disconnect" } },
      { type: "AMBILIGHT_ACTION", payload: { brightness: 12 } },
    ]);
  });

  it("falls back to REST (incl. text input) while disconnected and never throws when offline", async () => {
    const { result } = renderHook(() => useDaemon());
    act(() => result.current.sendText("abc", false));
    await flushAsync();
    expect(fakes.posts.map((c) => [c.url, c.body])).toEqual([
      [`${ORIGIN}/api/v1/input/text`, { text: "abc", submit: false }],
    ]);

    fakes.offline = true;
    act(() => {
      result.current.power("suspend");
      result.current.launchApp("youtube");
    });
    await flushAsync();
    expect(fakes.posts).toHaveLength(3);
  });
});

describe("Remote haptic", () => {
  it("vibrates on supporting devices and is a no-op elsewhere", () => {
    const vibrate = vi.fn();
    Object.defineProperty(navigator, "vibrate", { configurable: true, value: vibrate });
    haptic();
    haptic(25);
    expect(vibrate.mock.calls).toEqual([[10], [25]]);
    Object.defineProperty(navigator, "vibrate", { configurable: true, value: undefined });
    expect(() => haptic()).not.toThrow();
  });
});
