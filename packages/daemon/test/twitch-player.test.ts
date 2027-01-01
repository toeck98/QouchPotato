/** PR 46: Twitch in a window of its own – channels, chat, keys and what the page may do. */
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AppManager,
  CecSimplinkService,
  DaemonApiServer,
  InputRouter,
  type RemoteKey,
  SettingsStore,
  SimulatedInputInjector,
  SimulatedProcessRunner,
  SimulatedWindowController,
  StateStore,
  TWITCH_OFFLINE_MS,
  TWITCH_REFRESH_MS,
  TwitchPlayer,
  type TwitchStream,
} from "../src/index.js";
import { defaultConfig } from "./helpers/fakes.js";

const MASTER = ["test", "token", "value"].join("-");
const stream = (login: string, more: Partial<TwitchStream> = {}): TwitchStream => ({
  login,
  name: login.toUpperCase(),
  game: "Chess",
  title: `Stream von ${login}`,
  viewers: 10,
  startedAt: "2026-12-24T10:00:00Z",
  ...more,
});

describe("TwitchPlayer", () => {
  let live: TwitchStream[];
  let state: StateStore;
  let runner: SimulatedProcessRunner;
  let apps: AppManager;
  let settings: SettingsStore;
  let player: TwitchPlayer;
  let api: DaemonApiServer;
  let base: string;
  const readers: AbortController[] = [];
  const log = { warn: vi.fn() };

  beforeEach(async () => {
    vi.useFakeTimers({
      now: Date.parse("2026-12-24T12:00:00Z"),
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    });
    live = [stream("anna"), stream("ben"), stream("carl")];
    state = new StateStore();
    const windows = new SimulatedWindowController();
    runner = new SimulatedProcessRunner(windows);
    apps = new AppManager({
      config: defaultConfig(),
      state,
      windows,
      runner,
      options: {
        profilesRoot: "/profiles",
        ensureDir: () => {},
        browserExecutable: "edge",
        autoStartFocusGuard: false,
      },
    });
    settings = new SettingsStore({ file: path.join(tmpdir(), "unused.json"), debounceMs: 1_000_000_000 });
    player = new TwitchPlayer({
      twitch: {
        followed: async () => live,
        find: async (login) => live.find((s) => s.login === login) ?? null,
      },
      apps,
      settings,
      port: () => 8080,
      log,
    });
    const twitch = { status: () => ({ state: "ready", chat: settings.get().twitch.chat }) };
    api = new DaemonApiServer(
      { server: { host: "127.0.0.1", port: 0, auth_token: MASTER } } as never,
      { state, twitch, twitchPlayer: player } as never,
    );
    const { port } = await api.start();
    base = `http://127.0.0.1:${port}`;
  });
  afterEach(async () => {
    for (const reader of readers.splice(0)) reader.abort();
    player.stop();
    await api.stop();
    await apps.dispose();
    vi.useRealTimers();
  });

  const key = (): string => new URL(player.url).hash.slice(1);
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  };
  const report = async (body: object, k = key()): Promise<number> => {
    const res = await api.app.inject({
      method: "POST",
      url: `/twitch/player/report?k=${k}`,
      headers: { host: "localhost" },
      payload: body,
    });
    await settle();
    return res.statusCode;
  };
  /** Connects like the page and collects what it is told. */
  const page = async (): Promise<object[]> => {
    const messages: object[] = [];
    const abort = new AbortController();
    readers.push(abort);
    const res = await fetch(`${base}/twitch/player/events?k=${key()}`, { signal: abort.signal });
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    void (async () => {
      let text = "";
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        text += Buffer.from(chunk).toString();
        const parts = text.split("\n\n");
        text = parts.pop() ?? "";
        for (const part of parts) if (part.startsWith("data: ")) messages.push(JSON.parse(part.slice(6)) as object);
      }
    })().catch(() => {});
    return messages;
  };
  const shown = (messages: object[], type = "show") =>
    vi.waitFor(() => {
      const last = messages.at(-1);
      expect(last).toMatchObject({ type });
      return last as { login: string; chat: boolean };
    });

  it("opens a channel in its own kiosk and reports what is playing", async () => {
    expect(await player.play("ben")).toMatchObject({ started: true, app_id: "twitch" });
    expect(state.getState().active_app).toBe("twitch");
    const args = runner.spawned.at(-1)?.args ?? [];
    expect(args).toContain(`--app=http://localhost:8080/twitch.html#${key()}`);
    expect(args).toContain("--user-data-dir=/profiles/twitch");
    expect(args).toContain("--autoplay-policy=no-user-gesture-required");
    expect(await player.poll()).toBeNull();

    const messages = await page();
    expect(await shown(messages)).toMatchObject({ login: "ben", name: "BEN", game: "Chess", chat: true });
    // The previous channel no longer counts.
    await report({ event: "playing", login: "anna" });
    expect(await player.poll()).toBeNull();
    await report({ event: "playing", login: "ben" });
    expect(await player.poll()).toEqual({
      state: "playing",
      title: "Stream von ben",
      artist_or_series: "BEN · Chess",
      position_sec: 7200,
      duration_sec: 0,
      item_id: "tw:ben",
    });
    await report({ event: "paused", login: "ben" });
    vi.setSystemTime(Date.parse("2026-12-24T12:05:00Z"));
    expect(await player.poll()).toMatchObject({ state: "paused", position_sec: 7200 });
    await player.sendTransport("play_pause");
    await shown(messages, "play");
  });

  it("changes the channel without a new window, in the order of the row", async () => {
    await player.play("anna");
    const messages = await page();
    await player.sendTransport("prev");
    await vi.waitFor(async () => expect((await shown(messages)).login).toBe("carl"));
    expect(player.handleKey("channel_up")).toBe(true);
    await vi.waitFor(async () => expect((await shown(messages)).login).toBe("anna"));
    await report({ event: "next" });
    await vi.waitFor(async () => expect((await shown(messages)).login).toBe("ben"));
    // It is over or not followed: start at the top.
    live = [stream("emil"), stream("fred")];
    await report({ event: "previous" });
    await vi.waitFor(async () => expect((await shown(messages)).login).toBe("emil"));
    expect(runner.spawned).toHaveLength(1);
  });

  it("closes the window when something else takes the screen", async () => {
    await player.play("anna");
    const messages = await page();
    await report({ event: "playing", login: "anna" });
    await report({ event: "back" });
    expect(state.getState().active_app).toBe("launcher");
    await shown(messages, "pause");
    await vi.waitFor(() => expect(apps.isRunning("twitch")).toBe(false));
    expect(await player.poll()).toBeNull();
    expect(player.handleKey("channel_up")).toBe(false);
    expect(await player.sendTransport("pause")).toBe(false);
    // Late words of the closed page.
    await report({ event: "playing", login: "anna" });
    expect(await player.poll()).toBeNull();

    // Also for a player the daemon runs itself.
    await player.play("anna");
    await apps.claimForeground("jellyfin", { onLeave: () => {} });
    expect(apps.isRunning("twitch")).toBe(false);
    expect(state.getState().active_app).toBe("jellyfin");
  });

  it("opens the last channel again, else the first one", async () => {
    await player.open();
    const messages = await page();
    expect((await shown(messages)).login).toBe("anna");
    await player.play("ben");
    await player.sendTransport("stop");
    await vi.waitFor(() => expect(apps.isRunning("twitch")).toBe(false));
    await player.open();
    expect((await shown(await page())).login).toBe("ben");
    await apps.launch("launcher");
    live = [stream("carl")];
    await player.open();
    expect((await shown(await page())).login).toBe("carl");
  });

  it("says so when nothing can be played", async () => {
    live = [];
    await expect(player.play("anna")).rejects.toMatchObject({ code: "channel_offline", status: 409 });
    await expect(player.open()).rejects.toMatchObject({ code: "nothing_live" });
    // Neither a request nor another app may choose the page.
    await expect(apps.launch("twitch")).rejects.toMatchObject({ code: "unsupported" });
    await expect(apps.launch("twitch", { url: "http://localhost/x" })).rejects.toMatchObject({
      code: "invalid_params",
    });
    expect(runner.spawned).toHaveLength(0);
  });

  it("returns to the launcher some time after the stream has ended", async () => {
    await player.play("anna");
    await report({ event: "offline", login: "anna" });
    await vi.advanceTimersByTimeAsync(TWITCH_OFFLINE_MS - 1000);
    expect(state.getState().active_app).toBe("twitch");
    // Another channel was chosen.
    await report({ event: "next" });
    await vi.advanceTimersByTimeAsync(TWITCH_OFFLINE_MS);
    expect(state.getState().active_app).toBe("twitch");
    await report({ event: "offline", login: "ben" });
    await vi.advanceTimersByTimeAsync(TWITCH_OFFLINE_MS);
    await settle();
    expect(state.getState().active_app).toBe("launcher");
  });

  it("follows a new title during the stream", async () => {
    await player.play("anna");
    await report({ event: "playing", login: "anna" });
    live = [stream("anna", { title: "Neuer Titel" })];
    await vi.advanceTimersByTimeAsync(TWITCH_REFRESH_MS);
    expect(await player.poll()).toMatchObject({ state: "playing", title: "Neuer Titel" });
  });

  it("switches the chat from the page and through the API", async () => {
    await player.play("anna");
    const messages = await page();
    await report({ event: "chat" });
    await vi.waitFor(async () => expect((await shown(messages)).chat).toBe(false));
    const res = await api.app.inject({
      method: "POST",
      url: "/api/v1/twitch/chat",
      headers: { host: "localhost", authorization: `Bearer ${MASTER}` },
      payload: { enabled: true },
    });
    expect(res.json()).toMatchObject({ ok: true, twitch: { chat: true } });
    await vi.waitFor(async () => expect((await shown(messages)).chat).toBe(true));
  });

  it("takes the keys of the remote itself instead of pressing them for a window that may not hear them", async () => {
    const injector = new SimulatedInputInjector();
    const onAppKey = (k: RemoteKey): boolean => player.handleRemoteKey(k);
    const router = new InputRouter({ injector, onAppKey });
    const cec = new CecSimplinkService(defaultConfig(), { state, injector, onAppKey });
    const press = (token: string) => (cec as unknown as { handleKey(token: string): void }).handleKey(token);
    router.routeKey("UP");
    expect(injector.virtualKeys).toHaveLength(1);
    injector.reset();

    await player.play("anna");
    const messages = await page();
    await shown(messages);
    press("UP");
    await vi.waitFor(async () => expect((await shown(messages)).login).toBe("ben"));
    expect(router.routeKey("DOWN")).toEqual({ kind: "app" });
    await vi.waitFor(async () => expect((await shown(messages)).login).toBe("anna"));
    press("LEFT");
    await vi.waitFor(async () => expect((await shown(messages)).chat).toBe(false));
    press("SELECT");
    await shown(messages, "toggle");
    expect(injector.virtualKeys).toEqual([]);
    // Not a key of Twitch.
    router.routeKey("VOL_UP");
    expect(injector.virtualKeys).toHaveLength(1);
    press("AN_RETURN");
    await vi.waitFor(() => expect(state.getState().active_app).toBe("launcher"));
    expect(player.handleRemoteKey("UP")).toBe(false);
  });

  it("only listens to its own page", async () => {
    await player.play("anna");
    for (const k of ["", "x", "a".repeat(key().length)]) {
      expect(await report({ event: "back" }, k)).toBe(403);
      const events = await api.app.inject({ url: `/twitch/player/events?k=${k}`, headers: { host: "localhost" } });
      expect(events.statusCode).toBe(403);
    }
    expect(await report({ event: "launch" })).toBe(400);
    expect(state.getState().active_app).toBe("twitch");
    const res = await api.app.inject({ url: "/api/v1/state", headers: { host: "localhost", "x-api-token": key() } });
    expect(res.statusCode).toBe(401);
  });

  it("gets the channel keys of the TV remote", () => {
    const keys: string[] = [];
    const injector = new SimulatedInputInjector();
    const onMediaKey = (k: string): boolean => keys.push(k) > 0;
    const cec = new CecSimplinkService(defaultConfig(), { state, injector, onMediaKey });
    const press = (token: string) => (cec as unknown as { handleKey(token: string): void }).handleKey(token);
    press("CHANNEL_UP");
    press("CHANNEL_DOWN");
    new InputRouter({ injector, onMediaKey }).routeKey("NEXT");
    expect(keys).toEqual(["channel_up", "channel_down", "next"]);
  });
});
