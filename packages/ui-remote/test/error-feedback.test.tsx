import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../src/App";
import type { SystemState } from "../src/types";
import { DAEMON_UNREACHABLE, ERROR_CLEAR_MS, useDaemon } from "../src/useDaemon";
import { FakeWebSocket, flushAsync, installDaemonFakes, makeState } from "./support/daemon-fakes";

let fakes: ReturnType<typeof installDaemonFakes>;
beforeEach(() => {
  fakes = installDaemonFakes();
});
afterEach(() => {
  vi.useRealTimers();
});

/** Answers every POST with `make()` (GETs keep using the default fake). */
function respondToPosts(make: () => Response | Promise<Response>): void {
  const original = fakes.fetchMock.getMockImplementation()!;
  fakes.fetchMock.mockImplementation(async (input, init) => (init?.method === "POST" ? make() : original(input, init)));
}
const failWith = (status: number, body?: unknown): void =>
  respondToPosts(() => new Response(body === undefined ? "Internal Server Error" : JSON.stringify(body), { status }));

/** Only `setTimeout` is faked: Response.json() and friends keep working. */
const useTimers = (): void => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
};

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe("Remote useDaemon: REST error feedback", () => {
  it("starts without an error", async () => {
    const { result } = renderHook(() => useDaemon());
    await flushAsync();
    expect(result.current.lastError).toBeNull();
  });

  it("reports the `message` of a daemon error body", async () => {
    failWith(503, { ok: false, error: "cec_unavailable", message: "HDMI-CEC is not running" });
    const { result } = renderHook(() => useDaemon());
    await flushAsync();
    act(() => result.current.power("tv_standby"));
    await flushAsync();
    expect(result.current.lastError).toBe("HDMI-CEC is not running");
  });

  it("falls back to the `error` code, then to `HTTP <status>`", async () => {
    failWith(409, { ok: false, error: "conflict" });
    const { result } = renderHook(() => useDaemon());
    await flushAsync();
    act(() => result.current.power("suspend"));
    await flushAsync();
    expect(result.current.lastError).toBe("conflict");

    failWith(502, { ok: false, message: "   ", error: "" }); // blank fields are ignored
    act(() => result.current.power("suspend"));
    await flushAsync();
    expect(result.current.lastError).toBe("HTTP 502");

    failWith(500); // non-JSON body
    act(() => result.current.power("reboot"));
    await flushAsync();
    expect(result.current.lastError).toBe("HTTP 500");

    failWith(404, null); // JSON `null`
    act(() => result.current.power("poweroff"));
    await flushAsync();
    expect(result.current.lastError).toBe("HTTP 404");
  });

  it("reports an unreachable daemon", async () => {
    const { result } = renderHook(() => useDaemon());
    await flushAsync();
    fakes.offline = true;
    act(() => result.current.launchApp("youtube")); // WebSocket not open → REST fallback
    await flushAsync();
    expect(result.current.lastError).toBe(DAEMON_UNREACHABLE);
    expect(DAEMON_UNREACHABLE).toBe("Daemon nicht erreichbar");
  });

  it("covers the REST fallback of every command (incl. text input) and the Bluetooth calls", async () => {
    failWith(400, { message: "kaputt" });
    const { result } = renderHook(() => useDaemon());
    await flushAsync();
    const calls: [string, () => unknown][] = [
      ["launchApp", () => result.current.launchApp("jellyfin")],
      ["sendKey", () => result.current.sendKey("UP")],
      ["sendText", () => result.current.sendText("hallo", true)],
      ["vpnConnect", () => result.current.vpnConnect("Germany")],
      ["vpnDisconnect", () => result.current.vpnDisconnect()],
      ["ambilight", () => result.current.ambilight({ brightness: 10 })],
      ["power", () => result.current.power("tv_on")],
      ["btScan", () => result.current.btScan("start")],
      ["btPair", () => result.current.btPair("dev-1")],
      ["btConnect", () => result.current.btConnect("dev-1")],
      ["btDisconnect", () => result.current.btDisconnect("dev-1")],
      ["btRemove", () => result.current.btRemove("dev-1")],
    ];
    for (const [name, call] of calls) {
      act(() => result.current.clearError());
      expect(result.current.lastError, name).toBeNull();
      await act(async () => {
        await call();
      });
      expect(result.current.lastError, name).toBe("kaputt");
    }
  });

  it("commands sent over the open WebSocket do not touch lastError", async () => {
    const { result } = renderHook(() => useDaemon());
    await flushAsync();
    FakeWebSocket.last.serverOpen();
    act(() => result.current.launchApp("youtube"));
    expect(result.current.lastError).toBeNull();
    expect(fakes.posts).toEqual([]);
  });
});

describe("Remote useDaemon: WebSocket ERROR feedback", () => {
  it("shows the message of an ERROR push (payload { error, message })", async () => {
    const { result } = renderHook(() => useDaemon());
    await flushAsync();
    FakeWebSocket.last.serverOpen();
    FakeWebSocket.last.serverSend({
      type: "ERROR",
      payload: { error: "unreachable", message: "Hyperion not reachable" },
    });
    expect(result.current.lastError).toBe("Hyperion not reachable");
  });

  it("falls back to the error code and to a generic text", async () => {
    const { result } = renderHook(() => useDaemon());
    await flushAsync();
    FakeWebSocket.last.serverOpen();
    FakeWebSocket.last.serverSend({ type: "ERROR", payload: { error: "invalid_argument" } });
    expect(result.current.lastError).toBe("invalid_argument");
    FakeWebSocket.last.serverSend({ type: "ERROR", payload: {} });
    expect(result.current.lastError).toBe("Unbekannter Fehler");
    FakeWebSocket.last.serverSend({ type: "ERROR" });
    expect(result.current.lastError).toBe("Unbekannter Fehler");
    FakeWebSocket.last.serverSend({ type: "ERROR", payload: { message: 42, error: ["x"] } });
    expect(result.current.lastError).toBe("Unbekannter Fehler");
  });

  it("an ERROR push leaves the state untouched", async () => {
    const { result } = renderHook(() => useDaemon());
    await flushAsync();
    const before = result.current.state;
    FakeWebSocket.last.serverOpen();
    FakeWebSocket.last.serverSend({ type: "ERROR", payload: { message: "nope" } });
    expect(result.current.state).toBe(before);
  });
});

describe("Remote useDaemon: clearing the error", () => {
  it("clears lastError after 5 s – not earlier", async () => {
    useTimers();
    const { result } = renderHook(() => useDaemon());
    FakeWebSocket.last.serverOpen();
    FakeWebSocket.last.serverSend({ type: "ERROR", payload: { message: "boom" } });
    expect(ERROR_CLEAR_MS).toBe(5000);
    await advance(ERROR_CLEAR_MS - 1);
    expect(result.current.lastError).toBe("boom");
    await advance(1);
    expect(result.current.lastError).toBeNull();
  });

  it("a newer error restarts the 5 s window", async () => {
    useTimers();
    const { result } = renderHook(() => useDaemon());
    FakeWebSocket.last.serverOpen();
    FakeWebSocket.last.serverSend({ type: "ERROR", payload: { message: "first" } });
    await advance(3000);
    FakeWebSocket.last.serverSend({ type: "ERROR", payload: { message: "second" } });
    await advance(3000); // 6 s after the first, 3 s after the second
    expect(result.current.lastError).toBe("second");
    await advance(2000);
    expect(result.current.lastError).toBeNull();
  });

  it("clearError() resets immediately and cancels the pending timer", async () => {
    useTimers();
    const { result } = renderHook(() => useDaemon());
    FakeWebSocket.last.serverOpen();
    FakeWebSocket.last.serverSend({ type: "ERROR", payload: { message: "boom" } });
    act(() => result.current.clearError());
    expect(result.current.lastError).toBeNull();
    // the old timer must not wipe a later error early
    await advance(2000);
    FakeWebSocket.last.serverSend({ type: "ERROR", payload: { message: "later" } });
    await advance(4000);
    expect(result.current.lastError).toBe("later");
  });

  it("clearError has a stable identity", async () => {
    const { result, rerender } = renderHook(() => useDaemon());
    const first = result.current.clearError;
    FakeWebSocket.last.serverOpen();
    FakeWebSocket.last.serverSend({ type: "ERROR", payload: { message: "x" } });
    rerender();
    expect(result.current.clearError).toBe(first);
  });

  it("a successful REST call clears a stale error", async () => {
    const { result } = renderHook(() => useDaemon());
    await flushAsync();
    FakeWebSocket.last.serverOpen();
    FakeWebSocket.last.serverSend({ type: "ERROR", payload: { message: "old problem" } });
    expect(result.current.lastError).toBe("old problem");
    act(() => result.current.power("tv_on")); // fake answers { ok: true }
    await flushAsync();
    expect(result.current.lastError).toBeNull();
  });

  it("cleans the timer up on unmount", async () => {
    useTimers();
    const { result, unmount } = renderHook(() => useDaemon());
    FakeWebSocket.last.serverOpen();
    FakeWebSocket.last.serverSend({ type: "ERROR", payload: { message: "boom" } });
    expect(result.current.lastError).toBe("boom");
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("Remote useDaemon: REST/WebSocket state race", () => {
  /** Makes GET /state hang until released; later calls use the default fake. */
  function holdNextStateFetch(): {
    release(state: SystemState): void;
    signal(): AbortSignal | null | undefined;
  } {
    let release!: (s: SystemState) => void;
    let signal: AbortSignal | null | undefined;
    fakes.fetchMock.mockImplementationOnce(async (_input, init) => {
      signal = init?.signal;
      const state = await new Promise<SystemState>((resolve) => (release = resolve));
      return new Response(JSON.stringify(state), { status: 200 });
    });
    return { release: (s) => release(s), signal: () => signal };
  }

  it("a slow REST fetch must not overwrite a newer STATE_UPDATED push", async () => {
    const held = holdNextStateFetch();
    const { result } = renderHook(() => useDaemon());
    FakeWebSocket.last.serverOpen();
    FakeWebSocket.last.serverSend({
      type: "STATE_UPDATED",
      payload: makeState({ active_app: "jellyfin" }),
    });
    expect(held.signal()?.aborted).toBe(true); // the push aborted the in-flight request …
    await act(async () => {
      held.release(makeState({ active_app: "youtube" })); // … and even a response that still arrives is dropped
    });
    await flushAsync();
    expect(result.current.state?.active_app).toBe("jellyfin");
  });

  it("a REST fetch that wins the race still provides the initial state", async () => {
    const { result } = renderHook(() => useDaemon());
    await flushAsync();
    expect(result.current.state?.active_app).toBe("launcher");
    FakeWebSocket.last.serverOpen();
    FakeWebSocket.last.serverSend({
      type: "STATE_UPDATED",
      payload: makeState({ active_app: "steam" }),
    });
    expect(result.current.state?.active_app).toBe("steam");
  });

  it("a new connect() aborts the previous fetch; a late response of the old request is ignored", async () => {
    useTimers();
    const old = holdNextStateFetch();
    const { result } = renderHook(() => useDaemon());
    expect(old.signal()?.aborted).toBe(false);

    FakeWebSocket.last.serverClose(); // → reconnect after 1 s → connect() → fresh GET /state
    await advance(1000);
    expect(old.signal()?.aborted).toBe(true);
    await flushAsync();
    expect(result.current.state?.active_app).toBe("launcher"); // fresh fetch of the 2nd connect()

    await act(async () => {
      old.release(makeState({ active_app: "emulationstation" })); // stale
    });
    await flushAsync();
    expect(result.current.state?.active_app).toBe("launcher");
  });

  it("the foreground reconnect (visibilitychange) also supersedes a pending fetch", async () => {
    const old = holdNextStateFetch();
    const { result } = renderHook(() => useDaemon());
    FakeWebSocket.last.serverClose(); // socket is CLOSED → the PWA coming back reconnects right away
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(old.signal()?.aborted).toBe(true);
    await flushAsync();
    await act(async () => {
      old.release(makeState({ active_app: "emulationstation" }));
    });
    await flushAsync();
    expect(result.current.state?.active_app).toBe("launcher");
  });

  it("unmounting aborts the pending fetch", async () => {
    const held = holdNextStateFetch();
    const { result, unmount } = renderHook(() => useDaemon());
    unmount();
    expect(held.signal()?.aborted).toBe(true);
    await act(async () => {
      held.release(makeState({ active_app: "steam" }));
    });
    await flushAsync();
    expect(result.current.state).toBeNull();
  });

  it("a failing or non-OK state fetch neither throws nor sets a state", async () => {
    fakes.fetchMock.mockImplementationOnce(async () => new Response("nope", { status: 500 }));
    const { result } = renderHook(() => useDaemon());
    await flushAsync();
    expect(result.current.state).toBeNull();
    expect(result.current.lastError).toBeNull(); // state polling failures are shown by the connection badge only
  });
});

describe("Remote App: error toast", () => {
  async function renderLive(state: SystemState = makeState()): Promise<void> {
    render(<App />);
    await flushAsync();
    FakeWebSocket.last.serverOpen();
    FakeWebSocket.last.serverSend({ type: "STATE_UPDATED", payload: state });
  }

  it("shows no alert while everything works", async () => {
    await renderLive();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows REST errors as a toast and hides it after 5 s", async () => {
    await renderLive();
    useTimers();
    failWith(503, { error: "cec_unavailable", message: "HDMI-CEC is not running" });
    fireEvent.click(screen.getByRole("button", { name: "TV Standby" })); // power actions always go through REST
    await flushAsync();
    expect(screen.getByRole("alert")).toHaveTextContent("HDMI-CEC is not running");
    await advance(ERROR_CLEAR_MS - 1);
    expect(screen.getByRole("alert")).toBeInTheDocument();
    await advance(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows WebSocket ERROR pushes", async () => {
    await renderLive();
    FakeWebSocket.last.serverSend({
      type: "ERROR",
      payload: { error: "unreachable", message: "Hyperion not reachable" },
    });
    expect(screen.getByRole("alert")).toHaveTextContent("Hyperion not reachable");
  });

  it("the toast can be dismissed", async () => {
    await renderLive();
    FakeWebSocket.last.serverSend({ type: "ERROR", payload: { message: "boom" } });
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("boom");
    fireEvent.click(screen.getByRole("button", { name: "Fehlermeldung schließen" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("replaces the text of a pending toast with the newest error", async () => {
    await renderLive();
    FakeWebSocket.last.serverSend({ type: "ERROR", payload: { message: "first" } });
    FakeWebSocket.last.serverSend({ type: "ERROR", payload: { message: "second" } });
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("alert")).toHaveTextContent("second");
  });

  it("reports an unreachable daemon when a command cannot be delivered", async () => {
    await renderLive();
    FakeWebSocket.last.serverClose(); // → REST fallback
    fakes.offline = true;
    fireEvent.click(screen.getByRole("button", { name: "Jellyfin" }));
    await flushAsync();
    expect(screen.getByRole("alert")).toHaveTextContent(DAEMON_UNREACHABLE);
  });
});
