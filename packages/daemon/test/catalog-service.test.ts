/**
 * PR 19: media catalog – CatalogService (cache, ETag, provider isolation, routing by id prefix, invalidation) and its
 * REST / WebSocket surface (`/api/v1/catalog/*`, `EVENT catalog_invalidated`).
 */
import {
  CATALOG_INVALIDATED_EVENT,
  type CatalogItem,
  type CatalogProviderId,
  type CatalogResponse,
  catalogResponseSchema,
  type DashboardRow,
} from "@qouchpotato/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  CATALOG_CACHE_CONTROL,
  CATALOG_MAX_CACHE_ENTRIES,
  CATALOG_PARTIAL_TTL_MS,
  CatalogError,
  type CatalogErrorCode,
  type CatalogProvider,
  CatalogService,
  catalogProviderOf,
  createDaemon,
  DaemonApiServer,
  type DaemonApiDeps,
  etagMatches,
  loadConfig,
  roleAllows,
  StateStore,
} from "../src/index.js";
import { waitFor } from "./helpers/fakes.js";

const item = (id: string, provider: CatalogProviderId, title = id): CatalogItem => ({
  id,
  provider,
  kind: provider === "steam" ? "game" : "movie",
  title,
  badges: [],
  images: {},
  actions: ["play", "details"],
});

const row = (provider: CatalogProviderId, ...items: CatalogItem[]): DashboardRow => ({
  id: `${provider}:row`,
  title: provider,
  layout: "poster",
  provider,
  items,
});

function fakeProvider(
  id: CatalogProviderId,
  prefix: string,
  { rows, ...extra }: Pick<Partial<CatalogProvider>, "rows" | "sections"> = {},
) {
  return {
    id,
    rows: vi.fn<CatalogProvider["rows"]>(rows ?? (async () => [row(id, item(`${prefix}:1`, id))])),
    detail: vi.fn<CatalogProvider["detail"]>(async (itemId) =>
      itemId === `${prefix}:1` ? { ...item(itemId, id), genres: ["Drama"] } : null,
    ),
    play: vi.fn<CatalogProvider["play"]>(async () => ({ ok: true, started: true, player: id })),
    ...extra,
  };
}

function setup(options: ConstructorParameters<typeof CatalogService>[0] = {}) {
  let clock = Date.parse("2026-12-23T10:00:00.000Z");
  const log = { warn: vi.fn() };
  const service = new CatalogService({ now: () => clock, log, ...options });
  return { service, log, advance: (ms: number) => (clock += ms) };
}

describe("CatalogService: aggregation and cache", () => {
  it("an empty catalog answers every section with no rows and a quoted ETag", async () => {
    const { service } = setup();
    const { response, etag } = await service.getSection("home");
    expect(response).toEqual({ section: "home", profile: null, generated_at: "2026-12-23T10:00:00.000Z", rows: [] });
    expect(catalogResponseSchema.parse(response)).toEqual(response);
    expect(etag).toMatch(/^"[\w-]+"$/);
  });

  it("merges the rows of all providers in a fixed order and passes section and profile on", async () => {
    const { service } = setup();
    const steam = fakeProvider("steam", "steam");
    const jellyfin = fakeProvider("jellyfin", "jf");
    service.registerProvider(steam);
    service.registerProvider(jellyfin);
    const { response } = await service.getSection("home", "anna");
    expect(response.rows.map((r) => r.provider)).toEqual(["jellyfin", "steam"]);
    expect(response.profile).toBe("anna");
    expect(steam.rows).toHaveBeenCalledWith({ section: "home", profileId: "anna" });
    await service.getSection("home");
    expect(steam.rows).toHaveBeenLastCalledWith({ section: "home" });
  });

  it("only asks providers that contribute to the section", async () => {
    const { service } = setup();
    const steam = fakeProvider("steam", "steam", { sections: ["home", "games"] });
    service.registerProvider(steam);
    expect((await service.getSection("movies")).response.rows).toEqual([]);
    expect(steam.rows).not.toHaveBeenCalled();
    expect((await service.getSection("games")).response.rows).toHaveLength(1);
  });

  it("caches per section and profile for the TTL and shares concurrent requests", async () => {
    const { service, advance } = setup({ ttlMs: 60_000 });
    const jf = fakeProvider("jellyfin", "jf");
    service.registerProvider(jf);
    const [a, b] = await Promise.all([service.getSection("home"), service.getSection("home")]);
    expect(a).toBe(b);
    expect(jf.rows).toHaveBeenCalledTimes(1);
    await service.getSection("movies");
    await service.getSection("home", "anna");
    expect(jf.rows).toHaveBeenCalledTimes(3);
    advance(59_999);
    await service.getSection("home");
    expect(jf.rows).toHaveBeenCalledTimes(3);
    advance(1);
    await service.getSection("home");
    expect(jf.rows).toHaveBeenCalledTimes(4);
  });

  it("unchanged content keeps ETag and generated_at across a refresh, changed content gets new ones", async () => {
    const { service, advance } = setup();
    const jf = fakeProvider("jellyfin", "jf");
    service.registerProvider(jf);
    const first = await service.getSection("home");
    advance(60_000);
    const refreshed = await service.getSection("home");
    expect(jf.rows).toHaveBeenCalledTimes(2);
    expect(refreshed).toEqual(first);
    jf.rows.mockResolvedValue([row("jellyfin", item("jf:2", "jellyfin"))]);
    advance(60_000);
    const changed = await service.getSection("home");
    expect(changed.etag).not.toBe(first.etag);
    expect(changed.response.generated_at).toBe("2026-12-23T10:02:00.000Z");
  });

  it("the ETag depends on section and profile", async () => {
    const { service } = setup();
    const tags = await Promise.all([
      service.getSection("home"),
      service.getSection("movies"),
      service.getSection("home", "anna"),
    ]);
    expect(new Set(tags.map((t) => t.etag)).size).toBe(3);
  });

  it("bounds the number of cached profiles", async () => {
    const { service } = setup();
    const jf = fakeProvider("jellyfin", "jf");
    service.registerProvider(jf);
    for (let i = 0; i <= CATALOG_MAX_CACHE_ENTRIES; i++) await service.getSection("home", `p${i}`);
    jf.rows.mockClear();
    await service.getSection("home", "p1");
    expect(jf.rows).not.toHaveBeenCalled();
    await service.getSection("home", "p0"); // evicted first
    expect(jf.rows).toHaveBeenCalledTimes(1);
  });
});

describe("CatalogService: provider isolation", () => {
  it("a failing provider only loses its own rows, is logged and retried early", async () => {
    const { service, log, advance } = setup();
    const jf = fakeProvider("jellyfin", "jf");
    const steam = fakeProvider("steam", "steam");
    jf.rows.mockRejectedValueOnce(new Error("server down"));
    service.registerProvider(jf);
    service.registerProvider(steam);
    expect((await service.getSection("home")).response.rows.map((r) => r.provider)).toEqual(["steam"]);
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/jellyfin.*home.*server down/));
    advance(CATALOG_PARTIAL_TTL_MS - 1);
    expect((await service.getSection("home")).response.rows).toHaveLength(1);
    advance(1);
    expect((await service.getSection("home")).response.rows.map((r) => r.provider)).toEqual(["jellyfin", "steam"]);
  });

  it("a synchronous throw and a hanging provider are isolated as well", async () => {
    const { service, log } = setup({ providerTimeoutMs: 20 });
    service.registerProvider(
      fakeProvider("jellyfin", "jf", {
        rows: () => {
          throw new Error("sync");
        },
      }),
    );
    service.registerProvider(fakeProvider("twitch", "tw", { rows: () => new Promise<never>(() => {}) }));
    service.registerProvider(fakeProvider("steam", "steam"));
    expect((await service.getSection("home")).response.rows.map((r) => r.provider)).toEqual(["steam"]);
    expect(log.warn).toHaveBeenCalledTimes(2);
    expect(log.warn).toHaveBeenCalledWith(expect.stringMatching(/twitch.*no answer within 20 ms/));
  });
});

describe("CatalogService: detail and play routing", () => {
  it("maps id prefixes to providers", () => {
    expect(
      ["jf:1", "steam:570", "tw:a", "ytm:b", "jf:", ":x", "x:1", "constructor:1", "jf"].map(catalogProviderOf),
    ).toEqual(["jellyfin", "steam", "twitch", "ytmusic", null, null, null, null, null]);
  });

  it("getDetail asks the owning provider only; unknown ids are null", async () => {
    const { service } = setup();
    const jf = fakeProvider("jellyfin", "jf");
    const steam = fakeProvider("steam", "steam");
    service.registerProvider(jf);
    service.registerProvider(steam);
    expect(await service.getDetail("jf:1", "anna")).toMatchObject({ id: "jf:1", genres: ["Drama"] });
    expect(jf.detail).toHaveBeenCalledExactlyOnceWith("jf:1", { profileId: "anna" });
    expect(steam.detail).not.toHaveBeenCalled();
    expect(await service.getDetail("jf:404")).toBeNull();
    expect(await service.getDetail("nope:1")).toBeNull();
    expect(await service.getDetail("tw:1")).toBeNull(); // provider not connected
  });

  it("play dispatches by prefix and passes resume and profile on", async () => {
    const { service } = setup();
    const steam = fakeProvider("steam", "steam");
    service.registerProvider(steam);
    expect(await service.play({ id: "steam:1", resume: false, profile: "anna" })).toEqual({
      ok: true,
      started: true,
      player: "steam",
    });
    expect(steam.play).toHaveBeenCalledExactlyOnceWith("steam:1", { resume: false, profileId: "anna" });
    await expect(service.play({ id: "nope:1" })).rejects.toMatchObject({ code: "not_found", status: 404 });
    await expect(service.play({ id: "jf:1" })).rejects.toMatchObject({ code: "provider_unavailable", status: 503 });
  });
});

describe("CatalogService: invalidation", () => {
  async function filled() {
    const ctx = setup();
    const jf = fakeProvider("jellyfin", "jf", { sections: ["home", "movies"] });
    const steam = fakeProvider("steam", "steam", { sections: ["home", "games"] });
    ctx.service.registerProvider(jf);
    ctx.service.registerProvider(steam);
    const load = async () => {
      await ctx.service.getSection("home");
      await ctx.service.getSection("movies");
      await ctx.service.getSection("games", "anna");
      await ctx.service.getSection("games", "ben");
    };
    await load();
    const events: unknown[] = [];
    ctx.service.on("invalidated", (p) => events.push(p));
    /** `<provider>:<section>:<profile>` of everything that had to be re-fetched. */
    const refetched = async () => {
      jf.rows.mockClear();
      steam.rows.mockClear();
      await load();
      return [...jf.rows.mock.calls.map(([c]) => ["jf", c]), ...steam.rows.mock.calls.map(([c]) => ["steam", c])].map(
        ([p, c]) => {
          const { section, profileId } = c as { section: string; profileId?: string };
          return `${p}:${section}:${profileId ?? "all"}`;
        },
      );
    };
    return { ...ctx, jf, steam, events, refetched };
  }

  it("without options everything is dropped", async () => {
    const { service, events, refetched } = await filled();
    expect(await refetched()).toEqual([]);
    service.invalidate();
    expect(events).toEqual([{}]);
    expect(await refetched()).toHaveLength(5);
  });

  it("by provider: only the sections it contributes to", async () => {
    const { service, events, refetched } = await filled();
    service.invalidate({ provider: "jellyfin" });
    expect(events).toEqual([{ provider: "jellyfin" }]);
    expect(await refetched()).toEqual(["jf:home:all", "jf:movies:all", "steam:home:all"]);
  });

  it("by profile: that profile and the profile-independent view", async () => {
    const { service, events, refetched } = await filled();
    service.invalidate({ provider: "steam", profile: "anna" });
    expect(events).toEqual([{ provider: "steam", profile: "anna" }]);
    expect(await refetched()).toEqual(["jf:home:all", "steam:home:all", "steam:games:anna"]);
  });

  it("changes the ETag when the content changed", async () => {
    const { service, steam } = await filled();
    const before = await service.getSection("home");
    steam.rows.mockResolvedValue([row("steam", item("steam:2", "steam"))]);
    expect((await service.getSection("home")).etag).toBe(before.etag);
    service.invalidate({ provider: "steam" });
    expect((await service.getSection("home")).etag).not.toBe(before.etag);
  });

  it("a result that was loading during the invalidation is not cached", async () => {
    const { service } = setup();
    const jf = fakeProvider("jellyfin", "jf");
    service.registerProvider(jf);
    let release: (rows: DashboardRow[]) => void = () => {};
    jf.rows.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
    const stale = service.getSection("home");
    service.invalidate({ provider: "jellyfin" });
    const fresh = await service.getSection("home");
    release([row("jellyfin", item("jf:old", "jellyfin"))]);
    expect((await stale).response.rows[0]?.items[0]?.id).toBe("jf:old");
    expect(await service.getSection("home")).toBe(fresh);
  });

  it("connecting and disconnecting a provider refreshes everything", async () => {
    const { service, events } = await filled();
    const twitch = fakeProvider("twitch", "tw");
    service.registerProvider(twitch);
    expect((await service.getSection("games", "ben")).response.rows.map((r) => r.provider)).toEqual([
      "steam",
      "twitch",
    ]);
    expect(service.unregisterProvider("twitch")).toBe(true);
    expect(service.unregisterProvider("twitch")).toBe(false);
    expect((await service.getSection("games", "ben")).response.rows.map((r) => r.provider)).toEqual(["steam"]);
    expect(events).toEqual([{ provider: "twitch" }, { provider: "twitch" }]);
    expect(service.providerIds).toEqual(["jellyfin", "steam"]);
    expect(() => service.registerProvider({ ...twitch, id: "netflix" as never })).toThrow(TypeError);
  });
});

// ---------------------------------------------------------------------------
// REST + WebSocket
// ---------------------------------------------------------------------------

// Low-entropy, runtime-built test credential (never a realistic secret in the git history).
const MASTER = ["catalog", "master", "test"].join("-");
const AUTH = { authorization: `Bearer ${MASTER}` };

describe("/api/v1/catalog/*", () => {
  let api: DaemonApiServer | null = null;
  const sockets: WebSocket[] = [];

  afterEach(async () => {
    for (const s of sockets.splice(0)) s.terminate();
    await api?.stop();
    api = null;
  });

  function makeApi(catalog?: CatalogService) {
    const state = new StateStore();
    api = new DaemonApiServer({ server: { host: "127.0.0.1", port: 0, auth_token: MASTER } }, {
      state,
      apps: { launch: vi.fn() },
      input: { sendText: vi.fn() },
      vpn: { connect: vi.fn(), disconnect: vi.fn() },
      ambilight: { applyState: vi.fn(), handleTvStandby: vi.fn(), handleTvWake: vi.fn() },
      cec: { powerOnTv: vi.fn(), standbyTv: vi.fn() },
      rateLimit: false,
      ...(catalog ? { catalog } : {}),
    } as unknown as DaemonApiDeps);
    return api;
  }

  function withJellyfin() {
    const catalog = new CatalogService();
    const jf = fakeProvider("jellyfin", "jf");
    catalog.registerProvider(jf);
    return { catalog, jf, api: makeApi(catalog) };
  }

  const get = (a: DaemonApiServer, url: string, headers: Record<string, string> = {}) =>
    a.app.inject({ method: "GET", url, headers: { ...AUTH, ...headers } });
  const play = (a: DaemonApiServer, payload: object, headers: Record<string, string> = AUTH) =>
    a.app.inject({ method: "POST", url: "/api/v1/catalog/play", payload, headers });

  async function pair(a: DaemonApiServer, role: "device" | "ha") {
    const started = await a.app.inject({ method: "POST", url: "/api/v1/pairing/start", headers: AUTH });
    const done = await a.app.inject({
      method: "POST",
      url: "/api/v1/pairing/complete",
      payload: { code: started.json().code, device_name: role, role },
    });
    return { authorization: `Bearer ${done.json().token as string}` };
  }

  it("GET :section answers with ETag and Cache-Control, 304 for a matching If-None-Match", async () => {
    const { api, catalog, jf } = withJellyfin();
    const res = await get(api, "/api/v1/catalog/home?profile=anna");
    expect(res.statusCode).toBe(200);
    const body = res.json<CatalogResponse>();
    expect(catalogResponseSchema.parse(body)).toEqual(body);
    expect(body).toMatchObject({ section: "home", profile: "anna", rows: [{ provider: "jellyfin" }] });
    expect(res.headers["cache-control"]).toBe(CATALOG_CACHE_CONTROL);
    const etag = res.headers.etag as string;

    for (const value of [etag, `W/${etag}`, `"other", ${etag}`, "*"]) {
      const cached = await get(api, "/api/v1/catalog/home?profile=anna", { "if-none-match": value });
      expect(cached.statusCode, value).toBe(304);
      expect(cached.body).toBe("");
      expect(cached.headers.etag).toBe(etag);
      expect(cached.headers["cache-control"]).toBe(CATALOG_CACHE_CONTROL);
    }
    jf.rows.mockResolvedValue([]);
    catalog.invalidate();
    const changed = await get(api, "/api/v1/catalog/home?profile=anna", { "if-none-match": etag });
    expect(changed.statusCode).toBe(200);
    expect(changed.headers.etag).not.toBe(etag);
  });

  it("works without a catalog: empty rows with ETag, unknown items", async () => {
    const api = makeApi();
    const res = await get(api, "/api/v1/catalog/photos");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ section: "photos", profile: null, rows: [] });
    const again = await get(api, "/api/v1/catalog/photos", { "if-none-match": res.headers.etag as string });
    expect(again.statusCode).toBe(304);
    expect((await get(api, "/api/v1/catalog/item/jf:1")).statusCode).toBe(404);
    expect((await play(api, { id: "jf:1" })).statusCode).toBe(503);
  });

  it("rejects unknown sections and invalid profiles with 400", async () => {
    const { api } = withJellyfin();
    for (const url of [
      "/api/v1/catalog/settings",
      "/api/v1/catalog/item",
      "/api/v1/catalog/home?profile=",
      `/api/v1/catalog/home?profile=${"x".repeat(129)}`,
    ]) {
      const res = await get(api, url);
      expect(res.statusCode, url).toBe(400);
      expect(res.json()).toMatchObject({ ok: false, error: "validation_error" });
    }
  });

  it("GET item/:id returns details or 404, also for long and percent-encoded ids", async () => {
    const { api, jf } = withJellyfin();
    const ok = await get(api, `/api/v1/catalog/item/${encodeURIComponent("jf:1")}`);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ id: "jf:1", genres: ["Drama"] });
    const missing = await get(api, "/api/v1/catalog/item/jf:2");
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ error: "not_found", message: expect.any(String) });
    const long = `jf:${"ä/".repeat(100)}`;
    expect((await get(api, `/api/v1/catalog/item/${encodeURIComponent(long)}?profile=anna`)).statusCode).toBe(404);
    expect(jf.detail).toHaveBeenLastCalledWith(long, { profileId: "anna" });
  });

  it("POST play starts the item and maps errors to HTTP status codes", async () => {
    const { api, jf } = withJellyfin();
    const res = await play(api, { id: "jf:1", resume: true });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, started: true, player: "jellyfin" });
    expect(jf.play).toHaveBeenCalledExactlyOnceWith("jf:1", { resume: true });

    expect((await play(api, {})).statusCode).toBe(400);
    expect((await play(api, { id: "jf:1", extra: 1 })).statusCode).toBe(400);
    expect((await play(api, { id: "foreign:1" })).statusCode).toBe(404);
    const codes: Record<CatalogErrorCode, number> = {
      invalid_request: 400,
      not_found: 404,
      conflict: 409,
      provider_unavailable: 503,
    };
    for (const [code, status] of Object.entries(codes)) {
      jf.play.mockRejectedValueOnce(new CatalogError(code as CatalogErrorCode, "nope"));
      const failed = await play(api, { id: "jf:1" });
      expect(failed.statusCode).toBe(status);
      expect(failed.json()).toEqual({ ok: false, error: code, message: "nope" });
    }
  });

  it("requires authentication; phones and Home Assistant may browse and play", async () => {
    const { api } = withJellyfin();
    for (const url of ["/api/v1/catalog/home", "/api/v1/catalog/item/jf:1"]) {
      expect((await api.app.inject({ method: "GET", url })).statusCode).toBe(401);
    }
    expect((await play(api, { id: "jf:1" }, {})).statusCode).toBe(401);
    for (const role of ["device", "ha"] as const) {
      const headers = await pair(api, role);
      expect((await get(api, "/api/v1/catalog/home", headers)).statusCode).toBe(200);
      expect((await get(api, "/api/v1/catalog/item/jf:1", headers)).statusCode).toBe(200);
      expect((await play(api, { id: "jf:1" }, headers)).statusCode).toBe(200);
      expect(roleAllows(role, "catalog.read")).toBe(true);
    }
    expect(roleAllows("master", "catalog.read")).toBe(true);
  });

  it("broadcasts catalog_invalidated to v2 clients subscribed to events or state, until stop()", async () => {
    const { api, catalog } = withJellyfin();
    const info = await api.start({ host: "127.0.0.1", port: 0 });
    const connect = async (messages: object[]) => {
      const ws = new WebSocket(`ws://127.0.0.1:${info.port}/ws`, { headers: AUTH });
      sockets.push(ws);
      const received: { type: string; name?: string; payload?: unknown; ts?: string }[] = [];
      ws.on("message", (d) => received.push(JSON.parse(d.toString())));
      await new Promise((resolve, reject) => ws.once("open", resolve).once("error", reject));
      for (const m of messages) ws.send(JSON.stringify(m));
      ws.send(JSON.stringify({ type: "PING" }));
      await waitFor(() => received.some((m) => m.type === "PONG"));
      return received;
    };
    const hello = { type: "HELLO", protocol_version: 2 };
    const events = await connect([hello, { type: "SUBSCRIBE", topics: ["events"] }]);
    const state = await connect([hello, { type: "SUBSCRIBE", topics: ["state"] }]);
    const neither = await connect([hello, { type: "SUBSCRIBE", topics: ["diagnostics"] }]);
    const v1 = await connect([]);

    catalog.invalidate({ provider: "jellyfin", profile: "anna" });
    const invalidations = (list: typeof events) => list.filter((m) => m.name === CATALOG_INVALIDATED_EVENT);
    await waitFor(() => invalidations(events).length > 0 && invalidations(state).length > 0);
    expect(invalidations(events)).toEqual([
      {
        type: "EVENT",
        name: "catalog_invalidated",
        payload: { provider: "jellyfin", profile: "anna" },
        ts: expect.any(String),
      },
    ]);
    expect(invalidations(state)).toHaveLength(1);
    expect([...invalidations(neither), ...invalidations(v1)]).toEqual([]);

    expect(catalog.listenerCount("invalidated")).toBe(1);
    await api.stop();
    expect(catalog.listenerCount("invalidated")).toBe(0);
  });

  it("etagMatches follows RFC 9110 (lists, weak tags, wildcard)", () => {
    expect(etagMatches(undefined, '"a"')).toBe(false);
    expect(etagMatches("", '"a"')).toBe(false);
    expect(etagMatches('"b"', '"a"')).toBe(false);
    expect(etagMatches('W/"b" , W/"a"', '"a"')).toBe(true);
  });
});

describe("bootstrap", () => {
  it("wires one CatalogService into the API and exposes it", async () => {
    const config = loadConfig();
    const daemon = createDaemon({
      config: {
        ...config,
        server: { host: "127.0.0.1", port: 0, allow_insecure_no_auth: true },
        mqtt: { ...config.mqtt, enabled: false },
      },
      simulate: true,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      staticUi: {},
    });
    try {
      expect(daemon.api.catalog).toBe(daemon.catalog);
      expect(daemon.catalog.providerIds).toEqual([]);
      daemon.catalog.registerProvider(fakeProvider("steam", "steam"));
      const res = await daemon.api.app.inject({ method: "GET", url: "/api/v1/catalog/games" });
      expect(res.json().rows).toHaveLength(1);
      expect(daemon.settings.get().ui.safe_area_pct).toBe(3); // seeded from config `ui`
    } finally {
      await daemon.stop();
    }
  });
});
