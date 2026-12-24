import { act, fireEvent, render, screen } from "@testing-library/react";
import { getCurrentFocusKey } from "@noriginmedia/norigin-spatial-navigation";
import type { SteamSwitchState } from "@qouchpotato/ui-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../src/App";
import { type CatalogRoutes, installCatalogRoutes, makeItem, makeRow } from "./support/catalog";
import { FakeWebSocket, flushAsync, installDaemonFakes, makeState } from "./support/daemon-fakes";

const ALEX = "76561197960276839";
const game = makeItem("1", {
  id: "steam:400",
  provider: "steam",
  kind: "game",
  title: "Portal",
  actions: ["play", "details"],
  accounts: [{ id: ALEX, name: "Alex" }],
});

let fakes: ReturnType<typeof installDaemonFakes>;
let routes: CatalogRoutes;
beforeEach(() => {
  localStorage.clear();
  fakes = installDaemonFakes();
  routes = installCatalogRoutes(fakes);
  routes.sections.home = [makeRow("steam", [game], { provider: "steam" })];
  routes.playReply = {
    status: 200,
    body: {
      ok: true,
      started: false,
      confirmation_required: true,
      confirmation: { kind: "steam_account", steam_id: ALEX, persona: "Alex", eta_s: 40 },
      message: "Steam muss wechseln",
    },
  };
});
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

const ask = () => screen.queryByRole("dialog", { name: "Steam-Konto wechseln?" });
const press = async (name: string): Promise<void> => {
  fireEvent.click(screen.getByRole("button", { name }));
  await flushAsync();
};
const key = (value: string) => act(async () => void fireEvent.keyDown(window, { key: value }));
const push = (steam_switch: SteamSwitchState | null) =>
  FakeWebSocket.last.serverSend({ type: "STATE_UPDATED", payload: makeState({ steam_switch }) });
const progress = (phase: SteamSwitchState["phase"], message?: string): SteamSwitchState => ({
  phase,
  steam_id: ALEX,
  persona: "Alex",
  started_at: "2026-12-24T10:00:00.000Z",
  ...(message ? { message } : {}),
});

async function playGame(): Promise<void> {
  render(<App />);
  await flushAsync();
  FakeWebSocket.last.serverOpen();
  await flushAsync();
  fireEvent.click(await screen.findByRole("button", { name: /^Portal/ }));
  await flushAsync();
  await press("Abspielen");
}

describe("Launcher: Steam account switch", () => {
  it("asks, then repeats the request with the confirmation", async () => {
    await playGame();
    expect(ask()).toHaveTextContent("Alex");
    expect(getCurrentFocusKey()).toBe("STEAM_SWITCH_OK");
    expect(screen.queryByText("Steam muss wechseln")).not.toBeInTheDocument();
    routes.playReply = { status: 200, body: { ok: true, started: true } };
    await press("Wechseln und starten");
    expect(routes.plays).toEqual([
      { id: "steam:400", profile: ALEX },
      { id: "steam:400", profile: ALEX, confirm: true },
    ]);
    expect(ask()).not.toBeInTheDocument();
  });

  it("closes with Back and starts nothing", async () => {
    await playGame();
    await key("Escape");
    expect(ask()).not.toBeInTheDocument();
    // Back closed the dialog only, not the details page behind it.
    expect(screen.getByRole("button", { name: "Abspielen" })).toBeInTheDocument();
    expect(routes.plays).toHaveLength(1);
  });

  it("shows the progress and cancels only the sign-in", async () => {
    await playGame();
    await press("Abbrechen");
    push(progress("shutting_down"));
    expect(screen.getByRole("dialog", { name: "Steam wechselt zu Alex" })).toHaveTextContent("beendet");
    await key("Escape");
    expect(screen.queryByRole("button", { name: "Abbrechen" })).not.toBeInTheDocument();
    push(progress("starting"));
    expect(screen.getByRole("status", { name: "" })).toHaveTextContent("gestartet");
    push(progress("waiting_for_login"));
    expect(screen.getByRole("dialog", { name: "Anmeldung für Alex abschließen" })).toBeInTheDocument();
    await press("Abbrechen");
    const cancels = () => fakes.posts.filter((c) => c.url.endsWith("/api/v1/steam/switch-account/cancel"));
    expect(cancels()).toHaveLength(1);
    push(null);
    expect(screen.queryByRole("dialog", { name: /Alex/ })).not.toBeInTheDocument();
  });

  it("reports a failure as a banner", async () => {
    await playGame();
    await press("Abbrechen");
    push(progress("failed", "Steam ließ sich nicht beenden."));
    expect(await screen.findByText("Steam ließ sich nicht beenden.")).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: /Alex/ })).not.toBeInTheDocument();
  });
});
