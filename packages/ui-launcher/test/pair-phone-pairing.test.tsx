import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import QRCode from "qrcode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../src/App";
import { withBars } from "./support/catalog";
import { FakeWebSocket, flushAsync, installDaemonFakes, makeState } from "./support/daemon-fakes";

/**
 * PR 10: with a pairing-capable daemon (`features.pairing`) "Handy koppeln" shows a one-time 6-digit code and a QR
 * code with `?pair=<code>` – never the master token – plus the paired devices with a revoke button.
 */

const MASTER = "tv-secret";
const CODE = "042917";
let devices: { id: string; name: string; role: "device" | "ha"; created_at: string; last_used_at: string | null }[];
let starts = 0;
let startStatus = 200;
let fakes: ReturnType<typeof installDaemonFakes>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, "", `/?token=${MASTER}`);
  devices = [
    { id: "d1", name: "Pixel", role: "device", created_at: "2026-01-01T00:00:00.000Z", last_used_at: null },
    { id: "d2", name: "Home Assistant", role: "ha", created_at: "2026-01-01T00:00:00.000Z", last_used_at: null },
  ];
  starts = 0;
  startStatus = 200;
  fakes = installDaemonFakes();
  fakes.fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input).replace("http://htpc.local:8080", "");
    const method = init?.method ?? "GET";
    fakes.calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url === "/api/v1/state") return json(makeState());
    if (url === "/api/v1/settings") return json({ ok: true, settings: withBars() });
    if (url === "/api/v1/capabilities") {
      return json({
        protocol_version: 2,
        instance_id: "i",
        version: "0.3.0",
        install_mode: "user",
        platform: "win32",
        auth_required: true,
        features: { pairing: true },
      });
    }
    if (url === "/api/v1/pairing/start") {
      starts++;
      if (startStatus !== 200) return json({ ok: false, error: "not_found", message: "nope" }, startStatus);
      const code = starts === 1 ? CODE : "777000";
      return json({
        ok: true,
        code,
        expires_at: new Date(Date.now() + 120_000).toISOString(),
        ttl_s: 120,
        max_attempts: 5,
      });
    }
    if (url === "/api/v1/pairing/devices") return json({ ok: true, devices });
    const del = /^\/api\/v1\/pairing\/devices\/(.+)$/.exec(url);
    if (del && method === "DELETE") {
      devices = devices.filter((d) => d.id !== decodeURIComponent(del[1] ?? ""));
      return json({ ok: true, revoked: true, device_id: del[1] });
    }
    return json({ ok: true });
  });
});
afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

const pairButton = () => screen.getByRole("button", { name: "Handy koppeln" });
const dialog = () => screen.queryByRole("dialog", { name: "QR-Code zum Koppeln" });

async function openPairing(): Promise<void> {
  render(<App />);
  await flushAsync();
  fireEvent.click(pairButton());
  await waitFor(() => expect(screen.getByTestId("pair-code")).toHaveTextContent(CODE));
}

describe("Launcher 'Handy koppeln' with device pairing", () => {
  it("starts pairing with the master token and shows the 6-digit code + ?pair= QR (no token in the QR)", async () => {
    const qr = vi.spyOn(QRCode, "toDataURL");
    await openPairing();
    const start = fakes.fetchMock.mock.calls.find(([u]) => String(u).endsWith("/api/v1/pairing/start"));
    expect((start?.[1]?.headers ?? {}) as Record<string, string>).toMatchObject({ Authorization: `Bearer ${MASTER}` });
    expect(start?.[1]?.method).toBe("POST");
    await waitFor(() => expect(qr).toHaveBeenCalled());
    expect(qr.mock.calls.map((c) => c[0])).toEqual([`http://htpc.local:8080/remote?pair=${CODE}`]);
    expect(dialog()?.textContent).not.toContain(MASTER);
    expect(screen.queryByText("QR-Code enthält den Zugangs-Token")).toBeNull();
    expect(screen.getByLabelText(`Kopplungscode ${CODE.split("").join(" ")}`)).toBeInTheDocument();
    expect(screen.getByText(/Code gültig noch (2:00|1:5\d) min/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText("QR-Code schließen")).toHaveClass("is-focused"));
  });

  it("counts down and closes when the code expires", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    render(<App />);
    await flushAsync();
    fireEvent.click(pairButton());
    for (let i = 0; i < 5 && !screen.queryByTestId("pair-code"); i++) await flushAsync();
    expect(screen.getByTestId("pair-code")).toHaveTextContent(CODE);
    await act(async () => {
      vi.advanceTimersByTime(61_000);
    });
    expect(screen.getByText(/Code gültig noch 0:59 min/)).toBeInTheDocument();
    expect(dialog()).toBeInTheDocument(); // the legacy 60 s limit does not apply to a pairing code
    await act(async () => {
      vi.advanceTimersByTime(59_000);
    });
    expect(dialog()).toBeNull();
  });

  it("lists paired devices and revokes one via DELETE /api/v1/pairing/devices/:id", async () => {
    await openPairing();
    const list = await screen.findByRole("region", { name: "Gekoppelte Geräte" });
    expect(list).toHaveTextContent("Pixel");
    expect(list).toHaveTextContent("Home Assistant");
    fireEvent.click(screen.getByRole("button", { name: "Pixel entfernen" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Pixel entfernen" })).toBeNull());
    const del = fakes.fetchMock.mock.calls.find(([, init]) => init?.method === "DELETE");
    expect(String(del?.[0])).toBe("http://htpc.local:8080/api/v1/pairing/devices/d1");
    expect((del?.[1]?.headers ?? {}) as Record<string, string>).toEqual({ Authorization: `Bearer ${MASTER}` });
    expect(screen.getByText("Pixel entfernt")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Home Assistant entfernen" })).toBeInTheDocument();
  });

  it("refreshes the list and shows a fresh code when a phone paired (v2 EVENT)", async () => {
    await openPairing();
    const ws = FakeWebSocket.last;
    ws.serverOpen();
    ws.serverSend({
      type: "HELLO_ACK",
      protocol_version: 2,
      instance_id: "i",
      server_version: "0.3.0",
      capabilities: { features: { pairing: true } },
    });
    devices.push({ id: "d3", name: "iPhone", role: "device", created_at: "x", last_used_at: null });
    ws.serverSend({ type: "EVENT", name: "pairing.completed", payload: { name: "iPhone" }, ts: "x" });
    await waitFor(() => expect(screen.getByText("iPhone gekoppelt")).toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId("pair-code")).toHaveTextContent("777000"));
    expect(screen.getByRole("button", { name: "iPhone entfernen" })).toBeInTheDocument();
  });

  it("'Neuer Code' replaces the code", async () => {
    await openPairing();
    fireEvent.click(screen.getByRole("button", { name: "Neuer Code" }));
    await waitFor(() => expect(screen.getByTestId("pair-code")).toHaveTextContent("777000"));
    expect(starts).toBe(2);
  });

  it("falls back to the token QR code when the daemon has no pairing route (404)", async () => {
    startStatus = 404;
    const qr = vi.spyOn(QRCode, "toDataURL");
    render(<App />);
    await flushAsync();
    fireEvent.click(pairButton());
    await waitFor(() => expect(qr).toHaveBeenCalled());
    expect(qr.mock.calls.map((c) => c[0])).toEqual([`http://htpc.local:8080/remote?token=${MASTER}`]);
    expect(screen.queryByTestId("pair-code")).toBeNull();
  });

  it("shows an error instead of leaking the token when starting pairing is forbidden", async () => {
    startStatus = 403;
    const qr = vi.spyOn(QRCode, "toDataURL");
    render(<App />);
    await flushAsync();
    fireEvent.click(pairButton());
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Kopplung nicht möglich"));
    expect(qr).not.toHaveBeenCalled();
  });
});
