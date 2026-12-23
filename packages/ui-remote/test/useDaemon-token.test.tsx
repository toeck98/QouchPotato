import { act, render, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../src/App";
import { DAEMON_UNAUTHORIZED, TOKEN_STORAGE_KEY, resolveApiToken, useDaemon } from "../src/useDaemon";
import { FakeWebSocket, flushAsync, installDaemonFakes } from "./support/daemon-fakes";

/** Optional API token for the mobile remote: scanned from the launcher QR code (?token=) and kept in localStorage. */

const ORIGIN = "http://htpc.local:8080";
let fakes: ReturnType<typeof installDaemonFakes>;

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, "", "/remote/");
  fakes = installDaemonFakes();
});
afterEach(() => {
  localStorage.clear();
  window.history.replaceState(null, "", "/remote/");
  vi.useRealTimers();
});

const headersOf = (i: number): Record<string, string> =>
  (fakes.fetchMock.mock.calls[i]?.[1]?.headers as Record<string, string> | undefined) ?? {};

function setVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
}

describe("Remote resolveApiToken", () => {
  it("stores the token from the QR-code URL and removes it from the address bar (PWA start_url stays clean)", () => {
    window.history.replaceState(null, "", "/remote/?token=phone-123");
    expect(resolveApiToken()).toBe("phone-123");
    expect(window.location.pathname).toBe("/remote/");
    expect(window.location.search).toBe("");
    expect(localStorage.getItem(TOKEN_STORAGE_KEY)).toBe("phone-123");
    // Home-screen launch later opens plain /remote/ → stored token.
    expect(resolveApiToken()).toBe("phone-123");
  });

  it("returns null without token and clears it with an empty ?token=", () => {
    expect(resolveApiToken()).toBeNull();
    localStorage.setItem(TOKEN_STORAGE_KEY, "old");
    window.history.replaceState(null, "", "/remote/?token=");
    expect(resolveApiToken()).toBeNull();
    expect(localStorage.getItem(TOKEN_STORAGE_KEY)).toBeNull();
  });

  it("ignores whitespace around the token", () => {
    window.history.replaceState(null, "", "/remote/?token=%20%20abc%20");
    expect(resolveApiToken()).toBe("abc");
  });

  it("works when localStorage is blocked", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("blocked");
    });
    window.history.replaceState(null, "", "/remote/?token=t");
    expect(resolveApiToken()).toBe("t");
  });
});

describe("Remote useDaemon: API token", () => {
  it("sends no credentials without a token (unchanged default)", async () => {
    const { result } = renderHook(() => useDaemon());
    await flushAsync();
    expect(result.current.token).toBeNull();
    // only the abort signal (race protection) – no Authorization header
    expect(fakes.fetchMock.mock.calls[0]).toEqual([`${ORIGIN}/api/v1/state`, { signal: expect.any(AbortSignal) }]);
    expect(FakeWebSocket.last.url).toBe("ws://htpc.local:8080/ws");
  });

  it("authenticates REST (Bearer) and WebSocket (?token=) with the scanned token", async () => {
    window.history.replaceState(null, "", "/remote/?token=phone-123");
    const { result } = renderHook(() => useDaemon());
    await flushAsync();
    expect(result.current.token).toBe("phone-123");
    expect(headersOf(0)).toEqual({ Authorization: "Bearer phone-123" });
    expect(FakeWebSocket.last.url).toBe("ws://htpc.local:8080/ws?token=phone-123");

    act(() => {
      result.current.sendKey("UP");
      result.current.sendText("hallo", true);
      result.current.ambilight({ brightness: 50 });
      result.current.power("suspend");
    });
    await flushAsync();
    for (let i = 1; i <= 4; i++) {
      expect(headersOf(i)).toEqual({
        "Content-Type": "application/json",
        Authorization: "Bearer phone-123",
      });
    }
    expect(fakes.posts.map((p) => [p.url.replace(ORIGIN, ""), p.body])).toEqual([
      ["/api/v1/input/key", { key: "UP" }],
      ["/api/v1/input/text", { text: "hallo", submit: true }],
      ["/api/v1/ambilight/state", { brightness: 50 }],
      ["/api/v1/system/power", { action: "suspend" }],
    ]);
  });

  it("reuses the stored token when the PWA comes back from the background", async () => {
    localStorage.setItem(TOKEN_STORAGE_KEY, "stored");
    renderHook(() => useDaemon());
    FakeWebSocket.last.serverClose();
    setVisibility("visible");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(FakeWebSocket.instances.map((w) => w.url)).toEqual([
      "ws://htpc.local:8080/ws?token=stored",
      "ws://htpc.local:8080/ws?token=stored",
    ]);
  });

  it("ignores daemon UI commands meant for the launcher", async () => {
    const { result } = renderHook(() => useDaemon());
    await flushAsync();
    FakeWebSocket.last.serverOpen();
    const before = result.current.state;
    FakeWebSocket.last.serverSend({
      type: "UI_COMMAND",
      payload: { command: "toggle_vpn_overlay" },
    });
    expect(result.current.state).toBe(before);
  });

  it("the whole remote app picks up the token from the URL", async () => {
    window.history.replaceState(null, "", "/remote/?token=app-token");
    render(<App />);
    await flushAsync();
    expect(FakeWebSocket.last.url).toBe("ws://htpc.local:8080/ws?token=app-token");
    expect(window.location.search).toBe("");
  });
});

describe("Remote useDaemon: 401 (authentication is always on)", () => {
  it("tells the user to pair via the TV instead of staying silently offline", async () => {
    fakes.fetchMock.mockImplementation(async () => new Response("{}", { status: 401 }));
    const { result } = renderHook(() => useDaemon());
    await flushAsync();
    expect(result.current.lastError).toBe(DAEMON_UNAUTHORIZED);
    expect(result.current.lastError).toContain("Handy koppeln");
    expect(result.current.state).toBeNull();
  });

  it("other non-OK state responses stay silent (the reconnect loop retries)", async () => {
    fakes.fetchMock.mockImplementation(async () => new Response("{}", { status: 503 }));
    const { result } = renderHook(() => useDaemon());
    await flushAsync();
    expect(result.current.lastError).toBeNull();
  });
});
