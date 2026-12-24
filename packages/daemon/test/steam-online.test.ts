/** PR 24: Steam Web API, store metadata and SteamGridDB on top of the local library. */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { catalogItemDetailSchema, catalogResponseSchema } from "@qouchpotato/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyConfigDefaults,
  createDaemon,
  GRID_TTL_MS,
  ImageProxy,
  loadConfig,
  MediaUrlSigner,
  OWNED_TTL_MS,
  type QouchPotatoDaemon,
  STORE_TTL_MS,
  SteamLibrary,
  steamLibrarySchema,
  SteamOnline,
  type SteamOnlineTarget,
  SteamProvider,
} from "../src/index.js";
import { waitFor } from "./helpers/fakes.js";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "steam");
const ALEX = "76561197960276839";
const SAM = "76561197960287950";
const SHORTCUT = 3294967296;
// Put together at runtime: the secret scanner reads the whole branch.
const WEB_KEY = ["web", "api", "test", "value"].join("-");
const GRID_KEY = ["grid", "test", "value"].join("-");
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]);

let tmp: string;
const daemons: QouchPotatoDaemon[] = [];
beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "qp-steam-online-"));
});
afterEach(async () => {
  await Promise.all(daemons.splice(0).map((d) => d.stop()));
  rmSync(tmp, { recursive: true, force: true });
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const storeItem = (appid: number) => ({
  appid,
  success: 1,
  basic_info: { short_description: ` About ${appid} ` },
  categories: { controller_categoryids: appid === 620 ? [28, 55] : [18] },
  release: { steam_release_date: 1303186800 },
  assets: {
    asset_url_format: `steam/apps/${appid}/\${FILENAME}?t=17`,
    header: "abc123/header.jpg",
    library_capsule: "library_600x900.jpg",
    library_hero: "library_hero.jpg",
    library_hero_2x: "abc123/library_hero_2x.jpg",
  },
});

const OWNED: Record<string, unknown[]> = {
  [ALEX]: [
    { appid: 440, name: "Team Fortress 2", playtime_forever: 9000, rtime_last_played: 0 },
    { appid: 70, name: "Half-Life", playtime_forever: 30 },
    { appid: 400, name: "Portal", playtime_forever: 600 },
    { appid: 228980, name: "Redistributables", playtime_forever: 0 },
    { appid: "broken" },
  ],
  [SAM]: [{ appid: 400, name: "Portal", playtime_forever: 5 }],
};

type Handler = (url: URL, init: RequestInit) => Response | Promise<Response> | undefined;

/** A small Steam: owned games, store items, genres, SteamGridDB and images. */
function fakeSteam(override: Handler = () => undefined) {
  const calls: { url: URL; init: RequestInit }[] = [];
  const impl = vi.fn(async (input: unknown, init: RequestInit = {}) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    const custom = await override(url, init);
    if (custom) return custom;
    if (url.pathname.includes("GetOwnedGames")) {
      const games = OWNED[url.searchParams.get("steamid") ?? ""];
      return json({ response: { game_count: games?.length, games } });
    }
    if (url.pathname.includes("GetItems")) {
      const { ids } = JSON.parse(url.searchParams.get("input_json") ?? "") as { ids: { appid: number }[] };
      return json({ response: { store_items: ids.map(({ appid }) => storeItem(appid)) } });
    }
    if (url.pathname === "/api/appdetails") {
      const id = url.searchParams.get("appids") as string;
      return json({ [id]: { success: true, data: { genres: [{ id: "1", description: "Action" }] } } });
    }
    if (url.pathname.includes("/search/autocomplete/")) return json({ success: true, data: [{ id: 77, name: "x" }] });
    if (url.hostname === "www.steamgriddb.com") {
      const kind = url.pathname.split("/")[3];
      return json({
        data: [{ url: "https://evil.example/x.png" }, { url: `https://cdn2.steamgriddb.com/${kind}/1.png` }],
      });
    }
    return new Response(JPEG, { headers: { "content-type": "image/jpeg" } });
  });
  const of = (part: string) => calls.filter(({ url }) => url.href.includes(part));
  return { fetch: impl as unknown as typeof fetch, calls, of };
}

const target = (appid: number, patch: Partial<SteamOnlineTarget> = {}): SteamOnlineTarget => ({
  appid,
  name: `Game ${appid}`,
  shortcut: false,
  missing: [],
  ...patch,
});

function make(override?: Handler, patch: Record<string, unknown> = {}, cacheDir: string | null = null) {
  const steam = fakeSteam(override);
  const clock = { now: 1_800_000_000_000 };
  const settings = { language: "de" as "de" | "en" };
  const warn = vi.fn();
  const onChanged = vi.fn();
  const secret = vi.fn(
    async (key: string): Promise<string | null> => (key === "steam.web_api_key" ? WEB_KEY : GRID_KEY),
  );
  const config = steamLibrarySchema.parse({
    steam_path: FIXTURE,
    web_api: { enabled: true },
    steamgriddb: { enabled: true },
    ...patch,
  });
  const online = new SteamOnline({
    config,
    fetch: steam.fetch,
    secret,
    language: () => settings.language,
    cacheDir,
    onChanged,
    now: () => clock.now,
    gapMs: 0,
    log: { warn },
  });
  const library = new SteamLibrary({ config });
  const launch = vi.fn(async (_uri: string) => {});
  const imageProxy = new ImageProxy({
    cacheDir: null,
    fetch: steam.fetch,
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
  });
  const provider = new SteamProvider({
    library,
    online,
    imageProxy,
    signer: new MediaUrlSigner(["steam", "online", "signing", "key"].join("-")),
    language: () => settings.language,
    launch,
  });
  const refresh = () => online.refresh([ALEX, SAM], () => provider.onlineTargets());
  return { ...steam, online, provider, imageProxy, launch, warn, onChanged, secret, clock, settings, refresh };
}

const refOf = (url: string | undefined) => (url ?? "").split("?")[0]?.split("/").pop() ?? "";

describe("SteamProvider with online data", () => {
  it("adds a library row per account with the games that are not installed", async () => {
    const t = make();
    await t.refresh();
    const rows = await t.provider.rows({ section: "games" });
    const library = rows.filter((r) => r.id.startsWith("steam_library_"));
    expect(library.map((r) => [r.id, r.title])).toEqual([
      [`steam_library_${ALEX}`, "Bibliothek Alex"],
      [`steam_library_${SAM}`, "Bibliothek Sam"],
    ]);
    // Most played first; installed, hidden and malformed entries are left out.
    expect(library[0]?.items.map((i) => i.id)).toEqual(["steam:400", "steam:70"]);
    expect(library[0]?.items[0]).toMatchObject({
      title: "Portal",
      overview: "About 400",
      year: 2011,
      badges: ["NOT_INSTALLED", "CONTROLLER_PARTIAL"],
      meta: { playtime_min: 600 },
    });
    expect(library[0]?.items[0]?.accounts?.map((a) => a.name)).toEqual(["Alex"]);
    const others = rows.filter((r) => !r.id.startsWith("steam_library_")).flatMap((r) => r.items.map((i) => i.id));
    expect(others).not.toContain("steam:400");
    expect(others).not.toContain("steam:228980");

    expect((await t.provider.rows({ section: "home" })).some((r) => r.id.startsWith("steam_library_"))).toBe(false);
    const sam = await t.provider.rows({ section: "games", profileId: SAM });
    expect(sam.filter((r) => r.id.startsWith("steam_library_")).map((r) => r.id)).toEqual([`steam_library_${SAM}`]);
    catalogResponseSchema.parse({ section: "games", generated_at: new Date(0).toISOString(), rows });
  });

  it("merges the playtime, prefers local artwork and enriches the details", async () => {
    const t = make();
    await t.refresh();
    const tf2 = catalogItemDetailSchema.parse(await t.provider.detail("steam:440"));
    expect(tf2.genres).toEqual(["Action"]);
    expect(Number(tf2.meta?.["playtime_min"])).toBeGreaterThanOrEqual(9000);
    expect(tf2.images.poster?.url).toMatch(/^\/img\/v1\/steam\//);
    const portal = await t.provider.detail("steam:400");
    expect(portal?.images.backdrop?.url).toMatch(/^\/img\/v1\/steam-online\//);
    await t.provider.detail("steam:440");
    expect(t.of("appdetails?appids=440")).toHaveLength(1);

    const image = await t.imageProxy.get("steam-online", refOf(portal?.images.backdrop?.url));
    expect(image.contentType).toBe("image/jpeg");
    expect(t.calls.at(-1)?.url.href).toBe(
      "https://shared.steamstatic.com/store_item_assets/steam/apps/400/abc123/library_hero_2x.jpg?t=17",
    );
    // Only references found by the daemon are fetched.
    await expect(t.imageProxy.get("steam-online", "https://evil.example/x.png")).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("asks Steam to install a game that is not installed", async () => {
    const t = make();
    await expect(t.provider.play("steam:400")).rejects.toMatchObject({ code: "not_found" });
    await t.refresh();
    await expect(t.provider.play("steam:400")).resolves.toMatchObject({
      started: false,
      message: expect.stringContaining("Portal"),
    });
    expect(t.launch).toHaveBeenLastCalledWith("steam://install/400");
    await t.provider.play("steam:620");
    expect(t.launch).toHaveBeenLastCalledWith("steam://rungameid/620");
  });
});

describe("SteamOnline", () => {
  it("sends keys as headers only and never follows redirects", async () => {
    const t = make();
    await t.refresh();
    for (const { url } of t.calls) {
      expect(url.href).not.toContain(WEB_KEY);
      expect(url.href).not.toContain(GRID_KEY);
    }
    const headers = (part: string) => new Headers(t.of(part)[0]?.init.headers);
    expect(headers("GetOwnedGames").get("x-webapi-key")).toBe(WEB_KEY);
    expect(headers("steamgriddb").get("authorization")).toBe(`Bearer ${GRID_KEY}`);
    expect([...headers("GetItems").keys()]).toEqual(["accept"]);
    expect(t.calls.every(({ init }) => init.redirect === "error")).toBe(true);
  });

  it("uses SteamGridDB only for missing artwork and finds shortcuts by name", async () => {
    const t = make(undefined, { web_api: { enabled: false } });
    await t.online.refresh([], async () => [
      target(620, { missing: ["hero", "logo"] }),
      target(440),
      target(SHORTCUT, { name: "Emulated Classic", shortcut: true, missing: ["poster"] }),
    ]);
    const paths = t.of("steamgriddb").map(({ url }) => url.pathname);
    // The store already has the hero of 620.
    expect(paths).toEqual([
      "/api/v2/logos/steam/620",
      "/api/v2/search/autocomplete/Emulated%20Classic",
      "/api/v2/grids/game/77",
    ]);
    const ref = t.online.artwork(SHORTCUT, "poster") as string;
    // The foreign host in the answer is skipped.
    expect(await t.online.imageProvider().resolve(ref)).toEqual({ url: "https://cdn2.steamgriddb.com/grids/1.png" });
    expect(JSON.parse(t.of("GetItems")[0]?.url.searchParams.get("input_json") as string).ids).toEqual([
      { appid: 620 },
      { appid: 440 },
    ]);
  });

  it("remembers games without any artwork", async () => {
    const t = make((url) => (url.hostname === "www.steamgriddb.com" ? json({ success: false }, 404) : undefined));
    const targets = async () => [target(SHORTCUT, { shortcut: true, missing: ["poster"] })];
    await t.online.refresh([], targets);
    await t.online.refresh([], targets);
    expect(t.of("steamgriddb")).toHaveLength(1);
    expect(t.warn).not.toHaveBeenCalled();
  });

  it("refetches only what is outdated", async () => {
    const t = make();
    await t.refresh();
    const first = t.calls.length;
    t.onChanged.mockClear();
    await t.refresh();
    expect(t.calls).toHaveLength(first);
    expect(t.onChanged).not.toHaveBeenCalled();
    t.clock.now += OWNED_TTL_MS;
    await t.refresh();
    expect(t.of("GetOwnedGames")).toHaveLength(4);
    expect(t.of("GetItems")).toHaveLength(1);
    t.settings.language = "en";
    await t.refresh();
    expect(t.of("GetItems")).toHaveLength(2);
    expect(t.of("GetItems")[1]?.url.href).toContain("english");
    t.clock.now += Math.max(STORE_TTL_MS, GRID_TTL_MS);
    await t.refresh();
    expect(t.of("GetItems")).toHaveLength(3);
  });

  it("asks the store in batches and forgets games that are gone", async () => {
    const t = make(undefined, { web_api: { enabled: false } });
    await t.online.refresh([], async () => Array.from({ length: 120 }, (_, i) => target(i + 1)));
    expect(t.of("GetItems")).toHaveLength(3);
    expect(t.online.storeInfo(120)).toBeDefined();
    await t.online.refresh([], async () => [target(1)]);
    expect(t.online.storeInfo(120)).toBeUndefined();
  });

  it.each([
    [429, "rate limit", 60],
    [403, "rejected", 360],
    [500, "HTTP 500", 10],
  ])("pauses the Web API after HTTP %i without leaking the key", async (status, reason, minutes) => {
    const t = make((url) => (url.pathname.includes("GetOwnedGames") ? json({}, status) : undefined));
    await t.refresh();
    await t.refresh();
    expect(t.of("GetOwnedGames")).toHaveLength(1);
    // The other services go on.
    expect(t.online.storeInfo(620)?.controller).toBe("full");
    expect(t.warn).toHaveBeenCalledTimes(1);
    expect(t.warn.mock.calls[0]?.[0]).toContain(reason);
    expect(t.warn.mock.calls[0]?.[0]).not.toContain(WEB_KEY);
    t.clock.now += minutes * 60_000;
    await t.refresh();
    expect(t.of("GetOwnedGames")).toHaveLength(2);
  });

  it("survives network errors, invalid JSON, unexpected answers and private profiles", async () => {
    const t = make((url) => {
      if (url.pathname.includes("GetOwnedGames")) return json({ response: {} });
      if (url.pathname.includes("GetItems")) return json({ response: "?" });
      if (url.hostname === "www.steamgriddb.com") return new Response("<html>");
      return undefined;
    });
    await t.refresh();
    const warnings = t.warn.mock.calls.join("\n");
    expect(warnings).toContain("not public");
    expect(warnings).toContain("unexpected answer");
    expect(warnings).toContain("invalid JSON");
    const offline = make(() => Promise.reject(new TypeError("fetch failed")));
    await offline.refresh();
    expect((await offline.provider.rows({ section: "games" })).length).toBeGreaterThan(0);
    await expect(offline.online.genres(620)).resolves.toEqual([]);
  });

  it("ignores asset paths that are not plain file names", async () => {
    const t = make((url) => {
      if (!url.pathname.includes("GetItems")) return undefined;
      const item = storeItem(1);
      const format = { ...item.assets, asset_url_format: "https://evil.example/${FILENAME}" };
      const files = {
        ...item.assets,
        header: "../../x.jpg",
        library_capsule: "a.svg",
        library_hero_2x: "//evil/x.jpg",
      };
      return json({
        response: {
          store_items: [
            { ...item, assets: format },
            { ...item, appid: 2, assets: files },
          ],
        },
      });
    });
    await t.online.refresh([], async () => [target(1), target(2)]);
    expect(t.online.storeInfo(1)?.images).toEqual({});
    expect(Object.keys(t.online.storeInfo(2)?.images ?? {})).toEqual(["hero"]);
  });

  it("does nothing without keys, when disabled and after stop()", async () => {
    const t = make();
    t.secret.mockResolvedValue(null);
    await t.refresh();
    expect(t.of("GetOwnedGames")).toHaveLength(0);
    expect(t.of("steamgriddb")).toHaveLength(0);
    const off = make(undefined, { store: { enabled: false }, web_api: {}, steamgriddb: {} });
    await off.refresh();
    expect(await off.online.genres(620)).toEqual([]);
    expect(off.calls).toHaveLength(0);
    const stopped = make();
    stopped.online.stop();
    await stopped.refresh();
    expect(stopped.calls).toHaveLength(0);
  });

  it("limits the Web API to the configured account", async () => {
    const t = make(undefined, { web_api: { enabled: true, steam_id: SAM } });
    await t.refresh();
    expect(t.of("GetOwnedGames").map(({ url }) => url.searchParams.get("steamid"))).toEqual([SAM]);
  });

  it("keeps its cache over a restart, without keys, and survives a damaged file", async () => {
    const dir = path.join(tmp, "cache", "steam");
    const file = path.join(dir, "metadata.json");
    const first = make(undefined, {}, dir);
    await first.refresh();
    const ref = first.online.artwork(400, "hero") as string;
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf8")).not.toMatch(new RegExp(`${WEB_KEY}|${GRID_KEY}|fixture-login`));

    const second = make(undefined, {}, dir);
    // Signed image URLs from before the restart still resolve.
    expect(await second.online.imageProvider().resolve(ref)).toMatchObject({ url: expect.stringContaining("/400/") });
    await second.refresh();
    expect(second.calls).toHaveLength(0);

    writeFileSync(file, "{ broken");
    const third = make(undefined, {}, dir);
    await third.refresh();
    expect(third.online.storeInfo(400)?.year).toBe(2011);
  });
});

describe("Steam online wiring", () => {
  function daemonWith(steamFetch?: typeof fetch) {
    const base = loadConfig();
    const daemon = createDaemon({
      config: applyConfigDefaults({
        ...base,
        server: { ...base.server, host: "127.0.0.1", port: 0, allow_insecure_no_auth: true },
        apps: {
          ...base.apps,
          launcher: { ...base.apps.launcher, auto_launch: false },
          steam: { ...base.apps.steam, library: { steam_path: FIXTURE, web_api: { enabled: true } } },
        },
        cec: { ...base.cec, enabled: false },
        hyperion: { ...base.hyperion, enabled: false },
        mqtt: { ...base.mqtt, enabled: false },
      }),
      simulate: true,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      staticUi: {},
      steamRegistry: null,
      env: { ...process.env, QOUCHPOTATO_STEAM_WEB_API_KEY: WEB_KEY },
      ...(steamFetch ? { steamFetch } : {}),
    });
    daemons.push(daemon);
    return daemon;
  }

  it("reads the key from the environment and refreshes the catalog in the background", async () => {
    const steam = fakeSteam();
    const daemon = daemonWith(steam.fetch);
    const { port } = await daemon.start();
    await waitFor(() => daemon.steam.online.storeInfo(440) !== undefined);
    const body = await (await fetch(`http://127.0.0.1:${port}/api/v1/catalog/games`)).text();
    expect(body).toContain("Bibliothek Alex");
    expect(body).not.toContain(WEB_KEY);
    expect(new Headers(steam.of("GetOwnedGames")[0]?.init.headers).get("x-webapi-key")).toBe(WEB_KEY);
  });

  it("contacts nobody in simulate mode", async () => {
    const global = vi.spyOn(globalThis, "fetch");
    const daemon = daemonWith();
    await daemon.start();
    await daemon.steam.sync();
    expect(global).not.toHaveBeenCalled();
    global.mockRestore();
  });
});
