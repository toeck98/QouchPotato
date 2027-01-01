/** Twitch in the built-in player: playing, changing the channel, leaving, and switching between the two players. */
import { tmpdir } from "node:os";
import path from "node:path";
import type { Duplex } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AppManager,
  DaemonApiServer,
  PlayerHost,
  SettingsStore,
  SimulatedProcessRunner,
  SimulatedWindowController,
  StateStore,
  TwitchError,
  TwitchPlayer,
  type TwitchStream,
  type TwitchStreamResolver,
} from "../src/index.js";
import { createSimulatedMpv } from "../src/services/simulated-mpv.js";
import { defaultConfig } from "./helpers/fakes.js";

const MASTER = ["test", "token", "value"].join("-");
const stream = (login: string): TwitchStream => ({
  login,
  name: login.toUpperCase(),
  game: "Chess",
  title: `Stream von ${login}`,
  viewers: 10,
  startedAt: "2026-12-24T10:00:00Z",
});
const address = (login: string): string => `https://example.invalid/${login}.m3u8`;

interface Lookup {
  login: string;
  signal: AbortSignal;
  done: () => void;
  fail: (error: Error) => void;
}

describe("TwitchPlayer with mpv", () => {
  let live: TwitchStream[];
  let state: StateStore;
  let runner: SimulatedProcessRunner;
  let apps: AppManager;
  let settings: SettingsStore;
  let host: PlayerHost;
  let player: TwitchPlayer;
  /** mpv of the running playback: what it was told, and a way to make it say something. */
  let mpv: { socket: Duplex; commands: unknown[][] };
  let spawned: number;
  /** `true`: lookups wait until the test answers them. */
  let held: boolean;
  let lookups: Lookup[];
  let installed: boolean;
  const log = { warn: vi.fn() };

  const resolver: TwitchStreamResolver = {
    resolve: (login, signal) =>
      new Promise((resolve, reject) => {
        const lookup = { login, signal, done: () => resolve(address(login)), fail: reject };
        lookups.push(lookup);
        signal.addEventListener("abort", () => reject(new Error("aborted")));
        if (!held) lookup.done();
      }),
  };

  beforeEach(async () => {
    live = [stream("anna"), stream("ben"), stream("carl")];
    held = false;
    lookups = [];
    installed = true;
    spawned = 0;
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
    await settings.patch({ twitch: { player: "mpv" } });
    const simulated = createSimulatedMpv();
    host = new PlayerHost({
      config: defaultConfig().player.mpv,
      stateDir: "/unused",
      platform: "linux",
      ipcFiles: false,
      processSpawner: {
        spawn: (command, args) => {
          spawned++;
          return simulated.processSpawner.spawn(command, args);
        },
      },
      socketConnector: async (ipcPath) => {
        const socket = await simulated.socketConnector(ipcPath);
        const commands: unknown[][] = [];
        const write = socket.write.bind(socket);
        socket.write = ((line: string) => {
          commands.push((JSON.parse(line) as { command: unknown[] }).command);
          return write(line);
        }) as Duplex["write"];
        mpv = { socket, commands };
        return socket;
      },
      mpv: {
        locate: () => (installed ? { file: "mpv", source: "system" } : null),
        missingMessage: () => "mpv fehlt.",
      },
    });
    player = new TwitchPlayer({
      twitch: {
        followed: async () => live,
        find: async (login) => live.find((s) => s.login === login) ?? null,
      },
      apps,
      settings,
      player: host,
      resolver,
      port: () => 8080,
      log,
    });
  });
  afterEach(async () => {
    await player.stop();
    await host.dispose();
    await apps.dispose();
    log.warn.mockClear();
  });

  const loaded = (): unknown => mpv.commands.find(([name]) => name === "loadfile")?.[1];
  const say = (message: object): void => {
    mpv.socket.push(`${JSON.stringify(message)}\n`);
  };
  const press = (action: string): void => say({ event: "client-message", args: ["qp-key", action] });
  const playing = (login: string): Promise<void> =>
    vi.waitFor(async () => {
      expect(await player.poll()).toMatchObject({ state: "playing", item_id: `tw:${login}` });
    });
  const backInLauncher = (): Promise<void> =>
    vi.waitFor(() => {
      expect(state.getState().active_app).toBe("launcher");
      expect(host.active).toBe(false);
    });
  const lookup = async (index: number): Promise<Lookup> => {
    await vi.waitFor(() => expect(lookups.length).toBeGreaterThan(index));
    return lookups[index] as Lookup;
  };

  it("plays in the built-in player, without a window of Twitch", async () => {
    expect(await player.play("ben")).toEqual({ ok: true, started: true, app_id: "twitch", player: "mpv" });
    expect(state.getState().active_app).toBe("twitch");
    expect(runner.spawned.map((s) => s.args.join(" ")).join()).not.toContain("twitch.html");
    expect(loaded()).toBe(address("ben"));
    expect(mpv.commands).toContainEqual(["keybind", "UP", "script-message qp-key next"]);
    expect(await player.poll()).toEqual({
      state: "playing",
      title: "Stream von ben",
      artist_or_series: "BEN · Chess",
      position_sec: expect.any(Number),
      duration_sec: 0,
      item_id: "tw:ben",
    });
    // Twitch reports it, not the player; and there is nothing to seek in.
    expect(await host.poll()).toBeNull();
    expect(await host.sendTransport("next")).toBe(false);
    expect(await host.seek(10)).toBe(false);
  });

  it("pauses and resumes with every kind of key", async () => {
    await player.play("anna");
    const state_ = async (expected: string): Promise<void> =>
      vi.waitFor(async () => expect((await player.poll())?.state).toBe(expected));
    expect(await player.sendTransport("pause")).toBe(true);
    await state_("paused");
    await player.sendTransport("play");
    await state_("playing");
    expect(player.handleKey("toggle")).toBe(true);
    await state_("paused");
    press("toggle");
    await state_("playing");
  });

  it("changes the channel from the remote and from mpv's window", async () => {
    await player.play("anna");
    expect(player.handleKey("channel_up")).toBe(true);
    await playing("ben");
    // The arrows, OK and Back are pressed for mpv, which knows what they mean.
    for (const key of ["UP", "ENTER", "BACK"] as const) expect(player.handleRemoteKey(key)).toBe(false);
    expect(loaded()).toBe(address("ben"));
    press("next");
    await playing("carl");
    press("previous");
    await playing("ben");
    await player.sendTransport("prev");
    await playing("anna");
    expect(state.getState().active_app).toBe("twitch");
    expect(spawned).toBe(5);
  });

  it("keeps the picture while looking up, and counts every press", async () => {
    await player.play("anna");
    held = true;
    player.handleKey("channel_up");
    const ben = await lookup(1);
    expect(await player.poll()).toMatchObject({ state: "playing", item_id: "tw:anna" });
    player.handleKey("channel_up");
    const carl = await lookup(2);
    expect([ben.signal.aborted, carl.login]).toEqual([true, "carl"]);
    carl.done();
    await playing("carl");
    expect(spawned).toBe(2);
    // Forth and back again: what plays stays.
    player.handleKey("channel_up");
    const anna = await lookup(3);
    player.handleKey("channel_down");
    await vi.waitFor(() => expect(anna.signal.aborted).toBe(true));
    expect(await player.poll()).toMatchObject({ item_id: "tw:carl" });
    expect(spawned).toBe(2);
  });

  it("gives up if the viewer goes elsewhere before the first picture", async () => {
    held = true;
    const result = player.play("anna");
    const anna = await lookup(0);
    await apps.claimForeground("jellyfin", { onLeave: () => {} });
    expect(anna.signal.aborted).toBe(true);
    expect(await result).toMatchObject({ started: false, player: "mpv" });
    expect(state.getState().active_app).toBe("jellyfin");
    expect(spawned).toBe(0);
  });

  it("gives up if the viewer leaves during a change of the channel", async () => {
    await player.play("anna");
    held = true;
    player.handleKey("channel_up");
    const ben = await lookup(1);
    await apps.launch("launcher");
    expect(ben.signal.aborted).toBe(true);
    await backInLauncher();
    expect(await player.poll()).toBeNull();
    expect(spawned).toBe(1);
    expect(player.handleKey("channel_up")).toBe(false);
  });

  it("returns to the launcher on stop, on Back in mpv and at the end of the stream", async () => {
    await player.play("anna");
    await player.sendTransport("stop");
    await backInLauncher();
    await player.play("anna");
    say({ event: "end-file", reason: "quit" });
    await backInLauncher();
    await player.play("anna");
    say({ event: "end-file", reason: "eof" });
    await backInLauncher();
    expect(await player.poll()).toBeNull();
  });

  it("still changes the channel if the stream ends meanwhile", async () => {
    await player.play("anna");
    held = true;
    player.handleKey("channel_up");
    const ben = await lookup(1);
    say({ event: "end-file", reason: "eof" });
    await vi.waitFor(() => expect(host.active).toBe(false));
    expect(state.getState().active_app).toBe("twitch");
    ben.done();
    await playing("ben");
  });

  it("opens the running stream again without starting anew", async () => {
    await player.open();
    await playing("anna");
    expect(await player.open()).toMatchObject({ app: "twitch", started: false });
    expect(spawned).toBe(1);
  });

  it("leaves the screen alone without mpv or without an address", async () => {
    installed = false;
    await expect(player.play("anna")).rejects.toMatchObject({ code: "player_unavailable", message: "mpv fehlt." });
    expect(lookups).toHaveLength(0);
    installed = true;
    held = true;
    const result = player.play("anna");
    (await lookup(0)).fail(new TwitchError("ytdlp_missing"));
    await expect(result).rejects.toMatchObject({ code: "ytdlp_missing" });
    expect(state.getState().active_app).toBe("launcher");
    expect(spawned).toBe(0);
  });

  it("keeps the running stream if the next one cannot be opened", async () => {
    await player.play("anna");
    held = true;
    player.handleKey("channel_up");
    (await lookup(1)).fail(new TwitchError("stream_timeout"));
    await vi.waitFor(() => expect(log.warn).toHaveBeenCalled());
    expect(await player.poll()).toMatchObject({ state: "playing", item_id: "tw:anna" });
    expect(state.getState().active_app).toBe("twitch");
  });

  it("makes room for another playback of the built-in player", async () => {
    await player.play("anna");
    await apps.claimForeground("jellyfin", { onLeave: () => {} });
    expect(host.active).toBe(false);
    await host.play({ url: "https://example.invalid/film.mkv", itemId: "jf:1" });
    expect(await player.poll()).toBeNull();
    expect(await player.sendTransport("pause")).toBe(false);
    await player.stop();
    expect(await host.poll()).toMatchObject({ item_id: "jf:1", state: "playing" });
  });

  it("ends everything on shutdown", async () => {
    await player.play("anna");
    held = true;
    player.handleKey("channel_up");
    const ben = await lookup(1);
    await player.stop();
    expect(ben.signal.aborted).toBe(true);
    expect(host.active).toBe(false);
  });

  it("switches between the players, also while one of them plays", async () => {
    await player.play("anna");
    await player.setPlayerMode("embed");
    expect(settings.get().twitch.player).toBe("embed");
    await backInLauncher();

    expect(await player.play("anna")).toMatchObject({ player: "twitch_embed" });
    expect(apps.isRunning("twitch")).toBe(true);
    await player.setPlayerMode("mpv");
    expect(apps.isRunning("twitch")).toBe(false);
    expect(state.getState().active_app).toBe("launcher");

    // Changed through the settings instead: the window of the embed must not stay behind mpv.
    await settings.patch({ twitch: { player: "embed" } });
    await player.play("anna");
    await settings.patch({ twitch: { player: "mpv" } });
    await player.play("ben");
    await playing("ben");
    expect(apps.isRunning("twitch")).toBe(false);
    // And back: the embed takes the screen from mpv.
    await settings.patch({ twitch: { player: "embed" } });
    await player.play("carl");
    expect(host.active).toBe(false);
    expect(apps.isRunning("twitch")).toBe(true);
    expect(state.getState().active_app).toBe("twitch");
  });

  it("is chosen through the API", async () => {
    const twitch = { status: () => ({ state: "ready", chat: true }) };
    const api = new DaemonApiServer(
      { server: { host: "127.0.0.1", port: 0, auth_token: MASTER } } as never,
      { state, twitch, twitchPlayer: player } as never,
    );
    await api.start();
    const headers = { host: "localhost", authorization: `Bearer ${MASTER}` };
    const post = (payload: object) =>
      api.app.inject({ method: "POST", url: "/api/v1/twitch/player", headers, payload });
    const status = await api.app.inject({ url: "/api/v1/twitch/auth", headers });
    expect(status.json()).toMatchObject({ twitch: { player: "mpv" } });
    expect((await post({ mode: "embed" })).json()).toMatchObject({ ok: true, twitch: { player: "embed" } });
    expect(settings.get().twitch.player).toBe("embed");
    expect((await post({ mode: "vlc" })).statusCode).toBe(400);
    expect((await post({ mode: "mpv", more: 1 })).statusCode).toBe(400);
    await api.stop();
  });
});
