import {
  type AmbientSettings,
  DaemonClient,
  type ImmichStatus,
  type PhotoAlbum,
  useSettings,
} from "@qouchpotato/ui-core";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PhotosPage } from "../src/PhotosPage";
import { SettingsPage, type SettingsTab } from "../src/SettingsPage";
import { type CatalogRoutes, installCatalogRoutes } from "./support/catalog";
import { flushAsync, installDaemonFakes } from "./support/daemon-fakes";

const OFF: ImmichStatus = { state: "off", server_url: "", version: null, photos: 0, error: null };
const READY: ImmichStatus = {
  state: "ready",
  server_url: "http://immich.local:2283",
  version: "2.4.1",
  photos: 1234,
  error: null,
};
const album = (id: string, selected = false): PhotoAlbum => ({
  id,
  name: `Album ${id}`,
  count: 12,
  selected,
  cover_url: null,
});

let routes: CatalogRoutes;
let status: ImmichStatus;
let calls: { path: string; method: string; body: unknown }[];
let refuse: string | null;

beforeEach(() => {
  routes = installCatalogRoutes(installDaemonFakes());
  status = READY;
  calls = [];
  refuse = null;
  const base = fetch;
  const json = (body: unknown, code = 200) => new Response(JSON.stringify(body), { status: code });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const method = init?.method ?? "GET";
    if (!/^\/api\/v1\/(immich|ambient)/.test(path)) return base(input, init);
    if (path.endsWith("/albums")) return json({ ok: true, albums: [album("a", true), album("b")] });
    if (method !== "GET") {
      calls.push({ path, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (refuse) return json({ ok: false, error: "refused", message: refuse }, 409);
      if (path.endsWith("/connect")) status = method === "DELETE" ? OFF : READY;
    }
    return json({ ok: true, immich: status });
  });
});

const makeClient = () => new DaemonClient({ baseUrl: "http://htpc.local:8080", token: null });
async function settle() {
  await flushAsync();
  await flushAsync();
}
async function press(name: string) {
  fireEvent.click(screen.getByRole("button", { name }));
  await settle();
}

describe("PhotosPage", () => {
  const onOpenSettings = vi.fn();
  const onOpenGallery = vi.fn();
  async function renderPage() {
    onOpenSettings.mockClear();
    onOpenGallery.mockClear();
    render(<PhotosPage client={makeClient()} onOpenSettings={onOpenSettings} onOpenGallery={onOpenGallery} />);
    await settle();
  }

  it("opens the gallery once connected", async () => {
    await renderPage();
    await press("Galerie");
    expect(onOpenGallery).toHaveBeenCalledOnce();
  });

  it("starts the slideshow and chooses albums", async () => {
    await renderPage();
    expect(screen.getByRole("status")).toHaveTextContent("1.234 Fotos");
    await press("Diashow starten");
    await press("Album b, 12 Einträge");
    await press("Album a, 12 Einträge");
    expect(calls.map((c) => [c.path, c.body])).toEqual([
      ["/api/v1/ambient", { action: "start" }],
      ["/api/v1/immich/selection", { album_ids: ["a", "b"] }],
      ["/api/v1/immich/selection", { album_ids: ["b"] }],
    ]);
    expect(screen.getByRole("button", { name: "Album a, 12 Einträge" })).toHaveAttribute("aria-pressed", "false");
    await press("Diashow anpassen");
    expect(onOpenSettings).toHaveBeenCalledWith("ambient");
  });

  it("takes a refused choice back and says why", async () => {
    await renderPage();
    refuse = "Immich antwortet nicht.";
    await press("Album b, 12 Einträge");
    expect(screen.getByRole("alert")).toHaveTextContent("Immich antwortet nicht.");
    expect(screen.getByRole("button", { name: "Album b, 12 Einträge" })).toHaveAttribute("aria-pressed", "false");
  });

  it("leads to the setup without a server", async () => {
    status = OFF;
    await renderPage();
    expect(screen.getByRole("status")).toHaveTextContent("Verbinde deinen Immich-Server");
    await press("Immich verbinden");
    expect(onOpenSettings).toHaveBeenCalledWith("photos");
    expect(screen.queryByRole("button", { name: "Galerie" })).toBeNull();
  });
});

describe("Settings: photos and screensaver", () => {
  function Harness({ client, tab }: { client: DaemonClient; tab: SettingsTab }) {
    return <SettingsPage client={client} store={useSettings(client)} initialTab={tab} />;
  }
  async function renderTab(tab: SettingsTab) {
    render(<Harness client={makeClient()} tab={tab} />);
    await settle();
  }
  const withSettings = (patch: object) => {
    routes.settings = { ...routes.settings, ...patch } as typeof routes.settings;
  };

  it("connects Immich and disconnects after a confirmation", async () => {
    withSettings({ immich: { server_url: "", album_ids: [], memories_enabled: true } });
    status = OFF;
    await renderTab("photos");
    const key = screen.getByLabelText("API-Schlüssel", { selector: "input" });
    expect(key).toHaveAttribute("type", "password");
    fireEvent.change(screen.getByLabelText("Server-Adresse"), { target: { value: " http://immich.local:2283 " } });
    fireEvent.change(key, { target: { value: "abc" } });
    await press("Verbinden");
    expect(calls).toEqual([
      {
        path: "/api/v1/immich/connect",
        method: "POST",
        body: { server_url: "http://immich.local:2283", api_key: "abc" },
      },
    ]);
    expect(screen.getByRole("region", { name: "Immich" })).toHaveTextContent("1.234 Fotos");
    fireEvent.click(within(screen.getByRole("region", { name: "Erinnerungen" })).getByRole("button", { name: "Aus" }));
    await settle();
    expect(routes.patches).toEqual([{ immich: { memories_enabled: false } }]);
    await press("Trennen");
    expect(calls).toHaveLength(1);
    await press("Wirklich trennen?");
    expect(calls.at(-1)).toMatchObject({ path: "/api/v1/immich/connect", method: "DELETE" });
    expect(screen.getByLabelText("Server-Adresse")).toBeInTheDocument();
  });

  it("changes the screensaver", async () => {
    const ambient: AmbientSettings = {
      enabled: true,
      idle_start_minutes: 10,
      only_in_launcher: true,
      tv_standby_after_min: 120,
      slide_duration_s: 12,
      transition: "kenburns",
      transition_ms: 1500,
      portrait_mode: "blur",
      order: "shuffle",
      overlays: { clock: true, date: true, location: true, taken_at: true, album: false, now_playing: true, map: true },
      ambilight: "grabber",
    };
    withSettings({ ambient });
    await renderTab("ambient");
    await press("Startet nach erhöhen");
    await press("Auch in Apps");
    await press("Fernseher ausschalten nach verringern");
    await press("Zwei nebeneinander");
    await press("Album");
    await press("Farbe des Fotos");
    await press("Weltkarte");
    fireEvent.click(
      within(screen.getByRole("region", { name: "Bildschirmschoner" })).getByRole("button", { name: "Aus" }),
    );
    await settle();
    expect(routes.patches).toEqual([
      { ambient: { idle_start_minutes: 11 } },
      { ambient: { only_in_launcher: false } },
      { ambient: { tv_standby_after_min: 105 } },
      { ambient: { portrait_mode: "pair" } },
      { ambient: { overlays: { ...ambient.overlays, album: true } } },
      { ambient: { ambilight: "palette" } },
      // The fake daemon keeps the last patch of the overlays.
      { ambient: { overlays: { ...ambient.overlays, album: true, map: false } } },
      { ambient: { enabled: false } },
    ]);
    expect(screen.queryByRole("region", { name: "Startet nach" })).toBeNull();
    await press("Jetzt starten");
    expect(calls).toEqual([{ path: "/api/v1/ambient", method: "POST", body: { action: "start" } }]);
  });
});
