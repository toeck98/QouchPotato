import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import QRCode from "qrcode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App, { PAIR_QR_TIMEOUT_MS } from "../src/App";
import { DAEMON_UNAUTHORIZED, useDaemon } from "../src/useDaemon";
import { withBars } from "./support/catalog";
import { flushAsync, installDaemonFakes } from "./support/daemon-fakes";

/** The pairing QR code carries the API token: hidden by default, shown on demand, gone after 60 s. */

let fakes: ReturnType<typeof installDaemonFakes>;
beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, "", "/?token=tv-secret");
  fakes = installDaemonFakes();
  fakes.settings = withBars();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

const pairButton = () => screen.getByRole("button", { name: "Handy koppeln" });
const dialog = () => screen.queryByRole("dialog", { name: "QR-Code zum Koppeln" });

async function advance(ms: number): Promise<void> {
  await act(async () => {
    vi.advanceTimersByTime(ms);
  });
}

describe("Launcher: 'Handy koppeln'", () => {
  it("does not show (or even render) the QR code on the home screen by default", async () => {
    const qr = vi.spyOn(QRCode, "toDataURL");
    const { container } = render(<App />);
    await flushAsync();
    expect(pairButton()).toBeInTheDocument();
    expect(pairButton()).toHaveClass("focusable");
    expect(dialog()).toBeNull();
    expect(screen.queryByAltText("QR-Code Mobile Remote")).toBeNull();
    expect(qr).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("tv-secret");
  });

  it("shows the QR code with the token after a click, focused inside the overlay", async () => {
    const qr = vi.spyOn(QRCode, "toDataURL");
    render(<App />);
    await flushAsync();
    fireEvent.click(pairButton());
    expect(dialog()).toBeInTheDocument();
    await waitFor(() => expect(qr).toHaveBeenCalled());
    expect(qr.mock.calls.map((c) => c[0])).toEqual(["http://htpc.local:8080/remote?token=tv-secret"]);
    await waitFor(() =>
      expect(screen.getByAltText("QR-Code Mobile Remote")).toHaveAttribute("src", expect.stringMatching(/^data:image/)),
    );
    // A slow computer may already have counted a few seconds down.
    expect(screen.getByText(/^Wird in (60|5\d) s automatisch ausgeblendet$/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText("QR-Code schließen")).toHaveClass("is-focused"));
  });

  it("hides the QR code automatically after 60 s and returns the focus to the button", async () => {
    vi.useFakeTimers();
    expect(PAIR_QR_TIMEOUT_MS).toBe(60_000);
    render(<App />);
    await flushAsync();
    fireEvent.click(pairButton());
    expect(dialog()).toBeInTheDocument();

    await advance(30_000);
    expect(screen.getByText("Wird in 30 s automatisch ausgeblendet")).toBeInTheDocument();
    await advance(29_999);
    expect(dialog()).toBeInTheDocument();
    await advance(1);
    expect(dialog()).toBeNull();
    expect(screen.queryByAltText("QR-Code Mobile Remote")).toBeNull();
    await advance(10);
    expect(pairButton()).toHaveClass("is-focused");
  });

  it.each([
    ["Escape", () => fireEvent.keyDown(window, { key: "Escape" })],
    ["Back (Backspace)", () => fireEvent.keyDown(window, { key: "Backspace" })],
    ["the close button", () => fireEvent.click(screen.getByRole("button", { name: "QR-Code schließen" }))],
    ["a click on the backdrop", () => fireEvent.click(screen.getByTestId("pair-backdrop"))],
  ])("closes immediately via %s", async (_label, close) => {
    vi.useFakeTimers();
    render(<App />);
    await flushAsync();
    fireEvent.click(pairButton());
    expect(dialog()).toBeInTheDocument();
    act(() => close());
    expect(dialog()).toBeNull();
  });

  it("clicks inside the panel do not close it", async () => {
    render(<App />);
    await flushAsync();
    fireEvent.click(pairButton());
    fireEvent.click(screen.getByRole("dialog", { name: "QR-Code zum Koppeln" }));
    expect(dialog()).toBeInTheDocument();
  });

  it("clears the timer on close: a re-opened QR code gets its own full 60 s", async () => {
    vi.useFakeTimers();
    render(<App />);
    await flushAsync();
    fireEvent.click(pairButton());
    await advance(40_000);
    fireEvent.click(screen.getByRole("button", { name: "QR-Code schließen" }));
    expect(dialog()).toBeNull();
    await advance(10);
    fireEvent.click(pairButton());
    await advance(30_000); // t = 70 s: the first timer (t = 60 s) must not have closed the new overlay
    expect(dialog()).toBeInTheDocument();
    await advance(30_000);
    expect(dialog()).toBeNull();
  });

  it("clears the timer when the launcher unmounts", async () => {
    vi.useFakeTimers();
    const { unmount } = render(<App />);
    await flushAsync();
    fireEvent.click(pairButton());
    unmount();
    expect(() => vi.advanceTimersByTime(PAIR_QR_TIMEOUT_MS)).not.toThrow();
  });

  it("Escape closes the pairing overlay before the VPN drawer", async () => {
    render(<App />);
    await flushAsync();
    fireEvent.keyDown(window, { key: "F1" });
    expect(screen.getByRole("complementary")).toBeInTheDocument();
    fireEvent.click(pairButton());
    fireEvent.keyDown(window, { key: "Escape" });
    expect(dialog()).toBeNull();
    expect(screen.getByRole("complementary")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("complementary")).toBeNull();
  });
});

describe("Launcher useDaemon: 401 from the daemon", () => {
  it("explains a missing/invalid token instead of staying silently offline", async () => {
    fakes.fetchMock.mockImplementation(async () => new Response("{}", { status: 401 }));
    const { result } = renderHook(() => useDaemon());
    await flushAsync();
    expect(result.current.lastError).toBe(DAEMON_UNAUTHORIZED);
    expect(result.current.state).toBeNull();
  });
});
