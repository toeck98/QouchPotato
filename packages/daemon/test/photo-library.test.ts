/** PR 36: albums and memories of Immich 2 to 4, the slideshow list and its images. */
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  immichStatusResponseSchema,
  type PhotoOrder,
  photoAlbumsResponseSchema,
  photoGalleryResponseSchema,
  photoPlaylistResponseSchema,
} from "@qouchpotato/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DaemonApiServer,
  DeviceStore,
  ImageProxy,
  MediaUrlSigner,
  MemorySecretStore,
  PairingService,
  parseImmichUrl,
  PhotoLibrary,
  SettingsStore,
  StateStore,
} from "../src/index.js";

const SERVER = "http://photos.lan:2283";
const API_KEY = ["immich", "test", "key"].join("-");
const TOKEN = ["test", "token", "value"].join("-");
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const HOLIDAY = uuid(901);
const FAMILY = uuid(902);

const asset = (n: number, more: object = {}) => ({
  id: uuid(n),
  type: "IMAGE",
  isTrashed: false,
  isOffline: false,
  visibility: "timeline",
  thumbhash: "1QcSHQRnh493V4dIh4eXh1h4kJUI",
  localDateTime: `2024-05-${String((n % 28) + 1).padStart(2, "0")}T18:30:00.000Z`,
  exifInfo: { exifImageWidth: 4000, exifImageHeight: 3000, orientation: "1", city: "Dresden", country: "Germany" },
  ...more,
});

/** Answers like Immich `major`. */
function fakeImmich(major: number) {
  const server = {
    major,
    requests: [] as { path: string; key: string | null; body: Record<string, unknown> | null }[],
    status: new Map<string, number>(),
    down: false,
    albums: new Map([
      [HOLIDAY, { name: "Urlaub", assets: [1, 2, 3, 4, 5].map((n) => asset(n)) }],
      [FAMILY, { name: "Familie", assets: [asset(5), asset(6)] }],
    ]),
    memories: [] as { data: { year: number }; assets: object[] }[],
    count: (part: string) => server.requests.filter((r) => r.path.includes(part)).length,
    fetch: vi.fn(async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
      const url = new URL(String(input));
      const route = url.pathname.replace(/^\/api/, "");
      const key = new Headers(init.headers).get("x-api-key");
      const body = init.body ? JSON.parse(String(init.body)) : null;
      server.requests.push({ path: route + url.search, key, body });
      if (server.down) throw new TypeError(`fetch failed: ${url}`);
      const json = (value: unknown, status = 200) => Response.json(value, { status });
      if (route === "/server/version") return json({ major: server.major, minor: 4, patch: 1 });
      if (key !== API_KEY) return json({ message: "Invalid API key" }, 401);
      const forced = [...server.status].find(([part]) => (route + url.search).includes(part));
      if (forced) return json({ message: "Missing required permission" }, forced[1]);
      if (route === "/albums") {
        const shared = url.searchParams.get("shared") === "true";
        return json(
          [...server.albums]
            .filter(([id]) => server.major >= 3 || shared === (id === FAMILY))
            .map(([id, a]) => ({
              id,
              albumName: a.name,
              assetCount: a.assets.length,
              albumThumbnailAssetId: a.assets[0]?.id ?? null,
            })),
        );
      }
      const album = server.albums.get(route.replace("/albums/", ""));
      if (album && server.major < 3) return json({ assets: album.assets });
      if (route === "/search/metadata") {
        const found = server.albums.get(body.albumIds[0]);
        if (!found) return json({ message: "Not found or no album.read access" }, 400);
        // Small pages, whatever was asked for.
        const page = body.page ?? 1;
        const items = found.assets.slice((page - 1) * 2, page * 2);
        const nextPage = found.assets.length > page * 2 ? String(page + 1) : null;
        return json({ assets: { count: items.length, items, nextPage, nextCursor: null } });
      }
      if (route === "/memories") return json(server.memories);
      if (route.endsWith("/thumbnail")) return new Response(JPEG, { headers: { "content-type": "image/jpeg" } });
      return json({ message: "Not found" }, 404);
    }),
  };
  return server;
}

describe("parseImmichUrl", () => {
  it.each([
    ["http://photos.lan:2283/", "http://photos.lan:2283"],
    [" https://home.example/immich/api ", "https://home.example/immich"],
    ["http://photos.lan:2283/photos", "http://photos.lan:2283"],
  ])("%s", (value, expected) => expect(parseImmichUrl(value)).toBe(expected));

  it.each(["photos.lan", "ftp://photos.lan", "http://me:secret@photos.lan"])("refuses %s", (value) =>
    expect(() => parseImmichUrl(value)).toThrow(expect.objectContaining({ code: "invalid_url" })),
  );
});

describe("PhotoLibrary", () => {
  let dir: string;
  let immich: ReturnType<typeof fakeImmich>;
  let settings: SettingsStore;
  let secrets: MemorySecretStore;
  let proxy: ImageProxy;
  let library: PhotoLibrary;
  let timers: { fn: () => void; ms: number }[];
  let warn: ReturnType<typeof vi.fn>;
  const signer = new MediaUrlSigner(Buffer.alloc(32, 7));

  const create = (more: Partial<ConstructorParameters<typeof PhotoLibrary>[0]> = {}) => {
    timers = [];
    library = new PhotoLibrary({
      settings,
      secrets,
      imageProxy: proxy,
      signer,
      fetch: immich.fetch as typeof fetch,
      cacheDir: path.join(dir, "immich"),
      env: {},
      now: () => Date.parse("2026-12-24T10:00:00Z"),
      setTimeout: (fn, ms) => {
        const timer = { fn, ms };
        timers.push(timer);
        return timer as never;
      },
      clearTimeout: (timer) => {
        timers = timers.filter((t) => t !== (timer as never));
      },
      log: { warn: warn as (m: string) => void },
      ...more,
    });
    library.start();
  };
  const settled = (state = "ready") => vi.waitFor(() => expect(library.status().state).toBe(state));
  const connect = async (album_ids = [HOLIDAY, FAMILY]) => {
    await library.connect({ server_url: `${SERVER}/`, api_key: API_KEY });
    await library.select({ album_ids });
    await settled();
  };
  const page = (cursor?: string, n = 50, order: PhotoOrder = "shuffle") => library.playlist({ cursor, n, order });
  const ids = (slides: { id: string }[]) => slides.map((s) => Number(s.id.slice(-12)));
  const sorted = (slides: { id: string }[]) => ids(slides).sort((a, b) => a - b);

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "qp-photos-"));
    immich = fakeImmich(4);
    warn = vi.fn();
    settings = new SettingsStore({ file: path.join(dir, "settings.json"), debounceMs: 0 });
    secrets = new MemorySecretStore();
    proxy = new ImageProxy({ cacheDir: null, fetch: immich.fetch as typeof fetch });
    create();
  });
  afterEach(async () => {
    library.stop();
    await settings.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([2, 3, 4])("reads the chosen albums of Immich %i, each photo once", async (major) => {
    immich.major = major;
    await connect();
    const { slides, total } = page();
    expect(total).toBe(6);
    expect(sorted(slides)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(library.status()).toEqual({
      state: "ready",
      server_url: SERVER,
      version: `${major}.4.1`,
      photos: 6,
      error: null,
    });
    expect((await library.albums()).map((a) => [a.name, a.count, a.selected])).toEqual([
      ["Familie", 2, true],
      ["Urlaub", 5, true],
    ]);
  });

  it("stores the key with its server and sends it to no other one", async () => {
    await connect();
    expect(await secrets.get("immich.api_key")).toBe(`${SERVER} ${API_KEY}`);
    expect(JSON.stringify(settings.get())).not.toContain(API_KEY);
    immich.requests.length = 0;
    await settings.patch({ immich: { server_url: "http://other.lan" } });
    await settled("error");
    expect(library.status()).toMatchObject({ photos: 0, error: { code: "not_configured" } });
    expect(immich.requests.filter((r) => r.key !== null)).toEqual([]);
  });

  it("uses the key of the environment", async () => {
    library.stop();
    create({ env: { QOUCHPOTATO_IMMICH_API_KEY: API_KEY } });
    await settings.patch({ immich: { enabled: true, server_url: SERVER, album_ids: [FAMILY] } });
    await settled();
    expect(library.status().photos).toBe(2);
  });

  it.each([
    ["a wrong key", () => {}, "wrong", "auth_failed"],
    ["a key without rights", () => immich.status.set("/albums", 403), API_KEY, "missing_permission"],
    ["another server", () => (immich.major = "x" as never), API_KEY, "not_immich"],
    ["no server", () => (immich.down = true), API_KEY, "unreachable"],
  ])("stores nothing for %s", async (_name, prepare, api_key, code) => {
    prepare();
    const error = await library.connect({ server_url: SERVER, api_key }).catch((e) => e);
    expect(error).toMatchObject({ code });
    expect(error.message).not.toContain("photos.lan");
    expect(await secrets.get("immich.api_key")).toBeNull();
    expect(settings.get().immich.enabled).toBe(false);
    expect(library.status().state).toBe("off");
  });

  it("says that the key may not load images", async () => {
    immich.status.set("/thumbnail", 403);
    await library.connect({ server_url: SERVER, api_key: API_KEY });
    await library.select({ album_ids: [HOLIDAY] });
    await settled("error");
    expect(library.status().error).toMatchObject({ code: "missing_permission" });
  });

  it("skips what a slideshow cannot or must not show", async () => {
    immich.albums.get(HOLIDAY)!.assets = [
      asset(1),
      asset(2, { type: "VIDEO" }),
      asset(3, { isTrashed: true }),
      asset(4, { visibility: "locked" }),
      asset(5, { isOffline: true }),
      asset(6, { id: "../../users" }),
    ];
    await connect([HOLIDAY]);
    expect(ids(page().slides)).toEqual([1]);
  });

  it("describes photos as they are displayed", async () => {
    const exifInfo = { exifImageWidth: 4000, exifImageHeight: 3000, orientation: "6" };
    immich.albums.get(HOLIDAY)!.assets = [
      asset(1, { width: 3000, height: 4000 }),
      asset(2, { exifInfo }),
      asset(3, { exifInfo: undefined, thumbhash: null, localDateTime: "?" }),
    ];
    await connect([HOLIDAY]);
    const { slides } = page(undefined, 50, "chronological");
    expect(slides.map((s) => [s.width, s.height])).toEqual([
      [3000, 4000],
      [3000, 4000],
      [null, null],
    ]);
    expect(slides[0]).toMatchObject({ city: "Dresden", country: "Germany", album: "Urlaub", memory_year: null });
    expect(slides[0]?.taken_at).toBe("2024-05-02T18:30:00.000Z");
    expect(slides[2]).toMatchObject({ thumbhash: null, taken_at: null, city: null });
  });

  it("knows where a photo was taken, if it says so", async () => {
    const exif = (latitude: unknown, longitude: unknown) => ({ exifInfo: { latitude, longitude } });
    immich.albums.get(HOLIDAY)!.assets = [
      asset(1, exif(51.05, 13.74)),
      asset(2, exif(-33.9, -70.6)),
      asset(3, exif(0, 0)),
      asset(4, exif(91, 13)),
      asset(5, exif("51.05", "13.74")),
      asset(6, exif(51.05, null)),
    ];
    await connect([HOLIDAY]);
    const found = new Map(page().slides.map((s) => [Number(s.id.slice(-12)), [s.latitude, s.longitude]]));
    expect([1, 2, 3, 4, 5, 6].map((n) => found.get(n))).toEqual([
      [51.05, 13.74],
      [-33.9, -70.6],
      ...Array.from({ length: 4 }, () => [null, null]),
    ]);
  });

  describe("gallery", () => {
    const gallery = (offset = 0, n = 40, album?: string) => library.gallery({ album, offset, n });

    it("pages through all photos of the slideshow, newest first", async () => {
      await connect();
      const first = await gallery(0, 4);
      const rest = await gallery(4, 4);
      expect([first.total, first.offset, rest.offset]).toEqual([6, 0, 4]);
      expect([ids(first.photos), ids(rest.photos)]).toEqual([
        [6, 5, 4, 3],
        [2, 1],
      ]);
      expect(first.photos[0]?.thumb_url).toContain(`${uuid(6)}.s`);
      expect((await gallery(6)).photos).toEqual([]);
    });

    it("reads an album once for all pages, also one that is not in the slideshow", async () => {
      await connect([FAMILY]);
      immich.requests.length = 0;
      const [first, second] = await Promise.all([gallery(0, 2, HOLIDAY), gallery(2, 2, HOLIDAY)]);
      expect(first.total).toBe(5);
      expect([ids(first.photos), ids(second.photos)]).toEqual([
        [5, 4],
        [3, 2],
      ]);
      expect(first.photos[0]).toMatchObject({ album: "Urlaub", memory_year: null });
      // Three pages of two, once.
      expect(immich.count("/search/metadata")).toBe(3);
      await gallery(4, 2, HOLIDAY);
      expect(immich.count("/search/metadata")).toBe(3);
      expect(library.status().photos).toBe(2);
    });

    it("serves the images of an opened album until it makes room for others", async () => {
      const get = (ref: string) => proxy.get("immich", ref);
      const others = [911, 912, 913].map(uuid);
      for (const [i, id] of others.entries()) immich.albums.set(id, { name: `A${i}`, assets: [asset(20 + i)] });
      await connect([FAMILY]);
      await expect(get(uuid(1))).rejects.toMatchObject({ code: "not_found" });
      await gallery(0, 40, HOLIDAY);
      expect((await get(uuid(1))).body).toEqual(JPEG);
      expect((await get(`${uuid(1)}.s`)).body).toEqual(JPEG);
      expect(immich.requests.at(-1)?.path).toContain("size=thumbnail");
      for (const id of others) await gallery(0, 40, id);
      // Not even from the cache.
      await expect(get(uuid(1))).rejects.toMatchObject({ code: "not_found" });
    });

    it("forgets opened albums when disconnected, and refuses unknown ones", async () => {
      await connect([FAMILY]);
      await expect(gallery(0, 40, uuid(999))).rejects.toMatchObject({ code: "not_found" });
      await gallery(0, 40, HOLIDAY);
      await library.disconnect();
      await expect(proxy.get("immich", uuid(1))).rejects.toThrow();
      expect(await gallery()).toEqual({ photos: [], offset: 0, total: 0 });
      await expect(gallery(0, 40, HOLIDAY)).rejects.toMatchObject({ code: "not_configured" });
    });
  });

  it("shows no photo twice within a round, in a new order every round", async () => {
    immich.albums.get(HOLIDAY)!.assets = Array.from({ length: 40 }, (_, i) => asset(i + 1));
    await connect([HOLIDAY]);
    const rounds: number[][] = [];
    let cursor: string | null | undefined;
    for (let round = 0; round < 2; round++) {
      const seen: number[] = [];
      while (seen.length < 40) {
        const next = page(cursor ?? undefined, 7);
        seen.push(...ids(next.slides));
        cursor = next.cursor;
      }
      expect([...seen].sort((a, b) => a - b)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
      rounds.push(seen);
    }
    expect(rounds[0]).not.toEqual(rounds[1]);
  });

  it("keeps the round when photos are added", async () => {
    await connect([HOLIDAY]);
    const first = page(undefined, 2);
    const before = ids(page(first.cursor?.replace(/\d+$/, "0")).slides);
    immich.albums.get(HOLIDAY)!.assets.push(asset(20));
    await library.refresh();
    const after = ids(page(first.cursor?.replace(/\d+$/, "0")).slides);
    expect(after.filter((n) => n !== 20)).toEqual(before);
  });

  it.each([
    [3, "2026-12-24T10:00:00.000Z"],
    [4, "2026-12-24"],
  ])("puts today's memories first (Immich %i)", async (major, day) => {
    immich.major = major;
    immich.memories = [{ data: { year: 2019 }, assets: [asset(3), asset(50)] }];
    await connect([HOLIDAY]);
    expect(
      new URLSearchParams(immich.requests.find((r) => r.path.startsWith("/memories"))?.path.split("?")[1]),
    ).toEqual(new URLSearchParams({ for: day }));
    const { slides } = page(undefined, 50, "memories_first");
    expect(sorted(slides.slice(0, 2))).toEqual([3, 50]);
    expect(slides.map((s) => s.memory_year)).toEqual([2019, 2019, null, null, null, null]);
    expect(slides.find((s) => s.id === uuid(3))?.album).toBe("Urlaub");

    await library.select({ memories: false });
    await vi.waitFor(() => expect(library.status().photos).toBe(5));
  });

  it("skips albums that are gone and survives a server without memories", async () => {
    immich.status.set("/memories", 404);
    await connect([uuid(999), FAMILY]);
    expect(sorted(page().slides)).toEqual([5, 6]);
  });

  it("keeps the photos while the server is away and tries again", async () => {
    await connect();
    expect(timers.map((t) => t.ms)).toEqual([30 * 60_000]);
    immich.down = true;
    timers[0]?.fn();
    await settled("error");
    await library.refresh();
    expect(library.status()).toMatchObject({ photos: 6, error: { code: "unreachable" } });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/photos\.lan|test-key/);
    expect(timers.map((t) => t.ms)).toEqual([2 * 60_000]);
    immich.down = false;
    timers[0]?.fn();
    await settled();
  });

  it("serves the photos of the list and album covers, nothing else", async () => {
    await connect([FAMILY]);
    const get = (ref: string) => proxy.get("immich", ref);
    expect((await get(uuid(5))).body).toEqual(JPEG);
    expect(immich.requests.at(-1)).toMatchObject({ path: `/assets/${uuid(5)}/thumbnail?size=preview`, key: API_KEY });
    expect((await get(uuid(5))).fromCache).toBe(true);
    expect(readdirSync(path.join(dir, "immich"))).toHaveLength(1);
    // Photo 1 is in the library, but not in the chosen album.
    await expect(get(uuid(1))).rejects.toMatchObject({ code: "not_found" });
    await expect(get(`${uuid(1)}.s`)).rejects.toMatchObject({ code: "not_found" });
    await library.albums();
    expect((await get(`${uuid(1)}.s`)).contentType).toBe("image/jpeg");
    expect(immich.requests.at(-1)?.path).toContain("size=thumbnail");

    // Not even from the cache once the album was deselected.
    await library.select({ album_ids: [HOLIDAY] });
    await vi.waitFor(() => expect(library.status().photos).toBe(5));
    await settings.patch({ immich: { album_ids: [] } });
    await vi.waitFor(() => expect(library.status().photos).toBe(0));
    await expect(get(uuid(5))).rejects.toMatchObject({ code: "not_found" });
  });

  it("forgets key, photos and cached images when disconnected", async () => {
    await connect();
    await proxy.get("immich", uuid(5));
    expect(await library.disconnect()).toMatchObject({ state: "off", photos: 0, server_url: "" });
    expect(await secrets.get("immich.api_key")).toBeNull();
    expect(readdirSync(path.join(dir, "immich"))).toEqual([]);
    expect(page()).toEqual({ slides: [], cursor: null, total: 0 });
    expect(timers).toEqual([]);
    await expect(library.albums()).rejects.toMatchObject({ code: "not_configured" });
  });

  it("does nothing without a network", async () => {
    library.stop();
    create({ fetch: null });
    await expect(library.connect({ server_url: SERVER, api_key: API_KEY })).rejects.toThrow();
    await settings.patch({ immich: { enabled: true, server_url: SERVER } });
    expect(library.status().state).toBe("off");
    expect(immich.fetch).not.toHaveBeenCalled();
  });

  describe("routes", () => {
    let api: DaemonApiServer;
    const master = { authorization: `Bearer ${TOKEN}`, host: "localhost" };
    const create = (deps: object) =>
      new DaemonApiServer(
        { server: { host: "127.0.0.1", port: 0, auth_token: TOKEN } } as never,
        { state: new StateStore(), mediaSigner: signer, imageProxy: proxy, ...deps } as never,
      );
    afterEach(() => api.stop());

    it("connects, chooses albums and plays", async () => {
      api = create({ photos: library });
      const call = async (method: "GET" | "POST" | "DELETE", url: string, payload?: object) => {
        const res = await api.app.inject({ method, url, headers: master, ...(payload ? { payload } : {}) });
        return { status: res.statusCode, body: res.json() };
      };
      const wrong = await call("POST", "/api/v1/immich/connect", { server_url: SERVER, api_key: "wrong" });
      expect(wrong).toMatchObject({ status: 403, body: { error: "auth_failed" } });
      const connected = await call("POST", "/api/v1/immich/connect", { server_url: SERVER, api_key: API_KEY });
      expect(immichStatusResponseSchema.parse(connected.body).immich.server_url).toBe(SERVER);
      expect(JSON.stringify(connected.body)).not.toContain(API_KEY);
      await call("POST", "/api/v1/immich/selection", { album_ids: [FAMILY] });
      await settled();
      expect((await call("GET", "/api/v1/immich/status")).body.immich.photos).toBe(2);
      const { albums } = photoAlbumsResponseSchema.parse((await call("GET", "/api/v1/immich/albums")).body);
      const list = photoPlaylistResponseSchema.parse((await call("GET", "/api/v1/photos/playlist?n=1")).body);
      expect(list).toMatchObject({ total: 2, slides: [{ album: "Familie" }] });
      for (const url of [albums[0]?.cover_url, list.slides[0]?.url]) {
        const image = await api.app.inject({ url: String(url), headers: { host: "localhost" } });
        expect([image.statusCode, image.headers["content-type"]]).toEqual([200, "image/jpeg"]);
      }
      expect((await call("GET", "/api/v1/photos/playlist?cursor=../x")).status).toBe(400);
      const grid = await call("GET", `/api/v1/photos/gallery?album=${HOLIDAY}&offset=2&n=2`);
      expect(photoGalleryResponseSchema.parse(grid.body)).toMatchObject({ total: 5, offset: 2 });
      for (const query of ["album=../x", "n=101", "offset=-1"]) {
        expect((await call("GET", `/api/v1/photos/gallery?${query}`)).status).toBe(400);
      }
      expect((await call("DELETE", "/api/v1/immich/connect")).body.immich.state).toBe("off");
    });

    it("lets a phone choose albums, but neither connect a server nor list the photos", async () => {
      const pairing = new PairingService({ store: new DeviceStore({ file: null }) });
      const { code } = pairing.start();
      const { token } = await pairing.complete({ code, device_name: "Handy" });
      api = create({ photos: library, pairing });
      const headers = { authorization: `Bearer ${token}`, host: "localhost" };
      const status = async (method: "GET" | "POST" | "DELETE", url: string) =>
        (await api.app.inject({ method, url, headers, ...(method === "POST" ? { payload: {} } : {}) })).statusCode;
      expect(await status("GET", "/api/v1/immich/status")).toBe(200);
      expect(await status("POST", "/api/v1/immich/selection")).toBe(200);
      expect(await status("POST", "/api/v1/immich/connect")).toBe(403);
      expect(await status("DELETE", "/api/v1/immich/connect")).toBe(403);
      expect(await status("GET", "/api/v1/photos/playlist")).toBe(403);
      expect(await status("GET", "/api/v1/photos/gallery")).toBe(403);
    });

    it("answers 503 without Immich support", async () => {
      api = create({});
      const res = await api.app.inject({ url: "/api/v1/immich/status", headers: master });
      expect([res.statusCode, res.json().error]).toEqual([503, "photos_unavailable"]);
    });
  });
});
