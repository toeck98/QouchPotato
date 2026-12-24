import { fireEvent, render, screen } from "@testing-library/react";
import { DaemonClient, useSettings } from "@qouchpotato/ui-core";
import { describe, expect, it } from "vitest";
import { SettingsPage, type SettingsTab } from "../src/SettingsPage";
import { installCatalogRoutes } from "./support/catalog";
import { flushAsync, installDaemonFakes, makeCapabilities } from "./support/daemon-fakes";
import { installUpdateRoutes } from "./support/update-routes";

function Harness({ client, initialTab }: { client: DaemonClient; initialTab: SettingsTab }) {
  const store = useSettings(client);
  return <SettingsPage client={client} store={store} initialTab={initialTab} />;
}

async function settle() {
  await flushAsync();
  await flushAsync();
}

async function renderPage(initialTab: SettingsTab = "display") {
  const client = new DaemonClient({ baseUrl: "http://htpc.local:8080", token: null });
  render(<Harness client={client} initialTab={initialTab} />);
  await settle();
}

async function press(name: string) {
  fireEvent.click(screen.getByRole("button", { name }));
  await settle();
}

describe("SettingsPage", () => {
  it("saves changes of „Anzeige & OLED-Schutz“ with PATCH /api/v1/settings", async () => {
    const routes = installCatalogRoutes(installDaemonFakes());
    await renderPage();
    await press("Reduziert");
    await press("Bildschirmrand erhöhen");
    await press("Aus");
    await press("Maximale Helligkeit verringern");
    expect(routes.patches).toEqual([
      { ui: { animations: "reduced" } },
      { ui: { safe_area_pct: 4 } },
      { ui: { pixel_shift_enabled: false } },
      { ui: { max_ui_luminance_pct: 75 } },
    ]);
    expect(screen.getByRole("status", { name: "Bildschirmrand" })).toHaveTextContent("4 %");
    expect(screen.queryByRole("status", { name: "Intervall" })).toBeNull();
  });

  it("embeds the updates and capabilities under „System & Funktionen“", async () => {
    const fakes = installDaemonFakes();
    fakes.capabilities = makeCapabilities();
    installUpdateRoutes(fakes);
    await renderPage();
    await press("System & Funktionen");
    expect(screen.getByRole("button", { name: "System & Funktionen" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("region", { name: /Updates/ })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Funktionen" })).toBeInTheDocument();
    expect(screen.getByTestId("install-mode")).toHaveTextContent("System-Modus · v0.3.0");
    expect(screen.queryByRole("button", { name: "Zurück" })).toBeNull();
  });

  it.each([
    ["jellyfin", "Jellyfin"],
    ["steam", "Steam"],
  ] as const)("shows a placeholder on the %s tab", async (tab, name) => {
    installCatalogRoutes(installDaemonFakes());
    await renderPage(tab);
    expect(screen.getByRole("heading", { name })).toBeInTheDocument();
    expect(screen.getByText(new RegExp(`sobald das Update mit der ${name}-Anbindung`))).toBeInTheDocument();
  });
});
