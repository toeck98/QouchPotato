/** The opt-in cache of the Jellyfin images: settings, loading ahead, its own limit and the cache menu. */
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type CatalogItem, cacheSettingsSchema, defaultSettings, type Settings } from "@qouchpotato/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDaemon, type QouchPotatoDaemon } from "../src/bootstrap.js";
import { FileSecretStore } from "../src/core/secret-store.js";
import { SettingsStore } from "../src/core/settings-store.js";
import { DiskImageCache, ImageProxy } from "../src/services/image-proxy.js";
import { JellyfinImagePrefetcher } from "../src/services/cache/jellyfin-image-prefetch.js";
import { DownloadRegistry } from "../src/services/downloads.js";
import { defaultConfig } from "./helpers/fakes.js";

const png = (size = 100): Buffer =>
  Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(size - 8, 7)]);
const imageResponse = (size?: number): Response =>
  new Response(new Uint8Array(png(size)), { headers: { "content-type": "image/png" } });
const files = (dir: string): string[] => {
  try {
    return readdirSync(dir).filter((name) => name.endsWith(".png"));
  } catch {
    return [];
  }
};

let dir: string;
const cleanup: (() => Promise<unknown>)[] = [];
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "qp-jf-images-"));
});
afterEach(async () => {
  for (const stop of cleanup.splice(0)) await stop();
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

describe("settings", () => {
  it("is off by default, with 2 GB and without the successors", () => {
    expect(defaultSettings().cache).toEqual({
      show_protected_in_cache: false,
      jellyfin_image_cache_enabled: false,
      jellyfin_image_cache_max_gb: 2,
      jellyfin_image_cache_smart_next: false,
    });
  });

  it("accepts 0.5 to 50 GB and nothing unknown", () => {
    const valid = (value: object): boolean => cacheSettingsSchema.safeParse(value).success;
    expect(valid({ jellyfin_image_cache_max_gb: 0.5 })).toBe(true);
    expect(valid({ jellyfin_image_cache_max_gb: 50 })).toBe(true);
    expect(valid({ jellyfin_image_cache_max_gb: 0.4 })).toBe(false);
    expect(valid({ jellyfin_image_cache_max_gb: 51 })).toBe(false);
    expect(valid({ jellyfin_image_cache_size: 1 })).toBe(false);
  });
});

describe("disk cache", () => {
  const key = (seed: string): string => seed.repeat(64);

  it("evicts when the limit shrinks, keeping what was marked as wanted", async () => {
    const cache = new DiskImageCache(path.join(dir, "c"), { maxBytes: 1000 });
    for (const seed of ["a", "b", "c"]) await cache.put(key(seed), "image/png", png(100));
    expect(await cache.keep(key("a"))).toBe(100);
    expect(await cache.keep(key("d"))).toBeNull();
    await cache.setMaxBytes(200);
    expect(cache.maxBytes).toBe(200);
    expect(cache.keys()).toEqual([key("c"), key("a")]);
    await cache.flush();
  });
});

// ---------------------------------------------------------------------------
// The worker on its own
// ---------------------------------------------------------------------------

interface WorkerOptions {
  refs?: string[];
  successors?: string[];
  maxBytes?: number;
}

function worker(options: WorkerOptions = {}) {
  const settings = defaultSettings();
  settings.cache.jellyfin_image_cache_enabled = true;
  const listeners = new Set<() => void>();
  const state = { idle: true, now: 0, broken: false, refs: options.refs ?? ["a", "b", "c"] };
  const own = new DiskImageCache(path.join(dir, "own"), { maxBytes: options.maxBytes ?? 1_000_000 });
  const fetched: string[] = [];
  /** Runs after every image the server delivered. */
  const hooks: (() => void)[] = [];
  const proxy = new ImageProxy({
    cacheDir: path.join(dir, "shared"),
    fetch: (async (input: string) => {
      if (state.broken) return new Response(null, { status: 500 });
      fetched.push(new URL(input).pathname.slice(1));
      for (const hook of hooks) hook();
      return imageResponse();
    }) as never,
    lookup: async () => [{ address: "93.184.215.14", family: 4 }],
  });
  proxy.registerProvider("jf", {
    allowedHosts: ["img.example.com"],
    resolve: (ref) => ({ url: `https://img.example.com/${ref}` }),
    cache: own,
  });
  const card = (ref: string) => ({ images: { poster: { url: `/img/v1/jf/${ref}?exp=1&sig=x` } } }) as CatalogItem;
  const downloads = new DownloadRegistry();
  const successors = vi.fn(async () => (options.successors ?? []).map(card));
  const prefetcher = new JellyfinImagePrefetcher({
    cache: own,
    imageProxy: proxy,
    settings: {
      get: () => settings,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    catalog: {
      getSection: async () => ({
        etag: "",
        response: {
          rows: [
            { provider: "jellyfin", items: state.refs.map(card) },
            { provider: "steam", items: [card("game")] },
          ],
        } as never,
      }),
      on: () => ({}) as never,
      off: () => ({}) as never,
    },
    successors,
    idle: () => state.idle,
    downloads,
    now: () => state.now,
  });
  cleanup.push(async () => {
    await prefetcher.stop();
    await own.flush();
    await proxy.cache?.flush();
  });
  const change = (patch: Partial<Settings["cache"]>): void => {
    Object.assign(settings.cache, patch);
    for (const listener of listeners) listener();
  };
  const job = () => downloads.get("jellyfin-images");
  return { prefetcher, settings, state, own, fetched, hooks, downloads, successors, change, job };
}

describe("loading ahead", () => {
  it("loads what is missing into its own cache and reports x of y", async () => {
    const t = worker();
    await t.prefetcher.run();
    expect(t.fetched).toEqual(["a", "b", "c"]);
    expect(files(path.join(dir, "own"))).toHaveLength(3);
    expect(files(path.join(dir, "shared"))).toEqual([]);
    expect(t.job()).toMatchObject({
      kind: "jellyfin_images",
      status: "completed",
      title: "Jellyfin-Bilder vorab laden: 3 von 3",
      progressPct: 100,
      bytesDownloaded: 300,
    });
    t.state.refs = ["a", "d"];
    await t.prefetcher.run();
    expect(t.fetched).toEqual(["a", "b", "c", "d"]);
    expect(t.job()?.title).toBe("Jellyfin-Bilder vorab laden: 1 von 1");
  });

  it("does nothing while off", async () => {
    const t = worker();
    t.settings.cache.jellyfin_image_cache_enabled = false;
    await t.prefetcher.run({ force: true });
    await t.prefetcher.tick();
    expect(t.fetched).toEqual([]);
    expect(t.job()).toBeUndefined();
  });

  it("waits until nobody uses the computer, and not after every change", async () => {
    const t = worker();
    t.state.idle = false;
    await t.prefetcher.tick();
    expect(t.fetched).toEqual([]);
    t.state.idle = true;
    await t.prefetcher.tick();
    expect(t.fetched).toEqual(["a", "b", "c"]);
    t.state.refs = ["d"];
    t.state.now = 7 * 3600_000;
    await t.prefetcher.tick();
    expect(t.fetched).toContain("d");
  });

  it("pauses when the computer is needed and goes on later", async () => {
    const t = worker();
    t.hooks.push(() => {
      t.state.idle = false;
    });
    await t.prefetcher.run();
    expect(t.fetched).toEqual(["a"]);
    expect(t.job()).toMatchObject({ status: "queued", title: "Jellyfin-Bilder vorab laden: 1 von 3" });
    t.hooks.length = 0;
    t.state.idle = true;
    await t.prefetcher.tick();
    expect(t.fetched).toEqual(["a", "b", "c"]);
    expect(t.job()).toMatchObject({ status: "completed", title: "Jellyfin-Bilder vorab laden: 2 von 2" });
  });

  it("asks for the successors only when that is chosen", async () => {
    const t = worker({ successors: ["next"] });
    await t.prefetcher.run();
    expect(t.successors).not.toHaveBeenCalled();
    t.settings.cache.jellyfin_image_cache_smart_next = true;
    await t.prefetcher.run();
    expect(t.fetched).toEqual(["a", "b", "c", "next"]);
  });

  it("does not load more than fits, the first ones stay", async () => {
    const refs = [..."abcdefghijkl"];
    const t = worker({ refs, maxBytes: 1000 });
    await t.prefetcher.run();
    await t.prefetcher.run();
    expect(t.fetched).toEqual(refs.slice(0, 9));
    expect(t.own.totalBytes).toBe(900);
  });

  it("gives up after several failures and can be repeated", async () => {
    const t = worker({ refs: ["a", "b", "c", "d", "e", "f", "g"] });
    t.state.broken = true;
    await t.prefetcher.run();
    expect(t.job()).toMatchObject({
      status: "failed",
      retryable: true,
      error: "5 von 7 Bildern konnten nicht geladen werden.",
    });
    t.state.broken = false;
    // Somebody pressed „Wiederholen“, so the computer is not idle.
    t.state.idle = false;
    await t.downloads.retry("jellyfin-images", { source: "ui" as never });
    await vi.waitFor(() => expect(t.job()?.status).toBe("completed"));
    expect(t.fetched).toHaveLength(7);
  });

  it("does not call a failure solved while the server has nothing to say", async () => {
    const t = worker();
    t.state.broken = true;
    await t.prefetcher.run();
    t.state.refs = [];
    await t.prefetcher.run();
    expect(t.job()).toMatchObject({ status: "failed", error: "Jellyfin liefert gerade keine Bilder." });
  });

  it("cannot be repeated while off", async () => {
    const t = worker();
    t.state.broken = true;
    await t.prefetcher.run();
    t.settings.cache.jellyfin_image_cache_enabled = false;
    await expect(t.downloads.retry("jellyfin-images", { source: "ui" as never })).rejects.toMatchObject({
      code: "not_retryable",
    });
    expect(t.job()?.status).toBe("failed");
  });

  it("follows the chosen size and forgets its job when switched off", async () => {
    const t = worker();
    t.prefetcher.start();
    expect(t.own.maxBytes).toBe(2 * 1024 ** 3);
    t.change({ jellyfin_image_cache_max_gb: 0.5 });
    expect(t.own.maxBytes).toBe(1024 ** 3 / 2);
    await t.prefetcher.run();
    expect(t.job()).toBeDefined();
    t.change({ jellyfin_image_cache_enabled: false });
    expect(t.job()).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// In the daemon
// ---------------------------------------------------------------------------

const movie = (id: string) => ({
  Id: id,
  Name: `Film ${id}`,
  Type: "Movie",
  ImageTags: { Primary: "p" },
});
const episode = (number: number) => ({
  Id: `e${number}`,
  Name: `Folge ${number}`,
  Type: "Episode",
  SeriesName: "Show",
  SeriesId: "s1",
  ParentIndexNumber: 1,
  IndexNumber: number,
  ImageTags: { Primary: "still" },
  SeriesPrimaryImageTag: "sp",
});

/** REST and images of a server with one series and a collection of three films. */
function fakeJellyfin() {
  const images: string[] = [];
  const state = { broken: false };
  const json = (body: unknown): Response =>
    new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  const list = (items: object[]): Response => json({ Items: items });
  const fetch = (async (input: string | URL) => {
    const url = new URL(String(input));
    const image = /^\/Items\/([^/]+)\/Images\/(\w+)/.exec(url.pathname);
    if (image) {
      if (state.broken) return new Response(null, { status: 500 });
      images.push(`${image[1]} ${image[2]}`);
      return imageResponse();
    }
    const query = url.searchParams;
    switch (url.pathname) {
      case "/Users/AuthenticateByName":
        return json({ AccessToken: "token", User: { Id: "u1", Name: "alice" } });
      case "/Users/u1":
        return json({ Id: "u1", Name: "alice" });
      case "/UserItems/Resume":
        return list([movie("m1"), episode(1)]);
      case "/Shows/NextUp":
        return list([episode(1)]);
      case "/Shows/s1/Episodes":
        return list([1, 2, 3, 4].slice(0, Number(query.get("limit"))).map(episode));
      case "/UserViews":
        return list([]);
      case "/Movies/Recommendations":
        return json([]);
      case "/Items":
        if (query.get("includeItemTypes") === "BoxSet") return list([{ Id: "box", Type: "BoxSet" }]);
        if (query.get("parentId") === "box") return list([movie("m1"), movie("m2"), movie("m3")]);
        return list([]);
      default:
        return new Response(null, { status: 404 });
    }
  }) as unknown as typeof globalThis.fetch;
  return { fetch, images, state };
}

const TOKEN = ["image", "cache", "test"].join("-");
const AUTH = { authorization: `Bearer ${TOKEN}` };

async function startDaemon() {
  const server = fakeJellyfin();
  const config = defaultConfig();
  config.server.host = "127.0.0.1";
  config.server.port = 0;
  config.server.auth_token = TOKEN;
  config.cec.enabled = false;
  config.jellyfin.enabled = true;
  config.jellyfin.server_url = "http://192.168.1.10:8096";
  const dataDir = path.join(dir, "data");
  const daemon: QouchPotatoDaemon = createDaemon({
    config,
    dataDir,
    simulate: true,
    autoLaunch: false,
    secretStore: new FileSecretStore(path.join(dataDir, "secrets")),
    settingsStore: new SettingsStore({ file: path.join(dir, "settings.json"), debounceMs: 0 }),
    imageProxyOptions: { fetch: server.fetch },
    jellyfinFetch: server.fetch,
    jellyfinWebSocket: null,
  });
  cleanup.push(() => daemon.stop());
  await daemon.start();
  const call = (method: "GET" | "POST" | "PATCH", url: string, payload?: object) =>
    daemon.api.app.inject({ method, url, headers: AUTH, ...(payload ? { payload } : {}) });
  const login = await call("POST", "/api/v1/jellyfin/profiles/login", {
    username: "alice",
    password: "secret",
    name: "alice",
  });
  expect(login.statusCode).toBe(200);
  const settings = async (cache: Partial<Settings["cache"]>) => {
    expect((await call("PATCH", "/api/v1/settings", { cache })).statusCode).toBe(200);
  };
  const prefetch = () => daemon.imagePrefetcher!.run({ force: true });
  const overview = async () =>
    (await call("GET", "/api/v1/cache"))
      .json()
      .categories.find((c: { category: string }) => c.category === "jellyfin_images");
  const own = () => files(path.join(dataDir, "cache", "jellyfin-images"));
  const shared = () => files(path.join(dataDir, "cache", "images"));
  return { daemon, server, call, settings, prefetch, overview, own, shared };
}

const DASHBOARD = ["e1 Primary", "m1 Primary", "s1 Primary"];

describe("in the daemon", () => {
  it("keeps everything in the shared cache as long as it is off", async () => {
    const t = await startDaemon();
    await t.daemon.imageProxy.get("jf", "m1~Primary~p");
    await t.prefetch();
    expect(t.server.images).toEqual(["m1 Primary"]);
    expect(t.shared()).toHaveLength(1);
    expect(t.own()).toEqual([]);
    expect(await t.overview()).toMatchObject({ count: 1, shared_limit: true, limit_bytes: 256 * 1024 ** 2 });
  });

  it("loads the dashboard into its own cache with its own limit", async () => {
    const t = await startDaemon();
    await t.settings({ jellyfin_image_cache_enabled: true });
    await t.prefetch();
    expect([...t.server.images].sort()).toEqual(DASHBOARD);
    expect(t.own()).toHaveLength(3);
    expect(t.shared()).toEqual([]);
    expect(await t.overview()).toMatchObject({ count: 3, shared_limit: false, limit_bytes: 2 * 1024 ** 3 });
    const found = await t.call("GET", "/api/v1/cache/jellyfin_images/items?search=Show");
    expect(found.json().total).toBe(2);
    expect((await t.call("GET", "/api/v1/downloads")).json().jobs).toContainEqual(
      expect.objectContaining({ id: "jellyfin-images", status: "completed" }),
    );
    // Deleting one entry deletes the file.
    const [item] = found.json().items;
    const removed = await t.call("POST", `/api/v1/cache/jellyfin_images/items/${item.key}`, { action: "delete" });
    expect(removed.json()).toEqual({ ok: true, status: "deleted" });
    expect(t.own()).toHaveLength(2);
  });

  it("also loads the next episodes and the next film with the smart download", async () => {
    const t = await startDaemon();
    await t.settings({ jellyfin_image_cache_enabled: true, jellyfin_image_cache_smart_next: true });
    await t.prefetch();
    // The two episodes after the current one and the film after "m1", not the whole series or collection.
    expect([...t.server.images].sort()).toEqual([...DASHBOARD, "e2 Primary", "e3 Primary", "m2 Primary"].sort());
  });

  it("is emptied by the reload of the images", async () => {
    const t = await startDaemon();
    await t.daemon.imageProxy.get("jf", "old~Primary~p");
    await t.settings({ jellyfin_image_cache_enabled: true });
    await t.prefetch();
    const reload = await t.call("POST", "/api/v1/images/reload");
    expect(reload.json()).toEqual({ ok: true, removed: 4 });
    expect(t.own()).toEqual([]);
    expect(t.shared()).toEqual([]);
  });

  it("shows one entry per image after switching, and clears every copy", async () => {
    const t = await startDaemon();
    await t.daemon.imageProxy.get("jf", "m1~Primary~p");
    await t.settings({ jellyfin_image_cache_enabled: true });
    await t.prefetch();
    expect(await t.overview()).toMatchObject({ count: 3, bytes: 400 });
    // Switched off again: what is on disk stays visible and can be deleted.
    await t.settings({ jellyfin_image_cache_enabled: false });
    expect(await t.overview()).toMatchObject({ count: 3, shared_limit: true });
    expect((await t.call("POST", "/api/v1/cache/jellyfin_images/clear")).json()).toEqual({ ok: true, removed: 3 });
    expect(t.own()).toEqual([]);
    expect(t.shared()).toEqual([]);
  });

  it("repeats a failed run only for who may change settings", async () => {
    const t = await startDaemon();
    await t.settings({ jellyfin_image_cache_enabled: true });
    t.server.state.broken = true;
    await t.prefetch();
    const retry = "/api/v1/downloads/jellyfin-images/retry";
    const start = await t.call("POST", "/api/v1/pairing/start");
    const paired = await t.daemon.api.app.inject({
      method: "POST",
      url: "/api/v1/pairing/complete",
      payload: { code: start.json().code, device_name: "phone", role: "device" },
    });
    const headers = { authorization: `Bearer ${paired.json().token}` };
    expect((await t.daemon.api.app.inject({ method: "POST", url: retry, headers })).statusCode).toBe(403);
    t.server.state.broken = false;
    expect((await t.call("POST", retry)).statusCode).toBe(200);
    await vi.waitFor(() => expect(t.own()).toHaveLength(3));
  });
});
