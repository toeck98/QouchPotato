import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import App from "../src/App";
import { FakeWebSocket, flushAsync, installDaemonFakes, makeCapabilities, makeState } from "./support/daemon-fakes";

let fakes: ReturnType<typeof installDaemonFakes>;
beforeEach(() => {
  fakes = installDaemonFakes();
});

async function renderLive() {
  const utils = render(<App />);
  await flushAsync();
  FakeWebSocket.last.serverOpen();
  FakeWebSocket.last.serverSend({ type: "STATE_UPDATED", payload: makeState() });
  return utils;
}

async function openSystemTab() {
  fireEvent.click(screen.getByRole("button", { name: /System/ }));
  await flushAsync();
  return screen.getByRole("region", { name: /Funktionen/ });
}

describe("Remote: System → Funktionen", () => {
  it("adds a System tab next to the other pages", async () => {
    await renderLive();
    const nav = screen.getByRole("navigation", { name: "Ansicht wechseln" });
    expect(
      within(nav)
        .getAllByRole("button")
        .map((b) => b.textContent?.trim()),
    ).toEqual(["Fernbedienung", "Mediathek", "Musik", "Bluetooth", "System"]);
  });

  it("shows a compact card with install mode, status badges and reasons", async () => {
    fakes.capabilities = makeCapabilities();
    await renderLive();
    const card = await openSystemTab();
    expect(fakes.calls.some((c) => c.method === "GET" && c.url.endsWith("/api/v1/capabilities"))).toBe(true);
    expect(within(card).getByTestId("install-mode")).toHaveTextContent("Installation: Benutzer-Modus · v0.3.0");

    const rows = within(card).getAllByRole("listitem");
    const row = (label: string) => {
      const hit = rows.find((r) => r.textContent?.startsWith(label));
      if (!hit) throw new Error(`row ${label} not found`);
      return hit;
    };
    expect(rows).toHaveLength(4);
    expect(row("Handy-Kopplung").querySelector("[data-status]")).toHaveTextContent("Verfügbar");
    expect(row("VPN-Steuerung").querySelector("[data-status]")).toHaveTextContent("Eingeschränkt");
    expect(row("VPN-Steuerung")).toHaveTextContent("Benutzer-Modus: VPN über die NordVPN-App");
    expect(row("VPN als WireGuard-Dienst").querySelector("[data-status]")).toHaveTextContent("Nicht verfügbar");
    expect(row("VPN als WireGuard-Dienst")).toHaveTextContent("Nur im System-Modus mit QouchPotatoBroker verfügbar");
    expect(row("Leerlauferkennung").querySelector("[data-status]")).toHaveAttribute("data-status", "available");
    // The remote's controls are not rendered on the System tab.
    expect(screen.queryByRole("button", { name: "OK" })).toBeNull();
  });

  it("refreshes on demand and does not acknowledge launcher-only UI commands", async () => {
    fakes.capabilities = makeCapabilities();
    await renderLive();
    await openSystemTab();
    const count = () => fakes.calls.filter((c) => c.url.endsWith("/api/v1/capabilities")).length;
    const before = count();
    fireEvent.click(screen.getByRole("button", { name: "Funktionen aktualisieren" }));
    await flushAsync();
    expect(count()).toBe(before + 1);

    FakeWebSocket.last.serverSend({ type: "UI_COMMAND", payload: { command: "PREVIEW_RELEASE", request_id: "r-1" } });
    await flushAsync();
    expect(FakeWebSocket.last.rawSent.map((s) => JSON.parse(s).type)).not.toContain("UI_ACK");
  });

  it("explains a daemon without capability details", async () => {
    const { capabilities: _omit, ...legacy } = makeCapabilities();
    fakes.capabilities = legacy;
    await renderLive();
    const card = await openSystemTab();
    expect(within(card).getByText("Dieser Daemon meldet keine Funktionsdetails.")).toBeInTheDocument();
  });
});
