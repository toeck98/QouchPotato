/** PR 41: background music through Pear Desktop – its configuration, its API, `state.music` and the routes. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { musicLibraryResponseSchema, musicStateResponseSchema, parseMusicLink } from "@qouchpotato/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import {
  applyPearMessage,
  LIBRARY_PLAYLISTS_PARAMS,
  DaemonApiServer,
  DeviceStore,
  ImageProxy,
  MediaUrlSigner,
  MemorySecretStore,
  type MusicBackend,
  MusicService,
  NO_PLAYBACK,
  PairingService,
  PEAR_EXECUTABLE,
  PearBackend,
  PearVolume,
  VOLUME_SETTLE_MS,
  type PearApp,
  parsePearSearch,
  pearConfig,
  queueIndexOf,
  reportedVolume,
  SettingsStore,
  SimulatedMusicBackend,
  sliderVolume,
  StateStore,
  WindowsPearApp,
} from "../src/index.js";

const TOKEN = ["test", "token", "value"].join("-");
const CLIENT = ["qouchpotato", "test", "client"].join("-");
const SONG = "abcdefghijk";
const LIST = "PLabc_123";
const COVER = "https://lh3.googleusercontent.com/cover=w544";
const song = (more: object = {}) => ({
  videoId: SONG,
  title: "Nachtzug",
  artist: "Die Band",
  album: "Unterwegs",
  imageSrc: COVER,
  songDuration: 200,
  isPaused: false,
  ...more,
});
const info = (more: object = {}) => ({
  type: "PLAYER_INFO",
  song: song(),
  isPlaying: true,
  position: 12,
  volume: 40,
  muted: false,
  repeat: "NONE",
  shuffle: false,
  ...more,
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "qp-music-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("links", () => {
  it.each([
    [`https://music.youtube.com/watch?v=${SONG}`, { kind: "song", id: SONG }],
    [`https://music.youtube.com/watch?v=${SONG}&list=${LIST}`, { kind: "list", id: LIST }],
    [`https://music.youtube.com/playlist?list=${LIST}&si=x`, { kind: "list", id: LIST }],
    [`https://youtu.be/${SONG}`, { kind: "song", id: SONG }],
    [`https://music.youtube.com.evil.example/watch?v=${SONG}`, null],
    ["javascript:alert(1)", null],
    ["Nachtzug", null],
  ])("%s", (link, expected) => expect(parseMusicLink(link)).toEqual(expected));
});

describe("pearConfig", () => {
  it("opens the API on this computer only and keeps what the user chose", () => {
    const before = {
      url: "https://music.youtube.com/watch?v=old",
      options: { language: "de", autoUpdates: true },
      plugins: {
        "api-server": { port: 4711, hostname: "0.0.0.0", authorizedClients: ["other"] },
        lyrics: { enabled: true },
      },
    };
    const after = pearConfig(before, { client: CLIENT }) as any;
    expect(after.url).toBe(before.url);
    expect(after.options).toMatchObject({ language: "de", autoUpdates: false, appVisible: false });
    expect(after.plugins.lyrics).toEqual({ enabled: true });
    const api = after.plugins["api-server"];
    expect(api).toMatchObject({ enabled: true, hostname: "127.0.0.1", port: 4711, authStrategy: "AUTH_AT_FIRST" });
    expect(api.authorizedClients).toEqual(["other", CLIENT]);
    expect(api.secret).toMatch(/^[0-9a-f]{64}$/);
    // Again: neither a second entry nor a new secret.
    const again = pearConfig(after, { client: CLIENT, url: "https://music.youtube.com" }) as any;
    expect(again.plugins["api-server"]).toEqual(api);
    expect(again.url).toBe("https://music.youtube.com");
  });
});

describe("WindowsPearApp", () => {
  const app = (options: object = {}) =>
    new WindowsPearApp({
      env: { APPDATA: path.join(dir, "roaming"), LOCALAPPDATA: path.join(dir, "local") },
      sleep: async () => {},
      ...options,
    });
  const executable = () => path.join(dir, "local", "Programs", "youtube-music", PEAR_EXECUTABLE);

  it("finds the app and starts it through the helper, outside of the daemon's processes", async () => {
    expect(app({ exists: () => false }).isInstalled()).toBe(false);
    await expect(app({ exists: () => false }).launch()).rejects.toMatchObject({ code: "music_not_installed" });
    const launchBreakaway = vi.fn(async () => ({}));
    const installed = app({ exists: (f: string) => f === executable(), helper: { launchBreakaway } });
    expect(installed.isInstalled()).toBe(true);
    await installed.launch();
    expect(launchBreakaway).toHaveBeenCalledWith({ executable: executable(), cwd: path.dirname(executable()) });
  });

  it("writes the configuration and reads it back", async () => {
    expect(await app().api()).toBeNull();
    await app().configure({ client: CLIENT, url: "https://music.youtube.com" });
    expect(await app().api()).toEqual({ port: 26_538, clients: [CLIENT] });
  });

  it("does not replace a configuration it cannot read", async () => {
    const file = path.join(dir, "roaming", "YouTube Music", "config.json");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "{ broken");
    await expect(app().configure({ client: CLIENT })).rejects.toMatchObject({ code: "music_config_unreadable" });
    expect(readFileSync(file, "utf8")).toBe("{ broken");
  });

  it("ends all of its processes and waits until they are gone", async () => {
    let left = 3;
    const run = vi.fn(async (command: string) =>
      command === "tasklist.exe" && left-- > 0 ? `"${PEAR_EXECUTABLE}","42","Console","1","9 K"` : "INFO: none",
    );
    await app({ run }).quit();
    expect(run).toHaveBeenCalledWith("taskkill.exe", ["/F", "/IM", PEAR_EXECUTABLE]);
    const stuck = app({ run: async () => `"${PEAR_EXECUTABLE}"` });
    await expect(stuck.quit()).rejects.toMatchObject({ code: "music_start_failed" });
  });
});

describe("answers of the app", () => {
  it("follows the player", () => {
    let p = applyPearMessage(NO_PLAYBACK, info())!;
    p = applyPearMessage(p, { type: "POSITION_CHANGED", position: 13 })!;
    p = applyPearMessage(p, { type: "POSITION_CHANGED", position: 12 })!;
    expect(p).toMatchObject({ state: "playing", songId: SONG, title: "Nachtzug", positionSec: 12, volume: 40 });
    p = applyPearMessage(p, { type: "PLAYER_STATE_CHANGED", isPlaying: false, position: 15 })!;
    expect(p).toMatchObject({ state: "paused", positionSec: 15 });
    p = applyPearMessage(p, { type: "REPEAT_CHANGED", repeat: "ONE" })!;
    p = applyPearMessage(p, { type: "VOLUME_CHANGED", volume: 250, muted: true })!;
    expect(p).toMatchObject({ repeat: "one", volume: 100, muted: true, title: "Nachtzug" });
    expect(applyPearMessage(p, { type: "PLAYER_INFO", isPlaying: false })).toMatchObject({
      state: "idle",
      title: null,
    });
    expect(applyPearMessage(p, { type: "SOMETHING" })).toBeNull();
    expect(applyPearMessage(p, "x")).toBeNull();
  });

  // After a start the app restores the last song and calls it playing, although nothing can be heard.
  it("believes a loaded song to be playing only once its position moves", () => {
    let p = applyPearMessage(NO_PLAYBACK, info({ position: 0 }))!;
    expect(p).toMatchObject({ state: "paused", unproven: true, title: "Nachtzug" });
    for (const position of [0, 0, 90]) p = applyPearMessage(p, { type: "POSITION_CHANGED", position })!;
    expect(p).toMatchObject({ state: "paused", unproven: true, positionSec: 90 });
    p = applyPearMessage(p, { type: "POSITION_CHANGED", position: 91 })!;
    expect(p).toMatchObject({ state: "playing", unproven: false });
    // The next song of running music goes on playing.
    p = applyPearMessage(p, { type: "VIDEO_CHANGED", song: song({ videoId: "bbbbbbbbbbb" }), position: 0 })!;
    expect(p).toMatchObject({ state: "playing", unproven: false });
  });

  it("takes a song loaded later with the same caution, and a reported pause at its word", () => {
    let p = applyPearMessage(NO_PLAYBACK, { type: "PLAYER_INFO", isPlaying: false })!;
    p = applyPearMessage(p, { type: "VIDEO_CHANGED", song: song(), position: 0 })!;
    expect(p).toMatchObject({ state: "paused", unproven: true });
    p = applyPearMessage(p, { type: "PLAYER_STATE_CHANGED", isPlaying: false, position: 1 })!;
    p = applyPearMessage(p, { type: "POSITION_CHANGED", position: 2 })!;
    expect(p).toMatchObject({ state: "paused", unproven: false });
  });

  it("finds a song in the queue, also behind its video version", () => {
    const plain = (videoId: string) => ({ playlistPanelVideoRenderer: { videoId } });
    const wrapped = { playlistPanelVideoWrapperRenderer: { primaryRenderer: plain(SONG) } };
    expect(queueIndexOf({ items: [plain("x"), wrapped] }, SONG)).toBe(1);
    expect(queueIndexOf({ items: [plain("x")] }, SONG)).toBe(-1);
    expect(queueIndexOf(null, SONG)).toBe(-1);
  });

  it("takes everything playable from a search", () => {
    const play = (endpoint: object) => ({
      musicItemThumbnailOverlayRenderer: {
        content: { musicPlayButtonRenderer: { playNavigationEndpoint: endpoint } },
      },
    });
    const column = (...texts: string[]) => ({
      musicResponsiveListItemFlexColumnRenderer: { text: { runs: texts.map((text) => ({ text })) } },
    });
    const thumbnail = { musicThumbnailRenderer: { thumbnail: { thumbnails: [{ url: "small" }, { url: COVER }] } } };
    const row = (endpoint: object | null, title: string) => ({
      musicResponsiveListItemRenderer: {
        ...(endpoint ? { overlay: play(endpoint) } : {}),
        flexColumns: [column(title), column("Song", " • ", "Die Band")],
        thumbnail,
      },
    });
    const answer = {
      contents: [
        {
          musicCardShelfRenderer: {
            title: { runs: [{ text: "Bester", navigationEndpoint: { watchEndpoint: { videoId: "bbbbbbbbbbb" } } }] },
            subtitle: { runs: [{ text: "Die Band" }] },
            contents: [row({ watchEndpoint: { videoId: SONG } }, "Nachtzug")],
          },
        },
        row({ watchPlaylistEndpoint: { playlistId: LIST } }, "Unterwegs"),
        row({ watchEndpoint: { videoId: SONG } }, "Nachtzug (doppelt)"),
        row(null, "Künstlerseite"),
      ],
    };
    expect(parsePearSearch(answer)).toEqual([
      { kind: "song", id: "bbbbbbbbbbb", title: "Bester", subtitle: "Die Band", artwork: null },
      { kind: "song", id: SONG, title: "Nachtzug", subtitle: "Song • Die Band", artwork: COVER },
      { kind: "list", id: LIST, title: "Unterwegs", subtitle: "Song • Die Band", artwork: COVER },
    ]);
    expect(parsePearSearch(null)).toEqual([]);
  });
});

describe("PearVolume", () => {
  const LEVELS = [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100];

  // Measured: pear-devs/pear-desktop#4458, #4431.
  it.each([
    [39, 13],
    [50, 20],
    [60, 29],
    [75, 47],
  ])("knows that %i is reported as %i", (slider, reported) => {
    expect(Math.round(reportedVolume(slider))).toBe(reported);
    expect(Math.abs(sliderVolume(reported) - slider)).toBeLessThanOrEqual(1);
  });

  it("finds every level again, also without having set it", () => {
    for (const level of LEVELS) {
      const reported = Math.round(reportedVolume(level));
      expect(Math.round(new PearVolume().read(reported) / 10) * 10).toBe(level);
      const volume = new PearVolume();
      volume.ask(level);
      expect(volume.read(reported)).toBe(level);
    }
  });

  it("notices a version of the app that reports what was set", () => {
    let now = 0;
    const volume = new PearVolume(() => now);
    volume.ask(50);
    expect(volume.read(50)).toBe(50);
    now += VOLUME_SETTLE_MS;
    expect(volume.read(30)).toBe(30);
    volume.ask(60);
    expect(volume.read(29)).toBe(60);
    now += VOLUME_SETTLE_MS;
    expect(volume.read(20)).toBe(sliderVolume(20));
  });

  it("does not take another position for the one that was set, once that has arrived", () => {
    let now = 0;
    const volume = new PearVolume(() => now);
    volume.ask(20);
    expect(volume.read(5)).toBe(20);
    now += VOLUME_SETTLE_MS;
    // Reported for 50.
    expect(volume.read(20)).toBe(sliderVolume(20));
  });

  it("keeps the level while a mute reports silence", () => {
    let now = 0;
    const volume = new PearVolume(() => now);
    volume.ask(40);
    now += VOLUME_SETTLE_MS;
    expect(volume.read(0, true)).toBe(40);
    expect(volume.read(0, false)).toBe(0);
  });
});

/** The API server of the app and the app around it. */
class FakePear implements PearApp {
  installed = true;
  running = false;
  clients: string[] = [];
  hello: object = info();
  /** What it opened, one entry per start. */
  readonly starts: (string | undefined)[] = [];
  readonly calls: string[] = [];
  queue: string[] = [];
  /** The answer to a search. */
  found: object = {};
  mostSearchesAtOnce = 0;
  private searching = 0;
  /** Whether "play" is followed by the sound of it. */
  plays = true;
  /** What it reports for a position of its slider. */
  curve = reportedVolume;
  /** Keeps what it would report about the volume to itself. */
  silent = false;
  private url: string | undefined;
  private sockets = new Set<WebSocket>();
  private readonly server: Server;
  private readonly wss = new WebSocketServer({ noServer: true });
  port = 0;

  constructor() {
    this.server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const json = (value: unknown) => res.setHeader("content-type", "application/json").end(JSON.stringify(value));
      if (!this.running) return void res.writeHead(500).end();
      if (req.url?.startsWith("/auth/")) {
        const known = this.clients.includes(decodeURIComponent(req.url.slice(6)));
        return void (known ? json({ accessToken: "jwt" }) : res.writeHead(403).end());
      }
      if (req.headers.authorization !== "Bearer jwt") return void res.writeHead(401).end();
      const route = String(req.url).replace("/api/v1/", "");
      this.calls.push(`${req.method} ${route}${body && ` ${body}`}`);
      if (route === "queue" && req.method === "GET") {
        return void json({ items: this.queue.map((videoId) => ({ playlistPanelVideoRenderer: { videoId } })) });
      }
      if (route === "queue" && req.method === "POST") this.queue.push(JSON.parse(body).videoId);
      if (route === "search") {
        this.mostSearchesAtOnce = Math.max(this.mostSearchesAtOnce, ++this.searching);
        return void setTimeout(() => {
          this.searching--;
          json(this.found);
        }, 10);
      }
      res.writeHead(204).end();
      const { position = 0 } = this.hello as { position?: number };
      if (route === "volume" && !this.silent) {
        const { volume } = JSON.parse(body);
        // YouTube Music itself mutes at 0 and ends the mute above it.
        this.push({ type: "VOLUME_CHANGED", volume: Math.round(this.curve(volume)), muted: volume === 0 });
      }
      if (route === "play" && this.plays) this.push({ type: "POSITION_CHANGED", position: position + 1 });
    });
    this.server.on("upgrade", (req, socket, head) => {
      if (!this.running || req.url !== "/api/v1/ws?token=jwt") return void socket.destroy();
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.sockets.add(ws);
        ws.on("close", () => this.sockets.delete(ws));
        ws.send(JSON.stringify(this.hello));
      });
    });
  }

  async listen() {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.port = (this.server.address() as AddressInfo).port;
  }
  close() {
    this.exit();
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(resolve));
  }
  exit() {
    this.running = false;
    for (const ws of this.sockets) ws.terminate();
  }
  push(message: object) {
    for (const ws of this.sockets) ws.send(JSON.stringify(message));
  }

  isInstalled = () => this.installed;
  api = async () => (this.clients.length > 0 ? { port: this.port, clients: this.clients } : null);
  isRunning = async () => this.running;
  configure = async ({ client, url }: { client: string; url?: string | undefined }) => {
    if (this.running) throw new Error("the app would overwrite it");
    this.clients = [client];
    this.url = url;
  };
  launch = async () => {
    this.starts.push(this.url);
    this.running = true;
  };
  quit = async () => this.exit();
}

describe("PearBackend", () => {
  let pear: FakePear;
  let secrets: MemorySecretStore;
  let backend: PearBackend;
  /** How much later it is for the backend. */
  let ahead = 0;
  let position = 100;
  const until = (check: () => unknown) =>
    vi.waitFor(() => expect(check()).toBeTruthy(), { timeout: 3000, interval: 10 });
  const connected = async (onChange = () => {}) => {
    await secrets.set("ytmusic.api_token", CLIENT);
    pear.clients = [CLIENT];
    pear.running = true;
    backend.connect(onChange);
    await until(() => backend.status === "ready");
    pear.push({ type: "POSITION_CHANGED", position: 13 });
    await until(() => backend.playback.state === "playing");
  };

  beforeEach(async () => {
    pear = new FakePear();
    await pear.listen();
    secrets = new MemorySecretStore();
    backend = new PearBackend({
      app: pear,
      secrets,
      env: {},
      sleep: () => new Promise((resolve) => setTimeout(resolve, 5)),
      now: () => Date.now() + ahead,
    });
  });
  afterEach(async () => {
    await backend.disconnect();
    await pear.close();
  });

  it("says what is missing", async () => {
    pear.installed = false;
    backend.connect(() => {});
    await until(() => backend.status === "not_installed");
    await expect(backend.setup()).rejects.toMatchObject({ code: "music_not_installed" });
    pear.installed = true;
    await expect(backend.play({ kind: "song", id: SONG })).rejects.toMatchObject({ code: "music_not_set_up" });
    await expect(backend.transport("next")).rejects.toMatchObject({ code: "music_offline" });
  });

  it("sets the app up with an id of its own and connects", async () => {
    const onChange = vi.fn();
    backend.connect(onChange);
    await until(() => backend.status === "setup");
    await backend.setup();
    expect(backend.status).toBe("ready");
    expect(backend.playback).toMatchObject({ state: "paused", title: "Nachtzug" });
    pear.push({ type: "POSITION_CHANGED", position: 13 });
    await until(() => backend.playback.state === "playing");
    expect(await secrets.get("ytmusic.api_token")).toMatch(/^qouchpotato-[0-9a-f]{32}$/);
    expect(pear.clients).toEqual([await secrets.get("ytmusic.api_token")]);
    expect(pear.starts).toEqual(["https://music.youtube.com"]);
    pear.push({ type: "POSITION_CHANGED", position: 99 });
    await until(() => backend.playback.positionSec === 99);
    expect(onChange).toHaveBeenCalled();
  });

  it("controls the running app", async () => {
    await connected();
    await backend.transport("toggle");
    await backend.transport("seek", 30);
    await backend.transport("next");
    await backend.setVolume(20);
    await backend.setMuted(false);
    await backend.setMuted(true);
    await backend.setShuffle(true);
    await backend.setRepeat("one");
    await backend.setRepeat("none");
    expect(pear.calls).toEqual([
      "POST pause",
      'POST seek-to {"seconds":30}',
      "POST next",
      'POST volume {"volume":20}',
      "POST toggle-mute",
      "POST shuffle",
      'POST switch-repeat {"iteration":2}',
    ]);
  });

  it.each([
    ["the curve of YouTube Music", reportedVolume],
    ["no curve", (slider: number) => slider],
    ["a curve QouchPotato does not know", (slider: number) => slider ** 2 / 100],
  ])("reaches all eleven levels up and down with %s", async (_, curve) => {
    pear.curve = curve;
    pear.hello = info({ volume: 0, muted: true });
    await connected();
    expect(backend.playback).toMatchObject({ volume: 0, muted: true });
    const up = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
    for (const level of [...up, ...up.slice(0, -1).reverse(), 0, 10]) {
      await backend.setVolume(level);
      // Known at once, and the report of the app does not change it, neither now nor later.
      expect(backend.playback.volume).toBe(level);
      for (const wait of [0, VOLUME_SETTLE_MS]) {
        ahead += wait;
        pear.push({ type: "VOLUME_CHANGED", volume: Math.round(curve(level)), muted: level === 0 });
        pear.push({ type: "POSITION_CHANGED", position: ++position });
        await until(() => backend.playback.positionSec === position);
        expect(backend.playback).toMatchObject({ volume: level, muted: level === 0 });
      }
    }
  });

  it("counts on from the last step, although reports of older ones arrive late", async () => {
    pear.hello = info({ volume: 20 });
    pear.silent = true;
    await connected();
    await Promise.all([60, 70, 80].map((volume) => backend.setVolume(volume)));
    for (const late of [60, 70]) {
      pear.push({ type: "VOLUME_CHANGED", volume: Math.round(reportedVolume(late)), muted: false });
    }
    pear.push({ type: "POSITION_CHANGED", position: 77 });
    await until(() => backend.playback.positionSec === 77);
    expect(backend.playback.volume).toBe(80);
    // The latest is also what the app was told last.
    expect(pear.calls.at(-1)).toBe('POST volume {"volume":80}');
  });

  it("follows the slider of the app itself", async () => {
    await connected();
    await backend.setVolume(50);
    ahead += VOLUME_SETTLE_MS;
    pear.push({ type: "VOLUME_CHANGED", volume: Math.round(reportedVolume(80)), muted: false });
    await until(() => backend.playback.volume === 80);
  });

  it("ends a mute with any volume that can be heard, without the button", async () => {
    await connected();
    await backend.setMuted(true);
    await backend.setVolume(50);
    expect(backend.playback).toMatchObject({ volume: 50, muted: false });
    expect(pear.calls).toEqual(["POST toggle-mute", 'POST volume {"volume":50}']);
  });

  it("does not press mute again while the app has not reported it yet", async () => {
    await connected();
    await backend.setMuted(true);
    await backend.setMuted(true);
    await backend.setMuted(false);
    expect(pear.calls).toEqual(["POST toggle-mute", "POST toggle-mute"]);
  });

  it("plays a song without a restart, a playlist with one", async () => {
    await connected();
    pear.queue = ["x"];
    await backend.play({ kind: "song", id: SONG });
    expect(pear.calls.slice(-2)).toEqual(['PATCH queue {"index":1}', "POST play"]);
    expect(pear.starts).toEqual([]);
    await backend.play({ kind: "list", id: LIST });
    expect(pear.starts).toEqual([`https://music.youtube.com/watch?list=${LIST}`]);
  });

  it("notices when the app ends, and goes on where it was", async () => {
    await connected();
    pear.exit();
    await until(() => backend.status === "offline");
    expect(backend.playback.state).toBe("idle");
    await expect(backend.transport("pause")).rejects.toMatchObject({ code: "music_offline" });
    pear.hello = info({ song: song({ isPaused: true }), isPlaying: false });
    const playing = backend.transport("play");
    await until(() => pear.calls.includes("POST play"));
    pear.push({ type: "PLAYER_STATE_CHANGED", isPlaying: true, position: 12 });
    await playing;
    expect(pear.starts).toEqual([undefined]);
    expect(backend.playback.state).toBe("playing");
  });

  it.each(["toggle", "play"] as const)(
    "shows the song from last time as not playing after a start, and %s plays it",
    async (command) => {
      await secrets.set("ytmusic.api_token", CLIENT);
      pear.clients = [CLIENT];
      pear.running = true;
      pear.hello = info({ position: 0 });
      backend.connect(() => {});
      await until(() => backend.status === "ready");
      expect(backend.playback).toMatchObject({ state: "paused", title: "Nachtzug" });
      await backend.transport(command);
      expect(pear.calls).toEqual(["POST play"]);
      await until(() => backend.playback.state === "playing");
    },
  );

  it("presses play on a freshly started app that only says it plays", async () => {
    await secrets.set("ytmusic.api_token", CLIENT);
    pear.clients = [CLIENT];
    pear.hello = info({ position: 0 });
    backend.connect(() => {});
    await until(() => backend.status === "offline");
    await backend.transport("play");
    expect(pear.calls).toContain("POST play");
    await until(() => backend.playback.state === "playing");
  });

  it("the latest wish wins", async () => {
    await connected();
    const first = backend.play({ kind: "list", id: "PLfirst" });
    const second = backend.play({ kind: "list", id: "PLsecond" });
    await Promise.all([first, second]);
    expect(pear.starts.at(-1)).toContain("PLsecond");
  });
});

describe("PearBackend playlists", () => {
  const entry = (title: string, endpoint: object) => ({
    musicResponsiveListItemRenderer: {
      overlay: {
        musicItemThumbnailOverlayRenderer: {
          content: { musicPlayButtonRenderer: { playNavigationEndpoint: endpoint } },
        },
      },
      flexColumns: [{ musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: title }] } } }],
    },
  });
  let pear: FakePear;
  let backend: PearBackend;

  beforeEach(async () => {
    pear = new FakePear();
    await pear.listen();
    const secrets = new MemorySecretStore();
    await secrets.set("ytmusic.api_token", CLIENT);
    pear.clients = [CLIENT];
    backend = new PearBackend({ app: pear, secrets, env: {} });
  });
  afterEach(async () => {
    await backend.disconnect();
    await pear.close();
  });

  it("does not start the app for them", async () => {
    backend.connect(() => {});
    await expect(backend.listPlaylists("")).rejects.toMatchObject({ code: "music_offline" });
    expect(pear.starts).toEqual([]);
  });

  it("asks for the own library and keeps lists only, one search after the other", async () => {
    pear.running = true;
    backend.connect(() => {});
    await vi.waitFor(() => expect(backend.status).toBe("ready"));
    pear.found = {
      contents: [
        entry("Roadtrip", { watchPlaylistEndpoint: { playlistId: "PLown" } }),
        entry("Lied", { watchEndpoint: { videoId: "abcdefghijk" } }),
      ],
    };
    const both = Promise.all([backend.listPlaylists("road"), backend.search("road")]);
    const [own, all] = await both;
    expect(pear.mostSearchesAtOnce).toBe(1);
    expect(own).toMatchObject([{ kind: "list", id: "PLown", title: "Roadtrip" }]);
    expect(all).toHaveLength(2);
    expect(pear.calls).toEqual([
      `POST search {"query":"road","params":"${LIBRARY_PLAYLISTS_PARAMS}"}`,
      `POST search {"query":"road"}`,
    ]);
  });
});

describe("MusicService", () => {
  let settings: SettingsStore;
  let state: StateStore;
  let proxy: ImageProxy;
  let now: number;
  let service: MusicService;
  const signer = new MediaUrlSigner(Buffer.alloc(32, 7));
  const recentFile = () => path.join(dir, "music-recent.json");
  const create = (backend: MusicBackend = new SimulatedMusicBackend(() => now)) => {
    service = new MusicService({
      backend,
      settings,
      state,
      imageProxy: proxy,
      signer,
      recentFile: recentFile(),
      now: () => now,
    });
    return service;
  };
  const music = () => state.getState().music;
  const ready = async () => {
    await service.setup();
    await vi.waitFor(() => expect(music()?.status).toBe("ready"));
  };
  const entry = { kind: "song", id: "simulated-1", title: "Regen am Fenster", subtitle: null } as const;

  beforeEach(async () => {
    now = Date.parse("2026-01-01T12:00:00Z");
    settings = new SettingsStore({ file: path.join(dir, "settings.json") });
    state = new StateStore();
    proxy = new ImageProxy({ cacheDir: null });
    await create().start();
  });
  afterEach(async () => {
    await service.stop();
    await settings.close();
  });

  it("is off until it is set up", async () => {
    expect(music()).toMatchObject({ status: "off", state: "idle" });
    await expect(service.play(entry)).rejects.toMatchObject({ code: "music_off", status: 409 });
    await service.setup();
    expect(settings.get().music.enabled).toBe(true);
    await vi.waitFor(() => expect(music()?.status).toBe("ready"));
  });

  it("shows what is playing and only reports jumps", async () => {
    await ready();
    await service.play(entry);
    expect(music()).toMatchObject({ state: "playing", title: entry.title, source_label: entry.title, position_sec: 0 });
    const since = music()?.position_at;
    now += 10_000;
    await service.setVolume({ volume: 30 });
    expect(music()).toMatchObject({ volume: 30 });
    await service.transport({ command: "seek", position_sec: 90 });
    expect(music()).toMatchObject({ position_sec: 90 });
    expect(music()?.position_at).not.toBe(since);
    await service.setMode({ shuffle: true, repeat: "all" });
    expect(music()).toMatchObject({ shuffle: true, repeat: "all" });
  });

  it("leaves the end of a mute to a volume that can be heard", async () => {
    const backend = new SimulatedMusicBackend(() => now);
    await service.stop();
    await create(backend).start();
    await ready();
    const calls: string[] = [];
    vi.spyOn(backend, "setVolume").mockImplementation(async (v) => void calls.push(`volume ${v}`));
    vi.spyOn(backend, "setMuted").mockImplementation(async (m) => void calls.push(`muted ${m}`));
    await service.setVolume({ volume: 60, muted: false });
    await service.setVolume({ volume: 0, muted: true });
    await service.setVolume({ muted: false });
    expect(calls).toEqual(["volume 60", "volume 0", "muted true", "muted false"]);
  });

  it("remembers favourites and what was started, the latest first", async () => {
    await ready();
    await service.play(entry);
    await service.play({ kind: "song", id: "simulated-2", title: "Nachtzug" });
    await service.play({ kind: "song", id: entry.id });
    expect(service.library().recent.map((r) => r.title)).toEqual([entry.title, "Nachtzug"]);
    expect((await service.setFavorites([entry, entry])).favorites).toEqual([entry]);
    await service.stop();
    await create().start();
    expect(service.library()).toMatchObject({ favorites: [entry], recent: [{ id: entry.id }, { id: "simulated-2" }] });
  });

  it("reports why nothing plays after the answer", async () => {
    const backend = new SimulatedMusicBackend(() => now);
    await service.stop();
    await create(backend).start();
    await ready();
    backend.play = async () => {
      throw new Error("internal detail");
    };
    expect((await service.play(entry)).error).toBeNull();
    await vi.waitFor(() => expect(music()?.error).toBe("Die Musik-App ist nicht gestartet."));
  });

  it("pauses and lets go of the app when it is switched off", async () => {
    await ready();
    await service.play(entry);
    await settings.patch({ music: { enabled: false } });
    expect(music()).toMatchObject({ status: "off", state: "idle", title: null });
  });

  describe("an app that starts before the music was seen to play", () => {
    const unproven = async () => {
      const backend = new SimulatedMusicBackend(() => now);
      let changed = () => {};
      backend.connect = (onChange) => {
        changed = onChange;
      };
      await service.stop();
      await create(backend).start();
      await settings.patch({ music: { enabled: true } });
      backend.playback = { ...NO_PLAYBACK, state: "paused", unproven: true, title: "Nachtzug" };
      const transport = vi.spyOn(backend, "transport").mockResolvedValue();
      const report = (state: "playing" | "paused") => {
        backend.playback = { ...backend.playback, state, unproven: false };
        changed();
      };
      return { transport, report };
    };
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("silences it as soon as it does play, and lets it go on afterwards", async () => {
      const { transport, report } = await unproven();
      await service.hold();
      expect(transport).not.toHaveBeenCalled();
      report("playing");
      expect(transport.mock.calls).toEqual([["pause"]]);
      report("paused");
      service.release("auto");
      await vi.advanceTimersByTimeAsync(1000);
      expect(transport.mock.calls.at(-1)).toEqual(["play"]);
    });

    it("does not start music that never played", async () => {
      const { transport } = await unproven();
      await service.hold();
      service.release("auto");
      await vi.advanceTimersByTimeAsync(1000);
      expect(transport).not.toHaveBeenCalled();
    });
  });

  it("signs covers of the provider only", async () => {
    const backend = new SimulatedMusicBackend(() => now);
    Object.assign(backend, { artworkHosts: ["lh3.googleusercontent.com"] });
    await service.stop();
    await create(backend).start();
    await ready();
    backend.playback = { ...NO_PLAYBACK, state: "playing", title: "Nachtzug", artwork: COVER };
    await service.setVolume({ volume: 10 });
    expect(music()?.artwork_url).toMatch(/^\/img\/v1\/music\/[0-9a-f]{32}\?/);
    backend.playback = { ...backend.playback, artwork: "http://192.168.1.1/admin" };
    await service.setVolume({ volume: 11 });
    expect(music()?.artwork_url).toBeNull();
  });

  describe("API", () => {
    let api: DaemonApiServer;
    const createApi = (deps: object) => {
      api = new DaemonApiServer(
        { server: { host: "127.0.0.1", port: 0, auth_token: TOKEN } } as never,
        { state, mediaSigner: signer, imageProxy: proxy, ...deps } as never,
      );
    };
    const call = async (method: "GET" | "POST" | "PUT", route: string, payload?: object, token = TOKEN) => {
      const headers = { authorization: `Bearer ${token}`, host: "localhost" };
      const res = await api.app.inject({
        method,
        url: `/api/v1/music/${route}`,
        headers,
        ...(payload ? { payload } : {}),
      });
      return { status: res.statusCode, body: res.json() };
    };
    afterEach(() => api.stop());

    it("sets up, plays and searches", async () => {
      createApi({ music: service });
      expect(await call("POST", "transport", { command: "play" })).toMatchObject({
        status: 409,
        body: { error: "music_off", message: "Musik ist ausgeschaltet." },
      });
      expect((await call("POST", "setup")).status).toBe(200);
      await vi.waitFor(() => expect(music()?.status).toBe("ready"));
      const played = await call("POST", "play", entry);
      expect(musicStateResponseSchema.parse(played.body).music.title).toBe(entry.title);
      expect((await call("POST", "volume", { volume: 5 })).body.music.volume).toBe(5);
      expect((await call("POST", "mode", { repeat: "one" })).body.music.repeat).toBe("one");
      expect((await call("GET", "search?q=nachtzug")).body.items).toMatchObject([{ title: "Nachtzug" }]);
      expect((await call("GET", "playlists")).body.items).toMatchObject([
        { kind: "list", title: "Morgenroutine", artwork_url: null },
        { kind: "list", title: "Abendruhe" },
      ]);
      expect((await call("GET", "playlists?q=abend")).body.items).toMatchObject([{ title: "Abendruhe" }]);
      const saved = await call("PUT", "favorites", { favorites: [entry] });
      expect(musicLibraryResponseSchema.parse(saved.body).favorites).toEqual([entry]);
      for (const [route, body] of [
        ["transport", { command: "seek" }],
        ["volume", {}],
        ["mode", {}],
        ["play", { kind: "song", id: "../x" }],
      ] as const) {
        expect((await call("POST", route, body)).status, route).toBe(400);
      }
    });

    it("lets a phone control the music, but not set it up", async () => {
      const pairing = new PairingService({ store: new DeviceStore({ file: null }) });
      const { code } = pairing.start();
      const { token } = await pairing.complete({ code, device_name: "Handy" });
      createApi({ music: service, pairing });
      expect((await call("POST", "setup", {}, token)).status).toBe(403);
      await ready();
      expect((await call("POST", "play", entry, token)).status).toBe(200);
      expect((await call("GET", "library", undefined, token)).body.recent).toHaveLength(1);
    });

    it("is unavailable without the service", async () => {
      createApi({});
      expect(await call("GET", "library")).toMatchObject({ status: 503, body: { error: "music_unavailable" } });
    });
  });
});
