import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { createDaemon, type QouchPotatoDaemon } from "../src/bootstrap.js";
import type { QouchPotatoConfig } from "../src/config/index.js";
import { MemorySecretStore } from "../src/core/secret-store.js";
import { SettingsStore } from "../src/core/settings-store.js";
import { ACTION_LAUNCH_JELLYFIN } from "../src/platform/win32-input.js";
import { SimulatedProcessRunner } from "../src/services/app-manager.js";
import { JellyfinClient } from "../src/services/catalog/jellyfin-client.js";
import {
  buildJmpProfileArgs,
  decidePlayerRoute,
  JellyfinPlayerRouter,
  jmpProfileDir,
  type PlayerEntry,
  type PlayerPreference,
  type PlayerRoute,
} from "../src/services/catalog/jellyfin-player-router.js";
import type { JellyfinPlayRequest } from "../src/services/catalog/jellyfin-provider.js";
import { JMP_POLL_INTERVAL_MS, type JmpSessionMatch } from "../src/services/catalog/jmp-remote-player.js";
import { defaultConfig, waitFor } from "./helpers/fakes.js";

const SERVER = "http://jellyfin.test:8096";
const JMP = "QouchPotato-JMP";

interface Session {
  Id: string;
  UserId: string;
  DeviceName?: string;
  Client?: string;
  NowPlayingItem?: object;
}

const session = (userId: string, extra: Partial<Session> = {}): Session => ({
  Id: `s-${userId}`,
  UserId: userId,
  DeviceName: JMP,
  Client: "Jellyfin Media Player",
  ...extra,
});

// ---------------------------------------------------------------------------
// Router + remote player against a stubbed transport
// ---------------------------------------------------------------------------

interface RigOptions {
  sessions?: () => Session[];
  player?: PlayerPreference;
  preferJmpUi?: boolean;
  onLeave?: "stop" | "pause" | "keep";
  origin?: string;
}

function rig(options: RigOptions = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "qp-jmp-"));
  const token = randomUUID();
  const requests: { method: string; url: URL; authorization: string }[] = [];
  const reply = (body: unknown) =>
    ({ ok: true, status: 200, json: async () => body, body: { cancel: async () => undefined } }) as Response;
  const fetchImpl = (async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const method = init.method ?? "GET";
    requests.push({ method, url, authorization: (init.headers as Record<string, string>)["Authorization"] ?? "" });
    if (url.pathname === "/Sessions") return reply(options.sessions?.() ?? []);
    if (url.pathname.startsWith("/Items/")) return reply({ Id: "m1", Type: "Movie", Name: "Movie" });
    return reply({});
  }) as unknown as typeof fetch;
  const client = new JellyfinClient({
    serverUrl: () => SERVER,
    deviceName: "QouchPotato",
    version: "1.0.0",
    instanceId: "inst",
    fetch: fetchImpl,
  });
  const account = { id: "acc-a", user_id: "u-alice" };
  const accounts = {
    accounts: () => [account],
    credentials: async () => [{ account, token, deviceId: "dev-a" }],
    accountOrigin: () => options.origin ?? SERVER,
    setActiveProfile: vi.fn(async () => ({})),
  };
  let active = "launcher";
  let leave: () => Promise<void> = async () => undefined;
  const apps = {
    launch: vi.fn(async (app: string) => {
      active = app;
      return { app, started: true, focused: true, pid: 7 };
    }),
    stop: vi.fn(async () => undefined),
    isRunning: () => true,
    getPid: () => 7,
    getActiveApp: () => active,
    onLeaveApp: (_app: string, listener: () => Promise<void>) => {
      leave = listener;
      return () => undefined;
    },
  };
  const qp = { play: vi.fn(async () => ({ ok: true as const, started: true, player: "qp_mpv" })) };
  const router = new JellyfinPlayerRouter({
    accounts: accounts as never,
    client,
    qp,
    apps: apps as never,
    dataDir: root,
    config: {
      jmp_device_name: JMP,
      prefer_jmp_ui: options.preferJmpUi ?? false,
      on_leave: options.onLeave ?? "stop",
      app_start: { profile_picker: true },
    },
    preference: () => options.player ?? "auto",
  });
  const posts = () => requests.filter((r) => r.method === "POST");
  const polls = () => requests.filter((r) => r.url.pathname === "/Sessions");
  return {
    router,
    apps,
    qp,
    token,
    requests,
    posts,
    polls,
    root,
    leave: () => leave(),
    switchAway: () => {
      active = "launcher";
    },
  };
}

const REQUEST: JellyfinPlayRequest = {
  itemId: "m1",
  accountId: "acc-a",
  deviceId: "dev-a",
  resume: true,
  positionTicks: 1234,
};

const SESSIONS: Record<JmpSessionMatch, () => Session[]> = {
  match: () => [session("u-alice")],
  mismatch: () => [session("u-bob")],
  absent: () => [],
};

afterEach(() => {
  vi.useRealTimers();
});

describe("E7 routing matrix", () => {
  const PLAYERS: PlayerPreference[] = ["auto", "qp_mpv", "jmp_remote"];
  const ENTRIES: PlayerEntry[] = ["dashboard", "app_start"];
  const STATES: JmpSessionMatch[] = ["match", "mismatch", "absent"];
  const expected = (
    entry: PlayerEntry,
    player: PlayerPreference,
    prefer: boolean,
    state: JmpSessionMatch,
  ): PlayerRoute => {
    if (entry === "app_start") return "jmp_app";
    if (player === "qp_mpv") return "qp_mpv";
    if (player === "jmp_remote") return "jmp_remote";
    return prefer && state === "match" ? "jmp_remote" : "qp_mpv";
  };
  const cases = ENTRIES.flatMap((entry) =>
    PLAYERS.flatMap((player) =>
      [true, false].flatMap((prefer) => STATES.map((state) => [entry, player, prefer, state] as const)),
    ),
  );

  it.each(cases)("%s × %s × prefer=%s × %s", (entry, player, preferJmpUi, jmpSession) => {
    expect(decidePlayerRoute({ entry, player, preferJmpUi, jmpSession })).toBe(
      expected(entry, player, preferJmpUi, jmpSession),
    );
  });

  it.each(cases.filter(([entry]) => entry === "dashboard"))(
    "orchestrates %s × %s × prefer=%s × %s",
    async (entry, player, preferJmpUi, state) => {
      vi.useFakeTimers();
      const r = rig({ player, preferJmpUi, sessions: SESSIONS[state] });
      const pending = r.router.play(REQUEST);
      await vi.advanceTimersByTimeAsync(11_000);
      const result = await pending;
      const route = expected(entry, player, preferJmpUi, state);
      const sent = r.posts().filter((p) => p.url.pathname.endsWith("/Playing"));
      if (route === "qp_mpv") {
        expect(r.qp.play).toHaveBeenCalledWith(REQUEST);
        expect(sent).toHaveLength(0);
      } else if (state === "match") {
        expect(result).toEqual({ ok: true, started: true, app_id: "jellyfin", player: "jmp_remote" });
        expect(sent).toHaveLength(1);
        expect(r.qp.play).not.toHaveBeenCalled();
      } else {
        // `jmp_remote` without a session of this account: a notice, and nothing plays anywhere.
        expect(result).toMatchObject({ started: false, message: expect.stringContaining("Jellyfin Media Player") });
        expect(sent).toHaveLength(0);
        expect(r.qp.play).not.toHaveBeenCalled();
        expect(r.apps.launch).toHaveBeenLastCalledWith("launcher");
      }
      rmSync(r.root, { recursive: true, force: true });
    },
  );
});

describe("JmpRemotePlayer", () => {
  let current: ReturnType<typeof rig>;
  const make = (options: RigOptions = {}) => {
    current = rig(options);
    return current;
  };
  afterEach(() => rmSync(current.root, { recursive: true, force: true }));

  it("polls until the session appears, then plays with header auth only", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const r = make({ sessions: () => (++calls < 4 ? [] : [session("u-alice")]) });
    const pending = r.router.remote.play(REQUEST);
    await vi.advanceTimersByTimeAsync(3 * JMP_POLL_INTERVAL_MS);
    await expect(pending).resolves.toEqual({ ok: true, sessionId: "s-u-alice" });
    expect(r.polls()).toHaveLength(4);
    const [post] = r.posts();
    expect(post?.url.pathname).toBe("/Sessions/s-u-alice/Playing");
    expect(Object.fromEntries(post?.url.searchParams ?? [])).toEqual({
      playCommand: "PlayNow",
      itemIds: "m1",
      startPositionTicks: "1234",
    });
    for (const request of r.requests) {
      expect(request.authorization).toContain(`Token="${r.token}"`);
      expect(request.url.href).not.toContain(r.token);
    }
  });

  it("hands an explicit stream choice to JMP", async () => {
    const r = make({ sessions: () => [session("u-alice")] });
    await r.router.remote.play({ ...REQUEST, audioIndex: 2, subtitleIndex: -1 });
    const query = Object.fromEntries(r.posts()[0]?.url.searchParams ?? []);
    expect(query).toMatchObject({ audioStreamIndex: "2", subtitleStreamIndex: "-1" });
  });

  it("matches the device name against `Client` case-insensitively", async () => {
    const r = make({ sessions: () => [session("u-alice", { DeviceName: "pc", Client: JMP.toUpperCase() })] });
    await expect(r.router.remote.play(REQUEST)).resolves.toMatchObject({ ok: true });
  });

  it.each([
    ["session_not_found", SESSIONS.absent],
    ["user_mismatch", SESSIONS.mismatch],
  ] as const)("gives up with %s after 10 s without sending PlayNow", async (reason, sessions) => {
    vi.useFakeTimers();
    const r = make({ sessions });
    const pending = r.router.remote.play(REQUEST);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(pending).resolves.toEqual({ ok: false, reason });
    expect(r.polls()).toHaveLength(21);
    expect(r.posts()).toHaveLength(0);
  });

  it("starts nothing once the user left JMP while it was polling", async () => {
    vi.useFakeTimers();
    let ready = false;
    const r = make({ sessions: () => (ready ? [session("u-alice")] : []) });
    const pending = r.router.remote.play(REQUEST);
    await vi.advanceTimersByTimeAsync(JMP_POLL_INTERVAL_MS);
    r.switchAway();
    ready = true;
    await vi.advanceTimersByTimeAsync(JMP_POLL_INTERVAL_MS);
    await expect(pending).resolves.toEqual({ ok: false, reason: "superseded" });
    expect(r.posts()).toHaveLength(0);
  });

  it("never sends a token to another server than the one that issued it", async () => {
    const r = make({ origin: "http://elsewhere.test", sessions: SESSIONS.match });
    await expect(r.router.remote.play(REQUEST)).rejects.toMatchObject({ code: "provider_unavailable" });
    expect(r.requests).toHaveLength(0);
  });

  it.each([
    ["stop", ["/Sessions/s-u-alice/Playing/Stop"]],
    ["pause", ["/Sessions/s-u-alice/Playing/Pause"]],
    ["keep", []],
  ] as const)("on_leave %s", async (onLeave, expected) => {
    const r = make({ onLeave, sessions: () => [session("u-alice"), session("u-bob", { NowPlayingItem: {} })] });
    await r.router.remote.play(REQUEST);
    const before = r.posts().length;
    await r.leave();
    // Another user's session is never commanded.
    expect(
      r
        .posts()
        .slice(before)
        .map((p) => p.url.pathname),
    ).toEqual(expected);
  });

  it("auto falls back to the built-in player when the preferred JMP session is gone", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const r = make({ preferJmpUi: true, sessions: () => (++calls === 1 ? [session("u-alice")] : []) });
    const pending = r.router.play(REQUEST);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(pending).resolves.toMatchObject({ player: "qp_mpv" });
    expect(r.posts()).toHaveLength(0);
  });
});

describe("JMP profile directory", () => {
  it("stays inside <dataDir>/jmp-profiles for any account id", () => {
    const root = path.resolve(tmpdir(), "data", "jmp-profiles");
    for (const id of [randomUUID(), "../../etc", "..\\..\\x", "CON", "."]) {
      expect(path.dirname(jmpProfileDir(path.join(tmpdir(), "data"), id))).toBe(root);
    }
    expect(jmpProfileDir("data", "a/b")).not.toBe(jmpProfileDir("data", "a_b"));
  });

  it("passes no unverified flag to JMP by default", () => {
    expect(buildJmpProfileArgs("dir")).toEqual([]);
    expect(buildJmpProfileArgs("dir", "--flag")).toEqual(["--flag", "dir"]);
  });
});

// ---------------------------------------------------------------------------
// Daemon: API, picker, RBAC, on_leave through the AppManager
// ---------------------------------------------------------------------------

describe("daemon", () => {
  const API_TOKEN = `t-${randomUUID()}`;
  const password = `pw-${randomUUID()}`;
  let fake: FastifyInstance;
  let url: string;
  let dir: string;
  let daemon: QouchPotatoDaemon;
  let runner: SimulatedProcessRunner;
  let sessions: Session[];
  let posted: string[];
  const tokens = new Map<string, string>();
  const sockets: WebSocket[] = [];

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "qp-picker-"));
    sessions = [];
    posted = [];
    fake = Fastify();
    const userOf = (req: FastifyRequest) =>
      tokens.get(/Token="([^"]+)"/.exec(req.headers.authorization ?? "")?.[1] ?? "");
    fake.post("/Users/AuthenticateByName", async (req) => {
      const { Username } = req.body as { Username: string };
      const token = randomUUID();
      tokens.set(token, Username);
      return { AccessToken: token, User: { Id: `u-${Username}`, Name: Username } };
    });
    fake.get("/Sessions", async (req) => (userOf(req) ? sessions : []));
    fake.post("/Sessions/*", async (req, reply) => {
      posted.push(req.url);
      return reply.code(204).send();
    });
    const movie = { Id: "m1", Name: "Movie", Type: "Movie" };
    fake.get("/Items", async () => ({ Items: [movie] }));
    fake.get("/Items/:id", async () => movie);
    url = await fake.listen({ host: "127.0.0.1", port: 0 });
  });

  afterEach(async () => {
    for (const ws of sockets.splice(0)) ws.terminate();
    await daemon?.stop();
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function start(mutate?: (c: QouchPotatoConfig) => void): Promise<void> {
    const config = defaultConfig();
    config.server.host = "127.0.0.1";
    config.server.port = 0;
    config.server.auth_token = API_TOKEN;
    config.cec.enabled = false;
    config.jellyfin.enabled = true;
    config.jellyfin.server_url = url;
    mutate?.(config);
    runner = new SimulatedProcessRunner();
    daemon = createDaemon({
      config,
      dataDir: dir,
      simulate: true,
      autoLaunch: false,
      appRunner: runner,
      appOptions: { windowTimeoutMs: 0 },
      secretStore: new MemorySecretStore(),
      settingsStore: new SettingsStore({ file: path.join(dir, "settings.json"), debounceMs: 0 }),
      jellyfinFetch: fetch,
      jellyfinWebSocket: null,
      jellyfinJmp: { profileArgs: (profile) => ["--test-profile", profile] },
    });
    await daemon.start();
  }

  const call = (method: "POST" | "PATCH", route: string, body: object, token = API_TOKEN) =>
    daemon.api.app.inject({ method, url: route, headers: { authorization: `Bearer ${token}` }, payload: body });

  async function login(username: string): Promise<string> {
    const res = await call("POST", "/api/v1/jellyfin/profiles/login", { username, password, name: username });
    expect(res.statusCode).toBe(200);
    return res.json().account.id as string;
  }

  /** A launcher connected over WebSocket; returns the UI commands it receives. */
  async function launcher(): Promise<string[]> {
    const { port } = daemon.api.app.server.address() as { port: number };
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { authorization: `Bearer ${API_TOKEN}` } });
    sockets.push(ws);
    const commands: string[] = [];
    ws.on("message", (data) => {
      const msg = JSON.parse(String(data)) as { type: string; name?: string; payload?: { command?: string } };
      if (msg.type === "HELLO_ACK") ws.send(JSON.stringify({ type: "SUBSCRIBE", topics: ["events"] }));
      if (msg.type === "EVENT" && msg.name === "ui_command" && msg.payload?.command !== "PREVIEW_RELEASE") {
        commands.push(String(msg.payload?.command));
      }
    });
    ws.on("open", () => {
      ws.send(
        JSON.stringify({ type: "HELLO", protocol_version: 2, client_name: "ui-launcher", client_kind: "launcher" }),
      );
    });
    await waitFor(() => daemon.api.wsClientInfos().some((c) => c.clientKind === "launcher" && c.topics.has("events")));
    return commands;
  }

  const jellyfinSpawns = () => runner.spawned.filter((p) => p.args.includes("--tv"));

  it("app-launch: checks account and PIN, locks out, then starts JMP with the account's profile", async () => {
    await start();
    const alice = await login("alice");
    const pin = "2468";
    await call("PATCH", `/api/v1/jellyfin/profiles/${alice}`, { pin });
    const launch = (body: object) => call("POST", "/api/v1/jellyfin/app-launch", body);

    expect((await launch({ account_id: "nobody" })).statusCode).toBe(404);
    expect((await launch({ account_id: alice, extra: 1 })).statusCode).toBe(400);
    expect((await launch({ account_id: alice })).statusCode).toBe(403);
    expect(jellyfinSpawns()).toHaveLength(0);

    const ok = await launch({ account_id: alice, pin });
    expect(ok.statusCode).toBe(200);
    const profile = path.join(path.resolve(dir), "jmp-profiles", alice);
    expect(existsSync(profile)).toBe(true);
    expect(jellyfinSpawns()[0]?.args.slice(-2)).toEqual(["--test-profile", profile]);
    expect(daemon.settings.get().jellyfin.active_profile_id).toBe(alice);

    for (let i = 0; i < 5; i++) expect((await launch({ account_id: alice, pin: "0000" })).statusCode).toBe(403);
    expect((await launch({ account_id: alice, pin })).statusCode).toBe(429);
  });

  it("green key and apps/launch ask who is watching with several accounts", async () => {
    await start();
    await login("alice");
    const bob = await login("bob");
    const commands = await launcher();

    daemon.inputRouter.emit("action", ACTION_LAUNCH_JELLYFIN, "remote_key");
    await waitFor(() => commands.length === 1);
    const res = await call("POST", "/api/v1/apps/launch", { app: "jellyfin" });
    expect(res.json().result).toMatchObject({ app: "jellyfin", started: false });
    await waitFor(() => commands.length === 2);
    expect(commands).toEqual(["open_jellyfin_profile_picker", "open_jellyfin_profile_picker"]);
    expect(jellyfinSpawns()).toHaveLength(0);

    // The picker's answer starts JMP and does not ask again.
    expect((await call("POST", "/api/v1/jellyfin/app-launch", { account_id: bob })).statusCode).toBe(200);
    expect(jellyfinSpawns()).toHaveLength(1);
    expect(commands).toHaveLength(2);
  });

  it.each([
    ["one account", ["alice"], true],
    ["the picker switched off", ["alice", "bob"], false],
  ] as const)("starts JMP directly with %s", async (_name, users, picker) => {
    await start((c) => {
      c.jellyfin.app_start.profile_picker = picker;
    });
    for (const user of users) await login(user);
    const commands = await launcher();
    const res = await call("POST", "/api/v1/apps/launch", { app: "jellyfin" });
    expect(res.json().result).toMatchObject({ app: "jellyfin", started: true });
    expect(jellyfinSpawns()).toHaveLength(1);
    expect(commands).toEqual([]);
  });

  it("only the master may pass extra_args", async () => {
    await start();
    const paired = async (role: "device" | "ha") => {
      const { code } = daemon.pairing.start();
      return (await daemon.pairing.complete({ code, device_name: role, role })).token;
    };
    const body = { app: "steam", params: { extra_args: ["-x"] } };
    for (const role of ["device", "ha"] as const) {
      const token = await paired(role);
      const refused = await call("POST", "/api/v1/apps/launch", body, token);
      expect(refused.statusCode).toBe(403);
      expect(refused.json().error).toBe("forbidden");
      expect(runner.spawned).toHaveLength(0);
      for (const allowed of [{ app: "youtube" }, { app: "youtube", params: { return_to: "launcher" } }]) {
        expect((await call("POST", "/api/v1/apps/launch", allowed, token)).statusCode).toBe(200);
      }
      await daemon.appManager.stop("youtube");
      runner.spawned.length = 0;
    }
    expect((await call("POST", "/api/v1/apps/launch", body)).statusCode).toBe(200);
    expect(runner.spawned.some((p) => p.args.includes("-x"))).toBe(true);
  });

  it("plays on JMP through the catalog and stops it when the user switches away", async () => {
    await start((c) => {
      c.jellyfin.player = "jmp_remote";
    });
    await login("alice");
    sessions = [session("u-alice")];
    const played = await call("POST", "/api/v1/catalog/play", { id: "jf:m1" });
    expect(played.json()).toMatchObject({ started: true, player: "jmp_remote" });
    expect(posted).toEqual(["/Sessions/s-u-alice/Playing?playCommand=PlayNow&itemIds=m1"]);

    await daemon.appManager.launch("launcher");
    expect(posted.at(-1)).toBe("/Sessions/s-u-alice/Playing/Stop");
  });
});
