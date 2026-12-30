import { act, fireEvent, render, screen } from "@testing-library/react";
import { getCurrentFocusKey, setFocus } from "@noriginmedia/norigin-spatial-navigation";
import { type AppInstallStatus, DaemonClient, type Settings, useSettings } from "@qouchpotato/ui-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { APP_POLL_MS } from "../src/AppInstallRow";
import { SetupGuide } from "../src/SetupGuide";
import { installCatalogRoutes, makeSettings } from "./support/catalog";
import { flushAsync, installDaemonFakes, makeState } from "./support/daemon-fakes";

afterEach(() => vi.useRealTimers());

const app = (id: AppInstallStatus["id"], patch: Partial<AppInstallStatus> = {}): AppInstallStatus => ({
  id,
  label: id,
  state: "idle",
  winget: true,
  url: `https://example.org/${id}`,
  error: null,
  ...patch,
});

const ORDER: Settings["setup"]["completed"] = [
  "media_tools",
  "jellyfin",
  "steam",
  "music",
  "photos",
  "twitch",
  "ambilight",
];

/** Guide opened at `step`, with a fake installer behind the daemon routes. */
function install(step: "steam" | "music" | "ambilight", patch: Partial<AppInstallStatus> = {}) {
  const routes = installCatalogRoutes(installDaemonFakes());
  routes.settings = {
    ...makeSettings(),
    setup: { finished: false, completed: ORDER.slice(0, ORDER.indexOf(step)), skipped: [] },
  };
  const installer = {
    apps: [app("steam", patch), app("hyperion", patch), app("pear", patch)],
    installed: [] as string[],
    refuse: null as string | null,
  };
  const base = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const id = /^\/api\/v1\/setup\/apps\/(\w+)\/install$/.exec(path)?.[1];
    if (id) {
      if (installer.refuse) {
        return Response.json({ ok: false, error: "forbidden", message: installer.refuse }, { status: 403 });
      }
      installer.installed.push(id);
      installer.apps = installer.apps.map((a) => (a.id === id ? { ...a, state: "installing", error: null } : a));
      return Response.json({ ok: true, app: installer.apps.find((a) => a.id === id) });
    }
    if (path === "/api/v1/setup/apps") return Response.json({ ok: true, apps: installer.apps });
    return base(input, init);
  });
  return installer;
}

async function settle() {
  await flushAsync();
  await flushAsync();
}

function Harness({ client }: { client: DaemonClient }) {
  const store = useSettings(client);
  if (!store.settings) return null;
  return <SetupGuide client={client} store={store} state={makeState()} onClose={() => {}} />;
}

async function renderGuide() {
  render(<Harness client={new DaemonClient({ baseUrl: "http://htpc.local:8080", token: null })} />);
  await settle();
}

const button = (name: string) => screen.queryByRole("button", { name });
const qr = (name: RegExp) => screen.queryByRole("img", { name });

describe("SetupGuide: installing apps", () => {
  it.each([
    ["steam", "steam", "Steam"],
    ["music", "pear", "Pear Desktop (YouTube Music)"],
    ["ambilight", "hyperion", "Hyperion"],
  ] as const)("offers the installation in the step %s", async (step, id, title) => {
    const installer = install(step);
    await renderGuide();
    expect(screen.getByText(/mit Maus oder Tastatur/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: `${title} installieren` }));
    await settle();
    expect(installer.installed).toEqual([id]);
    expect(screen.getByText(/Wird installiert … Du kannst/)).toBeInTheDocument();
    expect(button("Überspringen")).not.toBeNull();
  });

  it("works with the remote and watches the installation", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const installer = install("steam");
    await renderGuide();
    await act(async () => {
      await setFocus("SETUP_APP_INSTALL_steam");
    });
    expect(getCurrentFocusKey()).toBe("SETUP_APP_INSTALL_steam");
    fireEvent.keyDown(window, { key: "Enter", keyCode: 13 });
    fireEvent.keyUp(window, { key: "Enter", keyCode: 13 });
    await settle();
    expect(installer.installed).toEqual(["steam"]);
    installer.apps = [app("steam", { state: "installed" })];
    await act(() => vi.advanceTimersByTimeAsync(APP_POLL_MS));
    await settle();
    expect(screen.getByText("Bereits installiert.")).toBeInTheDocument();
    expect(button("Steam installieren")).toBeNull();
  });

  it("shows the download page as a QR code after a failure and allows another try", async () => {
    const installer = install("steam", { state: "failed", error: "Die Installation wurde abgebrochen." });
    await renderGuide();
    expect(screen.getByText(/abgebrochen.*https:\/\/example.org\/steam/)).toBeInTheDocument();
    expect(await screen.findByRole("img", { name: /QR-Code zum Download von Steam/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Steam installieren" }));
    await settle();
    expect(installer.installed).toEqual(["steam"]);
    expect(qr(/QR-Code/)).toBeNull();
  });

  it("without winget shows only the QR code", async () => {
    install("ambilight", { winget: false });
    await renderGuide();
    expect(screen.getByText(/winget fehlt/)).toBeInTheDocument();
    expect(await screen.findByRole("img", { name: /QR-Code zum Download von Hyperion/ })).toBeInTheDocument();
    expect(button("Hyperion installieren")).toBeNull();
    expect(button("Überspringen")).not.toBeNull();
  });

  it("says why the daemon refused", async () => {
    const installer = install("steam");
    installer.refuse = "Nur am Fernseher möglich";
    await renderGuide();
    fireEvent.click(screen.getByRole("button", { name: "Steam installieren" }));
    await settle();
    expect(screen.getByText(/Nur am Fernseher möglich/)).toBeInTheDocument();
  });
});
