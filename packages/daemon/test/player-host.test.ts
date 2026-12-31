import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDaemon, createDefaultWinHelper, type QouchPotatoDaemon } from "../src/bootstrap.js";
import { applyConfigDefaults, mpvConfigSchema, type QouchPotatoConfig } from "../src/config/index.js";
import { MemorySecretStore } from "../src/core/secret-store.js";
import { SettingsStore } from "../src/core/settings-store.js";
import { ProcessWinHelperClient, SimulatedWinHelper } from "../src/platform/win-helper-client.js";
import { routePermission } from "../src/security/pairing.js";
import type { ProcessExit, ProcessRunner } from "../src/services/app-manager.js";
import { JellyfinClient } from "../src/services/catalog/jellyfin-client.js";
import type { MediaTelemetryAdapter, MediaTelemetrySnapshot } from "../src/services/media-bridge.js";
import {
  buildMpvArgs,
  connectIpcSocket,
  matchMpvAudioDevice,
  PlayerHost,
  type PlayerHostOptions,
  type SocketConnector,
} from "../src/services/player-host.js";
import { createSimulatedMpv } from "../src/services/simulated-mpv.js";
import { FakeFfmpeg, JPEG, trickplayOf } from "./helpers/fake-ffmpeg.js";
import { defaultConfig, waitFor } from "./helpers/fakes.js";

const PAUSE_MS = 20 * 60_000;

// ---------------------------------------------------------------------------
// Mock mpv: a real Unix-domain socket (Windows: named pipe) speaking JSON-IPC
// ---------------------------------------------------------------------------

interface Command {
  command: unknown[];
  request_id: number;
}

/**
 * Where the mock really listens for an `--input-ipc-server` value. That follows the host running the tests, not the
 * platform the player under test is configured for: Node on Windows serves only named pipes, elsewhere only sockets.
 */
function listenPath(ipc: string, dir: string): string {
  const pipe = ipc.startsWith("\\\\");
  if (process.platform === "win32") return pipe ? ipc : `\\\\.\\pipe\\qp-test-${path.basename(ipc)}`;
  return pipe ? path.join(dir, `${ipc.split("\\").at(-1)}.sock`) : ipc;
}

class MockMpvInstance {
  readonly commands: unknown[][] = [];
  readonly properties: Record<string, unknown> = {
    pause: false,
    // No value before a file is loaded, like mpv itself.
    "time-pos": null,
    "track-list": [
      { id: 1, type: "video" },
      { id: 1, type: "audio", lang: "deu", codec: "truehd", "demux-channel-count": 8, selected: true },
      { id: 2, type: "audio", lang: "eng", codec: "ac3" },
      { id: 1, type: "sub", lang: "eng" },
    ],
    "audio-device-list": [
      { name: "wasapi/{11111111-1111-1111-1111-111111111111}", description: "Speakers (Realtek)" },
      {
        name: "wasapi/{22222222-2222-2222-2222-222222222222}",
        description: "LG TV SSCR2 (NVIDIA High Definition Audio)",
      },
    ],
  };
  private readonly observed = new Map<string, number>();
  private readonly listeners = new Set<(exit: ProcessExit) => void>();
  private readonly sockets = new Set<Socket>();
  private readonly server: Server;
  exited = false;
  killed = false;

  constructor(
    readonly executable: string,
    readonly args: string[],
    readonly socketPath: string,
    readonly pid: number,
  ) {
    this.server = createServer((socket) => {
      this.sockets.add(socket);
      let buffer = "";
      socket.setEncoding("utf8");
      socket.on("error", () => {});
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
          this.handle(JSON.parse(buffer.slice(0, nl)) as Command);
          buffer = buffer.slice(nl + 1);
        }
      });
    });
    this.server.listen(socketPath);
  }

  /** Names of the commands, `set_property` with its property. */
  get log(): string[] {
    return this.commands.map((c) =>
      c[0] === "set_property" ? `set ${c[1]}` : String(c[0] ?? (c as unknown as { name: string }).name),
    );
  }

  onExit(listener: (exit: ProcessExit) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  send(message: object): void {
    for (const socket of this.sockets) socket.write(`${JSON.stringify(message)}\n`);
  }

  property(name: string, data: unknown): void {
    this.properties[name] = data;
    const id = this.observed.get(name);
    if (id !== undefined) this.send({ event: "property-change", id, name, data });
  }

  /** Drops the IPC connection without exiting. */
  disconnect(): void {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    this.observed.clear();
  }

  exit(code: number | null = 0): void {
    if (this.exited) return;
    this.exited = true;
    this.disconnect();
    this.server.close();
    for (const listener of [...this.listeners]) listener({ code, signal: null });
  }

  private handle({ command, request_id }: Command): void {
    this.commands.push(command);
    // Commands with named arguments are an object.
    const [name, first, second] = Array.isArray(command) ? command : [];
    this.send({ request_id, error: "success", data: name === "get_property" ? this.properties[String(first)] : null });
    if (name === "observe_property") {
      this.observed.set(String(second), Number(first));
      this.property(String(second), this.properties[String(second)] ?? null);
    } else if (name === "set_property") {
      this.property(String(first), second);
    } else if (name === "cycle") {
      this.property("pause", !this.properties["pause"]);
    } else if (name === "seek") {
      this.send({ event: "seek" });
      this.property("time-pos", first);
      this.send({ event: "playback-restart" });
    } else if (name === "quit") {
      setImmediate(() => this.exit(0));
    }
  }
}

class MockMpv {
  readonly instances: MockMpvInstance[] = [];
  private readonly paths = new Map<string, string>();
  failSpawn = false;

  constructor(private readonly dir: string) {}

  get last(): MockMpvInstance {
    return this.instances.at(-1) as MockMpvInstance;
  }

  readonly spawner: ProcessRunner = {
    spawn: (command, args) => {
      if (this.failSpawn) throw new Error("spawn mpv ENOENT");
      const ipc = args.find((a) => a.startsWith("--input-ipc-server="))!.split("=")[1]!;
      const socketPath = listenPath(ipc, this.dir);
      this.paths.set(ipc, socketPath);
      const instance = new MockMpvInstance(command, [...args], socketPath, 7000 + this.instances.length);
      this.instances.push(instance);
      return {
        pid: instance.pid,
        kill: () => {
          instance.killed = true;
          instance.exit(null);
        },
        onExit: (listener) => instance.onExit(listener),
      };
    },
  };

  readonly connector: SocketConnector = (ipc) => connectIpcSocket(this.paths.get(ipc) ?? ipc);

  close(): void {
    for (const instance of this.instances) instance.exit(0);
  }
}

class ManualTimers {
  private next = 0;
  readonly pending = new Map<number, { callback: () => void; ms: number }>();
  setTimeout = (callback: () => void, ms: number): number => {
    this.pending.set(++this.next, { callback, ms });
    return this.next;
  };
  clearTimeout = (handle: unknown): void => {
    this.pending.delete(handle as number);
  };
  has(ms: number): boolean {
    return [...this.pending.values()].some((t) => t.ms === ms);
  }
  fire(ms: number): void {
    for (const [id, timer] of [...this.pending]) {
      if (timer.ms !== ms) continue;
      this.pending.delete(id);
      timer.callback();
    }
  }
}

let dir: string;
let mpv: MockMpv;
let timers: ManualTimers;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "qp-pl-"));
  mpv = new MockMpv(dir);
  timers = new ManualTimers();
});

afterEach(() => {
  mpv.close();
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// PlayerHost on its own
// ---------------------------------------------------------------------------

const mpvConfig = (patch: object = {}) => mpvConfigSchema.parse(patch);

function host(options: Partial<PlayerHostOptions> = {}): PlayerHost {
  return new PlayerHost({
    config: mpvConfig(),
    stateDir: path.join(dir, "state"),
    platform: "linux",
    processSpawner: mpv.spawner,
    socketConnector: mpv.connector,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    quitGraceMs: 200,
    ...options,
  });
}

describe("config player.mpv", () => {
  it("defaults the whole section for old configs", () => {
    const { player: _player, ...old } = defaultConfig();
    expect(applyConfigDefaults(old).player.mpv).toMatchObject({
      executable: "mpv",
      d3d11_adapter: "auto",
      paused_timeout_min: 20,
      extra_args: [],
    });
    expect(defaultConfig().player.mpv).toEqual(mpvConfig());
  });

  it.each([
    "--input-ipc-server=x",
    "--script=evil.lua",
    "--scripts-append=evil.lua",
    "--script-opts=ytdl_hook-ytdl_path=calc",
    "--http-header-fields=X:1",
    "--http-header-fields-append=X:1",
    "--log-file=out.log",
    "--ytdl=yes",
    "--include=other.conf",
    "--no-terminal",
    "--sub-files=x.srt",
    "--sub-ass-style-overrides=http://host",
    "--vf=a;calc",
    "--speed=$(calc)",
    "--title=a b",
    "-script=x",
    "movie.mkv",
  ])("rejects the extra argument %s", (arg) => {
    expect(mpvConfigSchema.safeParse({ extra_args: [arg] }).success).toBe(false);
  });

  it("accepts harmless options", () => {
    const extra_args = ["--volume-max=130", "--sub-auto=fuzzy", "--deband"];
    expect(mpvConfig({ extra_args }).extra_args).toEqual(extra_args);
  });

  it("builds Linux arguments without Windows-only options", () => {
    const args = buildMpvArgs(mpvConfig(), { ipcPath: "/s", platform: "linux", d3d11Adapter: "X" });
    expect(args).toContain("--ytdl=no");
    expect(args.some((a) => a.startsWith("--gpu-api") || a.startsWith("--d3d11-adapter"))).toBe(false);
  });
});

describe("PlayerHost", () => {
  it("sends the headers over IPC before loadfile and never on the command line", async () => {
    const secret = randomUUID();
    const player = host();
    await player.play({ url: "http://jf/Videos/1/stream", httpHeaders: [`Authorization: ${secret}`], startSec: 90 });
    const instance = mpv.last;
    expect(instance.args.join(" ")).not.toContain(secret);
    expect(instance.args.join(" ")).not.toContain("http-header-fields");
    expect(instance.args.join(" ")).not.toContain("http://jf");
    expect(instance.args).toEqual(expect.arrayContaining(["--fs", "--idle=yes", "--keep-open=no", "--no-terminal"]));
    const headers = instance.log.indexOf("set http-header-fields");
    expect(headers).toBeGreaterThanOrEqual(0);
    expect(headers).toBeLessThan(instance.log.indexOf("loadfile"));
    expect(instance.commands[headers]).toEqual(["set_property", "http-header-fields", [`Authorization: ${secret}`]]);
    expect(instance.commands).toContainEqual(["set_property", "start", "90"]);
    await player.dispose();
    expect(instance.log).toContain("quit");
    expect(instance.killed).toBe(false);
    expect(existsSync(instance.socketPath)).toBe(false);
  });

  it("removes stale sockets", async () => {
    mkdirSync(path.join(dir, "state"));
    const stale = path.join(dir, "state", "mpv-0123456789abcdef.sock");
    writeFileSync(stale, "");
    const player = host();
    await player.play({ url: "http://jf/a" });
    expect(existsSync(stale)).toBe(false);
    await player.dispose();
  });

  it("picks the GPU and the HDMI output of the TV (dual GPU)", async () => {
    const display = { attachedToDesktop: true, width: 3840, height: 2160 };
    const winHelper = new SimulatedWinHelper({
      displays: [
        { ...display, deviceName: "D1", adapterName: "Intel(R) UHD Graphics", monitorName: "Dell", primary: true },
        { ...display, deviceName: "D2", adapterName: "NVIDIA GeForce RTX", monitorName: "LG TV SSCR2", primary: false },
      ],
      audioEndpoints: [
        { id: "waveout:0", name: "Speakers (Realtek)", flow: "render", isDefault: true },
        // winmm cuts the name off.
        { id: "waveout:1", name: "LG TV SSCR2 (NVIDIA High Defin", flow: "render" },
      ],
    });
    const player = host({ platform: "win32", winHelper });
    await player.play({ url: "http://jf/a" });
    const { args, commands, log } = mpv.last;
    expect(args).toEqual(
      expect.arrayContaining([
        "--gpu-api=d3d11",
        "--d3d11-adapter=NVIDIA GeForce RTX",
        "--hwdec=d3d11va",
        "--vo=gpu-next",
        "--target-colorspace-hint=yes",
        "--audio-exclusive=yes",
        "--audio-spdif=ac3,eac3,dts,dts-hd,truehd",
      ]),
    );
    expect(args.find((a) => a.startsWith("--input-ipc-server="))).toMatch(/\\\\\.\\pipe\\qp-mpv-[0-9a-f]{16}$/);
    expect(commands).toContainEqual(["set_property", "audio-device", "wasapi/{22222222-2222-2222-2222-222222222222}"]);
    expect(log.indexOf("set audio-device")).toBeLessThan(log.indexOf("loadfile"));
    await player.dispose();
  });

  it("plays without a helper answer and matches devices by GUID", async () => {
    const winHelper = {
      getDisplayTopology: () => Promise.reject(new Error("helper gone")),
      getAudioEndpoints: () => Promise.reject(new Error("helper gone")),
    };
    const warn = vi.fn();
    const player = host({ platform: "win32", winHelper, log: { warn } });
    await player.play({ url: "http://jf/a" });
    expect(mpv.last.args.some((a) => a.startsWith("--d3d11-adapter"))).toBe(false);
    expect(warn).toHaveBeenCalledTimes(2);
    await player.dispose();
    const guid = "{ABCDEF01-2345-6789-ABCD-EF0123456789}";
    const list = [{ name: `wasapi/${guid.toLowerCase()}`, description: "TV" }];
    const endpoint = { id: `{0.0.0.00000000}.${guid}`, name: "other", flow: "render" };
    expect(matchMpvAudioDevice(list, endpoint)).toBe(`wasapi/${guid.toLowerCase()}`);
  });

  it("lists and switches tracks", async () => {
    const player = host();
    expect(player.getTracks()).toEqual({ active: false, tracks: [] });
    await expect(player.selectTrack({ kind: "audio", id: 1 })).rejects.toMatchObject({ code: "not_active" });
    await player.play({ url: "http://jf/a" });
    expect(player.getTracks().tracks.map((t) => [t.kind, t.id, t.channels, t.selected])).toEqual([
      ["video", 1, null, false],
      ["audio", 1, 8, true],
      ["audio", 2, null, false],
      ["sub", 1, null, false],
    ]);
    await player.selectTrack({ kind: "sub", id: "no" });
    await player.selectTrack({ kind: "audio", id: 2 });
    expect(mpv.last.commands).toContainEqual(["set_property", "sid", "no"]);
    expect(mpv.last.commands).toContainEqual(["set_property", "aid", 2]);
    await expect(player.selectTrack({ kind: "sub", id: 9 })).rejects.toMatchObject({ code: "invalid_track" });
    await player.dispose();
  });

  const messages = (instance: MockMpvInstance): string[] =>
    instance.commands.filter((c) => c[0] === "show-text").map((c) => String(c[1]));
  const press = (instance: MockMpvInstance, action: string): void =>
    instance.send({ event: "client-message", args: ["qp-tracks", action] });

  it("opens a track menu on OK and switches with the remote keys", async () => {
    const player = host();
    await player.play({ url: "http://jf/a" });
    const instance = mpv.last;
    expect(instance.commands).toContainEqual(["keybind", "ENTER", "script-message qp-tracks open"]);
    for (const key of ["ESC", "BS", "GO_BACK", "STOP"]) {
      expect(instance.commands).toContainEqual(["keybind", key, "quit"]);
    }

    press(instance, "open");
    await waitFor(() => messages(instance).length === 1);
    expect(instance.log).toEqual(expect.arrayContaining(["define-section", "enable-section"]));
    expect(messages(instance)[0]).toContain("► ● Deutsch · 7.1 · TRUEHD");
    expect(messages(instance)[0]).toContain("● Aus");

    press(instance, "down");
    press(instance, "select");
    await waitFor(() => instance.log.includes("set aid"));
    expect(instance.commands).toContainEqual(["set_property", "aid", 2]);
    await waitFor(() => player.getTracks().tracks.find((t) => t.kind === "audio" && t.selected)?.id === 2);

    press(instance, "close");
    await waitFor(() => instance.log.includes("disable-section"));
    await new Promise((r) => setTimeout(r, 20));
    // A late key of the closed menu does nothing.
    const before = instance.commands.length;
    press(instance, "select");
    press(instance, "down");
    await new Promise((r) => setTimeout(r, 20));
    expect(instance.commands).toHaveLength(before);
    await player.dispose();
  });

  it("closes an unused track menu", async () => {
    const player = host();
    await player.play({ url: "http://jf/a" });
    press(mpv.last, "open");
    await waitFor(() => timers.has(20_000));
    timers.fire(20_000);
    await waitFor(() => mpv.last.log.includes("disable-section"));
    await player.dispose();
  });

  it("follows the selection of mpv itself and ignores cover art", async () => {
    const player = host();
    await player.play({ url: "http://jf/a" });
    mpv.last.property("track-list", [
      { id: 1, type: "video", selected: true },
      { id: 2, type: "video", albumart: true },
      { id: 1, type: "sub", lang: "ger" },
    ]);
    await waitFor(() => player.getTracks().tracks.length === 2);
    const subOn = () => player.getTracks().tracks.some((t) => t.kind === "sub" && t.selected);
    mpv.last.property("sid", 1);
    await waitFor(subOn);
    mpv.last.property("sid", false);
    await waitFor(() => !subOn());
    expect((await player.poll())?.tracks).toHaveLength(2);
    await expect(player.selectTrack({ kind: "video", id: "no" })).rejects.toMatchObject({ code: "invalid_track" });
    await player.selectTrack({ kind: "video", id: 1 });
    expect(mpv.last.commands).toContainEqual(["set_property", "vid", 1]);
    await player.dispose();
  });

  it("adds subtitle files once the stream is loaded and points to the menu", async () => {
    const player = host();
    const subtitle = { url: "http://jf/sub.srt", title: null, lang: "ger" };
    await player.play({ url: "http://jf/a", externalSubtitles: [subtitle] });
    expect(mpv.last.log).not.toContain("sub-add");
    mpv.last.send({ event: "file-loaded" });
    await waitFor(() => messages(mpv.last).includes("OK: Ton & Untertitel"));
    expect(mpv.last.commands).toContainEqual(["sub-add", subtitle.url, "auto", "", "ger"]);
    await player.dispose();
  });

  it("preselects tracks before loading and selects a subtitle file afterwards", async () => {
    const player = host();
    const subtitle = { url: "http://jf/sub.srt", title: null, lang: "ger", select: true };
    await player.play({ url: "http://jf/a", tracks: { audio: 2, subtitle: "no" }, externalSubtitles: [subtitle] });
    const { commands } = mpv.last;
    const at = (name: string, arg?: string) => commands.findIndex((c) => c[0] === name && (!arg || c[1] === arg));
    expect(commands).toContainEqual(["set_property", "aid", 2]);
    expect(commands).toContainEqual(["set_property", "sid", "no"]);
    expect(at("set_property", "aid")).toBeLessThan(at("loadfile"));
    expect(at("set_property", "sid")).toBeLessThan(at("loadfile"));
    mpv.last.send({ event: "file-loaded" });
    await waitFor(() => mpv.last.log.includes("sub-add"));
    expect(commands).toContainEqual(["sub-add", subtitle.url, "select", "", "ger"]);
    await player.dispose();
  });

  it("stops after 20 minutes of pause and keeps the position", async () => {
    const inhibitors: boolean[] = [];
    let now = 0;
    const onEnded = vi.fn();
    const onTimeout = vi.fn();
    const player = host({ activity: { setInhibitor: (_kind, active) => inhibitors.push(active) }, now: () => now });
    player.on("pause_timeout", onTimeout);
    await player.play({ url: "http://jf/a", listener: { onEnded } });
    expect(inhibitors).toEqual([true]);
    const instance = mpv.last;
    instance.property("time-pos", 1234.6);
    instance.property("pause", true);
    await waitFor(() => timers.has(PAUSE_MS));
    now = 60_000;
    expect(player.status()).toMatchObject({ paused: true, pausedForSec: 60 });
    // Resuming disarms the guard.
    instance.property("pause", false);
    await waitFor(() => !timers.has(PAUSE_MS));
    instance.property("pause", true);
    await waitFor(() => timers.has(PAUSE_MS));
    expect(player.active).toBe(true);
    expect(inhibitors).toEqual([true]);

    timers.fire(PAUSE_MS);
    await waitFor(() => onEnded.mock.calls.length === 1);
    expect(onTimeout).toHaveBeenCalledWith({ position_sec: 1234, item_id: null });
    expect(onEnded.mock.calls[0]?.[0]).toMatchObject({ reason: "pause_timeout", positionSec: 1234.6 });
    expect(instance.exited).toBe(true);
    expect(inhibitors).toEqual([true, false]);
    expect(await player.poll()).toBeNull();
  });

  it("reconnects when only the socket drops, and ends when mpv dies", async () => {
    const onEnded = vi.fn();
    const player = host();
    await player.play({ url: "http://jf/a", listener: { onEnded } });
    const instance = mpv.last;
    const observed = () => instance.log.filter((c) => c === "observe_property").length;
    const before = observed();
    instance.disconnect();
    await waitFor(() => observed() === before * 2);
    expect(player.active).toBe(true);
    instance.exit(1);
    await waitFor(() => onEnded.mock.calls.length === 1);
    expect(onEnded.mock.calls[0]?.[0]).toMatchObject({ reason: "error" });
    expect(player.active).toBe(false);
  });

  it("runs against the simulated mpv of --simulate", async () => {
    const simulated = createSimulatedMpv();
    const player = host(simulated);
    const onStatus = vi.fn();
    await player.play({ url: "http://jf/a", startSec: 30, listener: { onStatus } });
    expect(await player.poll()).toMatchObject({ state: "playing", position_sec: 30 });
    await player.sendTransport("play_pause");
    await waitFor(() => player.status()?.paused === true);
    await player.seek(200);
    await waitFor(() => player.status()?.positionSec === 200);
    expect(onStatus.mock.calls.map((c) => c[1])).toEqual(["pause", "seek"]);
    await player.sendTransport("stop");
    expect(player.active).toBe(false);
  });

  it("reports a player that cannot start", async () => {
    mpv.failSpawn = true;
    const player = host();
    await expect(player.play({ url: "http://jf/a" })).rejects.toMatchObject({ code: "player_unavailable" });
    expect(player.active).toBe(false);
  });
});

describe("createDefaultWinHelper", () => {
  const base = { installDir: "C:\\Program Files\\QouchPotato", platform: "win32" as const, simulate: false };

  it("falls back safely when the helper is absent or broken", () => {
    const warn = vi.fn();
    expect(createDefaultWinHelper({ ...base, log: { warn }, exists: () => false })).toBeNull();
    const create = () => {
      throw new Error("boom");
    };
    expect(createDefaultWinHelper({ ...base, log: { warn }, exists: () => true, create })).toBeNull();
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("instantiates the process client for the installed helper only on native Windows", () => {
    const exists = vi.fn(() => true);
    const log = { warn: vi.fn() };
    expect(createDefaultWinHelper({ ...base, log, exists })).toBeInstanceOf(ProcessWinHelperClient);
    expect(exists).toHaveBeenCalledWith("C:\\Program Files\\QouchPotato\\bin\\qp-winhelper.exe");
    expect(createDefaultWinHelper({ ...base, simulate: true, log, exists })).toBeNull();
    expect(createDefaultWinHelper({ ...base, platform: "linux", log, exists })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// End to end: daemon + fake Jellyfin + mock mpv
// ---------------------------------------------------------------------------

interface Seen {
  method: string;
  url: string;
  authorization: string;
  body: Record<string, unknown> | undefined;
}

class FakeJellyfin {
  readonly app = Fastify();
  readonly requests: Seen[] = [];
  readonly tokens = new Map<string, string>();
  url = "";
  segments: object[] | null = null;
  streams: object[] = [];
  /** `true`: items have trickplay data. */
  trickplay = false;
  /** The sheets are answered with 404. */
  noSheets = false;

  async start(): Promise<void> {
    const { app } = this;
    app.addHook("preHandler", async (req) => {
      this.requests.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization ?? "",
        body: req.body as Record<string, unknown> | undefined,
      });
    });
    app.post("/Users/AuthenticateByName", async (req) => {
      const { Username } = req.body as { Username: string };
      const token = randomUUID();
      this.tokens.set(Username, token);
      return { AccessToken: token, User: { Id: `u-${Username}`, Name: Username } };
    });
    app.get("/Items/:id", async (req, reply) => {
      const { id } = req.params as { id: string };
      if (id === "missing") return reply.code(404).send();
      return {
        Id: id,
        Name: "Pilot",
        Type: "Episode",
        SeriesName: "The Show",
        SeriesId: "s1",
        SeriesPrimaryImageTag: "sp",
        RunTimeTicks: 36_000_000_000,
        MediaSources: [{ Id: `src${id}` }],
        MediaStreams: this.streams,
        UserData: { PlaybackPositionTicks: 600_000_000 },
        ...(this.trickplay ? { Trickplay: trickplayOf(`src${id}`) } : {}),
      };
    });
    app.get("/Videos/:id/Trickplay/:width/:file", async (_req, reply) =>
      this.noSheets ? reply.code(404).send() : reply.type("image/jpeg").send(Buffer.from(JPEG)),
    );
    for (const route of ["/Sessions/Playing", "/Sessions/Playing/Progress", "/Sessions/Playing/Stopped"]) {
      app.post(route, async (_req, reply) => reply.code(204).send());
    }
    app.get("/MediaSegments/:id", async (_req, reply) =>
      this.segments ? { Items: this.segments } : reply.code(404).send(),
    );
    this.url = await app.listen({ host: "127.0.0.1", port: 0 });
  }

  reports(suffix = ""): Seen[] {
    return this.requests.filter((r) => r.url === `/Sessions/Playing${suffix}`);
  }

  get raw(): string {
    return JSON.stringify(this.requests);
  }
}

describe("daemon playback", () => {
  const API_TOKEN = `t-${randomUUID()}`;
  let fake: FakeJellyfin;
  let daemon: QouchPotatoDaemon;
  let secrets: MemorySecretStore;
  let smtc: MediaTelemetrySnapshot | null;
  let warnings: string[];
  let ffmpeg: FakeFfmpeg;

  const smtcAdapter: MediaTelemetryAdapter = {
    name: "smtc",
    poll: async () => smtc,
    sendTransport: async () => true,
  };

  async function startDaemon(mutate?: (c: QouchPotatoConfig) => void, settingsFile = "settings.json"): Promise<void> {
    const config = defaultConfig();
    config.server.host = "127.0.0.1";
    config.server.port = 0;
    config.server.auth_token = API_TOKEN;
    config.cec.enabled = false;
    config.jellyfin.enabled = true;
    config.jellyfin.server_url = fake.url;
    mutate?.(config);
    daemon = createDaemon({
      config,
      simulate: true,
      autoLaunch: false,
      dataDir: dir,
      secretStore: secrets,
      settingsStore: new SettingsStore({ file: path.join(dir, settingsFile), debounceMs: 0 }),
      jellyfinFetch: fetch,
      jellyfinWebSocket: null,
      playerTools: ffmpeg,
      mediaAdapters: [smtcAdapter],
      logger: { info: () => {}, warn: (m) => warnings.push(m), error: (m) => warnings.push(m) },
      playerOptions: {
        processSpawner: mpv.spawner,
        socketConnector: mpv.connector,
        platform: "linux",
        setTimeout: timers.setTimeout,
        clearTimeout: timers.clearTimeout,
        quitGraceMs: 200,
      },
    });
    await daemon.start();
  }

  const call = (method: "GET" | "POST" | "PATCH", url: string, body?: object) =>
    daemon.api.app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${API_TOKEN}` },
      ...(body ? { payload: body } : {}),
    });

  async function login(user: string): Promise<string> {
    const res = await call("POST", "/api/v1/jellyfin/profiles/login", { username: user, password: "x", name: user });
    expect(res.statusCode).toBe(200);
    return res.json().account.id as string;
  }

  const play = (profile: string, id = "jf:e1") => call("POST", "/api/v1/catalog/play", { id, profile });
  const state = () => daemon.state.getState();
  const inhibited = () => daemon.activity.getSnapshot().hard_inhibitors.some((h) => h.kind === "foreground_media");

  beforeEach(async () => {
    fake = new FakeJellyfin();
    await fake.start();
    secrets = new MemorySecretStore();
    smtc = null;
    warnings = [];
    ffmpeg = new FakeFfmpeg();
  });

  afterEach(async () => {
    await daemon?.stop();
    await fake.app.close();
  });

  it("passes the chosen streams to mpv, unless they were picked for another item", async () => {
    fake.streams = [
      { Type: "Audio", Index: 1 },
      { Type: "Audio", Index: 2 },
      { Type: "Subtitle", Index: 3 },
      { Type: "Subtitle", Index: 4, IsExternal: true, Codec: "srt", Language: "ger" },
    ];
    await startDaemon();
    const alice = await login("alice");
    const start = async (extra: object) => {
      const res = await call("POST", "/api/v1/catalog/play", { id: "jf:e1", profile: alice, ...extra });
      expect(res.statusCode).toBe(200);
      const set = (property: string) =>
        mpv.last.commands.find((c) => c[0] === "set_property" && c[1] === property)?.[2];
      return [set("aid"), set("sid")];
    };

    expect(await start({})).toEqual([1, "no"]);
    expect(await start({ audio_track_index: 2, subtitle_track_index: 3 })).toEqual([2, 1]);
    expect(await start({ audio_track_index: 2, media_item_id: "jf:other" })).toEqual([1, "no"]);
    expect(await start({ subtitle_track_index: 4, media_item_id: "jf:e1" })).toEqual([1, "no"]);
    mpv.last.send({ event: "file-loaded" });
    await waitFor(() => mpv.last.log.includes("sub-add"));
    const url = `${fake.url}/Videos/e1/srce1/Subtitles/4/Stream.srt`;
    expect(mpv.last.commands).toContainEqual(["sub-add", url, "select", "", "ger"]);
  });

  it("plays with the chosen account, feeds state.media and reports to Jellyfin", async () => {
    await startDaemon();
    await login("alice");
    const bob = await login("bob");
    const invalidate = vi.spyOn(daemon.catalog, "invalidate");
    smtc = {
      state: "playing",
      title: "Other",
      artist_or_series: null,
      position_sec: 1,
      duration_sec: 9,
      source: "smtc",
    };

    const res = await play(bob);
    expect(res.json()).toMatchObject({ ok: true, started: true, player: "qp_mpv" });
    const instance = mpv.last;
    const token = fake.tokens.get("bob") as string;

    expect(instance.args.join(" ")).not.toContain(token);
    expect(instance.log.indexOf("set http-header-fields")).toBeLessThan(instance.log.indexOf("loadfile"));
    const headers = instance.commands.find((c) => c[1] === "http-header-fields")?.[2] as string[];
    expect(headers[0]).toMatch(new RegExp(`^Authorization: MediaBrowser .*Token="${token}"`));
    expect(instance.commands.find((c) => c[0] === "loadfile")?.[1]).toBe(
      `${fake.url}/Videos/e1/stream?static=true&mediaSourceId=srce1`,
    );

    await waitFor(() => state().media.source === "mpv");
    expect(state().active_app).toBe("jellyfin");
    expect(state().media).toMatchObject({
      state: "playing",
      title: "Pilot",
      artist_or_series: "The Show",
      item_id: "jf:e1",
      account_id: bob,
      duration_sec: 3600,
    });
    expect(state().media.artwork_url).toMatch(/^\/img\/v1\/jf\/s1~Primary~sp\?exp=\d+&sig=/);
    expect(inhibited()).toBe(true);

    await waitFor(() => fake.reports().length === 1);
    expect(fake.reports()[0]?.body).toMatchObject({ ItemId: "e1", MediaSourceId: "srce1", PositionTicks: 600_000_000 });

    instance.property("time-pos", 70);
    await waitFor(() => daemon.player.status()?.positionSec === 70);
    timers.fire(10_000);
    await waitFor(() => fake.reports("/Progress").length === 1);
    expect(fake.reports("/Progress")[0]?.body).toMatchObject({ PositionTicks: 700_000_000, IsPaused: false });
    expect(timers.has(10_000)).toBe(true);

    // Transport goes to mpv, not to the SMTC session; pause and seek are reported at once.
    expect((await call("POST", "/api/v1/media/transport", { action: "pause" })).json()).toMatchObject({ via: "media" });
    await waitFor(() => state().media.state === "paused");
    expect(inhibited()).toBe(true);
    await waitFor(() => fake.reports("/Progress").some((r) => r.body?.["IsPaused"] === true));
    await call("POST", "/api/v1/media/transport", { action: "toggle" });
    await waitFor(() => state().media.state === "playing");
    await call("POST", "/api/v1/media/transport", { action: "seek", position_s: 100 });
    await waitFor(() => fake.reports("/Progress").some((r) => r.body?.["PositionTicks"] === 1_000_000_000));
    await call("POST", "/api/v1/media/transport", { action: "play" });
    expect(instance.commands).toContainEqual(["set_property", "pause", false]);

    const tracks = (await call("GET", "/api/v1/player/tracks")).json();
    expect(tracks).toMatchObject({ ok: true, active: true });
    expect(tracks.tracks).toHaveLength(4);
    expect((await call("POST", "/api/v1/player/tracks", { kind: "audio", id: 2 })).statusCode).toBe(200);
    expect((await call("POST", "/api/v1/player/tracks", { kind: "video", id: "no" })).statusCode).toBe(400);

    const overlay = (body: object) => call("POST", "/api/v1/player/overlay/action", body);
    expect((await call("GET", "/api/v1/player/overlay/state")).json()).toMatchObject({
      ok: true,
      active: true,
      title: "Pilot",
      seriesTitle: "The Show",
    });
    expect((await overlay({ type: "set_speed", speed: 1.5 })).statusCode).toBe(200);
    expect(instance.commands).toContainEqual(["set_property", "speed", 1.5]);
    expect((await overlay({ type: "set_speed", speed: 1 })).statusCode).toBe(200);
    const sent = instance.commands.length;
    expect((await overlay({ type: "select_track", kind: "audio", id: 99 })).statusCode).toBeGreaterThanOrEqual(400);
    expect(instance.commands).toHaveLength(sent);

    smtc = null;
    expect((await call("POST", "/api/v1/media/transport", { action: "stop" })).statusCode).toBe(200);
    await waitFor(() => fake.reports("/Stopped").length === 1 && state().active_app === "launcher");
    await waitFor(() => state().media.state === "idle");
    expect(state().media).toMatchObject({ item_id: null, artwork_url: null, account_id: null, source: "none" });
    expect(inhibited()).toBe(false);
    await waitFor(() => invalidate.mock.calls.some(([p]) => p?.profile === bob));

    // Only bob's token was ever used for the playback.
    const playback = fake.requests.filter((r) => /Sessions|MediaSegments/.test(r.url));
    expect(playback.every((r) => r.authorization.includes(token))).toBe(true);
    expect((await call("GET", "/api/v1/player/tracks")).json()).toEqual({ ok: true, active: false, tracks: [] });
    expect((await call("POST", "/api/v1/player/tracks", { kind: "audio", id: 1 })).statusCode).toBe(409);
    expect((await call("GET", "/api/v1/player/overlay/state")).json()).toEqual({ ok: true, active: false });
    expect((await overlay({ type: "play_pause" })).statusCode).toBe(409);
    expect(warnings.join("\n")).not.toContain(token);
    expect(routePermission("GET", "/api/v1/player/tracks")).toBe("state.read");
    expect(routePermission("POST", "/api/v1/player/tracks")).toBe("input");
  });

  const trickplayDir = () => path.join(dir, "cache", "trickplay");
  const sheets = () => fake.requests.filter((r) => r.url.includes("/Trickplay/"));
  const seekKey = (action: string) => mpv.last.send({ event: "client-message", args: ["qp-seek", action] });
  const has = (...words: unknown[]) => mpv.last.commands.some((c) => words.every((w, i) => c[i] === w));

  it("previews the target while seeking and removes the files afterwards", async () => {
    fake.trickplay = true;
    mkdirSync(path.join(trickplayDir(), "tp-crashed"), { recursive: true });
    await startDaemon();
    expect(existsSync(path.join(trickplayDir(), "tp-crashed"))).toBe(false);
    const alice = await login("alice");
    expect((await play(alice)).statusCode).toBe(200);
    await waitFor(() => has("enable-section", "qp-seek"));
    const token = fake.tokens.get("alice") as string;
    expect(sheets()[0]?.url).toBe("/Videos/e1/Trickplay/320/0.jpg?mediaSourceId=srce1");
    expect(sheets().every((r) => r.authorization.includes(token))).toBe(true);
    expect(ffmpeg.runs[0]?.args.join(" ")).not.toContain(token);

    mpv.last.property("time-pos", 600);
    await waitFor(() => daemon.player.status()?.positionSec === 600);
    seekKey("forward");
    await waitFor(() => mpv.last.log.includes("overlay-add"));
    expect(mpv.last.commands.some((c) => c[0] === "seek")).toBe(false);
    seekKey("confirm");
    await waitFor(() => has("seek", 610, "absolute"));
    expect(has("overlay-remove", 0)).toBe(true);
    expect(has("disable-section", "qp-seek-open")).toBe(true);

    // A new connection has no sections.
    const arms = () => mpv.last.commands.filter((c) => c[0] === "enable-section" && c[1] === "qp-seek").length;
    mpv.last.disconnect();
    await waitFor(() => arms() === 2);

    expect(readdirSync(trickplayDir())).toHaveLength(1);
    await call("POST", "/api/v1/media/transport", { action: "stop" });
    await waitFor(() => readdirSync(trickplayDir()).length === 0);
    expect(warnings.join("\n")).not.toContain(token);
  });

  it.each([
    ["without trickplay data", () => {}],
    [
      "without ffmpeg",
      () => {
        fake.trickplay = true;
        ffmpeg.installed = false;
      },
    ],
    [
      "if ffmpeg fails",
      () => {
        fake.trickplay = true;
        ffmpeg.code = 1;
      },
    ],
    [
      "if the pictures cannot be loaded",
      () => {
        fake.trickplay = true;
        fake.noSheets = true;
      },
    ],
  ])("leaves seeking to mpv %s", async (_name, arrange) => {
    arrange();
    await startDaemon();
    expect((await play(await login("alice"))).statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 100));
    const bound = mpv.last.commands.filter((c) => c[0] === "define-section" || c[0] === "keybind");
    expect(bound.map((c) => c[1])).not.toContain("qp-seek");
    expect(bound.map((c) => c[1])).not.toContain("LEFT");
    expect(bound.map((c) => c[1])).not.toContain("RIGHT");
    await call("POST", "/api/v1/media/transport", { action: "stop" });
    await waitFor(() => fake.reports("/Stopped").length === 1);
  });

  it("offers the intro skip and ends at EOF with the last position", async () => {
    await startDaemon();
    const alice = await login("alice");
    fake.segments = [{ Type: "Intro", StartTicks: 0, EndTicks: 900_000_000 }];
    await play(alice);
    await waitFor(() => fake.requests.some((r) => r.url === "/MediaSegments/e1"));
    mpv.last.property("time-pos", 3599);
    await waitFor(() => daemon.player.status()?.positionSec === 3599);
    mpv.last.property("time-pos", null);
    mpv.last.send({ event: "end-file", reason: "eof" });
    await waitFor(() => fake.reports("/Stopped").length === 1 && state().active_app === "launcher");
    expect(fake.reports("/Stopped")[0]?.body?.["PositionTicks"]).toBe(35_990_000_000);
    expect(timers.has(10_000)).toBe(false);
  });

  it("returns to the launcher after the pause guard and reports the position", async () => {
    await startDaemon();
    await play(await login("alice"));
    mpv.last.property("time-pos", 300);
    mpv.last.property("pause", true);
    await waitFor(() => timers.has(PAUSE_MS));
    timers.fire(PAUSE_MS);
    await waitFor(() => fake.reports("/Stopped").length === 1 && state().active_app === "launcher");
    expect(fake.reports("/Stopped")[0]?.body?.["PositionTicks"]).toBe(3_000_000_000);
    expect(inhibited()).toBe(false);
  });

  it("stops when another app takes the screen, without bouncing back", async () => {
    await startDaemon();
    await play(await login("alice"));
    const res = await call("POST", "/api/v1/apps/launch", { app: "youtube" });
    expect(res.statusCode).toBe(200);
    expect(mpv.last.exited).toBe(true);
    await waitFor(() => fake.reports("/Stopped").length === 1);
    expect(state().active_app).toBe("youtube");
  });

  it("returns to the launcher when mpv cannot start", async () => {
    await startDaemon();
    const alice = await login("alice");
    mpv.failSpawn = true;
    const res = await play(alice);
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: "player_unavailable" });
    expect(state().active_app).toBe("launcher");
    expect(fake.reports()).toHaveLength(0);
  });

  it("passes validated launch parameters and keeps plain payloads valid", async () => {
    await startDaemon();
    const launch = vi.spyOn(daemon.appManager, "launch");
    expect((await call("POST", "/api/v1/apps/launch", { app: "youtube" })).statusCode).toBe(200);
    expect(launch).toHaveBeenLastCalledWith("youtube");
    const params = { return_to: "youtube" };
    expect((await call("POST", "/api/v1/apps/launch", { app: "steam", params })).statusCode).toBe(200);
    expect(launch).toHaveBeenLastCalledWith("steam", params);
    for (const bad of [{ shell: "x" }, { extra_args: ["--script=x"] }, { url: "file:///etc/passwd" }]) {
      const res = await call("POST", "/api/v1/apps/launch", { app: "jellyfin", params: bad });
      expect(res.statusCode).toBe(400);
    }
  });

  it("never sends a stored token to a server_url with another origin", async () => {
    await startDaemon();
    const alice = await login("alice");
    const token = fake.tokens.get("alice") as string;
    expect(daemon.settings.get().jellyfin.accounts[0]?.server_origin).toBe(new URL(fake.url).origin);

    const other = new FakeJellyfin();
    await other.start();
    try {
      const patch = await call("PATCH", "/api/v1/settings", { jellyfin: { server_url: other.url } });
      expect(patch.statusCode).toBe(200);
      await call("GET", "/api/v1/catalog/home");
      await call("GET", "/api/v1/catalog/item/jf:e1");
      expect((await play(alice)).statusCode).toBe(503);
      expect(mpv.instances).toHaveLength(0);
      expect(other.raw).not.toContain(token);
      expect(warnings.some((w) => w.includes("Sign in again"))).toBe(true);
      expect(warnings.join("\n")).not.toContain(token);

      // Signing in on the new server binds the account to it.
      await login("alice");
      expect(daemon.settings.get().jellyfin.accounts[0]?.server_origin).toBe(new URL(other.url).origin);
      expect((await play(alice)).statusCode).toBe(200);
      expect(other.raw).not.toContain(token);
    } finally {
      await daemon.stop();
      await other.app.close();
    }
  });

  it("binds accounts without server_origin once at start, then guards them", async () => {
    const token = randomUUID();
    await secrets.set("jellyfin.account.legacy.token", token);
    writeFileSync(
      path.join(dir, "legacy.json"),
      JSON.stringify({
        schema_version: 1,
        jellyfin: { enabled: true, accounts: [{ id: "legacy", user_id: "u-alice", name: "alice" }] },
      }),
    );
    await startDaemon(undefined, "legacy.json");
    await waitFor(() => daemon.settings.get().jellyfin.accounts[0]?.server_origin !== undefined);
    expect(daemon.settings.get().jellyfin.accounts[0]?.server_origin).toBe(new URL(fake.url).origin);
    expect((await play("legacy")).statusCode).toBe(200);
  });

  it("refuses a restricted token in the client itself", async () => {
    const fetchSpy = vi.fn();
    const client = new JellyfinClient({
      serverUrl: () => "http://elsewhere:8096",
      deviceName: "tv",
      version: "1",
      instanceId: "i",
      fetch: fetchSpy,
    });
    client.restrictTokens((_token, origin) => origin === "http://home:8096");
    await expect(client.getResume("u", "t", "d", 1)).rejects.toMatchObject({ code: "auth_failed" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
