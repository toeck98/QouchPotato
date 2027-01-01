import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import QRCode from "qrcode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App, { remoteQrUrl } from "../src/App";
import { TOKEN_STORAGE_KEY, resolveApiToken, useDaemon } from "../src/useDaemon";
import { withBars } from "./support/catalog";
import { FakeWebSocket, flushAsync, installDaemonFakes } from "./support/daemon-fakes";

/** Optional API token (URL → localStorage → REST/WS) and daemon → launcher UI commands. */

let fakes: ReturnType<typeof installDaemonFakes>;
beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  fakes = installDaemonFakes();
  fakes.settings = withBars();
});
afterEach(() => {
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

const headersOf = (i: number): Record<string, string> =>
  (fakes.fetchMock.mock.calls[i]?.[1]?.headers as Record<string, string> | undefined) ?? {};

describe("Launcher resolveApiToken", () => {
  it("returns null without query or stored token", () => {
    expect(resolveApiToken()).toBeNull();
  });

  it("takes ?token=, persists it and strips only the token from the address bar", () => {
    window.history.replaceState(null, "", "/?view=tv&token=abc123#top");
    expect(resolveApiToken()).toBe("abc123");
    expect(localStorage.getItem(TOKEN_STORAGE_KEY)).toBe("abc123");
    expect(window.location.search).toBe("?view=tv");
    expect(window.location.hash).toBe("#top");
    expect(resolveApiToken()).toBe("abc123"); // later page views: from storage
  });

  it("a URL token replaces a stored one; an empty ?token= clears it", () => {
    localStorage.setItem(TOKEN_STORAGE_KEY, "old");
    window.history.replaceState(null, "", "/?token=new");
    expect(resolveApiToken()).toBe("new");
    window.history.replaceState(null, "", "/?token=");
    expect(resolveApiToken()).toBeNull();
    expect(localStorage.getItem(TOKEN_STORAGE_KEY)).toBeNull();
  });

  it("survives an unusable localStorage (private mode)", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("QuotaExceededError");
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("SecurityError");
    });
    window.history.replaceState(null, "", "/?token=t1");
    expect(resolveApiToken()).toBe("t1");
    expect(resolveApiToken()).toBeNull();
  });
});

describe("Launcher useDaemon: API token", () => {
  it("sends no credentials when no token is configured (unchanged default)", async () => {
    const { result } = renderHook(() => useDaemon());
    await flushAsync();
    expect(result.current.token).toBeNull();
    // only the abort signal (race protection) – no Authorization header
    expect(fakes.fetchMock.mock.calls[0]).toEqual([
      "http://htpc.local:8080/api/v1/state",
      { signal: expect.any(AbortSignal) },
    ]);
    expect(FakeWebSocket.last.url).toBe("ws://htpc.local:8080/ws");
    act(() => result.current.launchApp("youtube"));
    await flushAsync();
    expect(headersOf(1)).toEqual({ "Content-Type": "application/json" });
  });

  it("uses a ?token= for the REST state, the WebSocket URL and every REST fallback", async () => {
    window.history.replaceState(null, "", "/?token=s3cr3t");
    const { result } = renderHook(() => useDaemon());
    await flushAsync();
    expect(result.current.token).toBe("s3cr3t");
    expect(headersOf(0)).toEqual({ Authorization: "Bearer s3cr3t" });
    expect(FakeWebSocket.last.url).toBe("ws://htpc.local:8080/ws?token=s3cr3t");

    act(() => {
      result.current.launchApp("jellyfin");
      result.current.vpnDisconnect();
      result.current.power("tv_standby");
    });
    await flushAsync();
    for (let i = 1; i <= 3; i++) {
      expect(headersOf(i)).toEqual({
        "Content-Type": "application/json",
        Authorization: "Bearer s3cr3t",
      });
    }
    expect(fakes.posts.map((p) => p.url.replace("http://htpc.local:8080", ""))).toEqual([
      "/api/v1/apps/launch",
      "/api/v1/vpn/disconnect",
      "/api/v1/system/power",
    ]);
  });

  it("uses the stored token after a reload and URL-encodes it for the WebSocket", async () => {
    localStorage.setItem(TOKEN_STORAGE_KEY, "a b&c=d");
    renderHook(() => useDaemon());
    await flushAsync();
    expect(FakeWebSocket.last.url).toBe("ws://htpc.local:8080/ws?token=a+b%26c%3Dd");
    expect(new URL(FakeWebSocket.last.url).searchParams.get("token")).toBe("a b&c=d");
    expect(headersOf(0)).toEqual({ Authorization: "Bearer a b&c=d" });
  });

  it("keeps the token for reconnects", async () => {
    vi.useFakeTimers();
    window.history.replaceState(null, "", "/?token=t");
    renderHook(() => useDaemon());
    FakeWebSocket.last.serverClose();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(FakeWebSocket.instances.map((w) => w.url)).toEqual([
      "ws://htpc.local:8080/ws?token=t",
      "ws://htpc.local:8080/ws?token=t",
    ]);
    vi.useRealTimers();
  });
});

describe("Launcher useDaemon: UI commands", () => {
  it("passes toggle_vpn_overlay to onUiCommand and ignores unknown or malformed commands", async () => {
    const onUiCommand = vi.fn();
    const { result } = renderHook(() => useDaemon({ onUiCommand }));
    await flushAsync();
    FakeWebSocket.last.serverOpen();
    const before = result.current.state;
    FakeWebSocket.last.serverSend({
      type: "UI_COMMAND",
      payload: { command: "toggle_vpn_overlay" },
    });
    FakeWebSocket.last.serverSend({ type: "UI_COMMAND", payload: { command: "self_destruct" } });
    FakeWebSocket.last.serverSend({ type: "UI_COMMAND", payload: { command: "toString" } });
    FakeWebSocket.last.serverSend({ type: "UI_COMMAND", payload: null });
    FakeWebSocket.last.serverSend({ type: "UI_COMMAND" });
    expect(onUiCommand.mock.calls).toEqual([["toggle_vpn_overlay", {}]]);
    expect(result.current.state).toBe(before); // commands never touch the state
  });

  it("always calls the latest callback without reconnecting", async () => {
    const first = vi.fn();
    const second = vi.fn();
    const { rerender } = renderHook(({ cb }) => useDaemon({ onUiCommand: cb }), {
      initialProps: { cb: first },
    });
    FakeWebSocket.last.serverOpen();
    rerender({ cb: second });
    FakeWebSocket.last.serverSend({
      type: "UI_COMMAND",
      payload: { command: "toggle_vpn_overlay" },
    });
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledOnce();
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it("works without a callback", async () => {
    renderHook(() => useDaemon());
    FakeWebSocket.last.serverOpen();
    expect(() =>
      FakeWebSocket.last.serverSend({
        type: "UI_COMMAND",
        payload: { command: "toggle_vpn_overlay" },
      }),
    ).not.toThrow();
  });
});

describe("Launcher App: blue key VPN overlay (UI_COMMAND)", () => {
  const toggle = () =>
    FakeWebSocket.last.serverSend({
      type: "UI_COMMAND",
      payload: { command: "toggle_vpn_overlay" },
    });

  it("opens and closes the NordVPN drawer on toggle_vpn_overlay", async () => {
    render(<App />);
    await flushAsync();
    FakeWebSocket.last.serverOpen();
    expect(screen.queryByRole("complementary")).toBeNull();
    toggle();
    expect(screen.getByRole("complementary")).toBeInTheDocument();
    expect(screen.getByText("Trennen")).toBeInTheDocument();
    toggle();
    expect(screen.queryByRole("complementary")).toBeNull();
  });

  it("stays in sync with the keyboard toggle (F1) and the close button", async () => {
    render(<App />);
    FakeWebSocket.last.serverOpen();
    fireEvent.keyDown(window, { key: "F1" });
    expect(screen.getByRole("complementary")).toBeInTheDocument();
    toggle(); // daemon command closes the drawer that was opened locally
    expect(screen.queryByRole("complementary")).toBeNull();
    toggle();
    fireEvent.click(screen.getByRole("button", { name: "Schließen" }));
    expect(screen.queryByRole("complementary")).toBeNull();
  });

  it("returns the focus to the VPN pill after the command closed the drawer", async () => {
    render(<App />);
    await flushAsync();
    FakeWebSocket.last.serverOpen();
    toggle();
    await act(async () => {
      toggle();
      await new Promise((r) => setTimeout(r, 10));
    });
    await waitFor(() => expect(screen.getByLabelText("NordVPN")).toHaveClass("is-focused"));
  });

  it("ignores unknown UI commands", async () => {
    render(<App />);
    FakeWebSocket.last.serverOpen();
    FakeWebSocket.last.serverSend({ type: "UI_COMMAND", payload: { command: "open_settings" } });
    expect(screen.queryByRole("complementary")).toBeNull();
  });
});

describe("Launcher App: QR code for the mobile remote", () => {
  it("remoteQrUrl appends ?token= only when a token is active", () => {
    expect(remoteQrUrl("http://htpc.local:8080/remote", null)).toBe("http://htpc.local:8080/remote");
    expect(remoteQrUrl("http://htpc.local:8080/remote", "abc")).toBe("http://htpc.local:8080/remote?token=abc");
    expect(remoteQrUrl("http://h/remote/?x=1", "a&b")).toBe("http://h/remote/?x=1&token=a%26b");
    expect(remoteQrUrl("/remote", "t")).toBe("/remote?token=t"); // relative override (VITE_REMOTE_URL)
    expect(remoteQrUrl("/remote?a=1", "t t")).toBe("/remote?a=1&token=t%20t");
  });

  it("encodes the plain remote URL without a token", async () => {
    const qr = vi.spyOn(QRCode, "toDataURL");
    render(<App />);
    await flushAsync();
    fireEvent.click(screen.getByRole("button", { name: "Handy koppeln" }));
    await waitFor(() => expect(qr).toHaveBeenCalled());
    expect(qr.mock.calls[0]![0]).toBe("http://htpc.local:8080/remote");
    expect(screen.queryByText(/Zugangs-Token/)).toBeNull();
  });

  it("encodes the token into the QR code but never prints it on the TV", async () => {
    const qr = vi.spyOn(QRCode, "toDataURL");
    window.history.replaceState(null, "", "/?token=tv-secret");
    const { container } = render(<App />);
    await flushAsync();
    fireEvent.click(screen.getByRole("button", { name: "Handy koppeln" }));
    await waitFor(() => expect(qr).toHaveBeenCalled());
    expect(qr.mock.calls.map((c) => c[0])).toEqual(["http://htpc.local:8080/remote?token=tv-secret"]);
    expect(screen.getByText("http://htpc.local:8080/remote")).toBeInTheDocument();
    expect(screen.getByText("QR-Code enthält den Zugangs-Token")).toBeInTheDocument();
    expect(container.textContent).not.toContain("tv-secret");
    await waitFor(() =>
      expect(screen.getByAltText("QR-Code Mobile Remote")).toHaveAttribute(
        "src",
        expect.stringMatching(/^data:image\/png/),
      ),
    );
  });
});
