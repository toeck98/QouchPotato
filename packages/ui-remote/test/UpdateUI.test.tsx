import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../src/App";
import { reloadForUpdate } from "../src/reload";
import { FakeWebSocket, flushAsync, installDaemonFakes, makeCapabilities, makeState } from "./support/daemon-fakes";
import { installUpdateRoutes, makeStatus, type UpdateRoutes } from "./support/update-routes";

vi.mock("../src/reload", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/reload")>()),
  reloadForUpdate: vi.fn(async () => undefined),
}));

let fakes: ReturnType<typeof installDaemonFakes>;
let routes: UpdateRoutes;

beforeEach(() => {
  fakes = installDaemonFakes();
  routes = installUpdateRoutes(fakes);
});
afterEach(() => {
  vi.useRealTimers();
});

async function renderLive() {
  const utils = render(<App />);
  await flushAsync();
  FakeWebSocket.last.serverOpen();
  FakeWebSocket.last.serverSend({ type: "STATE_UPDATED", payload: makeState() });
  await flushAsync();
  return utils;
}

async function openUpdates() {
  fireEvent.click(screen.getByRole("button", { name: /System/ }));
  await flushAsync();
  return screen.getByRole("region", { name: "Updates" });
}

const posts = (path: string) => routes.calls.filter((c) => c.method === "POST" && c.path === path);
const patches = () => routes.calls.filter((c) => c.method === "PATCH").map((c) => JSON.parse(String(c.body)));

describe("Remote: update banner", () => {
  it("shows versions and expandable safe release notes", async () => {
    await renderLive();
    const banner = screen.getByTestId("update-banner");
    expect(within(banner).getByTestId("update-banner-versions")).toHaveTextContent("v0.2.8 → v0.3.0");
    expect(within(banner).queryByTestId("safe-markdown")).toBeNull();
    fireEvent.click(within(banner).getByRole("button", { name: "Details" }));
    const notes = within(banner).getByTestId("safe-markdown");
    expect(within(notes).getAllByRole("listitem")).toHaveLength(2);
    expect(notes.querySelector("script")).toBeNull();
    expect(notes).toHaveTextContent("<script>alert(1)</script>");
  });

  it("installs via Jetzt installieren (no request body)", async () => {
    await renderLive();
    fireEvent.click(within(screen.getByTestId("update-banner")).getByRole("button", { name: "Jetzt installieren" }));
    await flushAsync();
    expect(posts("/api/v1/updates/install")).toHaveLength(1);
    expect(posts("/api/v1/updates/install")[0]?.body).toBe("{}");
  });

  it.each([
    ["up to date", { state: "up_to_date" as const }],
    ["unknown latest version", { latest_version: null }],
  ])("is hidden when %s", async (_n, patch) => {
    routes.status = makeStatus(patch);
    await renderLive();
    expect(screen.queryByTestId("update-banner")).toBeNull();
  });
});

describe("Remote: System → Updates", () => {
  it("shows the deferred badge „Wartet auf Wiedergabeende“ and a working Abbrechen button", async () => {
    routes.status = makeStatus({ state: "deferred", install_pending: true, deferred_source: "remote" });
    await renderLive();
    // deferred → no banner, the section carries the state
    expect(screen.queryByTestId("update-banner")).toBeNull();
    const section = await openUpdates();
    expect(within(section).getByTestId("update-state")).toHaveTextContent("Wartet auf Wiedergabeende");
    expect(within(section).getByTestId("update-current-version")).toHaveTextContent("v0.2.8");
    expect(within(section).getByTestId("update-install-mode")).toHaveTextContent("System");
    fireEvent.click(within(section).getByRole("button", { name: "Abbrechen" }));
    await flushAsync();
    expect(posts("/api/v1/updates/cancel")).toHaveLength(1);
    expect(within(section).queryByRole("button", { name: "Abbrechen" })).toBeNull();
  });

  it("checks for updates and disables install when up to date", async () => {
    routes.status = makeStatus({ state: "up_to_date", latest_version: "0.2.8" });
    await renderLive();
    const section = await openUpdates();
    expect(within(section).getByRole("button", { name: "Jetzt installieren" })).toBeDisabled();
    fireEvent.click(within(section).getByRole("button", { name: "Jetzt prüfen" }));
    await flushAsync();
    expect(posts("/api/v1/updates/check")).toHaveLength(1);
    expect(posts("/api/v1/updates/check")[0]?.body).toBe("{}");
  });

  it("disables install when the daemon says can_install is false and shows the reason", async () => {
    routes.status = makeStatus({ can_install: false, reason: "Installer-Datei fehlt im Release" });
    await renderLive();
    const section = await openUpdates();
    expect(within(section).getByRole("button", { name: "Jetzt installieren" })).toBeDisabled();
    expect(within(section).getByText("Installer-Datei fehlt im Release")).toBeInTheDocument();
  });

  it("surfaces a 409 install error", async () => {
    routes.installReply = {
      status: 409,
      body: { ok: false, error: "in_progress", message: "Es läuft bereits ein Update" },
    };
    await renderLive();
    const section = await openUpdates();
    fireEvent.click(within(section).getByRole("button", { name: "Jetzt installieren" }));
    await flushAsync();
    expect(within(section).getByRole("alert")).toHaveTextContent("Es läuft bereits ein Update");
  });

  it("persists the switches and the idle minutes via PATCH /api/v1/settings; rejects invalid minutes", async () => {
    await renderLive();
    const section = await openUpdates();
    const autoInstall = within(section).getByRole("checkbox", { name: "Automatisch installieren" });
    await waitFor(() => expect(autoInstall).not.toBeDisabled());
    expect(autoInstall).not.toBeChecked();
    expect(within(section).getByRole("checkbox", { name: "Automatisch prüfen" })).toBeChecked();

    fireEvent.click(autoInstall);
    await flushAsync();
    fireEvent.click(within(section).getByRole("checkbox", { name: "Automatisch prüfen" }));
    await flushAsync();
    expect(patches()).toEqual([{ updates: { auto_install: true } }, { updates: { auto_check: false } }]);
    expect(autoInstall).toBeChecked();

    const idle = within(section).getByRole("spinbutton", { name: "Leerlauf in Minuten" });
    expect(idle).toHaveValue(30);
    fireEvent.change(idle, { target: { value: "0" } });
    fireEvent.blur(idle);
    expect(within(section).getByRole("alert")).toHaveTextContent("1 bis 1440");
    fireEvent.change(idle, { target: { value: "5000" } });
    fireEvent.keyDown(idle, { key: "Enter" });
    expect(patches()).toHaveLength(2);

    fireEvent.change(idle, { target: { value: "45" } });
    fireEvent.keyDown(idle, { key: "Enter" });
    await flushAsync();
    expect(patches().at(-1)).toEqual({ updates: { idle_minutes: 45 } });
    expect(within(section).queryByRole("alert")).toBeNull();
  });

  it("shows the last result and blocked versions", async () => {
    routes.status = makeStatus({
      last_result: {
        result: "failed",
        from_version: "0.2.7",
        to_version: "0.2.8",
        finished_at: null,
        failure: "ChecksumMismatch",
        message: "Prüfsumme stimmt nicht",
      },
      blocked_versions: ["0.2.8"],
    });
    await renderLive();
    const section = await openUpdates();
    expect(within(section).getByTestId("update-last-result")).toHaveTextContent("Fehlgeschlagen");
    expect(within(section).getByTestId("update-last-result")).toHaveTextContent("Prüfsumme stimmt nicht");
    expect(within(section).getByTestId("update-blocked")).toHaveTextContent("v0.2.8");
  });
});

describe("Remote: BYE update reconnect", () => {
  it("shows a non-blocking banner, probes until the version changes, then activates the SW and reloads", async () => {
    await renderLive();
    const ws = FakeWebSocket.last;
    ws.serverSend({ type: "HELLO_ACK", protocol_version: 2, capabilities: makeCapabilities({ version: "0.2.8" }) });
    ws.serverSend({ type: "SNAPSHOT", seq: 1, state: makeState({ updates: makeStatus() } as never) });
    await flushAsync();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    fakes.capabilities = makeCapabilities({ version: "0.2.8" });
    ws.serverSend({ type: "BYE", reason: "update" });

    expect(screen.getByTestId("updating-banner")).toHaveTextContent("Aktualisierung auf v0.3.0 läuft … Bitte warten.");
    // Non-blocking: the remote controls stay available.
    expect(screen.getByRole("button", { name: "OK" })).toBeInTheDocument();

    fakes.offline = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4500);
    });
    fakes.offline = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4500);
    });
    expect(reloadForUpdate).not.toHaveBeenCalled();

    fakes.capabilities = makeCapabilities({ version: "0.3.0" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    expect(reloadForUpdate).toHaveBeenCalledTimes(1);
  });

  it("does not react to BYE shutdown", async () => {
    await renderLive();
    FakeWebSocket.last.serverSend({ type: "BYE", reason: "shutdown" });
    expect(screen.queryByTestId("updating-banner")).toBeNull();
  });
});

describe("Remote: reloadForUpdate (service worker)", () => {
  const realDescriptor = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
  afterEach(() => {
    if (realDescriptor) Object.defineProperty(navigator, "serviceWorker", realDescriptor);
    else Reflect.deleteProperty(navigator, "serviceWorker");
  });

  async function actual() {
    return (await vi.importActual<typeof import("../src/reload")>("../src/reload")).reloadForUpdate;
  }

  it("posts SKIP_WAITING to a waiting worker, waits for the takeover, then reloads", async () => {
    const postMessage = vi.fn();
    const listeners: Record<string, () => void> = {};
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        getRegistration: async () => ({ update: async () => undefined, waiting: { postMessage }, installing: null }),
        addEventListener: (type: string, cb: () => void) => {
          listeners[type] = cb;
        },
      },
    });
    const reload = vi.fn();
    const run = (await actual())(reload);
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" }));
    expect(reload).not.toHaveBeenCalled();
    listeners["controllerchange"]?.();
    await run;
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("just reloads without a service worker or when it throws", async () => {
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        getRegistration: async () => {
          throw new Error("boom");
        },
      },
    });
    const reload = vi.fn();
    await (await actual())(reload);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
