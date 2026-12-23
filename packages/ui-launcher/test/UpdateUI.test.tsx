import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../src/App";
import { reloadPage } from "../src/reload";
import { FakeWebSocket, flushAsync, installDaemonFakes, makeCapabilities, makeState } from "./support/daemon-fakes";
import { mockLayout } from "./support/layout";
import { installUpdateRoutes, makeStatus, type UpdateRoutes } from "./support/update-routes";

vi.mock("../src/reload", () => ({ reloadPage: vi.fn() }));

let fakes: ReturnType<typeof installDaemonFakes>;
let routes: UpdateRoutes;
let restoreLayout: (() => void) | null = null;

beforeEach(() => {
  fakes = installDaemonFakes();
  routes = installUpdateRoutes(fakes);
});
afterEach(() => {
  restoreLayout?.();
  restoreLayout = null;
  vi.useRealTimers();
});

const playing = () =>
  makeState({
    media: { ...makeState().media, state: "playing", title: "Film", position_sec: 10, duration_sec: 100 },
  });

async function renderLive(state = makeState()) {
  const utils = render(<App />);
  await flushAsync();
  FakeWebSocket.last.serverOpen();
  FakeWebSocket.last.serverSend({ type: "STATE_UPDATED", payload: state });
  await flushAsync();
  return utils;
}

const key = (k: string, keyCode?: number) => fireEvent.keyDown(window, { key: k, code: k, keyCode });
const installPosts = () => routes.calls.filter((c) => c.method === "POST" && c.path === "/api/v1/updates/install");

describe("Launcher: update banner", () => {
  it("shows v<current> → v<latest> with safe, expandable release notes", async () => {
    await renderLive();
    const banner = screen.getByTestId("update-banner");
    expect(within(banner).getByTestId("update-banner-versions")).toHaveTextContent("v0.2.8 → v0.3.0");
    expect(within(banner).queryByTestId("safe-markdown")).toBeNull();

    fireEvent.click(within(banner).getByRole("button", { name: "Details anzeigen" }));
    const notes = within(banner).getByTestId("safe-markdown");
    expect(within(notes).getAllByRole("listitem")).toHaveLength(2);
    expect(notes.querySelector("strong")).toHaveTextContent("Fix");
    expect(notes.querySelector("script")).toBeNull();
    expect(notes).toHaveTextContent("<script>alert(1)</script>");
    fireEvent.click(within(banner).getByRole("button", { name: "Details ausblenden" }));
    expect(within(banner).queryByTestId("safe-markdown")).toBeNull();
  });

  it.each([
    ["up_to_date", { state: "up_to_date" as const }],
    ["unknown latest version", { latest_version: null }],
    ["deferred", { state: "deferred" as const }],
  ])("is hidden for %s", async (_name, patch) => {
    routes.status = makeStatus(patch);
    await renderLive();
    expect(screen.queryByTestId("update-banner")).toBeNull();
  });

  it("installs right away (no body) when nothing is playing", async () => {
    await renderLive();
    fireEvent.click(screen.getByRole("button", { name: "Jetzt installieren" }));
    await flushAsync();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(installPosts()).toHaveLength(1);
    expect(installPosts()[0]?.body).toBe("{}");
    // The WS-less status answer (deferred) hides the banner.
    expect(screen.queryByTestId("update-banner")).toBeNull();
  });

  it("asks for confirmation while media is playing: Abbrechen keeps everything, Trotzdem installieren installs", async () => {
    await renderLive(playing());
    fireEvent.click(screen.getByRole("button", { name: "Jetzt installieren" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Wiedergabe läuft");
    expect(installPosts()).toHaveLength(0);
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Abbrechen" })).toHaveClass("is-focused"));

    fireEvent.click(within(dialog).getByRole("button", { name: "Abbrechen" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(installPosts()).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Jetzt installieren" }));
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Trotzdem installieren" }),
    );
    await flushAsync();
    expect(installPosts()).toHaveLength(1);
  });

  it("surfaces a 409 from the daemon inside the banner", async () => {
    routes.installReply = {
      status: 409,
      body: { ok: false, error: "blocked_version", message: "Version 0.3.0 ist gesperrt" },
    };
    await renderLive();
    fireEvent.click(screen.getByRole("button", { name: "Jetzt installieren" }));
    await flushAsync();
    expect(within(screen.getByTestId("update-banner")).getByRole("alert")).toHaveTextContent(
      "Version 0.3.0 ist gesperrt",
    );
  });

  it("follows the WS v2 updates slice (appears / disappears live)", async () => {
    routes.status = makeStatus({ state: "up_to_date" });
    await renderLive();
    FakeWebSocket.last.serverSend({ type: "HELLO_ACK", protocol_version: 2, capabilities: makeCapabilities() });
    FakeWebSocket.last.serverSend({
      type: "SNAPSHOT",
      seq: 1,
      state: makeState({ updates: makeStatus() } as never),
    });
    await flushAsync();
    expect(screen.getByTestId("update-banner")).toBeInTheDocument();
    FakeWebSocket.last.serverSend({
      type: "PATCH",
      seq: 2,
      base_seq: 1,
      ops: [{ op: "replace", path: "/updates/state", value: "installing" }],
    });
    await flushAsync();
    expect(screen.queryByTestId("update-banner")).toBeNull();
  });
});

describe("Launcher: System → Updates", () => {
  async function openUpdates() {
    fireEvent.click(screen.getByRole("button", { name: "System" }));
    await flushAsync();
    return screen.getByRole("region", { name: "Updates" });
  }

  it("shows version, install mode, status badge and reason", async () => {
    routes.status = makeStatus({
      state: "waiting_idle",
      reason: "Wartet auf 30 Minuten Leerlauf",
      install_mode: "user",
    });
    await renderLive();
    const section = await openUpdates();
    expect(within(section).getByTestId("update-current-version")).toHaveTextContent("v0.2.8");
    expect(within(section).getByTestId("update-install-mode")).toHaveTextContent("Benutzer");
    expect(within(section).getByTestId("update-state")).toHaveTextContent("Wartet auf Leerlauf");
    expect(within(section).getByText("Wartet auf 30 Minuten Leerlauf")).toBeInTheDocument();
    expect(within(section).getByRole("button", { name: "Abbrechen" })).toBeInTheDocument();
  });

  it("disables Jetzt installieren when the daemon forbids it or it is up to date; hides Abbrechen", async () => {
    routes.status = makeStatus({ state: "up_to_date", latest_version: "0.2.8", can_install: true });
    await renderLive();
    const section = await openUpdates();
    expect(within(section).getByRole("button", { name: "Jetzt installieren" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(within(section).queryByRole("button", { name: "Abbrechen" })).toBeNull();
    fireEvent.click(within(section).getByRole("button", { name: "Jetzt installieren" }));
    await flushAsync();
    expect(installPosts()).toHaveLength(0);
  });

  it("Jetzt prüfen posts /updates/check; deferred shows Abbrechen which posts /updates/cancel", async () => {
    routes.status = makeStatus({
      state: "deferred",
      install_pending: true,
      deferred_source: "remote",
      reason: "Wartet auf Wiedergabeende",
    });
    await renderLive();
    const section = await openUpdates();
    fireEvent.click(within(section).getByRole("button", { name: "Jetzt prüfen" }));
    await flushAsync();
    expect(routes.calls.some((c) => c.method === "POST" && c.path === "/api/v1/updates/check" && c.body === "{}")).toBe(
      true,
    );
    fireEvent.click(within(section).getByRole("button", { name: "Abbrechen" }));
    await flushAsync();
    expect(routes.calls.some((c) => c.method === "POST" && c.path === "/api/v1/updates/cancel")).toBe(true);
    expect(within(section).queryByRole("button", { name: "Abbrechen" })).toBeNull();
    expect(within(section).getByTestId("update-state")).toHaveTextContent("Update verfügbar");
  });

  it("confirms before installing while media is playing", async () => {
    await renderLive(playing());
    const section = await openUpdates();
    fireEvent.click(within(section).getByRole("button", { name: "Jetzt installieren" }));
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument();
    expect(installPosts()).toHaveLength(0);
  });

  it("persists the toggles and idle minutes through PATCH /api/v1/settings (bounded)", async () => {
    await renderLive();
    const section = await openUpdates();
    await waitFor(() =>
      expect(within(section).getByRole("button", { name: "Automatisch installieren: Aus" })).not.toHaveAttribute(
        "aria-disabled",
      ),
    );
    const patches = () => routes.calls.filter((c) => c.method === "PATCH").map((c) => JSON.parse(String(c.body)));

    fireEvent.click(within(section).getByRole("button", { name: "Automatisch installieren: Aus" }));
    await flushAsync();
    fireEvent.click(within(section).getByRole("button", { name: "Automatisch prüfen: An" }));
    await flushAsync();
    fireEvent.click(within(section).getByRole("button", { name: "Leerlaufzeit erhöhen" }));
    await flushAsync();
    expect(patches()).toEqual([
      { updates: { auto_install: true } },
      { updates: { auto_check: false } },
      { updates: { idle_minutes: 35 } },
    ]);
    expect(within(section).getByRole("button", { name: "Automatisch installieren: An" })).toBeInTheDocument();
    expect(within(section).getByTestId("update-idle-minutes")).toHaveTextContent("35 Min.");

    fireEvent.click(within(section).getByRole("button", { name: "Leerlaufzeit verringern" }));
    await flushAsync();
    expect(patches().at(-1)).toEqual({ updates: { idle_minutes: 30 } });
  });

  it.each([
    ["Leerlaufzeit verringern", 3, 1],
    ["Leerlaufzeit erhöhen", 1438, 1440],
  ])("clamps %s to the 1…1440 bounds (%i → %i)", async (label, start, expected) => {
    routes.settings.idle_minutes = start;
    await renderLive();
    const section = await openUpdates();
    await waitFor(() => expect(within(section).getByTestId("update-idle-minutes")).toHaveTextContent(`${start} Min.`));
    fireEvent.click(within(section).getByRole("button", { name: label }));
    await flushAsync();
    const last = routes.calls.filter((c) => c.method === "PATCH").at(-1);
    expect(JSON.parse(String(last?.body))).toEqual({ updates: { idle_minutes: expected } });
  });

  it("shows the last update result and blocked versions", async () => {
    routes.status = makeStatus({
      last_result: {
        result: "rolled_back",
        from_version: "0.2.7",
        to_version: "0.2.8",
        finished_at: "2026-12-01T10:00:00Z",
        failure: "InstallerFailed",
        message: "Installer meldete Fehler",
      },
      blocked_versions: ["0.2.8", "0.2.9"],
    });
    await renderLive();
    const section = await openUpdates();
    expect(within(section).getByTestId("update-last-result")).toHaveTextContent("Zurückgesetzt");
    expect(within(section).getByTestId("update-last-result")).toHaveTextContent("Installer meldete Fehler");
    expect(within(section).getByTestId("update-blocked")).toHaveTextContent("v0.2.8, v0.2.9");
  });

  it("is D-pad navigable: Zurück ↓ Jetzt prüfen → Jetzt installieren (disabled stays focusable)", async () => {
    routes.status = makeStatus({ state: "up_to_date", latest_version: "0.2.8" });
    restoreLayout = mockLayout(
      {
        Zurück: { x: 40, y: 20, w: 160, h: 60 },
        "Funktionen aktualisieren": { x: 1600, y: 20, w: 240, h: 60 },
        "Jetzt prüfen": { x: 40, y: 200, w: 300, h: 60 },
        "Jetzt installieren": { x: 400, y: 200, w: 300, h: 60 },
      },
      { x: 40, y: 900, w: 900, h: 90 },
    );
    await renderLive();
    await openUpdates();
    const back = screen.getByRole("button", { name: "Zurück" });
    await waitFor(() => expect(back).toHaveClass("is-focused"));
    key("ArrowDown", 40);
    const section = screen.getByRole("region", { name: "Updates" });
    await waitFor(() =>
      expect(within(section).getByRole("button", { name: "Jetzt prüfen" })).toHaveClass("is-focused"),
    );
    key("ArrowRight", 39);
    await waitFor(() =>
      expect(within(section).getByRole("button", { name: "Jetzt installieren" })).toHaveClass("is-focused"),
    );
  });
});

describe("Launcher: BYE update overlay", () => {
  async function v2Live() {
    routes.status = makeStatus();
    await renderLive();
    const ws = FakeWebSocket.last;
    ws.serverSend({
      type: "HELLO_ACK",
      protocol_version: 2,
      capabilities: makeCapabilities({ version: "0.2.8" }),
    });
    ws.serverSend({ type: "SNAPSHOT", seq: 1, state: makeState({ updates: makeStatus() } as never) });
    await flushAsync();
    return ws;
  }

  it("shows the fullscreen overlay, keeps probing and reloads once the daemon reports a newer version", async () => {
    const ws = await v2Live();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    fakes.capabilities = makeCapabilities({ version: "0.2.8" });
    ws.serverSend({ type: "BYE", reason: "update" });
    expect(screen.getByTestId("update-overlay")).toHaveTextContent("Aktualisierung auf v0.3.0 … Bitte warten.");

    // Daemon unreachable while it is replaced …
    fakes.offline = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4500);
    });
    // … back, but still the old version …
    fakes.offline = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4500);
    });
    expect(reloadPage).not.toHaveBeenCalled();
    expect(screen.getByTestId("update-overlay")).toBeInTheDocument();
    // … and finally the new one.
    fakes.capabilities = makeCapabilities({ version: "0.3.0" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    expect(reloadPage).toHaveBeenCalledTimes(1);
  });

  it("ignores BYE with another reason", async () => {
    const ws = await v2Live();
    ws.serverSend({ type: "BYE", reason: "shutdown" });
    expect(screen.queryByTestId("update-overlay")).toBeNull();
  });
});
