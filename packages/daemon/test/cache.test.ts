/** The cache menu: image index, categories, PIN protected accounts, actions and routes. */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  cacheItemsQuerySchema,
  cacheItemsResponseSchema,
  cacheOverviewResponseSchema,
  defaultSettings,
} from "@qouchpotato/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ActivityTracker,
  CacheService,
  type CachedTrailer,
  CatalogService,
  createTrailerIntegration,
  DaemonApiServer,
  type DaemonApiDeps,
  DiskImageCache,
  type ImageDescription,
  ImageProxy,
  MAX_FAILED_IMAGES,
  MediaUrlSigner,
  metadataSchema,
  type ReloadableTools,
  SettingsStore,
  StateStore,
  type TrailerCache,
  TrailerIndex,
  TrailerStore,
  trailersSchema,
} from "../src/index.js";

const MASTER = ["cache", "menu", "test"].join("-");
const AUTH = { authorization: `Bearer ${MASTER}` };
const PIN_HASH = `scrypt$${"0".repeat(32)}$${"1".repeat(64)}`;

const png = (size: number): Buffer =>
  Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(size - 8, 7)]);

let dir: string;
const cleanup: (() => Promise<unknown>)[] = [];
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "qp-cache-"));
});
afterEach(async () => {
  vi.useRealTimers();
  for (const stop of cleanup.splice(0)) await stop();
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

const account = (id: string, pin: boolean) => ({
  id,
  user_id: `u-${id}`,
  name: id,
  color: "#fff",
  trailers_enabled: true,
  pin_hash: pin ? PIN_HASH : null,
});

interface SetupOptions {
  trailers?: TrailerCache | null;
  trailerTools?: ReloadableTools | null;
  mpv?: { reloadable: boolean; reload: () => boolean } | null;
  pins?: boolean;
}

/** A proxy with a Jellyfin-like and another provider; `upstream` maps refs to image sizes (absent: 404). */
function setup(options: SetupOptions = {}) {
  const settings = defaultSettings();
  settings.jellyfin.accounts = [account("kid", false), account("adult", options.pins ?? true)];
  const described = new Map<string, ImageDescription>();
  const upstream = new Map<string, number>();
  const fetch = vi.fn(async (input: string | URL | Request) => {
    const size = upstream.get(new URL(String(input)).pathname.slice(1));
    if (size === undefined) return new Response(null, { status: 404 });
    return new Response(new Uint8Array(png(size)), { headers: { "content-type": "image/png" } });
  });
  const imageProxy = new ImageProxy({
    cacheDir: path.join(dir, "images"),
    fetch: fetch as never,
    lookup: async () => [{ address: "93.184.215.14", family: 4 }],
  });
  for (const name of ["jf", "steam-online"]) {
    imageProxy.registerProvider(name, {
      allowedHosts: ["img.example.com"],
      resolve: (ref) => ({ url: `https://img.example.com/${ref}?token=secret` }),
      describe: (ref) => described.get(ref) ?? null,
    });
  }
  const photoCache = new DiskImageCache(path.join(dir, "immich"), { category: "immich_photos" });
  const signer = new MediaUrlSigner(randomBytes(32));
  const service = new CacheService({
    imageProxy,
    photoCache,
    signer,
    settings: { get: () => settings },
    trailers: options.trailers ?? null,
    toolsDir: path.join(dir, "tools"),
    trailerTools: options.trailerTools ?? null,
    mpv: options.mpv ? { ...options.mpv, status: () => ({ error: null }) as never } : null,
  });
  cleanup.push(async () => {
    await imageProxy.cache?.flush();
    await photoCache.flush();
  });
  /** Loads an image through the proxy, as the launcher would. */
  const load = async (ref: string, size: number, meta?: ImageDescription, provider = "jf") => {
    upstream.set(ref, size);
    if (meta) described.set(ref, meta);
    await imageProxy.get(provider, ref);
  };
  const list = (category: Parameters<CacheService["items"]>[0], query: Record<string, unknown> = {}) =>
    service.items(category, cacheItemsQuerySchema.parse(query));
  const titles = async (category: Parameters<CacheService["items"]>[0], query: Record<string, unknown> = {}) =>
    (await list(category, query)).items.map((i) => i.title);
  return { service, imageProxy, photoCache, signer, settings, described, upstream, fetch, load, list, titles };
}

const flushed = async (cache: DiskImageCache): Promise<DiskImageCache> => {
  await cache.flush();
  return new DiskImageCache(cache.dir);
};
const sha = (seed: string): string => seed.repeat(64).slice(0, 64);

describe("image index", () => {
  it("survives a restart and keeps no query or credentials", async () => {
    const t = setup();
    await t.load("poster", 100, { title: "Dune", profileIds: ["kid"] });
    const cache = await flushed(t.imageProxy.cache!);
    const [image] = await cache.list();
    expect(image).toMatchObject({
      category: "jellyfin_images",
      bytes: 100,
      mimeType: "image/png",
      record: {
        provider: "jf",
        ref: "poster",
        title: "Dune",
        profile_ids: ["kid"],
        source_url: "https://img.example.com/poster",
      },
    });
    expect(readFileSync(path.join(cache.dir, "index.json"), "utf8")).not.toContain("secret");
  });

  it("tolerates files without an entry and forgets entries without a file", async () => {
    const t = setup();
    await t.load("gone", 100, { title: "Gone" });
    const cache = t.imageProxy.cache!;
    await cache.flush();
    for (const name of readdirSync(cache.dir).filter((n) => n.endsWith(".png"))) rmSync(path.join(cache.dir, name));
    writeFileSync(path.join(cache.dir, `${sha("a")}.png`), png(50));
    const again = new DiskImageCache(cache.dir);
    expect(await again.list()).toMatchObject([{ key: sha("a"), category: "other_images", bytes: 50, record: null }]);
    await again.flush();
    expect(JSON.parse(readFileSync(path.join(cache.dir, "index.json"), "utf8")).images).toEqual({});
  });

  it("starts over with a damaged index", async () => {
    mkdirSync(path.join(dir, "c"), { recursive: true });
    writeFileSync(path.join(dir, "c", "index.json"), "{");
    writeFileSync(path.join(dir, "c", `${sha("b")}.png`), png(20));
    const cache = new DiskImageCache(path.join(dir, "c"));
    expect(await cache.list()).toMatchObject([{ key: sha("b"), record: null }]);
    // Using it brings the entry back.
    expect(await cache.get(sha("b"))).not.toBeNull();
    expect(await cache.list()).toMatchObject([{ record: { bytes: 20, title: null } }]);
  });

  it("remembers a limited number of failed downloads and forgets evicted files", async () => {
    const cache = new DiskImageCache(path.join(dir, "c"), { maxBytes: 100 });
    for (let i = 0; i <= MAX_FAILED_IMAGES; i++) await cache.failed(`k${i}`, { title: `t${i}` }, "not_found");
    const failed = await (await flushed(cache)).list();
    expect(failed).toHaveLength(MAX_FAILED_IMAGES);
    expect(failed[0]).toMatchObject({ key: "k1", bytes: 0 });
    await cache.put(sha("a"), "image/png", png(80));
    await cache.put(sha("b"), "image/png", png(80));
    expect((await cache.list()).filter((i) => i.bytes > 0).map((i) => i.key)).toEqual([sha("b")]);
    expect(await cache.clear()).toBe(1);
    expect(await cache.list()).toEqual([]);
  });
});

describe("image categories", () => {
  async function filled() {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t = setup({ pins: false });
    const at = (minute: number) => vi.setSystemTime(new Date(Date.UTC(2026, 0, 1, 0, minute)));
    at(1);
    await t.load("a", 300, { title: "Alien" });
    at(2);
    await t.load("b", 100, { title: "Brazil" });
    at(3);
    await t.load("c", 200, { title: "Cube" });
    await t.load("g", 40, { title: "Portal 2" }, "steam-online");
    await t.photoCache.put(sha("f"), "image/png", png(70));
    at(4);
    await t.imageProxy.get("jf", "a");
    return t;
  }

  it("splits them, searches, sorts and pages", async () => {
    const t = await filled();
    expect(await t.titles("jellyfin_images", { sort: "size" })).toEqual(["Alien", "Cube", "Brazil"]);
    expect(await t.titles("jellyfin_images", { sort: "date" })).toEqual(["Cube", "Brazil", "Alien"]);
    expect(await t.titles("jellyfin_images", { sort: "last_accessed" })).toEqual(["Alien", "Cube", "Brazil"]);
    expect(await t.titles("jellyfin_images", { search: "BRA" })).toEqual(["Brazil"]);
    expect(await t.titles("other_images")).toEqual(["Portal 2"]);
    expect(await t.titles("immich_photos")).toEqual([null]);
    const page = await t.list("jellyfin_images", { sort: "size", offset: "1", limit: "1" });
    expect(cacheItemsResponseSchema.parse({ ok: true, ...page })).toMatchObject({
      total: 3,
      offset: 1,
      limit: 1,
      hidden: 0,
      items: [{ title: "Cube", bytes: 200, actions: ["delete", "refresh"] }],
    });
    const overview = cacheOverviewResponseSchema.parse({ ok: true, categories: await t.service.overview() });
    expect(overview.categories.map((c) => [c.category, c.count, c.bytes, c.shared_limit])).toEqual([
      ["trailers", 0, 0, false],
      ["jellyfin_images", 3, 600, true],
      ["other_images", 1, 40, true],
      ["immich_photos", 1, 70, false],
      ["tools", 0, 0, false],
    ]);
  });

  it("deletes, and empties one category only", async () => {
    const t = await filled();
    const [first] = (await t.list("jellyfin_images", { sort: "size" })).items;
    expect(await t.service.action("jellyfin_images", first!.key, "delete")).toBe("deleted");
    await expect(t.service.action("jellyfin_images", first!.key, "delete")).rejects.toMatchObject({ status: 404 });
    expect(await t.service.clear("jellyfin_images")).toBe(2);
    expect(await t.titles("jellyfin_images")).toEqual([]);
    expect(await t.titles("other_images")).toEqual(["Portal 2"]);
    expect(await t.service.clear("immich_photos")).toBe(1);
    await expect(t.service.clear("tools")).rejects.toMatchObject({ code: "unsupported_action" });
  });

  it("loads an image again and keeps the old one if that fails", async () => {
    const t = setup();
    await t.load("a", 100, { title: "Alien", profileIds: ["kid"] });
    const [item] = (await t.list("jellyfin_images")).items;
    t.upstream.set("a", 150);
    expect(await t.service.action("jellyfin_images", item!.key, "refresh")).toBe("refreshed");
    expect((await t.list("jellyfin_images")).items).toMatchObject([{ bytes: 150, title: "Alien" }]);
    t.upstream.delete("a");
    await expect(t.service.action("jellyfin_images", item!.key, "refresh")).rejects.toMatchObject({
      code: "not_found",
    });
    expect((await t.list("jellyfin_images")).items).toMatchObject([{ bytes: 150, error: null }]);
    await expect(t.service.action("jellyfin_images", item!.key, "block")).rejects.toMatchObject({
      code: "unsupported_action",
    });
  });

  it("lists failed downloads, which can be tried again", async () => {
    const t = setup({ pins: false });
    t.described.set("broken", { title: "Broken" });
    await expect(t.imageProxy.get("jf", "broken")).rejects.toMatchObject({ code: "not_found" });
    await t.load("fine", 100, { title: "Fine" });
    const failed = await t.list("jellyfin_images", { filter: "failed" });
    expect(failed.items).toMatchObject([{ title: "Broken", bytes: 0, error: "not_found", preview_url: null }]);
    expect((await t.service.overview())[1]).toMatchObject({ count: 1, failed: 1 });
    t.upstream.set("broken", 60);
    await t.service.action("jellyfin_images", failed.items[0]!.key, "refresh");
    expect(await t.titles("jellyfin_images", { filter: "failed" })).toEqual([]);
    expect(await t.titles("jellyfin_images")).toHaveLength(2);
  });
});

describe("PIN protected accounts", () => {
  async function filled(pins = true) {
    const t = setup({ pins });
    await t.load("shared", 100, { title: "Shared", profileIds: ["adult", "kid"] });
    await t.load("private", 100, { title: "Private", profileIds: ["adult"] });
    await t.load("unknown", 100);
    await t.load("game", 100, { title: "Game" }, "steam-online");
    writeFileSync(path.join(t.imageProxy.cache!.dir, `${sha("c")}.png`), png(100));
    return t;
  }

  it("leaves out what only they have, unless the setting shows it", async () => {
    const t = await filled();
    const list = await t.list("jellyfin_images");
    expect(list).toMatchObject({ total: 1, hidden: 2, items: [{ title: "Shared", protected: false }] });
    expect(await t.titles("jellyfin_images", { search: "Private" })).toEqual([]);
    // A file of unknown origin may be one of theirs; games never are.
    expect(await t.titles("other_images")).toEqual(["Game"]);
    // Totals include them.
    expect((await t.service.overview())[1]).toMatchObject({ count: 3 });

    t.settings.cache.show_protected_in_cache = true;
    const shown = await t.list("jellyfin_images");
    expect(shown.hidden).toBe(0);
    expect(shown.items.filter((i) => i.protected).map((i) => i.title)).toEqual(
      expect.arrayContaining(["Private", null]),
    );
    const hiddenKey = shown.items.find((i) => i.title === "Private")!.key;
    t.settings.cache.show_protected_in_cache = false;
    await expect(t.service.action("jellyfin_images", hiddenKey, "delete")).rejects.toMatchObject({ status: 404 });
    expect(await t.service.clear("jellyfin_images")).toBe(3);
  });

  it("asks the provider again: somebody else may have got it", async () => {
    const t = await filled();
    t.described.set("private", { title: "Private", profileIds: ["adult", "kid"] });
    expect(await t.titles("jellyfin_images")).toEqual(expect.arrayContaining(["Shared", "Private"]));
  });

  it("protects nothing while no account has a PIN", async () => {
    const t = await filled(false);
    expect(await t.list("jellyfin_images")).toMatchObject({ total: 3, hidden: 0 });
  });
});

const trailer = (key: string, extra: Partial<CachedTrailer> = {}): CachedTrailer => ({
  key,
  lane: "youtube",
  titles: [{ id: `jf:${key}`, name: key, provider: "jellyfin", profileIds: ["kid"], wanted: true }],
  bytes: 1000,
  createdAt: 0,
  servedAt: null,
  error: null,
  ...extra,
});

function fakeTrailers(list: CachedTrailer[]) {
  return {
    list: () => list,
    remove: vi.fn(async (_key: string) => true),
    reload: vi.fn(),
    block: vi.fn(async (_ids: readonly string[]) => {}),
    clear: vi.fn(async () => list.length),
    limits: () => ({ bytes: 5000, retentionDays: 14 }),
  } satisfies TrailerCache;
}

describe("trailers", () => {
  it("offers the actions that make sense and hides protected titles", async () => {
    const [kid] = trailer("kid").titles;
    const adult = { id: "jf:adult", name: "adult", provider: "jellyfin", profileIds: ["adult"], wanted: true };
    const trailers = fakeTrailers([
      trailer("kid"),
      trailer("shared", { titles: [kid!, adult] }),
      trailer("orphan", { titles: [] }),
      trailer("left", { titles: [{ ...kid!, id: "jf:left", name: "left", wanted: false }] }),
      trailer("jf:broken", { error: "GONE", bytes: 0 }),
    ]);
    const t = setup({ trailers });
    const list = await t.list("trailers");
    expect(list.hidden).toBe(2);
    expect(Object.fromEntries(list.items.map((i) => [i.key, i.actions]))).toEqual({
      kid: ["delete", "refresh", "block"],
      left: ["delete", "block"],
      "jf:broken": ["refresh", "block"],
    });
    expect((await t.service.overview())[0]).toMatchObject({
      count: 4,
      failed: 1,
      bytes: 4000,
      limit_bytes: 5000,
      retention_days: 14,
    });

    expect(await t.service.action("trailers", "kid", "refresh")).toBe("refreshing");
    expect(trailers.remove).toHaveBeenLastCalledWith("kid");
    expect(trailers.reload).toHaveBeenLastCalledWith(["jf:kid"]);
    trailers.remove.mockClear();
    expect(await t.service.action("trailers", "jf:broken", "block")).toBe("blocked");
    expect(trailers.block).toHaveBeenLastCalledWith(["jf:jf:broken"]);
    expect(trailers.remove).not.toHaveBeenCalled();
    trailers.remove.mockResolvedValueOnce(false);
    await expect(t.service.action("trailers", "kid", "delete")).rejects.toMatchObject({ code: "in_use" });
    expect(await t.service.clear("trailers")).toBe(5);
  });

  it("blocks a title in the settings, so that it does not come back", async () => {
    const trailersDir = path.join(dir, "trailers");
    const trailerKey = "yt-test-video-00000001";
    const store = new TrailerStore({ dir: trailersDir });
    await store.open();
    await store.withTempDir(async (tmp) => {
      writeFileSync(path.join(tmp, "x"), Buffer.alloc(500));
      const info = { duration_s: 90, width: 1920, height: 1080, video_codec: "vp9", has_audio: true };
      await store.commit(trailerKey, path.join(tmp, "x"), { lane: "youtube", ...info });
    });
    await store.flush();
    const index = new TrailerIndex({ file: path.join(trailersDir, "titles.json"), sources: "" });
    Object.assign(index.seen("jf:1", "jellyfin"), { key: trailerKey, name: "Alien", profile_ids: ["kid"] });
    index.changed();
    await index.flush();

    const settings = new SettingsStore({ file: path.join(dir, "settings.json") });
    const integration = createTrailerIntegration({
      config: trailersSchema.parse({}),
      metadata: metadataSchema.parse({}),
      settings,
      state: new StateStore(),
      catalog: new CatalogService(),
      jellyfin: { client: {} as never, accounts: { credentials: async () => [] } as never },
      activity: new ActivityTracker(),
      helper: null,
      dirs: { trailers: trailersDir, ytDlp: path.join(dir, "y"), tools: path.join(dir, "tools") },
      installDir: dir,
      secret: async () => null,
      platform: "linux",
    });
    cleanup.push(() => integration.stop());
    await integration.start();
    const t = setup({ trailers: integration.cache, trailerTools: integration.tools });
    expect((await t.list("trailers")).items).toMatchObject([
      { key: trailerKey, title: "Alien", source: "youtube", bytes: 500 },
    ]);

    expect(await t.service.action("trailers", trailerKey, "block")).toBe("blocked");
    expect(settings.get().trailers.overrides).toEqual([{ title: "jf:1", video: null }]);
    expect(existsSync(path.join(trailersDir, "files", `${trailerKey}.mp4`))).toBe(false);
    expect((await t.list("trailers")).items).toEqual([]);
    // Nothing is loaded here, so there is nothing to reload.
    expect(integration.tools.reloadable()).toBe(false);
  });
});

describe("tools", () => {
  it("shows their size and loads them again", async () => {
    mkdirSync(path.join(dir, "tools", "mpv"), { recursive: true });
    writeFileSync(path.join(dir, "tools", "ffmpeg.exe"), Buffer.alloc(30));
    writeFileSync(path.join(dir, "tools", "ffprobe.exe"), Buffer.alloc(12));
    writeFileSync(path.join(dir, "tools", "mpv", "mpv.exe"), Buffer.alloc(5));
    const trailerTools = {
      status: () => ({ ffmpeg: { version: "9.1", error: null } }),
      reloadable: () => true,
      reload: vi.fn(),
    };
    const t = setup({ trailerTools, mpv: { reloadable: false, reload: () => false } });
    const items = (await t.list("tools", { sort: "size" })).items;
    expect(items.map((i) => [i.key, i.bytes, i.source, i.actions])).toEqual([
      ["ffmpeg", 42, "9.1", ["refresh"]],
      ["mpv", 5, null, []],
      ["deno", 0, null, ["refresh"]],
      ["yt-dlp", 0, null, ["refresh"]],
    ]);
    expect((await t.service.overview())[4]).toMatchObject({ category: "tools", count: 2, bytes: 47 });
    expect(await t.service.action("tools", "ffmpeg", "refresh")).toBe("refreshing");
    expect(trailerTools.reload).toHaveBeenCalledWith("ffmpeg");
    await expect(t.service.action("tools", "mpv", "refresh")).rejects.toMatchObject({ code: "not_reloadable" });
    await expect(t.service.action("tools", "ffmpeg", "delete")).rejects.toMatchObject({ status: 400 });
  });
});

describe("cache routes", () => {
  function server(t: ReturnType<typeof setup> | null) {
    const api = new DaemonApiServer({ server: { host: "127.0.0.1", port: 0, auth_token: MASTER } }, {
      state: new StateStore(),
      rateLimit: false,
      ...(t ? { cache: t.service, imageProxy: t.imageProxy, mediaSigner: t.signer } : {}),
    } as unknown as DaemonApiDeps);
    cleanup.push(() => api.stop());
    return api;
  }

  it("lists, acts and clears; previews do not count as use", async () => {
    const t = setup({ pins: false });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    await t.load("a", 100, { title: "Alien" });
    vi.setSystemTime(new Date("2026-01-02T00:00:00Z"));
    const api = server(t);
    const get = (url: string) => api.app.inject({ method: "GET", url, headers: AUTH });
    const post = (url: string, payload?: object) =>
      api.app.inject({ method: "POST", url, headers: AUTH, ...(payload ? { payload } : {}) });

    expect((await get("/api/v1/cache")).json().categories).toHaveLength(5);
    const list = (await get("/api/v1/cache/jellyfin_images/items?search=ali&sort=size&limit=10")).json();
    const [item] = list.items;
    expect(item).toMatchObject({ title: "Alien", last_accessed_at: "2026-01-01T00:00:00.000Z" });

    expect((await api.app.inject({ method: "GET", url: item.preview_url })).statusCode).toBe(200);
    expect((await get("/api/v1/cache/jellyfin_images/items")).json().items[0].last_accessed_at).toBe(
      "2026-01-01T00:00:00.000Z",
    );

    for (const url of [
      "/api/v1/cache/nothing/items",
      "/api/v1/cache/jellyfin_images/items?sort=name",
      "/api/v1/cache/jellyfin_images/items?limit=1000",
    ]) {
      expect((await get(url)).statusCode, url).toBe(400);
    }
    const action = `/api/v1/cache/jellyfin_images/items/${item.key}`;
    expect((await post(action, { action: "explode" })).statusCode).toBe(400);
    expect((await post(action, { action: "delete" })).json()).toEqual({ ok: true, status: "deleted" });
    expect((await post(action, { action: "delete" })).statusCode).toBe(404);
    expect((await post("/api/v1/cache/jellyfin_images/clear", { all: true })).statusCode).toBe(400);
    expect((await post("/api/v1/cache/jellyfin_images/clear")).json()).toEqual({ ok: true, removed: 0 });
  });

  it("gives paired devices the sizes only", async () => {
    const api = server(setup());
    for (const role of ["device", "ha"]) {
      const start = await api.app.inject({ method: "POST", url: "/api/v1/pairing/start", headers: AUTH });
      const paired = await api.app.inject({
        method: "POST",
        url: "/api/v1/pairing/complete",
        payload: { code: start.json().code, device_name: role, role },
      });
      const headers = { authorization: `Bearer ${paired.json().token}` };
      const status = async (method: "GET" | "POST", url: string, payload?: object) =>
        (await api.app.inject({ method, url, headers, ...(payload ? { payload } : {}) })).statusCode;
      expect(await status("GET", "/api/v1/cache")).toBe(200);
      expect(await status("GET", "/api/v1/cache/trailers/items")).toBe(403);
      expect(await status("POST", "/api/v1/cache/trailers/items/x", { action: "block" })).toBe(403);
      expect(await status("POST", "/api/v1/cache/trailers/clear")).toBe(403);
    }
    expect((await api.app.inject({ method: "GET", url: "/api/v1/cache" })).statusCode).toBe(401);
  });

  it("answers 503 without a cache", async () => {
    const res = await server(null).app.inject({ method: "GET", url: "/api/v1/cache", headers: AUTH });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: "cache_unavailable" });
  });
});
