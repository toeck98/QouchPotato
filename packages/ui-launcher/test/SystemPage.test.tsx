import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App, { releasePreviews } from "../src/App";
import { withBars } from "./support/catalog";
import { FakeWebSocket, flushAsync, installDaemonFakes, makeCapabilities, makeState } from "./support/daemon-fakes";
import { mockLayout } from "./support/layout";

let fakes: ReturnType<typeof installDaemonFakes>;
let restoreLayout: (() => void) | null = null;

beforeEach(() => {
  fakes = installDaemonFakes();
  fakes.settings = withBars();
});
afterEach(() => {
  restoreLayout?.();
  restoreLayout = null;
});

async function renderLive() {
  const utils = render(<App />);
  await flushAsync();
  FakeWebSocket.last.serverOpen();
  FakeWebSocket.last.serverSend({ type: "STATE_UPDATED", payload: makeState() });
  return utils;
}

const key = (k: string, keyCode?: number) => fireEvent.keyDown(window, { key: k, code: k, keyCode });
const rawSent = () => FakeWebSocket.last.rawSent.map((s) => JSON.parse(s));

async function openSystem() {
  fireEvent.click(screen.getByRole("button", { name: "System" }));
  await flushAsync();
  return screen.getByRole("region", { name: "Funktionen" });
}

describe("Launcher: System → Funktionen", () => {
  it("is reachable from a compact System button (not a home tile) and lists every capability with its badge", async () => {
    fakes.capabilities = makeCapabilities();
    await renderLive();
    // The home tiles stay the four apps.
    expect(screen.queryByRole("button", { name: /Funktionen/ })).toBeNull();
    const section = await openSystem();

    expect(screen.getByRole("heading", { name: /System/, level: 1 })).toBeInTheDocument();
    expect(screen.getByTestId("install-mode")).toHaveTextContent("System-Modus · v0.3.0");
    expect(fakes.calls.some((c) => c.method === "GET" && c.url.endsWith("/api/v1/capabilities"))).toBe(true);

    const rows = within(section).getAllByRole("listitem");
    expect(rows.map((r) => r.querySelector(".text-\\[1\\.6rem\\]")?.textContent)).toEqual([
      "Handy-Kopplung",
      "VPN-Steuerung",
      "Automatische Updates",
      "Medien-Erkennung (Windows)",
    ]);
    const badge = (label: string) =>
      within(section)
        .getByRole("button", { name: new RegExp(`^${label.replace(/[()]/g, "\\$&")}:`) })
        .querySelector("[data-status]");
    expect(badge("Handy-Kopplung")).toHaveTextContent("Verfügbar");
    expect(badge("Handy-Kopplung")).toHaveAttribute("data-status", "available");
    expect(badge("VPN-Steuerung")).toHaveTextContent("Eingeschränkt");
    expect(badge("Medien-Erkennung (Windows)")).toHaveTextContent("Nicht verfügbar");
    expect(within(section).getByText("Windows-Hilfsprogramm (qp-winhelper) nicht erreichbar")).toBeInTheDocument();
    expect(
      within(section).getByText("QouchPotatoBroker nicht erreichbar – VPN über die NordVPN-App"),
    ).toBeInTheDocument();
    // Accessible names carry status and reason for screen readers.
    expect(
      within(section).getByRole("button", {
        name: "Medien-Erkennung (Windows): Nicht verfügbar – Windows-Hilfsprogramm (qp-winhelper) nicht erreichbar",
      }),
    ).toBeInTheDocument();
  });

  it("is D-pad navigable: focus starts on Zurück, ↓ reaches the capability rows, ↑→ Aktualisieren", async () => {
    restoreLayout = mockLayout(
      {
        Zurück: { x: 40, y: 20, w: 160, h: 60 },
        "Funktionen aktualisieren": { x: 1600, y: 20, w: 240, h: 60 },
        "Handy-Kopplung: Verfügbar": { x: 40, y: 200, w: 900, h: 90 },
      },
      { x: 980, y: 400, w: 900, h: 90 },
    );
    fakes.capabilities = makeCapabilities();
    await renderLive();
    await openSystem();
    const back = screen.getByRole("button", { name: "Zurück" });
    await waitFor(() => expect(back).toHaveClass("is-focused"));
    key("ArrowDown", 40);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Handy-Kopplung: Verfügbar" })).toHaveClass("is-focused"),
    );
    key("ArrowUp", 38);
    await waitFor(() => expect(back).toHaveClass("is-focused"));
    key("ArrowRight", 39);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Funktionen aktualisieren" })).toHaveClass("is-focused"),
    );
    // Enter on Aktualisieren re-probes.
    const before = fakes.calls.filter((c) => c.url.endsWith("/api/v1/capabilities")).length;
    fireEvent.click(screen.getByRole("button", { name: "Funktionen aktualisieren" }));
    await flushAsync();
    expect(fakes.calls.filter((c) => c.url.endsWith("/api/v1/capabilities")).length).toBe(before + 1);
  });

  it("Escape / Zurück close the page and return focus to the System button", async () => {
    fakes.capabilities = makeCapabilities();
    await renderLive();
    await openSystem();
    await act(async () => {
      key("Escape");
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(screen.queryByRole("region", { name: "Funktionen" })).toBeNull();
    await waitFor(() => expect(screen.getByRole("button", { name: "System" })).toHaveClass("is-focused"));
    await openSystem();
    fireEvent.click(screen.getByRole("button", { name: "Zurück" }));
    expect(screen.queryByRole("region", { name: "Funktionen" })).toBeNull();
  });

  it("keeps showing the HELLO_ACK capabilities when the refresh fails", async () => {
    await renderLive();
    FakeWebSocket.last.serverSend({ type: "HELLO_ACK", protocol_version: 2, capabilities: makeCapabilities() });
    fakes.offline = true;
    const section = await openSystem();
    expect(within(section).getAllByRole("listitem")).toHaveLength(4);
  });

  it("explains when the daemon reports no capability details (older daemon)", async () => {
    const { capabilities: _omit, ...legacy } = makeCapabilities({ install_mode: "user" });
    fakes.capabilities = legacy;
    await renderLive();
    const section = await openSystem();
    expect(within(section).getByText("Dieser Daemon meldet keine Funktionsdetails.")).toBeInTheDocument();
    expect(screen.getByTestId("install-mode")).toHaveTextContent("Benutzer-Modus");
  });
});

describe("Launcher: PREVIEW_RELEASE", () => {
  it("v2 EVENT ui_command with request_id → previews released, UI_ACK sent", async () => {
    await renderLive();
    FakeWebSocket.last.serverSend({ type: "HELLO_ACK", protocol_version: 2, capabilities: makeCapabilities() });
    FakeWebSocket.last.serverSend({
      type: "EVENT",
      name: "ui_command",
      payload: { command: "PREVIEW_RELEASE", request_id: "req-7" },
      ts: "2026-12-23T00:00:00Z",
    });
    await flushAsync();
    expect(rawSent()).toContainEqual({ type: "UI_ACK", request_id: "req-7", command: "PREVIEW_RELEASE" });
    // The VPN drawer is untouched.
    expect(screen.queryByText("Nicht verbunden")).toBeNull();
  });

  it("v1 UI_COMMAND with request_id is acknowledged too; toggle_vpn_overlay is not", async () => {
    await renderLive();
    FakeWebSocket.last.serverSend({ type: "UI_COMMAND", payload: { command: "PREVIEW_RELEASE", request_id: "req-8" } });
    FakeWebSocket.last.serverSend({ type: "UI_COMMAND", payload: { command: "toggle_vpn_overlay" } });
    await flushAsync();
    const acks = rawSent().filter((m) => m.type === "UI_ACK");
    expect(acks).toEqual([{ type: "UI_ACK", request_id: "req-8", command: "PREVIEW_RELEASE" }]);
  });

  it("releasePreviews() pauses playing video/audio elements only", () => {
    const root = document.createElement("div");
    const playing = document.createElement("video");
    const paused = document.createElement("audio");
    Object.defineProperty(playing, "paused", { value: false });
    const pausePlaying = vi.fn();
    const pausePaused = vi.fn();
    playing.pause = pausePlaying;
    paused.pause = pausePaused;
    root.append(playing, paused);
    expect(releasePreviews(root)).toBe(1);
    expect(pausePlaying).toHaveBeenCalledTimes(1);
    expect(pausePaused).not.toHaveBeenCalled();
  });
});
