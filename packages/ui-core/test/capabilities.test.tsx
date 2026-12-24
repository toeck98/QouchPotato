import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CAPABILITY_STATUS_LABELS,
  capabilityRows,
  capabilityStatus,
  DaemonClient,
  type DaemonEvent,
  installModeLabel,
  useDaemon,
} from "../src/index.js";
import { capabilities, FakeWebSocket, flushAsync, installFakes } from "./support.js";

const BASE = "http://htpc.local:8080";
const TOKEN = ["ui", "core", "caps"].join("-");

describe("capability view helpers", () => {
  it("maps entries to badge states with German labels", () => {
    expect(capabilityStatus({ available: true })).toBe("available");
    expect(capabilityStatus({ available: true, degraded: true })).toBe("limited");
    expect(capabilityStatus({ available: false, reason: "x" })).toBe("unavailable");
    expect(capabilityStatus(undefined)).toBe("unavailable");
    expect(CAPABILITY_STATUS_LABELS).toEqual({
      available: "Verfügbar",
      limited: "Eingeschränkt",
      unavailable: "Nicht verfügbar",
    });
    expect(installModeLabel("system")).toBe("System-Modus");
    expect(installModeLabel("user")).toBe("Benutzer-Modus");
    expect(installModeLabel("dev")).toBe("Entwicklung");
    expect(installModeLabel("portable")).toBe("portable");
    expect(installModeLabel(null)).toBe("–");
  });

  it("orders rows canonically, keeps unknown keys (alphabetically) and drops malformed entries", () => {
    const rows = capabilityRows({
      ...capabilities,
      capabilities: {
        zeta_feature: { available: true },
        smtc: { available: false, reason: "  " },
        pairing: { available: true, source: "daemon" },
        alpha_feature: { available: true, degraded: true, reason: "Teilweise" },
        vpn_elevated: { available: false, reason: "Nur im System-Modus mit QouchPotatoBroker verfügbar" },
        broken: null as never,
      },
    });
    expect(rows.map((r) => r.key)).toEqual(["pairing", "vpn_elevated", "smtc", "alpha_feature", "zeta_feature"]);
    expect(rows[0]).toEqual({
      key: "pairing",
      label: "Handy-Kopplung",
      status: "available",
      statusLabel: "Verfügbar",
      reason: null,
    });
    expect(rows[1]).toMatchObject({ label: "VPN als WireGuard-Dienst", statusLabel: "Nicht verfügbar" });
    expect(rows[2]?.reason).toBeNull(); // blank reasons are hidden
    expect(rows[3]).toMatchObject({ label: "alpha_feature", status: "limited", reason: "Teilweise" });
    expect(capabilityRows(capabilities)).toEqual([]); // older daemon: no `capabilities`
    expect(capabilityRows(null)).toEqual([]);
  });
});

describe("DaemonClient: UI commands with request_id", () => {
  let client: DaemonClient;
  let events: DaemonEvent[];
  beforeEach(() => {
    installFakes();
    client = new DaemonClient({ baseUrl: BASE, token: TOKEN, clientKind: "launcher" });
    events = [];
    client.onEvent((e) => events.push(e));
    client.start();
  });
  afterEach(() => client.stop());

  it("surfaces request_id from v1 UI_COMMAND and v2 EVENT and sends UI_ACK", async () => {
    await flushAsync();
    const ws = FakeWebSocket.last;
    ws.serverOpen();
    ws.serverSend({ type: "UI_COMMAND", payload: { command: "PREVIEW_RELEASE", request_id: "a" } });
    ws.serverSend({ type: "HELLO_ACK", protocol_version: 2, capabilities });
    ws.serverSend({
      type: "EVENT",
      name: "ui_command",
      payload: { command: "PREVIEW_RELEASE", request_id: "b" },
      ts: "2026-12-23T00:00:00Z",
    });
    ws.serverSend({ type: "UI_COMMAND", payload: { command: "toggle_vpn_overlay" } });
    ws.serverSend({ type: "UI_COMMAND", payload: { command: "format_disk", request_id: "c" } });
    expect(events.filter((e) => e.type === "ui_command")).toEqual([
      { type: "ui_command", command: "PREVIEW_RELEASE", requestId: "a" },
      { type: "ui_command", command: "PREVIEW_RELEASE", requestId: "b" },
      { type: "ui_command", command: "toggle_vpn_overlay" },
    ]);
    expect(client.ackUiCommand("b", "PREVIEW_RELEASE")).toBe(true);
    expect(ws.messages.at(-1)).toEqual({ type: "UI_ACK", request_id: "b", command: "PREVIEW_RELEASE" });
  });

  it("refreshCapabilities() always re-reads GET /api/v1/capabilities", async () => {
    await expect(client.refreshCapabilities()).resolves.toEqual(capabilities);
    await expect(client.refreshCapabilities()).resolves.toEqual(capabilities);
    const calls = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.filter(([u]) =>
      String(u).endsWith("/api/v1/capabilities"),
    );
    expect(calls).toHaveLength(2);
    expect(client.getSnapshot().capabilities).toEqual(capabilities);
  });
});

describe("useDaemon: acknowledges PREVIEW_RELEASE only with a handler", () => {
  beforeEach(() => {
    installFakes();
  });

  it("acks after the handler's promise settled", async () => {
    let release!: () => void;
    const onUiCommand = vi.fn(() => new Promise<void>((r) => (release = r)));
    const { unmount } = renderHook(() => useDaemon({ baseUrl: BASE, token: TOKEN, onUiCommand }));
    await flushAsync();
    const ws = FakeWebSocket.last;
    ws.serverOpen();
    ws.serverSend({ type: "UI_COMMAND", payload: { command: "PREVIEW_RELEASE", request_id: "x1" } });
    expect(onUiCommand).toHaveBeenCalledWith("PREVIEW_RELEASE", {});
    await flushAsync();
    expect(ws.messages.some((m) => m.type === "UI_ACK")).toBe(false);
    release();
    await flushAsync();
    expect(ws.messages.filter((m) => m.type === "UI_ACK")).toEqual([
      { type: "UI_ACK", request_id: "x1", command: "PREVIEW_RELEASE" },
    ]);
    unmount();
  });

  it("acks even if the handler throws, and never without a handler", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const throwing = renderHook(() =>
      useDaemon({
        baseUrl: BASE,
        token: TOKEN,
        onUiCommand: () => {
          throw new Error("boom");
        },
      }),
    );
    await flushAsync();
    let ws = FakeWebSocket.last;
    ws.serverOpen();
    ws.serverSend({ type: "UI_COMMAND", payload: { command: "PREVIEW_RELEASE", request_id: "x2" } });
    await flushAsync();
    expect(ws.messages.filter((m) => m.type === "UI_ACK")).toHaveLength(1);
    throwing.unmount();
    spy.mockRestore();

    const silent = renderHook(() => useDaemon({ baseUrl: BASE, token: TOKEN }));
    await flushAsync();
    ws = FakeWebSocket.last;
    ws.serverOpen();
    ws.serverSend({ type: "UI_COMMAND", payload: { command: "PREVIEW_RELEASE", request_id: "x3" } });
    await flushAsync();
    expect(ws.messages.some((m) => m.type === "UI_ACK")).toBe(false);
    silent.unmount();
  });
});
