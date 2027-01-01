import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { DaemonClient, useSettings } from "@qouchpotato/ui-core";
import { describe, expect, it, vi } from "vitest";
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

async function press(name: string | RegExp) {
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

  it("offers the options for trailers", async () => {
    const routes = installCatalogRoutes(installDaemonFakes());
    const trailers = { enabled: true, start_muted: true, cinema_idle_s: 6, max_cache_gb: 50, pause_on_vpn: true };
    routes.settings = { ...routes.settings, trailers } as typeof routes.settings;
    await renderPage("trailers");
    await press("Mit Ton starten");
    await press("Wartezeit erhöhen");
    await press("Weiter laden");
    fireEvent.click(within(screen.getByRole("region", { name: "Kinomodus" })).getByRole("button", { name: "Aus" }));
    await settle();
    expect(screen.queryByRole("status", { name: "Wartezeit" })).toBeNull();
    fireEvent.click(within(screen.getByRole("region", { name: "Trailer" })).getByRole("button", { name: "Aus" }));
    await settle();
    expect(routes.patches).toEqual(
      [
        { start_muted: false, cinema_sound: false },
        { cinema_idle_s: 7 },
        { pause_on_vpn: false },
        { cinema_idle_s: 0 },
        { enabled: false },
      ].map((patch) => ({ trailers: patch })),
    );
    expect(screen.queryByRole("region", { name: "Ton" })).toBeNull();
  });

  it("sets the trailer delay in seconds and the sound for cinema mode", async () => {
    const routes = installCatalogRoutes(installDaemonFakes());
    const trailers = { enabled: true, start_muted: true, cinema_idle_s: 0, debounce_ms: 3000, max_cache_gb: 50 };
    routes.settings = { ...routes.settings, trailers } as typeof routes.settings;
    await renderPage("trailers");
    expect(screen.getByRole("status", { name: "Startverzögerung" })).toHaveTextContent("3 s");
    await press("Startverzögerung erhöhen");
    await press("Ton automatisch im Kino-Modus");
    expect(routes.patches).toEqual([
      { trailers: { debounce_ms: 4000 } },
      // Cinema mode was off: without it the sound would never come.
      { trailers: { start_muted: true, cinema_sound: true, cinema_idle_s: 6 } },
    ]);
  });

  it("sets pace, resolution, scope and KinoCheck of the trailers", async () => {
    const routes = installCatalogRoutes(installDaemonFakes());
    const trailers = { enabled: true, pace: "normal", max_height: 1080, load_scope: "visible", kinocheck: true };
    routes.settings = { ...routes.settings, trailers } as typeof routes.settings;
    await renderPage("trailers");
    await press("Schnell");
    await press("4K");
    await press("Alles");
    fireEvent.click(within(screen.getByRole("region", { name: "KinoCheck" })).getByRole("button", { name: "Aus" }));
    await settle();
    expect(routes.patches).toEqual(
      [{ pace: "fast" }, { max_height: 2160 }, { load_scope: "all" }, { kinocheck: false }].map((patch) => ({
        trailers: patch,
      })),
    );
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
    expect(
      screen.getByText("This product uses the TMDB API but is not endorsed or certified by TMDB."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Zurück" })).toBeNull();
  });

  it("switches the YouTube user agent under „Experimentell“ and resets it", async () => {
    const routes = installCatalogRoutes(installDaemonFakes());
    const base = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
        String(input).endsWith("/api/v1/apps/youtube/user-agent")
          ? new Response(JSON.stringify({ ok: true, configured: "Yaml-UA/1.0" }))
          : base(input, init),
      ),
    );
    await renderPage("experimental");
    const active = () => screen.getByRole("status", { name: "Aktiver User-Agent" });
    expect(screen.getByRole("button", { name: "Experimentell" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByText(/noch erprobt/)).toBeInTheDocument();
    const uaRegion = screen.getByRole("region", { name: "YouTube User-Agent" });
    expect(within(uaRegion).getByText(/Gilt beim nächsten Start von YouTube/)).toBeInTheDocument();
    expect(active()).toHaveTextContent("Yaml-UA/1.0");

    await press("LG webOS");
    expect(active()).toHaveTextContent("Web0S");

    await press("Eigener");
    // Still empty: the configured one stays in effect.
    expect(active()).toHaveTextContent("Yaml-UA/1.0");
    const input = screen.getByRole("textbox", { name: "Eigener User-Agent" });
    const enter = async (value: string) => {
      fireEvent.change(input, { target: { value } });
      fireEvent.keyDown(input, { key: "Enter" });
      await settle();
    };
    await enter("--no-sandbox");
    expect(screen.getByText(/Nicht gespeichert/)).toBeInTheDocument();
    await enter("Mine/2.0 (TV)");
    expect(active()).toHaveTextContent("Mine/2.0 (TV)");

    await press("Auf Standard zurücksetzen");
    expect(active()).toHaveTextContent("Yaml-UA/1.0");
    const extRegion = screen.getByRole("region", { name: "YouTube-Erweiterung" });
    fireEvent.click(within(extRegion).getByRole("button", { name: "Ein" }));
    await settle();
    expect(within(extRegion).getByText("Zurück beendet YouTube")).toBeInTheDocument();
    expect(within(extRegion).getByText("Home pausiert YouTube")).toBeInTheDocument();
    expect(within(extRegion).getByText("Kiosk-CSS")).toBeInTheDocument();
    expect(routes.patches).toEqual(
      [
        { youtube_user_agent_preset: "webos" },
        { youtube_user_agent_preset: "custom" },
        { youtube_user_agent_custom: "Mine/2.0 (TV)" },
        { youtube_user_agent_preset: "default", youtube_user_agent_custom: "" },
        { youtube_extension_enabled: true },
      ].map((experimental) => ({ experimental })),
    );
  });

  it("shows the bars of „Start“ only if asked to", async () => {
    const routes = installCatalogRoutes(installDaemonFakes());
    await renderPage("experimental");
    const row = within(screen.getByRole("region", { name: "Leisten auf der Startseite" }));
    const option = (name: string) => row.getByRole("button", { name });
    expect(option("Aus")).toHaveAttribute("aria-pressed", "true");
    for (const name of ["An", "Aus"]) {
      fireEvent.click(option(name));
      await settle();
      expect(option(name)).toHaveAttribute("aria-pressed", "true");
    }
    expect(routes.patches).toEqual([
      { experimental: { dashboard_bars: true } },
      { experimental: { dashboard_bars: false } },
    ]);
  });

  it("switches the passthrough of single audio formats", async () => {
    const routes = installCatalogRoutes(installDaemonFakes());
    const all = { ac3: true, eac3: true, dts: true, dts_hd: true, truehd: true };
    routes.settings = { ...routes.settings, player: { audio_passthrough: all } } as typeof routes.settings;
    await renderPage("player");
    expect(screen.getByRole("button", { name: "Wiedergabe & Ton" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("region", { name: "Audio-Durchleitung" })).toHaveTextContent(/als PCM aus/);
    const toggle = async (title: string, name: "An" | "Aus") => {
      fireEvent.click(within(screen.getByRole("region", { name: title })).getByRole("button", { name }));
      await settle();
    };
    const isOn = (title: string) =>
      within(screen.getByRole("region", { name: title }))
        .getByRole("button", { name: "An" })
        .getAttribute("aria-pressed") === "true";

    await toggle("Dolby TrueHD", "Aus");
    expect(isOn("Dolby TrueHD")).toBe(false);
    expect(isOn("Dolby Digital")).toBe(true);
    // DTS-HD depends on DTS.
    await toggle("DTS", "Aus");
    expect(isOn("DTS-HD & DTS:X")).toBe(false);
    await toggle("DTS-HD & DTS:X", "An");
    expect(isOn("DTS")).toBe(true);
    expect(routes.patches).toEqual(
      [
        { ...all, truehd: false },
        { ...all, truehd: false, dts: false },
        { ...all, truehd: false },
      ].map((audio_passthrough) => ({ player: { audio_passthrough } })),
    );
  });

  it("says that Steam needs no setup", async () => {
    installCatalogRoutes(installDaemonFakes());
    await renderPage("steam");
    expect(screen.getByRole("heading", { name: "Steam" })).toBeInTheDocument();
    expect(screen.getByText(/nichts einzurichten/)).toBeInTheDocument();
  });
});

describe("SettingsPage: Jellyfin", () => {
  const account = { id: "a1", user_id: "u1", name: "Anna", color: "#38bdf8", trailers_enabled: true, has_pin: false };

  function installJellyfinRoutes() {
    const routes = installCatalogRoutes(installDaemonFakes());
    const base = globalThis.fetch;
    const jellyfin = { status: "pending", calls: [] as [string, string, unknown][] };
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input)).pathname;
        if (!path.startsWith("/api/v1/jellyfin/")) return base(input, init);
        const method = init?.method ?? "GET";
        const rest = path.slice("/api/v1/jellyfin/profiles".length);
        jellyfin.calls.push([method, rest, typeof init?.body === "string" ? JSON.parse(init.body) : undefined]);
        if (rest === "/quickconnect") return json({ ok: true, session_id: "s1", code: "123456" });
        if (rest === "/quickconnect/s1") return json({ ok: true, status: jellyfin.status });
        return json({ ok: true, default_account_id: null, accounts: [account] });
      }),
    );
    const writes = () => jellyfin.calls.filter(([method]) => method !== "GET");
    return { routes, jellyfin, writes };
  }

  it("saves the server address and enables Jellyfin", async () => {
    const { routes } = installJellyfinRoutes();
    await renderPage("jellyfin");
    fireEvent.change(screen.getByRole("textbox", { name: "Server-Adresse" }), {
      target: { value: " http://jellyfin.lan:8096 " },
    });
    await press("Speichern");
    expect(routes.patches).toEqual([{ jellyfin: { server_url: "http://jellyfin.lan:8096", enabled: true } }]);
  });

  it("manages accounts: default, trailers, PIN and removal with confirmation", async () => {
    const { writes } = installJellyfinRoutes();
    await renderPage("jellyfin");
    await press("Standardkonto: Anna");
    await press("Trailer für Anna");
    await press("PIN setzen");
    fireEvent.change(screen.getByLabelText("Neue PIN für Anna"), { target: { value: "4711" } });
    await press("PIN speichern");
    await press("Anna entfernen");
    expect(writes()).toHaveLength(3);
    await press("Anna wirklich entfernen");
    expect(writes()).toEqual([
      ["PATCH", "/a1", { default: true }],
      ["PATCH", "/a1", { trailers_enabled: false }],
      ["PATCH", "/a1", { pin: "4711" }],
      ["DELETE", "/a1", undefined],
    ]);
  });

  it("shows the Quick Connect code and polls until it is approved", async () => {
    const { jellyfin } = installJellyfinRoutes();
    await renderPage("jellyfin");
    vi.useFakeTimers();
    try {
      await press("Mit Quick Connect verbinden");
      expect(screen.getByRole("status", { name: "Quick-Connect-Code" })).toHaveTextContent("123456");
      await act(() => vi.advanceTimersByTimeAsync(2000));
      jellyfin.status = "approved";
      await act(() => vi.advanceTimersByTimeAsync(2000));
      expect(screen.getByText("Konto verbunden.")).toBeInTheDocument();
      expect(screen.queryByRole("status", { name: "Quick-Connect-Code" })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
