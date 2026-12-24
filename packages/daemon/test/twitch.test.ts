/** PR 45: Twitch login with a device code, token renewal and the live rows. */
import { tmpdir } from "node:os";
import path from "node:path";
import { catalogResponseSchema, twitchStatusResponseSchema } from "@qouchpotato/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CatalogService,
  DaemonApiServer,
  DeviceStore,
  ImageProxy,
  MediaUrlSigner,
  MemorySecretStore,
  PairingService,
  SettingsStore,
  StateStore,
  TWITCH_WATCH_MS,
  TwitchProvider,
  TwitchService,
} from "../src/index.js";

const CLIENT = "a".repeat(30);
const MASTER = ["test", "token", "value"].join("-");
const URI = "https://www.twitch.tv/activate?public=true&device-code=ABCDEFGH";

const stream = (login: string, more: object = {}) => ({
  user_login: login,
  user_name: login.toUpperCase(),
  game_name: "Chess",
  title: `Stream von ${login}`,
  viewer_count: 1200,
  started_at: "2026-12-24T10:00:00Z",
  type: "live",
  ...more,
});

/** Answers like id.twitch.tv and api.twitch.tv; tokens are numbered, a refresh token works once. */
function fakeTwitch() {
  const server = {
    down: false,
    /** Answers of the token endpoint until the user has entered the code. */
    waiting: ["authorization_pending"] as string[],
    verificationUri: URI,
    issued: 0,
    refreshes: 0,
    refuseRefresh: null as string | null,
    revoked: [] as string[],
    live: [stream("anna"), stream("ben")],
    requests: [] as string[],
    get access() {
      return `access-${server.issued}`;
    },
    get refresh() {
      return `refresh-${server.issued}`;
    },
    fetch: vi.fn(async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
      const url = new URL(String(input));
      const json = (body: unknown, status = 200) => Response.json(body, { status });
      if (server.down) throw new TypeError(`fetch failed: ${url}`);
      const issue = () => {
        server.issued++;
        return json({ access_token: server.access, refresh_token: server.refresh, expires_in: 14_000 });
      };
      if (url.host === "id.twitch.tv") {
        const form = new URLSearchParams(String(init.body));
        if (form.get("client_id") !== CLIENT) return json({ status: 400, message: "invalid client" }, 400);
        if (url.pathname === "/oauth2/revoke") {
          server.revoked.push(String(form.get("token")));
          return new Response(null, { status: 200 });
        }
        if (url.pathname === "/oauth2/device") {
          expect(form.get("scopes")).toBe("user:read:follows");
          return json({
            device_code: "device",
            user_code: "ABCDEFGH",
            verification_uri: server.verificationUri,
            expires_in: 1800,
            interval: 5,
          });
        }
        if (form.get("grant_type") === "refresh_token") {
          server.refreshes++;
          if (server.refuseRefresh) return json({ status: 400, message: server.refuseRefresh }, 400);
          if (form.get("refresh_token") !== server.refresh)
            return json({ status: 400, message: "Invalid refresh token" }, 400);
          return issue();
        }
        const waiting = server.waiting.shift();
        return waiting ? json({ status: 400, message: waiting }, 400) : issue();
      }
      const headers = new Headers(init.headers);
      server.requests.push(url.pathname.replace("/helix/", "") + url.search);
      if (headers.get("authorization") !== `Bearer ${server.access}` || headers.get("client-id") !== CLIENT) {
        return json({ status: 401, message: "Invalid OAuth token" }, 401);
      }
      switch (url.pathname) {
        case "/helix/users":
          return json({ data: [{ id: "42", login: "anna_tv", display_name: "Anna_TV" }] });
        case "/helix/streams/followed":
          return json({ data: server.live });
        case "/helix/games/top":
          return json({ data: [{ id: "7", name: "Chess" }, { id: "x" }] });
        case "/helix/streams":
          return json({
            data: url.searchParams.has("user_login")
              ? []
              : [stream(url.searchParams.has("game_id") ? "carl" : "dora"), stream("no such/login"), { type: "" }],
          });
        default:
          return json({}, 404);
      }
    }),
  };
  return server;
}

describe("Twitch", () => {
  let twitch: ReturnType<typeof fakeTwitch>;
  let settings: SettingsStore;
  let secrets: MemorySecretStore;
  let service: TwitchService;
  let connections: boolean[];
  let watching: boolean;

  const create = (options: Partial<ConstructorParameters<typeof TwitchService>[0]> = {}): TwitchService => {
    const next = new TwitchService({
      settings: { get: () => settings.get(), patch: (patch) => settings.patch(patch) },
      secrets,
      fetch: twitch.fetch as typeof fetch,
      env: {},
      watching: () => watching,
      ...options,
    });
    next.onConnection = (connected) => connections.push(connected);
    return next;
  };
  const connect = async () => {
    twitch.waiting = [];
    await service.beginLogin({ client_id: CLIENT });
    await vi.advanceTimersByTimeAsync(5000);
    expect(service.status().state).toBe("ready");
  };

  beforeEach(() => {
    // Fastify needs the real `setImmediate`.
    const toFake = ["setTimeout", "clearTimeout", "Date"] as const;
    vi.useFakeTimers({ now: Date.parse("2026-12-24T12:00:00Z"), toFake: [...toFake] });
    twitch = fakeTwitch();
    // In memory only: writing files does not go well with fake timers.
    settings = new SettingsStore({ file: path.join(tmpdir(), "unused.json"), debounceMs: 1_000_000_000 });
    secrets = new MemorySecretStore();
    connections = [];
    watching = true;
    service = create();
  });
  afterEach(() => {
    service.stop();
    vi.useRealTimers();
  });

  describe("login", () => {
    it("shows a code until the user has entered it", async () => {
      expect(service.status()).toMatchObject({ state: "off", client_id: "", user_name: null });
      const pending = await service.beginLogin({ client_id: CLIENT });
      expect(pending).toMatchObject({
        state: "pending",
        login: { user_code: "ABCDEFGH", verification_uri: URI, expires_at: "2026-12-24T12:30:00.000Z" },
      });
      await vi.advanceTimersByTimeAsync(5000);
      expect(service.status().state).toBe("pending");
      await vi.advanceTimersByTimeAsync(5000);
      expect(service.status()).toMatchObject({ state: "ready", user_name: "Anna_TV", login: null });
      expect(settings.get().twitch).toMatchObject({ enabled: true, client_id: CLIENT, user_id: "42" });
      expect(await secrets.get("twitch.refresh_token")).toBe(`${CLIENT} refresh-1`);
      expect(connections).toEqual([true]);
      await expect(service.beginLogin({})).rejects.toMatchObject({ code: "already_connected" });
    });

    it("asks less often when Twitch says so and survives a network problem", async () => {
      twitch.waiting = ["slow_down"];
      await service.beginLogin({ client_id: CLIENT });
      await vi.advanceTimersByTimeAsync(5000);
      twitch.down = true;
      await vi.advanceTimersByTimeAsync(10_000);
      twitch.down = false;
      await vi.advanceTimersByTimeAsync(9000);
      expect(service.status().state).toBe("pending");
      await vi.advanceTimersByTimeAsync(1000);
      expect(service.status().state).toBe("ready");
    });

    it.each([
      ["invalid device code", "code_expired"],
      ["access_denied", "access_denied"],
      ["missing client secret", "client_confidential"],
    ])("ends with „%s“", async (message, code) => {
      twitch.waiting = [message];
      await service.beginLogin({ client_id: CLIENT });
      await vi.advanceTimersByTimeAsync(5000);
      expect(service.status()).toMatchObject({ state: "error", login: null, error: { code } });
      expect(connections).toEqual([]);
    });

    it("ends when the code has expired without an answer", async () => {
      await service.beginLogin({ client_id: CLIENT });
      twitch.down = true;
      await vi.advanceTimersByTimeAsync(1_805_000);
      expect(service.status().error?.code).toBe("code_expired");
    });

    it("refuses a missing or unknown application and a page that is not Twitch", async () => {
      await expect(service.beginLogin({})).rejects.toMatchObject({ code: "no_client_id" });
      await expect(service.beginLogin({ client_id: "b".repeat(30) })).rejects.toMatchObject({
        code: "client_rejected",
      });
      twitch.verificationUri = "https://twitch.tv.example.com/activate";
      await expect(service.beginLogin({ client_id: CLIENT })).rejects.toMatchObject({ code: "upstream_error" });
      expect(service.status().state).toBe("off");
    });

    it("gives TV and phone the same code", async () => {
      await Promise.all([service.beginLogin({ client_id: CLIENT }), service.beginLogin({ client_id: CLIENT })]);
      expect(twitch.fetch).toHaveBeenCalledTimes(1);
    });

    it("can be cancelled", async () => {
      twitch.waiting = [];
      await service.beginLogin({ client_id: CLIENT });
      expect(service.cancelLogin().state).toBe("off");
      await vi.advanceTimersByTimeAsync(20_000);
      expect(connections).toEqual([]);
    });
  });

  describe("tokens", () => {
    it("renews an expired token once for all requests and stores the new one", async () => {
      await connect();
      // Expired: Twitch only knows newer ones.
      const stored = await secrets.get("twitch.refresh_token");
      expect(stored).toBe(`${CLIENT} refresh-1`);
      (service as unknown as { session: { accessToken: string } }).session.accessToken = "expired";
      const [followed, games] = await Promise.all([service.followed(), service.topGames(3)]);
      expect([followed.length, games.length, twitch.refreshes]).toEqual([2, 1, 1]);
      expect(await secrets.get("twitch.refresh_token")).toBe(`${CLIENT} refresh-2`);
    });

    it("goes on with the stored login after a restart", async () => {
      await connect();
      service.stop();
      service = create();
      await service.start();
      expect(service.status()).toMatchObject({ state: "ready", user_name: "Anna_TV" });
      expect(await service.followed()).toHaveLength(2);
      expect(await secrets.get("twitch.refresh_token")).toBe(`${CLIENT} refresh-2`);
    });

    it("asks for a new login when Twitch no longer accepts the old one", async () => {
      await connect();
      service.stop();
      twitch.refuseRefresh = "Invalid refresh token";
      service = create();
      await service.start();
      await expect(service.followed()).rejects.toMatchObject({ code: "login_expired" });
      expect(service.status()).toMatchObject({ state: "error", user_name: null, error: { code: "login_expired" } });
      expect(await secrets.get("twitch.refresh_token")).toBeNull();
      expect(connections).toEqual([true, true, false]);
      // Still known after another restart.
      const again = create();
      await again.start();
      expect(again.status().error?.code).toBe("login_expired");
    });

    it("keeps the login while Twitch cannot be reached", async () => {
      await connect();
      service.stop();
      service = create();
      await service.start();
      twitch.down = true;
      await expect(service.followed()).rejects.toMatchObject({ code: "unreachable" });
      twitch.down = false;
      expect(await service.followed()).toHaveLength(2);
    });

    it("stores nothing for an account that was disconnected meanwhile", async () => {
      await connect();
      (service as unknown as { session: { accessToken: string | null } }).session.accessToken = null;
      const request = service.followed();
      const off = service.disconnect();
      await expect(request).rejects.toMatchObject({ code: "not_connected" });
      expect((await off).state).toBe("off");
      expect(await secrets.get("twitch.refresh_token")).toBeNull();
    });

    it("disconnects and revokes the token", async () => {
      await connect();
      expect(await service.disconnect()).toMatchObject({ state: "off", client_id: CLIENT, user_name: null });
      expect(twitch.revoked).toEqual(["access-1"]);
      expect(settings.get().twitch).toMatchObject({ enabled: false, user_id: "" });
      expect(connections).toEqual([true, false]);
      await expect(service.followed()).rejects.toMatchObject({ code: "not_connected" });
    });
  });

  it("notices new channels only while the launcher is shown", async () => {
    await connect();
    const changed = vi.fn();
    service.onLiveChanged = changed;
    await service.followed();
    await vi.advanceTimersByTimeAsync(TWITCH_WATCH_MS);
    expect(changed).not.toHaveBeenCalled();
    twitch.live = [stream("anna", { viewer_count: 5 }), stream("emil")];
    await vi.advanceTimersByTimeAsync(TWITCH_WATCH_MS);
    expect(changed).toHaveBeenCalledTimes(1);
    watching = false;
    twitch.live = [];
    await vi.advanceTimersByTimeAsync(TWITCH_WATCH_MS);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  describe("catalog and routes", () => {
    let api: DaemonApiServer | null = null;
    let provider: TwitchProvider;
    let catalog: CatalogService;
    let proxy: ImageProxy;
    const signer = new MediaUrlSigner(Buffer.alloc(32, 7));
    const server = (deps: object): DaemonApiServer => {
      api = new DaemonApiServer(
        { server: { host: "127.0.0.1", port: 0, auth_token: MASTER } } as never,
        { state: new StateStore(), mediaSigner: signer, imageProxy: proxy, catalog, ...deps } as never,
      );
      return api;
    };

    beforeEach(async () => {
      proxy = new ImageProxy({ cacheDir: null });
      catalog = new CatalogService();
      provider = new TwitchProvider({ twitch: service, imageProxy: proxy, signer, language: () => "de" });
      catalog.registerProvider(provider);
      await connect();
    });
    afterEach(() => api?.stop());

    it("lists followed channels, popular ones and categories", async () => {
      const live = catalogResponseSchema.parse((await catalog.getSection("live")).response);
      expect(live.rows.map((r) => [r.title, r.items.map((i) => i.id)])).toEqual([
        ["Live – Gefolgt", ["tw:anna", "tw:ben"]],
        ["Beliebt auf Deutsch", ["tw:dora"]],
        ["Chess", ["tw:carl"]],
      ]);
      expect(live.rows[0]?.items[0]).toMatchObject({
        kind: "stream",
        title: "ANNA",
        subtitle: "Chess",
        overview: "Stream von anna",
        badges: ["LIVE"],
        actions: ["details"],
        meta: { viewers: 1200, started_at: "2026-12-24T10:00:00Z" },
      });
      const home = await catalog.getSection("home");
      expect(home.response.rows.map((r) => r.id)).toEqual(["followed"]);
    });

    it("knows a channel by its id", async () => {
      expect((await provider.detail("tw:anna"))?.title).toBe("ANNA");
      expect(await provider.detail("tw:nobody")).toBeNull();
      expect(await provider.detail("tw:../x")).toBeNull();
      await expect(provider.play("tw:anna")).rejects.toMatchObject({ code: "provider_unavailable" });
    });

    it("only fetches previews of channels, and new ones after a while", async () => {
      const target = (ref: string) =>
        (provider as unknown as { imageProvider(): { resolve(ref: string): unknown } }).imageProvider().resolve(ref);
      expect(target("anna.l.5")).toEqual({
        url: "https://static-cdn.jtvnw.net/previews-ttv/live_user_anna-1920x1080.jpg",
      });
      for (const ref of ["anna.x.5", "../a.l.5", "a/b.s.5", "anna.l"]) expect(target(ref)).toBeNull();
      const url = async () => (await provider.detail("tw:anna"))?.images.thumb?.url;
      const first = await url();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await url()).toBe(first);
      await vi.advanceTimersByTimeAsync(300_000);
      expect(await url()).not.toBe(first);
    });

    it("lets a phone sign in, but not sign out", async () => {
      await service.disconnect();
      const pairing = new PairingService({ store: new DeviceStore({ file: null }) });
      const { code } = pairing.start();
      const { token } = await pairing.complete({ code, device_name: "Handy" });
      const { app } = server({ twitch: service, pairing });
      const call = async (method: "GET" | "POST" | "DELETE", url: string, payload?: object, key = token) => {
        const headers = { authorization: `Bearer ${key}`, host: "localhost" };
        const res = await app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
        return { status: res.statusCode, body: res.json() };
      };
      expect((await call("POST", "/api/v1/twitch/auth/device", { client_id: "../x" })).status).toBe(400);
      const pending = await call("POST", "/api/v1/twitch/auth/device", { client_id: CLIENT });
      expect(twitchStatusResponseSchema.parse(pending.body).twitch.state).toBe("pending");
      expect(JSON.stringify(pending.body)).not.toContain('"device"');
      await vi.advanceTimersByTimeAsync(5000);
      const ready = await call("GET", "/api/v1/twitch/auth");
      expect(ready.body.twitch.user_name).toBe("Anna_TV");
      expect(JSON.stringify(ready.body)).not.toMatch(/access-|refresh-/);
      expect((await call("POST", "/api/v1/twitch/auth/device", {})).status).toBe(409);
      expect((await call("DELETE", "/api/v1/twitch/auth")).status).toBe(403);
      expect((await call("DELETE", "/api/v1/twitch/auth", undefined, MASTER)).body.twitch.state).toBe("off");
    });

    it("answers 503 without Twitch", async () => {
      const res = await server({}).app.inject({
        url: "/api/v1/twitch/auth",
        headers: { authorization: `Bearer ${MASTER}`, host: "localhost" },
      });
      expect([res.statusCode, res.json().error]).toEqual([503, "twitch_unavailable"]);
    });
  });
});
