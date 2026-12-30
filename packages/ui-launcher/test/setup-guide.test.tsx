import { act, fireEvent, render, screen } from "@testing-library/react";
import { DaemonClient, type MpvStatus, SETUP_STEPS, type Settings, useSettings } from "@qouchpotato/ui-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import App from "../src/App";
import { MPV_POLL_MS, SetupGuide } from "../src/SetupGuide";
import { installCatalogRoutes, makeSettings } from "./support/catalog";
import { FakeWebSocket, flushAsync, installDaemonFakes, makeState } from "./support/daemon-fakes";

const NEW_SETUP: Settings["setup"] = { finished: false, completed: [], skipped: [] };

afterEach(() => vi.useRealTimers());

/** Catalog and settings routes plus the two mpv routes. */
function install(setup: Partial<Settings["setup"]> = {}) {
  const routes = installCatalogRoutes(installDaemonFakes());
  routes.settings = { ...makeSettings(), setup: { ...NEW_SETUP, ...setup } };
  const mpv = {
    status: { available: false, source: null, installing: false, installable: true, error: null } as MpvStatus,
    installs: 0,
  };
  const base = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path === "/api/v1/player/mpv/install") {
      mpv.installs += 1;
      mpv.status = { ...mpv.status, installing: true };
    }
    if (path.startsWith("/api/v1/player/mpv")) return Response.json({ ok: true, ...mpv.status });
    if (path === "/api/v1/setup/apps") return Response.json({ ok: true, apps: [] });
    return base(input, init);
  });
  return { routes, mpv };
}

async function settle() {
  await flushAsync();
  await flushAsync();
}

async function press(name: string | RegExp) {
  fireEvent.click(screen.getByRole("button", { name }));
  await settle();
}

const onClose = vi.fn();

function Harness({ client }: { client: DaemonClient }) {
  const store = useSettings(client);
  if (!store.settings) return null;
  return <SetupGuide client={client} store={store} state={makeState()} onClose={onClose} />;
}

async function renderGuide() {
  onClose.mockClear();
  render(<Harness client={new DaemonClient({ baseUrl: "http://htpc.local:8080", token: null })} />);
  await settle();
}

const title = () => screen.getByRole("heading", { level: 1 }).textContent;

describe("SetupGuide", () => {
  it("lets every single step be skipped and remembers it", async () => {
    const { routes } = install();
    await renderGuide();
    const titles: (string | null)[] = [];
    while (screen.queryByRole("button", { name: "Überspringen" })) {
      titles.push(title());
      await press("Überspringen");
    }
    expect(titles).toEqual(["Medien-Werkzeuge", "Jellyfin", "Steam", "Musik", "Fotos", "Twitch", "Ambilight"]);
    expect(title()).toBe("Fertig");
    expect(routes.settings.setup).toMatchObject({ finished: true, completed: [] });
    expect(routes.settings.setup.skipped).toHaveLength(7);
    await press("Zum Launcher");
    expect(onClose).toHaveBeenCalled();
  });

  it("can be finished with the remote: the focus lands on the last button and Enter closes", async () => {
    install({ completed: SETUP_STEPS.slice(0, -1) });
    await renderGuide();
    await press("Überspringen");
    expect(screen.getByRole("button", { name: "Zum Launcher" })).toHaveClass("is-focused");
    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });
    await settle();
    expect(onClose).toHaveBeenCalled();
  });

  it("continues where one left off and can go back", async () => {
    const { routes } = install({ completed: ["media_tools"], skipped: ["jellyfin"] });
    await renderGuide();
    expect(title()).toBe("Steam");
    await press(/Erledigt/);
    expect(routes.settings.setup.completed).toEqual(["media_tools", "steam"]);
    fireEvent.keyDown(window, { key: "Escape" });
    await settle();
    expect(title()).toBe("Steam");
    await press("Überspringen");
    expect(routes.settings.setup).toMatchObject({ completed: ["media_tools"], skipped: ["jellyfin", "steam"] });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("can be closed at once and then does not come back by itself", async () => {
    const { routes } = install();
    await renderGuide();
    await press("Assistent schließen");
    expect(routes.patches).toEqual([{ setup: { finished: true } }]);
    expect(onClose).toHaveBeenCalled();
  });

  it("downloads mpv on request and watches it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { mpv } = install();
    await renderGuide();
    expect(screen.getByText(/Fehlt noch/)).toBeInTheDocument();
    await press("Jetzt laden");
    expect(mpv.installs).toBe(1);
    expect(screen.getByText(/Wird geladen/)).toBeInTheDocument();
    mpv.status = { ...mpv.status, available: true, installing: false, source: "managed" };
    await act(() => vi.advanceTimersByTimeAsync(MPV_POLL_MS));
    await settle();
    expect(screen.getByText("Installiert und einsatzbereit.")).toBeInTheDocument();
  });
});

describe("Launcher App: getting started", () => {
  async function renderLive() {
    render(<App />);
    await settle();
    act(() => FakeWebSocket.last.serverOpen());
    act(() => FakeWebSocket.last.serverSend({ type: "STATE_UPDATED", payload: makeState() }));
    await settle();
  }
  const guide = () => screen.queryByRole("dialog", { name: "Einrichtungs-Assistent" });

  it("opens by itself on a new installation and again from the settings", async () => {
    install();
    await renderLive();
    expect(guide()).toBeInTheDocument();
    await press("Assistent schließen");
    expect(guide()).toBeNull();
    await press("Einstellungen");
    await press("System & Funktionen");
    await press("Öffnen");
    expect(guide()).toBeInTheDocument();
  });

  it("stays away once it was finished", async () => {
    install({ finished: true });
    await renderLive();
    expect(guide()).toBeNull();
  });
});
