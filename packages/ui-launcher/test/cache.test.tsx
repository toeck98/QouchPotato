/** The cache menu: settings that moved there, the downloads submenu, the category browser and BACK. */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { doesFocusableExist, getCurrentFocusKey, setFocus } from "@noriginmedia/norigin-spatial-navigation";
import { type CacheItem, type DownloadJob, type DownloadKind, formatBytes, type Settings } from "@qouchpotato/ui-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import App from "../src/App";
import { installCatalogRoutes, makeSettings } from "./support/catalog";
import { FakeWebSocket, flushAsync, installDaemonFakes, makeState } from "./support/daemon-fakes";

afterEach(() => {
  vi.useRealTimers();
});

const item = (key: string, patch: Partial<CacheItem> = {}): CacheItem => ({
  key,
  category: "trailers",
  title: key,
  source: "youtube",
  source_url: null,
  bytes: 5 * 1024 * 1024,
  created_at: "2026-12-20T10:00:00.000Z",
  last_accessed_at: null,
  mime_type: "video/mp4",
  preview_url: null,
  profile_ids: [],
  protected: false,
  error: null,
  actions: ["delete", "refresh", "block"],
  ...patch,
});

const summary = (category: string, patch: object = {}) => ({
  category,
  count: 2,
  bytes: 3 * 1024 ** 3,
  failed: 0,
  limit_bytes: null,
  shared_limit: false,
  retention_days: null,
  ...patch,
});

const job = (id: string, kind: DownloadKind, title: string): DownloadJob => ({
  id,
  kind,
  title,
  status: "failed",
  progressPct: null,
  bytesDownloaded: null,
  bytesTotal: null,
  error: "HTTP 404",
  retryable: true,
  updatedAt: "2026-12-30T10:00:00Z",
});

const queueEntry = { season: null, provider: "jellyfin", priority: 1, wait: null, until: null, error: null };

function installCacheDaemon() {
  const routes = installCatalogRoutes(installDaemonFakes(makeState()));
  const trailers = {
    enabled: true,
    start_muted: true,
    cinema_idle_s: 6,
    max_cache_gb: 50,
    min_free_gb: 100,
    retention_days: 14,
  };
  const cache = {
    show_protected_in_cache: false,
    jellyfin_image_cache_enabled: false,
    jellyfin_image_cache_max_gb: 2,
    jellyfin_image_cache_smart_next: false,
  };
  routes.settings = { ...makeSettings(), trailers, cache } as Settings;
  const base = globalThis.fetch;
  const daemon = {
    routes,
    categories: [
      summary("trailers", { limit_bytes: 50 * 1024 ** 3, retention_days: 14, failed: 1 }),
      summary("jellyfin_images", { limit_bytes: 2 * 1024 ** 3, shared_limit: true }),
      summary("other_images", { count: 0, bytes: 0, limit_bytes: 2 * 1024 ** 3, shared_limit: true }),
      summary("immich_photos", { count: 1, bytes: 2048 }),
      summary("tools"),
    ],
    items: [item("Dark"), item("Lost")] as CacheItem[],
    hidden: 3,
    /** Entries of one page; small to test paging. */
    pageSize: 50,
    actionReply: { status: 200, body: { ok: true, status: "deleted" } as object },
    jobs: [job("tool:deno", "tool", "deno")],
    queue: {
      ok: true,
      enabled: true,
      counts: { running: 0, queued: 0, waiting: 0, failed: 1 },
      items: [{ ...queueEntry, id: "jf:2", title: "Severance", source: null, status: "failed", error: "NOT_FOUND" }],
    },
    reload: { status: 200, body: { ok: true, removed: 7 } as object },
    /** `METHOD path?query` of everything the cache menu asks for. */
    calls: [] as string[],
    actions: [] as [string, unknown][],
    retried: [] as string[],
  };
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const path = url.pathname;
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      if (path.startsWith("/api/v1/cache")) daemon.calls.push(`${method} ${path}${url.search}`);
      if (path === "/api/v1/cache") return json({ ok: true, categories: daemon.categories });
      const list = /^\/api\/v1\/cache\/([a-z_]+)\/items$/.exec(path);
      if (list) {
        const offset = Number(url.searchParams.get("offset") ?? 0);
        const search = url.searchParams.get("search")?.toLowerCase() ?? "";
        const failed = url.searchParams.get("filter") === "failed";
        const all = daemon.items.filter(
          (i) => (i.title ?? "").toLowerCase().includes(search) && (!failed || i.error !== null),
        );
        return json({
          ok: true,
          category: list[1],
          total: all.length,
          offset,
          limit: daemon.pageSize,
          hidden: daemon.routes.settings.cache.show_protected_in_cache ? 0 : daemon.hidden,
          items: all.slice(offset, offset + daemon.pageSize),
        });
      }
      const action = /^\/api\/v1\/cache\/[a-z_]+\/items\/([^/]+)$/.exec(path);
      if (action) {
        const key = decodeURIComponent(action[1]!);
        daemon.actions.push([key, body]);
        if (daemon.actionReply.status === 200 && body.action !== "refresh") {
          daemon.items = daemon.items.filter((i) => i.key !== key);
        }
        return json(daemon.actionReply.body, daemon.actionReply.status);
      }
      if (/^\/api\/v1\/cache\/[a-z_]+\/clear$/.test(path)) {
        const removed = daemon.items.length;
        daemon.items = [];
        return json({ ok: true, removed });
      }
      if (path === "/api/v1/downloads") return json({ ok: true, jobs: daemon.jobs });
      const retry = /^\/api\/v1\/downloads\/([^/]+)\/retry$/.exec(path)?.[1];
      if (retry) {
        daemon.retried.push(decodeURIComponent(retry));
        const updated = { ...daemon.jobs[0]!, status: "queued", error: null, retryable: false };
        return json({ ok: true, job: { ...updated, updatedAt: "2026-12-30T10:00:01Z" } });
      }
      if (path === "/api/v1/trailers/queue") return json(daemon.queue);
      if (path === "/api/v1/images/reload") return json(daemon.reload.body, daemon.reload.status);
      return base(input, init);
    }),
  );
  return daemon;
}

async function settle() {
  for (let i = 0; i < 3; i++) await flushAsync();
  // focusLater() waits for the next render.
  await act(() => new Promise((resolve) => setTimeout(resolve, 5)));
}

async function click(name: string | RegExp) {
  fireEvent.click(await screen.findByRole("button", { name }));
  await settle();
}

const CODES: Record<string, number> = { Enter: 13 };
async function press(key: string) {
  await act(async () => {
    fireEvent.keyDown(window, { key, code: key, keyCode: CODES[key] ?? 0 });
    fireEvent.keyUp(window, { key, code: key, keyCode: CODES[key] ?? 0 });
  });
  await settle();
}

/** OK on the focusable with this key, as with the remote. */
async function ok(focusKey: string) {
  await waitFor(() => expect(doesFocusableExist(focusKey)).toBe(true));
  await act(async () => {
    await setFocus(focusKey);
  });
  await press("Enter");
}

const focused = (focusKey: string) => waitFor(() => expect(getCurrentFocusKey()).toBe(focusKey));

async function openCacheTab() {
  render(<App />);
  await flushAsync();
  FakeWebSocket.last.serverOpen();
  await click("Einstellungen");
  await click("Cache");
  await screen.findByRole("button", { name: /^Werkzeuge/ });
}

const dialog = (name: string) => screen.queryByRole("dialog", { name });
const row = (title: string) => screen.queryByRole("button", { name: new RegExp(`^(Keine Vorschau)?${title}`) });

describe("Cache menu: settings", () => {
  it("has the limits that were under „Trailer“ before, and the retention", async () => {
    const daemon = installCacheDaemon();
    await openCacheTab();
    await click("Speicherplatz verringern");
    await click("Frei lassen erhöhen");
    await click("Aufbewahrung erhöhen");
    await click("Anzeigen");
    expect(daemon.routes.patches).toEqual([
      { trailers: { max_cache_gb: 40 } },
      { trailers: { min_free_gb: 110 } },
      { trailers: { retention_days: 15 } },
      { cache: { show_protected_in_cache: true } },
    ]);
    expect(screen.getByRole("status", { name: "Aufbewahrung" })).toHaveTextContent("15 Tage");
  });

  it("offers the Jellyfin image cache as opt-in, with size and smart download", async () => {
    const daemon = installCacheDaemon();
    await openCacheTab();
    const region = (name: string) => screen.queryByRole("region", { name });
    const optIn = () => screen.getByRole("region", { name: "Jellyfin-Bilder cachen (Opt-In)" });
    expect(optIn()).toHaveTextContent("ersetzt aber nicht den Jellyfin-Server");
    expect(within(optIn()).getByRole("button", { name: "Aus" })).toHaveAttribute("aria-pressed", "true");
    expect(region("Größe für Jellyfin-Bilder")).toBeNull();
    expect(region("Smarter Vorab-Download")).toBeNull();

    fireEvent.click(within(optIn()).getByRole("button", { name: "An" }));
    await settle();
    const size = within(screen.getByRole("region", { name: "Größe für Jellyfin-Bilder" }));
    expect(size.getByRole("button", { name: "2" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(size.getByRole("button", { name: "5" }));
    await settle();
    const next = within(screen.getByRole("region", { name: "Smarter Vorab-Download" }));
    fireEvent.click(next.getByRole("button", { name: "An" }));
    await settle();
    expect(daemon.routes.patches).toEqual([
      { cache: { jellyfin_image_cache_enabled: true } },
      { cache: { jellyfin_image_cache_max_gb: 5 } },
      { cache: { jellyfin_image_cache_smart_next: true } },
    ]);
  });

  it("leaves only the trailer options under „Trailer“", async () => {
    installCacheDaemon();
    await openCacheTab();
    await click("Trailer");
    for (const name of ["Ton", "Kinomodus", "Startverzögerung", "Bei aktivem VPN", "Tempo", "Auflösung", "KinoCheck"]) {
      expect(screen.getByRole("region", { name })).toBeInTheDocument();
    }
    expect(screen.getByRole("region", { name: "Vorab laden" })).toBeInTheDocument();
    for (const name of ["Speicherplatz für Trailer", "Frei lassen", "Aufbewahrung", "Bilder", "Warteschlange"]) {
      expect(screen.queryByRole("region", { name })).toBeNull();
    }
    expect(screen.queryByRole("button", { name: /^deno/ })).toBeNull();
  });

  it("reloads the images and says how it went", async () => {
    const daemon = installCacheDaemon();
    await openCacheTab();
    await click("Hintergrundbilder nachladen");
    expect(screen.getByText(/7 Bilder aus dem Zwischenspeicher entfernt/)).toBeInTheDocument();
    daemon.reload = { status: 500, body: { error: "internal", message: "kaputt" } };
    await click("Hintergrundbilder nachladen");
    expect(screen.getByText(/^Fehlgeschlagen: /)).toBeInTheDocument();
  });

  it("shows count, size, limits and what is hidden per category", async () => {
    const daemon = installCacheDaemon();
    await openCacheTab();
    const entry = (name: RegExp) => screen.getByRole("button", { name });
    await waitFor(() => expect(entry(/^Trailer\d/)).toHaveTextContent("3 ausgeblendet (PIN-geschützt)"));
    expect(entry(/^Trailer\d/)).toHaveTextContent("2 Einträge · 3 GB · 1 fehlgeschlagen");
    expect(entry(/^Trailer\d/)).toHaveTextContent("höchstens 50 GB · 14 Tage Aufbewahrung");
    expect(entry(/^Jellyfin-Bilder/)).toHaveTextContent("gemeinsames Limit für Bilder: 2 GB");
    expect(entry(/^Immich-Fotos/)).toHaveTextContent("1 Eintrag · 2 KB");
    // Nothing there, or never protected: not asked for.
    const asked = daemon.calls.filter((c) => c.includes("/items"));
    expect(asked.some((c) => /other_images|immich_photos|tools/.test(c))).toBe(false);
    await click("Anzeigen");
    await waitFor(() => expect(entry(/^Trailer\d/)).not.toHaveTextContent("ausgeblendet"));
  });
});

describe("Cache menu: downloads submenu", () => {
  it("lists the downloads and the queue, repeats a failed one and goes back to its entry", async () => {
    const daemon = installCacheDaemon();
    await openCacheTab();
    await ok("CACHE_DOWNLOADS");
    const menu = within(screen.getByRole("dialog", { name: "Downloads / Warteschlange" }));
    expect(menu.getByText("Severance")).toBeInTheDocument();
    await click(/^deno.*Wiederholen$/);
    expect(daemon.retried).toEqual(["tool:deno"]);
    expect(menu.getByRole("button", { name: /^deno.*Eingereiht$/ })).toBeInTheDocument();
    await press("Escape");
    expect(dialog("Downloads / Warteschlange")).toBeNull();
    await focused("CACHE_DOWNLOADS");
    // Still in the settings; only the next BACK leaves them.
    expect(screen.getByRole("navigation", { name: "Einstellungsbereiche" })).toBeInTheDocument();
    await press("Escape");
    expect(screen.queryByRole("navigation", { name: "Einstellungsbereiche" })).toBeNull();
  });

  it("repeats a failed trailer from the queue", async () => {
    const daemon = installCacheDaemon();
    daemon.jobs = [job("trailer:jf:2", "trailer_youtube", "Severance")];
    await openCacheTab();
    await click(/^Downloads \/ Warteschlange/);
    await click(/^Fehlgeschlagen.*Severance.*Wiederholen$/);
    expect(daemon.retried).toEqual(["trailer:jf:2"]);
  });

  it("shows the progress of a trailer and reads the queue again on request", async () => {
    const daemon = installCacheDaemon();
    daemon.jobs = [{ ...job("trailer:jf:2", "trailer_youtube", "Severance"), status: "downloading", progressPct: 42 }];
    await openCacheTab();
    await click(/^Downloads \/ Warteschlange/);
    expect(screen.getByRole("progressbar", { name: "Fortschritt Severance" })).toHaveAttribute("aria-valuenow", "42");
    // A trailer is listed once, in the queue.
    expect(screen.queryByRole("region", { name: "Downloads" })).toBeNull();
    daemon.queue = { ...daemon.queue, counts: { running: 0, queued: 0, waiting: 0, failed: 0 }, items: [] };
    await click("Aktualisieren");
    expect(screen.getByText("Die Warteschlange ist leer.")).toBeInTheDocument();
  });
});

describe("Cache menu: category browser", () => {
  async function openTrailers() {
    const daemon = installCacheDaemon();
    await openCacheTab();
    await ok("CACHE_CATEGORY_trailers");
    await screen.findByRole("dialog", { name: "Trailer" });
    await waitFor(() => expect(row("Dark")).toBeInTheDocument());
    return daemon;
  }

  it("goes back from an entry to the list, then to the menu", async () => {
    await openTrailers();
    await ok("CACHE_ITEM_Lost");
    await focused("CACHE_DETAIL_BACK");
    expect(screen.getByRole("region", { name: "Details" })).toHaveTextContent("5 MB");
    await press("Escape");
    expect(screen.queryByRole("region", { name: "Details" })).toBeNull();
    await focused("CACHE_ITEM_Lost");
    await press("BrowserBack");
    expect(dialog("Trailer")).toBeNull();
    await focused("CACHE_CATEGORY_trailers");
  });

  it("goes back one step with the button too", async () => {
    await openTrailers();
    await ok("CACHE_ITEM_Dark");
    await click("Zurück");
    expect(dialog("Trailer")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Details" })).toBeNull();
    await click("Zurück");
    expect(dialog("Trailer")).toBeNull();
  });

  it("sorts, filters, searches and pages", async () => {
    const daemon = installCacheDaemon();
    daemon.pageSize = 1;
    daemon.items = [item("Dark"), item("Lost", { error: "NOT_FOUND", actions: ["refresh", "block"], bytes: 0 })];
    await openCacheTab();
    await click(/^Trailer\d/);
    expect(screen.getByText("Seite 1 von 2")).toBeInTheDocument();
    expect(screen.getByText("2 Einträge · 3 ausgeblendet (PIN-geschützt)")).toBeInTheDocument();
    await click("Nächste Seite");
    expect(row("Lost")).toHaveTextContent("Fehlgeschlagen: kein Trailer gefunden");
    await click("Größte");
    expect(screen.getByText("Seite 1 von 2")).toBeInTheDocument();
    await click("Fehlgeschlagen");
    expect(row("Dark")).toBeNull();
    expect(daemon.calls.at(-1)).toBe("GET /api/v1/cache/trailers/items?offset=0&sort=size&filter=failed");
    await click("Alle");
    const input = screen.getByRole("textbox", { name: "Suche" });
    fireEvent.change(input, { target: { value: " dar " } });
    fireEvent.keyDown(input, { key: "Enter" });
    await settle();
    expect(row("Dark")).toBeInTheDocument();
    expect(row("Lost")).toBeNull();
    expect(daemon.calls.at(-1)).toContain("search=dar");
    // The key stayed in the field: the submenu is still open.
    fireEvent.keyDown(input, { key: "Backspace" });
    expect(dialog("Trailer")).toBeInTheDocument();
  });

  it("offers the actions of the entry and focuses the next one after deleting", async () => {
    const daemon = await openTrailers();
    await ok("CACHE_ITEM_Dark");
    const details = within(screen.getByRole("region", { name: "Details" }));
    expect(details.getByRole("button", { name: "Neu laden" })).toBeInTheDocument();
    expect(details.getByRole("button", { name: "Löschen & nicht mehr laden" })).toBeInTheDocument();
    await ok("CACHE_ACTION_delete");
    expect(daemon.actions).toEqual([["Dark", { action: "delete" }]]);
    expect(within(screen.getByRole("dialog")).getByRole("status")).toHaveTextContent("Gelöscht.");
    expect(row("Dark")).toBeNull();
    await focused("CACHE_ITEM_Lost");
  });

  it("blocks a trailer", async () => {
    const daemon = await openTrailers();
    daemon.actionReply = { status: 200, body: { ok: true, status: "blocked" } };
    await ok("CACHE_ITEM_Lost");
    await click("Löschen & nicht mehr laden");
    expect(daemon.actions).toEqual([["Lost", { action: "block" }]]);
    expect(within(screen.getByRole("dialog")).getByRole("status")).toHaveTextContent("wird nicht mehr geladen");
    await focused("CACHE_ITEM_Dark");
  });

  it("only shows what an entry allows and why an action failed", async () => {
    const daemon = installCacheDaemon();
    daemon.items = [item("mpv", { category: "tools", source: "0.40", actions: ["refresh"] })];
    daemon.actionReply = { status: 409, body: { error: "not_reloadable", message: "mpv geht gerade nicht" } };
    await openCacheTab();
    await click(/^Werkzeuge/);
    expect(screen.queryByRole("button", { name: "Kategorie leeren" })).toBeNull();
    await click(/mpv/);
    expect(screen.queryByRole("button", { name: "Löschen" })).toBeNull();
    await click("Neu laden");
    expect(screen.getByRole("alert")).toHaveTextContent("mpv geht gerade nicht");
    expect(screen.getByRole("region", { name: "Details" })).toHaveTextContent("Version 0.40");
  });

  it("shows a placeholder without a preview and when it cannot be loaded", async () => {
    const daemon = installCacheDaemon();
    daemon.items = [
      item("poster", { category: "jellyfin_images", preview_url: "/img/v1/jf/a?sig=1&preview=1", actions: ["delete"] }),
      item("old", { category: "jellyfin_images", actions: ["delete"] }),
    ];
    await openCacheTab();
    await click(/^Jellyfin-Bilder/);
    await click(/poster/);
    const picture = screen.getByRole("img", { name: "Vorschau poster" });
    expect(picture).toHaveAttribute("src", expect.stringContaining("/img/v1/jf/a?sig=1&preview=1"));
    fireEvent.error(picture);
    expect(screen.getByRole("img", { name: "Keine Vorschau" })).toBeInTheDocument();
    await click("Zur Liste");
    await click(/old/);
    expect(screen.getByRole("img", { name: "Keine Vorschau" })).toBeInTheDocument();
  });

  it("empties the category only after a confirmation", async () => {
    const daemon = await openTrailers();
    await ok("CACHE_CLEAR");
    await focused("CACHE_CLEAR_CANCEL");
    // BACK only closes the question.
    await press("Escape");
    expect(screen.queryByRole("region", { name: "Kategorie leeren" })).toBeNull();
    expect(dialog("Trailer")).toBeInTheDocument();
    await focused("CACHE_CLEAR");
    expect(daemon.calls.filter((c) => c.startsWith("POST"))).toEqual([]);
    await ok("CACHE_CLEAR");
    await ok("CACHE_CLEAR_CONFIRM");
    expect(daemon.calls.filter((c) => c.startsWith("POST"))).toEqual(["POST /api/v1/cache/trailers/clear"]);
    expect(within(screen.getByRole("dialog")).getByRole("status")).toHaveTextContent("2 Dateien gelöscht.");
    expect(within(screen.getByRole("dialog")).getByText(/^0 Einträge/)).toBeInTheDocument();
  });

  it("marks entries of protected accounts once they are shown", async () => {
    const daemon = installCacheDaemon();
    daemon.items = [item("Geheim", { protected: true })];
    await openCacheTab();
    await click("Anzeigen");
    await click(/^Trailer\d/);
    expect(screen.getByRole("img", { name: "PIN-geschützt" })).toBeInTheDocument();
    expect(screen.queryByText(/ausgeblendet/)).toBeNull();
  });
});

describe("formatBytes", () => {
  it("steps through the units", () => {
    expect([0, 1536, 5 * 1024 ** 2, 1.5 * 1024 ** 3].map(formatBytes)).toEqual(["0 B", "2 KB", "5 MB", "1,5 GB"]);
  });
});
