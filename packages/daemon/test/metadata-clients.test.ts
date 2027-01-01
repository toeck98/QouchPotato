/** PR 28: trailer search with TMDB, KinoCheck and IGDB. Answers are modelled on the real services. */
import { describe, expect, it, vi } from "vitest";
import {
  applyConfigDefaults,
  JsonClient,
  loadConfig,
  MetadataService,
  type MetadataServiceOptions,
  metadataSchema,
  rankTrailers,
  ServiceUnavailableError,
  type YoutubeCandidate,
  youtubeIdFromUrl,
} from "../src/index.js";

// Put together at runtime: the secret scanner reads the whole branch.
const SECRETS: Record<string, string> = {
  "tmdb.read_access_token": ["tmdb", "test", "value"].join("-"),
  "igdb.client_secret": ["igdb", "test", "value"].join("-"),
  "kinocheck.api_key": ["kinocheck", "test", "value"].join("-"),
};
const yt = (name: string): string => name.padEnd(11, "_");
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });

const tmdbVideo = (key: string, more: object = {}) => ({
  iso_639_1: "de",
  iso_3166_1: "DE",
  name: "Offizieller Trailer",
  key: yt(key),
  site: "YouTube",
  size: 1080,
  type: "Trailer",
  official: true,
  published_at: "2024-01-01T10:00:00.000Z",
  id: "x",
  ...more,
});
const kinocheckVideo = (key: string, more: object = {}) => ({
  id: "0yhy",
  type: "video",
  youtube_video_id: yt(key),
  title: `${key} Trailer German Deutsch (2024)`,
  language: "de",
  categories: ["Trailer"],
  published: "2023-06-29T18:05:18+02:00",
  ...more,
});

type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>;

function setup(handlers: Record<string, Handler>, options: Partial<MetadataServiceOptions> = {}) {
  let clock = 1_000_000;
  const calls: { url: URL; init: RequestInit }[] = [];
  const log = { warn: vi.fn() };
  const fetch = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    const handler = handlers[url.host];
    if (!handler) throw new Error(`unexpected host ${url.host}`);
    return handler(url, init);
  });
  const service = new MetadataService({
    config: metadataSchema.parse({
      tmdb: { enabled: true },
      kinocheck: { enabled: true },
      igdb: { enabled: true, client_id: "client1" },
    }),
    fetch,
    secret: async (key) => SECRETS[key] ?? null,
    languages: () => ["de", "en"],
    now: () => clock,
    gapMs: 0,
    log,
    ...options,
  });
  return {
    service,
    calls,
    paths: () => calls.map(({ url }) => url.pathname),
    warnings: () => log.warn.mock.calls.map(([m]) => String(m)),
    advance: (ms: number) => {
      clock += ms;
    },
  };
}
const idsOf = ({ candidates }: { candidates: YoutubeCandidate[] }) =>
  candidates.map((c) => c.video_id.replace(/_+$/, ""));

describe("trailer candidates", () => {
  const candidate = (id: string, more: Partial<YoutubeCandidate> = {}): YoutubeCandidate => ({
    source: "tmdb",
    video_id: yt(id),
    name: "Trailer",
    language: "de",
    official: true,
    type: "Trailer",
    size: 1080,
    published_at: "2024-01-01",
    ...more,
  });

  it("sorts by language, source, official, type, name, size and date", () => {
    const sorted = [
      candidate("name", { name: "Offizieller Trailer" }),
      candidate("newer", { published_at: "2024-02-01" }),
      candidate("older"),
      candidate("small", { size: 720 }),
      candidate("teaser", { type: "Teaser" }),
      candidate("fan", { official: false }),
      candidate("kc", { source: "kinocheck" }),
      candidate("en", { language: "en" }),
      candidate("none", { language: null }),
    ];
    expect(rankTrailers([...sorted].reverse(), ["de", "en"])).toEqual(sorted);
  });

  it("drops duplicates, other languages and videos that are no trailers", () => {
    const list = [
      candidate("a"),
      candidate("a", { source: "kinocheck" }),
      candidate("fr", { language: "fr" }),
      candidate("b", { name: "Trailer Reaction" }),
      candidate("c", { name: "Behind the Scenes" }),
      candidate("d", { name: "Preview Trailer" }),
    ];
    expect(rankTrailers(list, ["de", "en"]).map((c) => c.video_id)).toEqual([yt("a"), yt("d")]);
  });

  it("only takes ids from real YouTube links", () => {
    const id = yt("abc");
    expect(youtubeIdFromUrl(`https://www.youtube.com/watch?v=${id}&t=3`)).toBe(id);
    expect(youtubeIdFromUrl(`http://youtu.be/${id}`)).toBe(id);
    for (const url of [
      `https://youtube.com.evil.example/watch?v=${id}`,
      `https://youtube.com/embed/${id}`,
      "https://youtu.be/--exec=calc",
      `file:///watch?v=${id}`,
      "nonsense",
    ]) {
      expect(youtubeIdFromUrl(url)).toBeNull();
    }
  });
});

describe("films and shows", () => {
  it("finds the trailers of a film with one request and does not bother KinoCheck", async () => {
    const t = setup({
      "api.themoviedb.org": () =>
        json({
          id: 603,
          videos: {
            results: [
              tmdbVideo("en", { iso_639_1: "en" }),
              tmdbVideo("teaser", { type: "Teaser" }),
              tmdbVideo("best"),
              tmdbVideo("vimeo", { site: "Vimeo" }),
              tmdbVideo("clip", { type: "Clip" }),
              { key: "broken" },
            ],
          },
        }),
    });
    const result = await t.service.videoTrailers({ kind: "movie", tmdb: 603 });
    expect(idsOf(result)).toEqual(["best", "teaser", "en"]);
    expect(result.complete).toBe(true);
    expect(t.calls).toHaveLength(1);
    const { url, init } = t.calls[0]!;
    expect(url.pathname).toBe("/3/movie/603");
    expect(url.searchParams.get("include_video_language")).toBe("de,en,null");
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${SECRETS["tmdb.read_access_token"]}`);
    expect(init.redirect).toBe("error");
  });

  it("asks KinoCheck for a German trailer and ignores its news", async () => {
    const t = setup({
      "api.themoviedb.org": () => json({ videos: { results: [tmdbVideo("en", { iso_639_1: "en" })] } }),
      "api.kinocheck.com": () =>
        json({
          trailer: kinocheckVideo("kc"),
          videos: [kinocheckVideo("news", { categories: ["News"] }), kinocheckVideo("kc")],
        }),
    });
    expect(idsOf(await t.service.videoTrailers({ kind: "movie", tmdb: 1 }))).toEqual(["kc", "en"]);
    const { url, init } = t.calls[1]!;
    expect(`${url.pathname}${url.search}`).toBe("/movies?tmdb_id=1&language=de");
    expect(new Headers(init.headers).get("x-api-key")).toBe(SECRETS["kinocheck.api_key"]);
  });

  it("works with KinoCheck alone; an unknown title is a final answer", async () => {
    const t = setup(
      { "api.kinocheck.com": () => json({ error: "Error", message: "movie not found", videos: [] }) },
      { config: metadataSchema.parse({ kinocheck: { enabled: true } }), secret: async () => null },
    );
    expect(await t.service.videoTrailers({ kind: "tv", tmdb: 9 })).toEqual({ candidates: [], complete: true });
    expect(t.paths()).toEqual(["/shows"]);
    expect(new Headers(t.calls[0]!.init.headers).has("x-api-key")).toBe(false);
  });

  it("asks KinoCheck by IMDb id when nobody knows the TMDB id", async () => {
    const t = setup(
      { "api.kinocheck.com": () => json({ trailer: kinocheckVideo("kc") }) },
      { config: metadataSchema.parse({}), secret: async () => null },
    );
    expect(idsOf(await t.service.videoTrailers({ kind: "movie", imdb: "tt0133093" }))).toEqual(["kc"]);
    expect(t.calls.map(({ url }) => url.search)).toEqual(["?imdb_id=tt0133093&language=de"]);
  });

  it("finds trailers of older titles at Cinemeta, without any key", async () => {
    const t = setup(
      {
        "api.kinocheck.com": () => json({ tmdb_id: 603, trailer: null, videos: [] }),
        "v3-cinemeta.strem.io": (url) =>
          json({
            meta: {
              id: url.pathname.includes("/movie/") ? "tt0133093" : "tt0000009",
              trailers: [
                { source: yt("teaser"), type: "Teaser" },
                { source: yt("clip"), type: "Clip" },
                { source: "--exec=calc", type: "Trailer" },
                { source: yt("cm"), type: "Trailer" },
              ],
            },
          }),
      },
      { config: metadataSchema.parse({}), secret: async () => null },
    );
    const remote_trailers = [{ url: `https://youtu.be/${yt("remote")}` }];
    const result = await t.service.videoTrailers({ kind: "movie", tmdb: 603, imdb: "tt0133093", remote_trailers });
    expect(idsOf(result)).toEqual(["remote", "cm", "teaser"]);
    expect(result.complete).toBe(true);
    expect(t.paths()).toEqual(["/movies", "/meta/movie/tt0133093.json"]);
    // An answer about another title is not used.
    expect(idsOf(await t.service.videoTrailers({ kind: "tv", imdb: "tt0903747" }))).toEqual([]);
    expect(t.paths().at(-1)).toBe("/meta/series/tt0903747.json");
  });

  it("does not bother Cinemeta when there is a German trailer or it is switched off", async () => {
    const handlers = { "api.kinocheck.com": () => json({ trailer: kinocheckVideo("kc") }) };
    const t = setup(handlers, { config: metadataSchema.parse({}) });
    await t.service.videoTrailers({ kind: "movie", tmdb: 1, imdb: "tt0133093" });
    const config = metadataSchema.parse({ kinocheck: { enabled: false }, cinemeta: { enabled: false } });
    const off = setup({}, { config });
    await off.service.videoTrailers({ kind: "movie", tmdb: 1, imdb: "tt0133093" });
    expect([...t.paths(), ...off.paths()]).toEqual(["/movies"]);
  });

  it("takes the redirect of Cinemeta as unknown title, not as a failure", async () => {
    const t = setup(
      { "v3-cinemeta.strem.io": () => new Response("", { status: 307, headers: { location: "https://x.example" } }) },
      { config: metadataSchema.parse({ kinocheck: { enabled: false } }) },
    );
    const ask = () => t.service.videoTrailers({ kind: "movie", imdb: "tt9999999" });
    expect(await ask()).toEqual({ candidates: [], complete: true });
    await ask();
    expect(t.calls).toHaveLength(2);
    expect(t.calls[0]!.init.redirect).toBe("manual");
    expect(t.warnings()).toEqual([]);
  });

  it("has KinoCheck on by default, and the switch of the settings turns it off", async () => {
    expect(metadataSchema.parse({})).toMatchObject({ kinocheck: { enabled: true }, tmdb: { enabled: false } });
    let on = false;
    const t = setup(
      { "api.kinocheck.com": () => json({ trailer: kinocheckVideo("kc") }) },
      { config: metadataSchema.parse({}), secret: async () => null, kinocheck: () => on },
    );
    expect(idsOf(await t.service.videoTrailers({ kind: "movie", tmdb: 1 }))).toEqual([]);
    expect(t.calls).toEqual([]);
    on = true;
    expect(idsOf(await t.service.videoTrailers({ kind: "movie", tmdb: 1 }))).toEqual(["kc"]);
  });

  it("prefers a German season trailer, an English one stays behind the German one of the show", async () => {
    let season = "de";
    const t = setup({
      "api.themoviedb.org": (url) =>
        json({
          videos: {
            results: url.pathname.includes("/season/")
              ? [tmdbVideo("season", { iso_639_1: season, official: false })]
              : [tmdbVideo("show")],
          },
        }),
    });
    const title = { kind: "tv", tmdb: 5, season: 2 } as const;
    expect(idsOf(await t.service.videoTrailers(title))).toEqual(["season", "show"]);
    expect(t.paths()).toEqual(["/3/tv/5/season/2", "/3/tv/5"]);
    season = "en";
    expect(idsOf(await t.service.videoTrailers(title))).toEqual(["show", "season"]);
    t.calls.length = 0;
    await t.service.videoTrailers({ ...title, season: 1 });
    expect(t.paths()).toEqual(["/3/tv/5"]);
  });

  it("looks the TMDB id up by IMDb and TheTVDB id", async () => {
    const t = setup({
      "api.themoviedb.org": (url) => {
        if (url.pathname === "/3/find/tt0133093") return json({ movie_results: [{ id: 603 }], tv_results: [] });
        if (url.pathname === "/3/find/81189") return json({ movie_results: [], tv_results: [{ id: 1396 }, { id: 2 }] });
        return json({ videos: { results: [tmdbVideo("hit")] } });
      },
    });
    expect(idsOf(await t.service.videoTrailers({ kind: "movie", imdb: "tt0133093" }))).toEqual(["hit"]);
    expect(t.calls[0]!.url.search).toBe("?external_source=imdb_id");
    // Ambiguous: no guess.
    expect(idsOf(await t.service.videoTrailers({ kind: "tv", tvdb: "81189" }))).toEqual([]);
    t.calls.length = 0;
    await t.service.videoTrailers({ kind: "movie", imdb: "../account" });
    expect(t.calls).toEqual([]);
  });

  it("falls back to the links from Jellyfin, also without any service", async () => {
    const t = setup({}, { config: metadataSchema.parse({ kinocheck: { enabled: false } }) });
    const result = await t.service.videoTrailers({
      kind: "movie",
      tmdb: 1,
      remote_trailers: [
        { url: `https://www.youtube.com/watch?v=${yt("remote")}`, name: "Trailer" },
        { url: "https://evil.example/x" },
      ],
    });
    expect(idsOf(result)).toEqual(["remote"]);
    expect(t.calls).toEqual([]);
  });

  it("does nothing without network access", async () => {
    const t = setup({}, { fetch: null });
    expect(await t.service.videoTrailers({ kind: "movie", tmdb: 1 })).toEqual({ candidates: [], complete: true });
  });
});

describe("games", () => {
  const token = () => json({ access_token: "app-token", expires_in: 5_000_000, token_type: "bearer" });
  const videos = (...names: string[]) => names.map((name, i) => ({ id: i, name, video_id: yt(`v${i}`) }));

  it("finds the trailers of a Steam game and orders them by name", async () => {
    const t = setup({
      "id.twitch.tv": token,
      "api.igdb.com": () =>
        json([
          { id: 1, url: "https://www.gog.com/game/x", game: { id: 1, name: "Wrong", videos: videos("Trailer") } },
          {
            id: 2,
            url: "https://store.steampowered.com/app/620",
            game: {
              id: 2,
              name: "Portal 2",
              videos: videos("Gameplay Trailer", "Dev Diary", "Trailer", "Launch Trailer", "Launch Trailer Reaction"),
            },
          },
        ]),
    });
    const result = await t.service.gameTrailers({ steam_appid: 620 });
    expect(result.candidates.map((c) => c.name)).toEqual(["Launch Trailer", "Trailer", "Gameplay Trailer"]);
    await t.service.gameTrailers({ steam_appid: 620 });
    // The token is fetched once and never part of a URL.
    expect(t.paths()).toEqual(["/oauth2/token", "/v4/external_games", "/v4/external_games"]);
    expect(t.calls.some(({ url }) => url.search !== "")).toBe(false);
    const { init } = t.calls[1]!;
    expect(init.body).toContain('where uid = "620" & external_game_source = 1;');
    expect(new Headers(init.headers).get("client-id")).toBe("client1");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer app-token");
  });

  it("matches a name only if it is exact and unique, and keeps it inside the quotes", async () => {
    let games = [{ name: "Pokémon™: Rot", videos: videos("Trailer") }];
    const t = setup({ "id.twitch.tv": token, "api.igdb.com": () => json(games) });
    expect((await t.service.gameTrailers({ name: 'pokemon "rot"; fields *;' })).candidates).toEqual([]);
    expect(t.calls[1]!.init.body).toMatch(/^search "pokemon {2}rot {2} fields \*"; fields /);
    expect((await t.service.gameTrailers({ name: "Pokemon: Rot" })).candidates).toHaveLength(1);
    games = [...games, ...games];
    expect((await t.service.gameTrailers({ name: "Pokemon: Rot" })).candidates).toEqual([]);
    games = [];
    t.calls.length = 0;
    await t.service.gameTrailers({ name: "™" });
    expect(t.calls).toEqual([]);
  });

  it("renews a token once, before it expires or after HTTP 401", async () => {
    let accept = false;
    const t = setup({
      "id.twitch.tv": token,
      "api.igdb.com": () => (accept ? json([]) : json({}, 401)),
    });
    expect((await t.service.gameTrailers({ steam_appid: 1 })).complete).toBe(false);
    expect(t.paths().filter((p) => p === "/oauth2/token")).toHaveLength(2);
    expect(t.warnings()).toEqual([
      expect.stringContaining("IGDB: the credentials were rejected, next attempt in 360 min"),
    ]);
    accept = true;
    t.advance(6 * 3_600_000);
    t.calls.length = 0;
    expect((await t.service.gameTrailers({ steam_appid: 1 })).complete).toBe(true);
    t.advance(5_000_000_000);
    await t.service.gameTrailers({ steam_appid: 1 });
    expect(t.paths().filter((p) => p === "/oauth2/token")).toHaveLength(2);
  });

  it("does not ask without credentials", async () => {
    const t = setup({}, { secret: async () => null });
    expect(await t.service.gameTrailers({ steam_appid: 1 })).toEqual({ candidates: [], complete: false });
    expect((await t.service.videoTrailers({ kind: "tv", tvdb: "1" })).complete).toBe(false);
    expect(t.calls).toEqual([]);
  });
});

describe("failures", () => {
  it("pauses one service, keeps the others and tries again later", async () => {
    let limited = true;
    const t = setup({
      "api.themoviedb.org": () =>
        limited ? json({}, 429, { "retry-after": "30" }) : json({ videos: { results: [tmdbVideo("ok")] } }),
      "api.kinocheck.com": () => json({ trailer: kinocheckVideo("kc") }),
    });
    const ask = () => t.service.videoTrailers({ kind: "movie", tmdb: 1 });
    const first = await ask();
    expect(idsOf(first)).toEqual(["kc"]);
    expect(first.complete).toBe(false);
    await ask();
    expect(t.paths()).toEqual(["/3/movie/1", "/movies", "/movies"]);
    expect(t.warnings()).toEqual(["[metadata] TMDB: rate limit reached, next attempt in 30 s"]);
    limited = false;
    t.advance(30_000);
    expect(await ask()).toMatchObject({ complete: true, candidates: [{ source: "tmdb" }] });
  });

  it("never logs keys, URLs or titles", async () => {
    const t = setup({
      "api.themoviedb.org": (url) => {
        throw new Error(`connect failed: ${url}`);
      },
      "api.kinocheck.com": () => json({}, 403),
      "id.twitch.tv": () => json({}, 403),
    });
    await t.service.videoTrailers({ kind: "movie", tmdb: 4711 });
    await t.service.gameTrailers({ name: "Secret Game" });
    expect(t.warnings()).toHaveLength(3);
    const text = t.warnings().join("\n");
    for (const secret of [...Object.values(SECRETS), "4711", "Secret Game", "http"]) expect(text).not.toContain(secret);
  });

  it("limits the size of an answer, keeps requests apart and stops", async () => {
    const started: number[] = [];
    const options = { name: "test", gapMs: 40, limitPauseMs: 1000 };
    const client = new JsonClient({
      ...options,
      fetch: async () => {
        started.push(performance.now());
        return json({ ok: true });
      },
    });
    await Promise.all([client.request("https://a.example"), client.request("https://a.example")]);
    expect(started[1]! - started[0]!).toBeGreaterThanOrEqual(35);
    const waiting = client.request("https://a.example");
    client.stop();
    await expect(waiting).rejects.toThrow(ServiceUnavailableError);
    expect(started).toHaveLength(2);

    const huge = new JsonClient({ ...options, fetch: async () => new Response(" ".repeat(9 * 1024 * 1024)) });
    await expect(huge.request("https://a.example")).rejects.toThrow("request failed");
    expect(huge.available).toBe(false);
  });
});

describe("configuration", () => {
  it("has only the services without a key on by default and has no place for keys", () => {
    const defaults = {
      tmdb: { enabled: false },
      kinocheck: { enabled: true },
      cinemeta: { enabled: true },
      igdb: { enabled: false, client_id: "" },
    };
    const config = loadConfig();
    expect(config.metadata).toEqual(defaults);
    const { metadata: _, ...older } = config;
    expect(applyConfigDefaults(older).metadata).toEqual(defaults);
    expect(metadataSchema.safeParse({ tmdb: { enabled: true, token: "x" } }).success).toBe(false);
    expect(metadataSchema.safeParse({ igdb: { client_id: "a b" } }).success).toBe(false);
  });
});
