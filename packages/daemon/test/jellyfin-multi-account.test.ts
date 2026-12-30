import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type CatalogItem, type CatalogResponse, settingsResponseSchema } from "@qouchpotato/protocol";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { createDaemon, type QouchPotatoDaemon } from "../src/bootstrap.js";
import { loadConfig, migrateLegacy, type QouchPotatoConfig } from "../src/config/index.js";
import { MemorySecretStore } from "../src/core/secret-store.js";
import { MediaUrlSigner } from "../src/security/media-signer.js";
import { SettingsStore } from "../src/core/settings-store.js";
import { roleAllows, routePermission } from "../src/security/pairing.js";
import { resolveAccount, type ResolveAccountInput } from "../src/services/catalog/account-resolver.js";
import {
  AVATAR_REFRESH_MS,
  hashPin,
  type JellyfinSocket,
  verifyPin,
} from "../src/services/catalog/jellyfin-account-manager.js";
import { createJellyfinIntegration } from "../src/services/catalog/jellyfin-integration.js";
import { defaultConfig, waitFor } from "./helpers/fakes.js";

// ---------------------------------------------------------------------------
// Fake Jellyfin
// ---------------------------------------------------------------------------

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const USERS = ["alice", "bob", "carol"] as const;
type User = (typeof USERS)[number];

const played = (ticks: number, day: number) => ({
  PlaybackPositionTicks: ticks,
  PlayedPercentage: 40,
  LastPlayedDate: `2026-12-${String(day).padStart(2, "0")}T12:00:00Z`,
});

const ITEMS: Record<string, { visible: readonly User[]; body: Record<string, unknown> }> = {
  m1: {
    visible: USERS,
    body: {
      Name: "Shared Movie",
      Type: "Movie",
      RunTimeTicks: 72_000_000_000,
      ImageTags: { Primary: "p1", Logo: "l1" },
      BackdropImageTags: ["b1"],
      ImageBlurHashes: { Backdrop: { b1: "LEHV6nWB2yk8" } },
      MediaStreams: [
        { Type: "Video", Width: 3840, VideoRangeType: "DOVIWithHDR10", Codec: "hevc" },
        { Type: "Audio", Codec: "truehd", DisplayTitle: "TrueHD Atmos 7.1", Channels: 8 },
      ],
      Genres: ["Drama"],
      People: [
        { Name: "Dana", Type: "Director" },
        { Name: "Ari", Type: "Actor" },
      ],
    },
  },
  e1: {
    visible: ["alice", "bob"],
    body: {
      Name: "Pilot",
      Type: "Episode",
      SeriesName: "The Show",
      SeriesId: "s1",
      ParentIndexNumber: 1,
      IndexNumber: 2,
      ImageTags: { Primary: "still" },
      ParentBackdropItemId: "s1",
      ParentBackdropImageTags: ["sb"],
      ParentLogoItemId: "s1",
      ParentLogoImageTag: "sl",
      SeriesPrimaryImageTag: "sp",
    },
  },
  s1: { visible: ["alice", "bob"], body: { Name: "The Show", Type: "Series" } },
  m2: { visible: ["carol"], body: { Name: "Carols Movie", Type: "Movie" } },
};

class FakeJellyfin {
  readonly app = Fastify();
  readonly wss = new WebSocketServer({ noServer: true });
  url = "";
  readonly tokens = new Map<string, User>();
  readonly requests: { url: string; authorization: string }[] = [];
  readonly sockets = new Map<User, WebSocket>();
  readonly socketMessages: string[] = [];
  readonly quickConnect = new Map<string, User | null>();
  readonly password = `pw-${randomUUID()}`;
  imageRedirect: string | null = null;
  /** `PrimaryImageTag` per user; users without an entry have no picture. */
  readonly pictures = new Map<User, string>();
  /** `false`: a server before 10.9, without `/UserImage`. */
  userImageRoute = true;

  async start(): Promise<void> {
    const { app } = this;
    app.addHook("onRequest", async (req) => {
      this.requests.push({ url: req.url, authorization: req.headers.authorization ?? "" });
    });
    const session = (user: User) => {
      const token = randomUUID();
      this.tokens.set(token, user);
      return { AccessToken: token, User: userBody(user) };
    };
    const userBody = (user: User) => {
      const tag = this.pictures.get(user);
      return { Id: `u-${user}`, Name: user, ...(tag ? { PrimaryImageTag: tag } : {}) };
    };
    const userOf = (req: FastifyRequest): User => {
      const token = /Token="([^"]+)"/.exec(req.headers.authorization ?? "")?.[1] ?? "";
      const user = this.tokens.get(token);
      if (!user) throw Object.assign(new Error("unauthorized"), { statusCode: 401 });
      return user;
    };
    const item = (id: string, user: User) => {
      const found = ITEMS[id];
      if (!found?.visible.includes(user)) return null;
      const userData =
        id === "m1" && user === "alice"
          ? { UserData: played(100, 1) }
          : id === "e1"
            ? { UserData: played(200, user === "bob" ? 3 : 2) }
            : {};
      return { Id: id, ...found.body, ...userData };
    };
    const items = (ids: readonly string[], user: User) => ({ Items: ids.map((id) => item(id, user)).filter(Boolean) });

    app.post("/QuickConnect/Initiate", async () => {
      const secret = randomUUID();
      this.quickConnect.set(secret, null);
      return { Secret: secret, Code: String(100000 + this.quickConnect.size) };
    });
    app.get("/QuickConnect/Connect", async (req) => {
      const { secret } = req.query as { secret: string };
      return { Authenticated: Boolean(this.quickConnect.get(secret)) };
    });
    app.post("/Users/AuthenticateWithQuickConnect", async (req) =>
      session(this.quickConnect.get((req.body as { Secret: string }).Secret) as User),
    );
    app.post("/Users/AuthenticateByName", async (req, reply) => {
      const { Username, Pw } = req.body as { Username: User; Pw: string };
      if (Pw !== this.password) return reply.code(401).send();
      return session(Username);
    });
    app.get("/UserItems/Resume", async (req) => {
      const user = userOf(req);
      return items({ alice: ["m1", "e1"], bob: ["e1"], carol: [] }[user], user);
    });
    app.get("/Shows/NextUp", async (req) => items(userOf(req) === "alice" ? ["e1"] : [], userOf(req)));
    app.get("/UserViews", async (req) => {
      userOf(req);
      return {
        Items: [
          { Id: "vm", CollectionType: "movies" },
          { Id: "vs", CollectionType: "tvshows" },
        ],
      };
    });
    app.get("/Items/Latest", async (req) => {
      const user = userOf(req);
      const { parentId } = req.query as { parentId: string };
      return items(user === "alice" && parentId === "vm" ? ["m1"] : [], user).Items;
    });
    app.get("/Movies/Recommendations", async (req) => {
      const user = userOf(req);
      return [items(user === "bob" ? ["m1"] : [], user)];
    });
    app.get("/Items", async (req) => {
      const user = userOf(req);
      const q = req.query as Record<string, string>;
      if (q["ids"]) return items(q["ids"].split(","), user);
      if (q["isFavorite"]) return items(user === "carol" ? ["m2"] : [], user);
      if (q["parentId"]) return items(user === "bob" ? ["e1"] : [], user);
      return items(["s1"], user);
    });
    app.get("/Items/:id", async (req, reply) => {
      const found = item((req.params as { id: string }).id, userOf(req));
      return found ?? reply.code(404).send();
    });
    // Newer route only; the client's `/Users/{id}/…` fallback ends here as well.
    app.get("/Users/:userId/Items/:id", async (_req, reply) => reply.code(404).send());
    const image = async (_req: FastifyRequest, reply: FastifyReply) =>
      this.imageRedirect
        ? reply.redirect(this.imageRedirect, 302)
        : reply.header("Content-Type", "image/png").send(PNG);
    app.get("/Items/:id/Images/:type", image);
    app.get("/Items/:id/Images/:type/0", image);

    app.get("/Users/:userId", async (req) => userBody(userOf(req)));
    app.get("/UserImage", async (req, reply) => (this.userImageRoute ? image(req, reply) : reply.code(404).send()));
    app.get("/Users/:userId/Images/Primary", image);

    this.url = await app.listen({ host: "127.0.0.1", port: 0 });
    app.server.on("upgrade", (req, socket, head) => {
      const token = /Token="([^"]+)"/.exec(req.headers.authorization ?? "")?.[1] ?? "";
      const user = this.tokens.get(token);
      this.requests.push({ url: req.url ?? "", authorization: req.headers.authorization ?? "" });
      if (!user) return socket.destroy();
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.sockets.set(user, ws);
        ws.on("message", (data) => this.socketMessages.push(String(data)));
      });
    });
  }

  approve(code: string, user: User): void {
    const secret = [...this.quickConnect.keys()][Number(code) - 100001] as string;
    this.quickConnect.set(secret, user);
  }

  async stop(): Promise<void> {
    for (const ws of this.wss.clients) ws.terminate();
    await this.app.close();
  }
}

/** Timers that only run when the test says so. */
class ManualTimers {
  private next = 0;
  readonly pending = new Map<number, { callback: () => void; ms: number }>();
  readonly scheduled: number[] = [];
  setTimeout = (callback: () => void, ms: number): number => {
    this.pending.set(++this.next, { callback, ms });
    this.scheduled.push(ms);
    return this.next;
  };
  clearTimeout = (handle: unknown): void => {
    this.pending.delete(handle as number);
  };
  fire(): void {
    for (const [id, timer] of [...this.pending]) {
      this.pending.delete(id);
      timer.callback();
    }
  }
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

const API_TOKEN = `t-${randomUUID()}`;
const AUTH = { authorization: `Bearer ${API_TOKEN}` };

let fake: FakeJellyfin;
let timers: ManualTimers;
let dir: string;
let daemon: QouchPotatoDaemon;
let secrets: MemorySecretStore;

function testConfig(mutate?: (c: QouchPotatoConfig) => void): QouchPotatoConfig {
  const config = defaultConfig();
  config.server.host = "127.0.0.1";
  config.server.port = 0;
  config.server.auth_token = API_TOKEN;
  config.cec.enabled = false;
  config.jellyfin.enabled = true;
  config.jellyfin.server_url = fake.url;
  mutate?.(config);
  return config;
}

async function startDaemon(mutate?: (c: QouchPotatoConfig) => void): Promise<void> {
  secrets = new MemorySecretStore();
  daemon = createDaemon({
    config: testConfig(mutate),
    simulate: true,
    autoLaunch: false,
    secretStore: secrets,
    settingsStore: new SettingsStore({ file: path.join(dir, "settings.json"), debounceMs: 0 }),
    jellyfinFetch: fetch,
    jellyfinWebSocket: null,
  });
  await daemon.start();
}

const call = async (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, body?: object) =>
  daemon.api.app.inject({ method, url, headers: AUTH, ...(body ? { payload: body } : {}) });

async function login(user: User, extra: object = {}): Promise<string> {
  const res = await call("POST", "/api/v1/jellyfin/profiles/login", {
    username: user,
    password: fake.password,
    name: user,
    ...extra,
  });
  expect(res.statusCode).toBe(200);
  return res.json().account.id as string;
}

async function loginAll(): Promise<Record<User, string>> {
  return { alice: await login("alice"), bob: await login("bob"), carol: await login("carol") };
}

const section = async (name: string, profile?: string): Promise<CatalogResponse> =>
  (await call("GET", `/api/v1/catalog/${name}${profile ? `?profile=${profile}` : ""}`)).json();

const row = (response: CatalogResponse, id: string): CatalogItem[] =>
  response.rows.find((r) => r.id === `jf_${id}`)?.items ?? [];

const who = (item: CatalogItem | undefined): string[] => (item?.accounts ?? []).map((a) => a.name);

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "qp-jf-"));
  fake = new FakeJellyfin();
  timers = new ManualTimers();
  await fake.start();
});

afterEach(async () => {
  await daemon?.stop();
  await fake.stop();
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Pure parts
// ---------------------------------------------------------------------------

describe("resolveAccount (E9)", () => {
  const accounts = ["a", "b", "c"];
  const activity = [
    { accountId: "a", lastPlayedDate: "2026-12-01T00:00:00Z" },
    { accountId: "b", lastPlayedDate: "2026-12-05T00:00:00Z" },
  ];
  it.each<[string, Omit<ResolveAccountInput, "accounts">, string]>([
    ["1: a single-account card", { cardAccountIds: ["c"], activeChipAccountId: "a" }, "c"],
    ["2: the active chip", { cardAccountIds: ["a", "b"], activeChipAccountId: "a", itemProgress: activity }, "a"],
    ["3: newest progress on the item", { itemProgress: activity, activeChipAccountId: "gone" }, "b"],
    ["4: newest activity in the series", { seriesActivity: activity }, "b"],
    ["5: the default account", { defaultAccountId: "c" }, "c"],
    ["5: else the first account", { defaultAccountId: "gone" }, "a"],
  ])("%s", (_name, input, expected) => {
    expect(resolveAccount({ accounts, ...input })).toBe(expected);
  });

  it("returns null without accounts", () => {
    expect(resolveAccount({ accounts: [] })).toBeNull();
  });
});

describe("PIN hashes", () => {
  it("uses the scrypt$salt$hash format and verifies", async () => {
    const hash = await hashPin("4711");
    expect(hash).toMatch(/^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
    expect(await verifyPin("4711", hash)).toBe(true);
    expect(await verifyPin("4712", hash)).toBe(false);
    expect(await verifyPin("4711", "plain")).toBe(false);
  });
});

describe("legacy media.jellyfin migration", () => {
  it("moves the fields that are not set in jellyfin and never mentions the API key", () => {
    const apiKey = randomUUID();
    const { raw, warnings } = migrateLegacy({
      media: { jellyfin: { enabled: true, server_url: "http://old:8096", device_name: "TV", api_key: apiKey } },
      jellyfin: { server_url: "http://new:8096" },
    });
    expect((raw as { jellyfin: unknown }).jellyfin).toEqual({
      enabled: true,
      server_url: "http://new:8096",
      device_name: "TV",
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("media.jellyfin.enabled");
    expect(warnings[0]).not.toContain(apiKey);
  });

  it("applies to an override file over the defaults", () => {
    const file = path.join(dir, "override.yaml");
    const warn = vi.fn();
    writeFileSync(file, 'media:\n  jellyfin:\n    enabled: true\n    server_url: "http://old:8096"\n');
    const config = loadConfig({ path: file, warn });
    expect(config.jellyfin).toMatchObject({ enabled: true, server_url: "http://old:8096", row_limit: 20 });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("stays silent for the shipped defaults", () => {
    const warn = vi.fn();
    expect(loadConfig({ warn }).jellyfin.enabled).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

describe("accounts", () => {
  /** The integration on its own, with manual timers. */
  async function integration(webSocket: boolean) {
    await startDaemon((c) => {
      c.jellyfin.server_url = "";
      c.jellyfin.enabled = false;
    });
    let now = Date.parse("2026-12-24T12:00:00Z");
    const settings = new SettingsStore({
      file: path.join(dir, "own.json"),
      debounceMs: 0,
      defaults: { jellyfin: { server_url: fake.url } },
    });
    const invalidate = vi.spyOn(daemon.catalog, "invalidate");
    const jf = createJellyfinIntegration({
      config: testConfig().jellyfin,
      settings,
      secrets,
      state: daemon.state,
      catalog: daemon.catalog,
      imageProxy: daemon.imageProxy,
      signer: daemon.mediaSigner,
      instanceId: "inst",
      version: "1.0.0",
      timers,
      now: () => now,
      webSocket: webSocket ? (WebSocket as unknown as new (u: string, o: object) => JellyfinSocket) : null,
    });
    jf.start();
    return { jf, settings, invalidate, advance: (ms: number) => (now += ms) };
  }

  it("connects three accounts through parallel Quick Connect sessions", async () => {
    const { jf, settings, invalidate } = await integration(false);
    const updates = vi.fn();
    jf.accounts.on("profiles_updated", updates);
    const sessions = await Promise.all(USERS.map((user) => jf.accounts.startQuickConnect({ name: user })));
    expect(sessions.map((s) => s.code)).toHaveLength(3);
    expect(timers.scheduled).toEqual([2000, 2000, 2000]);

    timers.fire(); // not approved yet: every session schedules another poll
    await waitFor(() => timers.pending.size === 3);
    for (const [i, user] of USERS.entries()) fake.approve(sessions[i]?.code as string, user);
    timers.fire();
    await waitFor(() => sessions.every((s) => jf.accounts.quickConnectStatus(s.session_id).status === "approved"));

    expect(
      jf.accounts
        .summaries()
        .map((a) => a.name)
        .sort(),
    ).toEqual([...USERS]);
    for (const account of jf.accounts.summaries()) {
      expect(await secrets.get(`jellyfin.account.${account.id}.token`)).toBeTruthy();
      expect(Object.keys(account)).not.toContain("pin_hash");
    }
    expect(daemon.state.getState().profiles?.jellyfin_accounts).toHaveLength(3);
    expect(daemon.catalog.providerIds).toContain("jellyfin");
    expect(updates).toHaveBeenCalled();
    expect(invalidate).toHaveBeenCalled();
    await settings.flush();
    const file = readFileSync(path.join(dir, "own.json"), "utf8");
    for (const token of fake.tokens.keys()) expect(file).not.toContain(token);
    // One device id per account.
    const devices = new Set(fake.requests.map((r) => /DeviceId="([^"]+)"/.exec(r.authorization)?.[1]));
    expect([...devices].every((d) => d?.startsWith("qp-inst-"))).toBe(true);
    expect(devices.size).toBe(3);
    jf.stop();
  });

  it("expires a Quick Connect session after five minutes", async () => {
    const { jf, advance } = await integration(false);
    const session = await jf.accounts.startQuickConnect();
    expect(jf.accounts.quickConnectStatus(session.session_id).status).toBe("pending");
    advance(5 * 60_000);
    timers.fire();
    expect(jf.accounts.quickConnectStatus(session.session_id).status).toBe("expired");
    expect(timers.pending.size).toBe(0);
    jf.stop();
  });

  it("invalidates the catalog from the account's WebSocket, keeps it alive and reconnects with backoff", async () => {
    const { jf, invalidate } = await integration(true);
    const account = await jf.accounts.loginWithPassword({ username: "alice", password: fake.password });
    await waitFor(() => fake.sockets.has("alice"));
    const socket = fake.sockets.get("alice") as WebSocket;
    invalidate.mockClear();
    socket.send(JSON.stringify({ MessageType: "UserDataChanged", Data: {} }));
    await waitFor(() => invalidate.mock.calls.length > 0);
    expect(invalidate).toHaveBeenCalledWith({ provider: "jellyfin", profile: account.id });
    socket.send(JSON.stringify({ MessageType: "ForceKeepAlive", Data: 60 }));
    await waitFor(() => fake.socketMessages.some((m) => m.includes("KeepAlive")));

    timers.scheduled.length = 0;
    timers.pending.clear();
    fake.sockets.delete("alice");
    socket.terminate();
    await waitFor(() => timers.scheduled.includes(1000));
    timers.fire();
    await waitFor(() => fake.sockets.has("alice"));
    jf.stop();
    expect(fake.requests.every((r) => [...fake.tokens.keys()].every((t) => !r.url.includes(t)))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Catalog, API, images
// ---------------------------------------------------------------------------

describe("catalog", () => {
  it("shows personal rows per account and shared rows once with every viewer", async () => {
    await startDaemon();
    await loginAll();
    const home = await section("home");

    const resume = row(home, "continue_watching");
    expect(resume.map((i) => [i.id, who(i).join()])).toEqual([
      ["jf:e1", "bob"],
      ["jf:e1", "alice"],
      ["jf:m1", "alice"],
    ]);
    const latest = row(home, "latest");
    expect(latest).toHaveLength(1);
    expect(who(latest[0]).sort()).toEqual(["alice", "bob", "carol"]);
    expect(who(row(home, "recommended_series")[0]).sort()).toEqual(["alice", "bob"]);
    expect(row(home, "favorites").map((i) => who(i).join())).toEqual(["carol"]);

    const movie = latest[0] as CatalogItem;
    expect(movie.badges).toEqual(["4K", "DV", "HDR10", "ATMOS", "TRUEHD"]);
    expect(movie.images.backdrop?.url).toMatch(/^\/img\/v1\/jf\/m1~Backdrop~b1\?exp=\d+&sig=/);
    expect(movie.images.backdrop?.blurhash).toBe("LEHV6nWB2yk8");
    const episode = resume[0] as CatalogItem;
    expect(episode).toMatchObject({ kind: "episode", title: "The Show", subtitle: "S1 · E2 – Pilot" });
    expect(episode.images.poster?.url).toContain("/s1~Primary~sp?");
    expect(episode.images.logo?.url).toContain("/s1~Logo~sl?");

    expect(row(await section("movies"), "continue_watching").map((i) => i.id)).toEqual(["jf:m1"]);
    expect(row(await section("series"), "continue_watching").map((i) => i.id)).toEqual(["jf:e1", "jf:e1"]);
  });

  it("names every card image and its accounts for the cache menu", async () => {
    await startDaemon();
    const ids = await loginAll();
    await section("home");
    const describeImage = (ref: string) => daemon.imageProxy.describe("jf", ref);
    expect(describeImage("m1~Primary~p1")).toMatchObject({ title: "Shared Movie" });
    expect([...(describeImage("m1~Primary~p1")?.profileIds ?? [])].sort()).toEqual(Object.values(ids).sort());
    // Episodes go by the name of their series.
    expect(describeImage("e1~Primary~still")).toMatchObject({ title: "The Show" });
    expect([...(describeImage("e1~Primary~still")?.profileIds ?? [])].sort()).toEqual([ids.alice, ids.bob].sort());
    expect(describeImage("u-alice~User~pa")).toEqual({ title: "alice", profileIds: [ids.alice] });
    expect(describeImage("m9~Primary~x")).toBeNull();
  });

  it("filters to one account and can keep shared rows separate", async () => {
    await startDaemon((c) => {
      c.jellyfin.dashboard.dedupe_shared = false;
    });
    const ids = await loginAll();
    const bob = await section("home", ids.bob);
    expect(bob.rows.flatMap((r) => r.items.flatMap(who)).every((name) => name === "bob")).toBe(true);
    expect(row(bob, "continue_watching").map((i) => i.id)).toEqual(["jf:e1"]);
    expect(row(await section("home"), "latest").map((i) => who(i).join())).toEqual(["alice"]);
  });

  it("marks trailers off only when every owning account disabled them (E36)", async () => {
    await startDaemon();
    const alice = await login("alice", { trailers_enabled: false });
    await login("bob");
    const home = await section("home");
    expect(row(home, "latest")[0]?.meta?.["trailers_enabled"]).toBe("true");
    const own = row(await section("home", alice), "continue_watching");
    expect(own[0]?.meta?.["trailers_enabled"]).toBe("false");
  });

  it("returns details with the playing account first, and plays with the resolved account", async () => {
    await startDaemon();
    const ids = await loginAll();
    const detail = (await call("GET", "/api/v1/catalog/item/jf:e1")).json();
    expect(who(detail)).toEqual(["bob", "alice"]);
    const movie = (await call("GET", `/api/v1/catalog/item/jf:m1?profile=${ids.carol}`)).json();
    expect(who(movie)[0]).toBe("carol");
    expect(movie).toMatchObject({ genres: ["Drama"], directors: ["Dana"], cast: ["Ari"] });
    expect(movie.media_streams).toHaveLength(2);

    const play = await call("POST", "/api/v1/catalog/play", { id: "jf:e1", profile: ids.alice });
    expect(play.json()).toMatchObject({ ok: true, started: true, app_id: "jellyfin", player: "qp_mpv" });
    const denied = await call("POST", "/api/v1/catalog/play", { id: "jf:e1", profile: ids.carol });
    expect(denied.statusCode).toBe(409);
    expect((await call("POST", "/api/v1/catalog/play", { id: "jf:nope" })).statusCode).toBe(404);
  });

  it("lists the streams of the episode a series would play", async () => {
    const episode = ITEMS["e1"]?.body as Record<string, unknown>;
    episode["MediaStreams"] = [
      { Type: "Audio", Index: 1, Language: "eng" },
      { Type: "Audio", Index: 2, Language: "ger", IsDefault: true },
    ];
    episode["MediaSources"] = [{ Id: "src", DefaultAudioStreamIndex: 2 }];
    try {
      await startDaemon();
      const ids = await loginAll();
      const series = (await call("GET", `/api/v1/catalog/item/jf:s1?profile=${ids.alice}`)).json();
      expect(series).toMatchObject({
        id: "jf:s1",
        media_item_id: "jf:e1",
        media_streams: [{ index: 1 }, { index: 2, is_default: true }],
      });
      expect(series.media_streams[0]).not.toHaveProperty("is_default");
    } finally {
      delete episode["MediaStreams"];
      delete episode["MediaSources"];
    }
  });

  it("hands the resolved account to the play handler", async () => {
    await startDaemon();
    await loginAll();
    const playHandler = vi.fn(async () => ({ ok: true as const, started: true }));
    const jf = createJellyfinIntegration({
      config: testConfig().jellyfin,
      settings: daemon.settings,
      secrets,
      state: daemon.state,
      catalog: daemon.catalog,
      imageProxy: daemon.imageProxy,
      signer: daemon.mediaSigner,
      instanceId: "inst",
      version: "1.0.0",
      playHandler,
    });
    await jf.provider.play("jf:e1", {});
    const bob = daemon.settings.get().jellyfin.accounts.find((a) => a.name === "bob")?.id;
    expect(playHandler).toHaveBeenCalledWith(expect.objectContaining({ accountId: bob, positionTicks: 200 }));
  });
});

describe("image proxy", () => {
  it("hands out new image addresses after a reload, which still work", async () => {
    await startDaemon();
    const ids = await loginAll();
    const backdrop = async () => row(await section("home", ids.alice), "latest")[0]?.images.backdrop?.url as string;
    const before = await backdrop();
    const reload = await call("POST", "/api/v1/images/reload");
    expect(reload.statusCode).toBe(200);
    const after = await backdrop();
    expect(after).not.toBe(before);
    expect(after).toContain("&v=");
    expect((await daemon.api.app.inject({ method: "GET", url: after })).statusCode).toBe(200);
  });

  it("adds the token server side and shares one cache entry between accounts", async () => {
    await startDaemon();
    const ids = await loginAll();
    const url = row(await section("home", ids.alice), "latest")[0]?.images.backdrop?.url as string;
    const other = row(await section("home", ids.bob), "recommended_movies")[0]?.images.backdrop?.url as string;
    expect(other.split("?")[0]).toBe(url.split("?")[0]);
    const res = await daemon.api.app.inject({ method: "GET", url });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("image/png");
    expect(fake.requests.at(-1)?.authorization).toContain("Token=");
    expect(fake.requests.at(-1)?.url).toContain("maxWidth=3840");
  });

  it("strips the token from redirects to another origin and refuses foreign hosts and refs", async () => {
    await startDaemon();
    await login("alice");
    const seen: (string | undefined)[] = [];
    const elsewhere = Fastify();
    elsewhere.get("/x", async (req, reply) => {
      seen.push(req.headers.authorization);
      return reply.header("Content-Type", "image/png").send(PNG);
    });
    const target = await elsewhere.listen({ host: "127.0.0.1", port: 0 });
    try {
      fake.imageRedirect = `${target}/x`;
      await daemon.imageProxy.get("jf", "m1~Primary~p1");
      expect(seen).toEqual([undefined]);
      fake.imageRedirect = "http://example.invalid/x";
      await expect(daemon.imageProxy.get("jf", "m1~Logo~l1")).rejects.toMatchObject({ code: "upstream_blocked" });
      await expect(daemon.imageProxy.get("jf", "../x~Primary~p1")).rejects.toMatchObject({ code: "not_found" });
    } finally {
      await elsewhere.close();
    }
  });
});

describe("profile pictures", () => {
  const avatarOf = (name: string): string | undefined =>
    daemon.state.getState().profiles?.jellyfin_accounts.find((a) => a.name === name)?.avatar_url;

  it("signs the picture in the state and on the cards, only for users who have one", async () => {
    fake.pictures.set("alice", "pa");
    await startDaemon();
    await loginAll();
    expect(avatarOf("alice")).toMatch(/^\/img\/v1\/jf\/u-alice~User~pa\?exp=\d+&sig=/);
    expect(avatarOf("bob")).toBeUndefined();
    const exp = Number(new URL(avatarOf("alice") as string, fake.url).searchParams.get("exp"));
    expect(exp - Date.now() / 1000).toBeGreaterThan(24 * 3600 - 60);

    const badges = row(await section("home"), "latest")[0]?.accounts ?? [];
    expect(badges.find((a) => a.name === "alice")?.avatar_url).toContain("/u-alice~User~pa?");
    expect(badges.find((a) => a.name === "bob")).not.toHaveProperty("avatar_url");
  });

  it.each([
    ["/UserImage", true, "/UserImage?userId=u-alice&tag=pa"],
    ["the older route", false, "/Users/u-alice/Images/Primary?tag=pa"],
  ])("serves the picture from %s with the token added server side", async (_name, modern, upstream) => {
    fake.pictures.set("alice", "pa");
    fake.userImageRoute = modern;
    await startDaemon();
    await login("alice");
    const res = await daemon.api.app.inject({ method: "GET", url: avatarOf("alice") as string });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("image/png");
    expect(fake.requests.at(-1)?.url).toContain(upstream);
    expect(fake.requests.at(-1)?.authorization).toContain("Token=");
  });

  it("rejects a tampered or expired signature and users that are not connected", async () => {
    fake.pictures.set("alice", "pa");
    await startDaemon();
    await login("alice");
    const url = avatarOf("alice") as string;
    for (const bad of [url.replace("~pa?", "~other?"), url.replace(/exp=\d+/, "exp=1")]) {
      expect((await daemon.api.app.inject({ method: "GET", url: bad })).statusCode).toBe(403);
    }
    await expect(daemon.imageProxy.get("jf", "u-bob~User~pb")).rejects.toMatchObject({ code: "not_found" });
  });

  it("reads the pictures again on a timer, renews the URL and stops without accounts", async () => {
    fake.pictures.set("alice", "pa");
    await startDaemon((c) => {
      c.jellyfin.server_url = "";
      c.jellyfin.enabled = false;
    });
    let now = Date.parse("2026-12-24T12:00:00Z");
    const settings = new SettingsStore({
      file: path.join(dir, "own.json"),
      debounceMs: 0,
      defaults: { jellyfin: { server_url: fake.url } },
    });
    const signer = new MediaUrlSigner("k".repeat(32), { now: () => now });
    const make = () =>
      createJellyfinIntegration({
        config: testConfig().jellyfin,
        settings,
        secrets,
        state: daemon.state,
        catalog: daemon.catalog,
        imageProxy: daemon.imageProxy,
        signer,
        instanceId: "inst",
        version: "1.0.0",
        timers,
        webSocket: null,
      });
    const jf = make();
    jf.start();
    expect(timers.pending.size).toBe(0);
    const account = await jf.accounts.loginWithPassword({ username: "alice", password: fake.password });
    const first = account.avatar_url as string;
    expect(timers.scheduled).toContain(AVATAR_REFRESH_MS);

    now += 24 * 3600_000;
    timers.fire();
    await waitFor(() => avatarOf("alice") !== first);
    expect(avatarOf("alice")).toContain("~User~pa?");

    fake.pictures.set("alice", "pa2");
    timers.fire();
    await waitFor(() => avatarOf("alice")?.includes("~User~pa2?") === true);

    // A restart reads the tag from the server.
    jf.stop();
    const restarted = make();
    restarted.start();
    await waitFor(() => restarted.accounts.summaries()[0]?.avatar_url !== undefined);

    fake.pictures.delete("alice");
    timers.fire();
    await waitFor(() => avatarOf("alice") === undefined);
    await restarted.accounts.deleteAccount(account.id);
    expect(timers.pending.size).toBe(0);
    restarted.stop();
  });
});

describe("profiles API", () => {
  it("protects the active profile with a PIN and never exposes secrets", async () => {
    await startDaemon();
    const ids = await loginAll();
    const base = "/api/v1/jellyfin/profiles";
    const patched = await call("PATCH", `${base}/${ids.alice}`, { pin: "4711", default: true });
    expect(patched.json().account.has_pin).toBe(true);

    const active = (pin?: string) => call("POST", `${base}/active`, { id: ids.alice, ...(pin ? { pin } : {}) });
    expect((await active()).json()).toMatchObject({ error: "pin_required" });
    expect((await active("0000")).json()).toMatchObject({ error: "invalid_pin" });
    expect((await active("4711")).statusCode).toBe(200);
    expect(daemon.state.getState().profiles?.jellyfin_active).toBe(ids.alice);
    for (let i = 0; i < 5; i++) await active("0000");
    expect((await active("4711")).statusCode).toBe(429);

    const settings = await call("GET", "/api/v1/settings");
    expect(settingsResponseSchema.parse(settings.json()).settings.jellyfin.default_account_id).toBe(ids.alice);
    const responses = [
      settings.body,
      (await call("PATCH", "/api/v1/settings", { ui: { language: "en" } })).body,
      (await call("GET", base)).body,
      (await call("GET", "/api/v1/state")).body,
      (await call("GET", "/api/v1/diagnostics")).body,
      JSON.stringify(await section("home")),
    ];
    for (const body of responses) {
      expect(body).not.toContain("scrypt$");
      for (const token of fake.tokens.keys()) expect(body).not.toContain(token);
      expect(body).not.toContain(fake.password);
    }
    expect(readFileSync(path.join(dir, "settings.json"), "utf8")).not.toContain(fake.password);

    const overwrite = await call("PATCH", "/api/v1/settings", { jellyfin: { accounts: [] } });
    expect(overwrite.statusCode).toBe(400);

    expect((await call("DELETE", `${base}/${ids.alice}`)).statusCode).toBe(200);
    expect(await secrets.get(`jellyfin.account.${ids.alice}.token`)).toBeNull();
    expect(daemon.state.getState().profiles).toMatchObject({ jellyfin_active: null });
    expect((await call("GET", base)).json().default_account_id).toBeNull();
    expect((await call("DELETE", `${base}/${ids.alice}`)).statusCode).toBe(404);
  });

  it("reports a wrong password without using 401", async () => {
    await startDaemon();
    const res = await call("POST", "/api/v1/jellyfin/profiles/login", { username: "alice", password: "nope" });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe("auth_failed");
  });

  it("lets phones add accounts, but only the master token changes them", () => {
    const allowed = (entry: string) => {
      const [method, suffix] = entry.split(" ") as [string, string];
      const permission = routePermission(method, `/api/v1/jellyfin/profiles${suffix}`);
      return (["master", "device", "ha"] as const).filter((role) => roleAllows(role, permission));
    };
    for (const entry of ["POST /quickconnect", "GET /quickconnect/:sessionId", "POST /login"]) {
      expect(allowed(entry), entry).toEqual(["master", "device"]);
    }
    for (const entry of ["PATCH /:id", "DELETE /:id"]) expect(allowed(entry), entry).toEqual(["master"]);
    const active = routePermission("POST", "/api/v1/jellyfin/profiles/active");
    expect(roleAllows("device", active) && roleAllows("ha", active)).toBe(true);
  });

  it("does not count a refused WebSocket command as activity", async () => {
    await startDaemon();
    const address = daemon.api.address;
    const record = vi.spyOn(daemon.activity, "recordActivity");
    const permission = vi
      .spyOn(daemon.api as unknown as { requirePermission: () => void }, "requirePermission")
      .mockImplementation(() => {
        throw new Error("forbidden");
      });
    const ws = new WebSocket(`ws://127.0.0.1:${address?.port}/ws`, { headers: AUTH });
    const errors: unknown[] = [];
    ws.on("message", (data) => {
      const message = JSON.parse(String(data));
      if (message.type === "ERROR") errors.push(message);
    });
    await new Promise((resolve) => ws.once("open", resolve));
    ws.send(JSON.stringify({ type: "LAUNCH_APP", payload: { app: "youtube" } }));
    await waitFor(() => errors.length === 1);
    expect(permission).toHaveBeenCalled();
    expect(record).not.toHaveBeenCalledWith("api");
    ws.terminate();
  });
});
