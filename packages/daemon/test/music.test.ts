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
  type PearApp,
  parsePearSearch,
  pearConfig,
  queueIndexOf,
  SettingsStore,
  SimulatedMusicBackend,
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
      if (route === "search") return void json({});
      res.writeHead(204).end();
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
  const until = (check: () => unknown) =>
    vi.waitFor(() => expect(check()).toBeTruthy(), { timeout: 3000, interval: 10 });
  const connected = async () => {
    await secrets.set("ytmusic.api_token", CLIENT);
    pear.clients = [CLIENT];
    pear.running = true;
    backend.connect(() => {});
    await until(() => backend.status === "ready");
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
    expect(backend.playback).toMatchObject({ state: "playing", title: "Nachtzug" });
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

  it("the latest wish wins", async () => {
    await connected();
    const first = backend.play({ kind: "list", id: "PLfirst" });
    const second = backend.play({ kind: "list", id: "PLsecond" });
    await Promise.all([first, second]);
    expect(pear.starts.at(-1)).toContain("PLsecond");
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
