import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { connect } from "node:net";
import path from "node:path";
import type { Duplex } from "node:stream";
import { hasTrackChoice, type PlayerSettings, type PlayerTrack, type TrackSelection } from "@qouchpotato/protocol";
import type { MpvConfig } from "../config/index.js";
import type {
  WinHelperAudioEndpoint,
  WinHelperClient,
  WinHelperDisplayOutput,
  WinHelperDisplayTopology,
} from "../platform/win-helper-client.js";
import type { ActivityTracker } from "./activity-tracker.js";
import { ChildProcessRunner, type ManagedProcess, type ProcessRunner } from "./app-manager.js";
import type { MediaTelemetryAdapter, MediaTelemetrySnapshot, MediaTransportCommand } from "./media-bridge.js";
import type { MpvProvider } from "./mpv-provider.js";
import { audioSpdif } from "./player/audio-passthrough.js";
import { ChapterPictures } from "./player/chapter-pictures.js";
import {
  HUD_AUTO_HIDE_MS,
  HUD_FEEDBACK_MS,
  HUD_NOTICE_MS,
  HUD_QUALITY_OPTIONS,
  type HudAccent,
  type HudAction,
  type HudAspect,
  type HudChapter,
  type HudKey,
  type HudSegment,
  type HudSnapshot,
  PlayerHud,
} from "./player/player-hud.js";
import { SEEK_HOLD_GAP_MS, SEEK_REPEAT_INTERVAL_MS, SeekAccelerator } from "./player/seek-accelerator.js";
import { SEEK_MESSAGE, SEEK_SECTION, SeekPreview, type SeekPreviewSource } from "./player/seek-preview.js";
import { TrackMenu } from "./track-menu.js";
import { pickTvAudioEndpoint, TV_NAME } from "./tv-audio-output.js";

/**
 * Built-in mpv player: one mpv process per playback, controlled over its private JSON-IPC socket.
 *
 * Secrets: request headers (the Jellyfin access token) are sent as the `http-header-fields` property over that
 * socket before `loadfile`. They are never part of the command line, an error message or a log line.
 */

// ---------------------------------------------------------------------------
// JSON-IPC client
// ---------------------------------------------------------------------------

export type SocketConnector = (ipcPath: string) => Promise<Duplex>;

export const connectIpcSocket: SocketConnector = (ipcPath) =>
  new Promise((resolve, reject) => {
    const socket = connect({ path: ipcPath });
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.off("error", reject);
      resolve(socket);
    });
  });

export interface MpvEvent {
  event: string;
  name?: string;
  data?: unknown;
  reason?: string;
  /** `end-file` with `reason: "error"`: one of mpv's fixed error texts. */
  file_error?: unknown;
  /** Words of a `client-message` (`script-message`). */
  args?: unknown[];
}

export interface MpvIpcClientOptions {
  requestTimeoutMs?: number;
  onEvent?: (event: MpvEvent) => void;
  /** The connection ended without {@link MpvIpcClient.close}. */
  onClose?: () => void;
}

const MAX_LINE_LENGTH = 4 * 1024 * 1024;

/** Line-based JSON-IPC: requests are correlated by `request_id`, everything with `event` is an event. */
export class MpvIpcClient {
  private nextId = 1;
  private buffer = "";
  private closed = false;
  private readonly pending = new Map<
    number,
    { resolve: (data: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >();

  constructor(
    private readonly stream: Duplex,
    private readonly options: MpvIpcClientOptions = {},
  ) {
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => this.onData(chunk));
    stream.on("error", () => this.drop());
    stream.on("end", () => this.drop());
    stream.on("close", () => this.drop());
  }

  /** `command`: the words, or an object for the commands that need named arguments. */
  command(
    command: readonly unknown[] | Readonly<Record<string, unknown>>,
    timeoutMs = this.options.requestTimeoutMs ?? 5000,
  ): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("mpv connection is closed"));
    const id = this.nextId++;
    // Only the command name goes into errors: arguments may carry secrets.
    const name = String(Array.isArray(command) ? command[0] : (command as Record<string, unknown>)["name"]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`mpv ${name} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.stream.write(`${JSON.stringify({ command, request_id: id })}\n`);
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectAll();
    this.stream.destroy();
  }

  private drop(): void {
    if (this.closed) return;
    this.close();
    this.options.onClose?.();
  }

  private rejectAll(): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error("mpv connection is closed"));
    }
    this.pending.clear();
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    for (let nl = this.buffer.indexOf("\n"); nl !== -1; nl = this.buffer.indexOf("\n")) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      this.onLine(line);
    }
    if (this.buffer.length > MAX_LINE_LENGTH) this.buffer = "";
  }

  private onLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof msg !== "object" || msg === null) return;
    if (typeof msg["event"] === "string") {
      this.options.onEvent?.(msg as unknown as MpvEvent);
      return;
    }
    const id = msg["request_id"];
    const p = typeof id === "number" ? this.pending.get(id) : undefined;
    if (!p) return;
    this.pending.delete(id as number);
    clearTimeout(p.timer);
    if (msg["error"] === "success") p.resolve(msg["data"]);
    else p.reject(new Error(`mpv refused the command: ${String(msg["error"])}`));
  }
}

// ---------------------------------------------------------------------------
// Dual-GPU / HDMI device selection
// ---------------------------------------------------------------------------

/** The display the TV is connected to: one that names itself a TV, else the primary one. */
export function pickTvDisplay(topology: WinHelperDisplayTopology): WinHelperDisplayOutput | null {
  if (!topology.supported) return null;
  const software = new Set(topology.adapters.filter((a) => a.software).map((a) => a.name));
  const usable = topology.displays.filter((d) => d.attachedToDesktop && d.adapterName && !software.has(d.adapterName));
  const tvs = usable.filter((d) => TV_NAME.test(d.monitorName ?? ""));
  const candidates = tvs.length > 0 ? tvs : usable;
  return candidates.find((d) => d.primary) ?? candidates[0] ?? null;
}

/**
 * Entry of mpv's `audio-device-list` for a helper endpoint. The helper's ids are not mpv ids, so it matches by
 * the endpoint GUID where the id carries one, else by name (`winmm` names are cut off after 31 characters).
 */
export function matchMpvAudioDevice(list: unknown, endpoint: WinHelperAudioEndpoint): string | null {
  if (!Array.isArray(list)) return null;
  const devices = list.filter(
    (d): d is { name: string; description: string } =>
      typeof d?.name === "string" && typeof d?.description === "string" && d.name.startsWith("wasapi/"),
  );
  const guid = endpoint.id.match(/\{[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\}$/i)?.[0].toLowerCase();
  const name = endpoint.name.trim().toLowerCase();
  const match =
    (guid ? devices.find((d) => d.name.toLowerCase().endsWith(guid)) : undefined) ??
    (name ? devices.find((d) => d.description.toLowerCase().startsWith(name)) : undefined);
  return match?.name ?? null;
}

// ---------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------

/** mpv command line. Never carries URLs, headers or tokens. */
export function buildMpvArgs(
  config: MpvConfig,
  options: {
    ipcPath: string;
    platform: NodeJS.Platform;
    d3d11Adapter?: string | null;
    /** Instead of `config.audio_spdif`; empty = decode everything. */
    audioSpdif?: string;
  },
): string[] {
  const windows = options.platform === "win32";
  const spdif = options.audioSpdif ?? config.audio_spdif;
  return [
    "--fs",
    // The mouse pointer disappears after a second without movement.
    "--cursor-autohide=1000",
    "--osc=no",
    "--idle=yes",
    "--keep-open=no",
    "--no-terminal",
    // yt-dlp would receive the request headers on its command line.
    "--ytdl=no",
    `--input-ipc-server=${options.ipcPath}`,
    `--hwdec=${config.hwdec}`,
    `--vo=${config.vo}`,
    ...(windows ? ["--gpu-api=d3d11"] : []),
    ...(windows && options.d3d11Adapter ? [`--d3d11-adapter=${options.d3d11Adapter}`] : []),
    ...(config.target_colorspace_hint ? ["--target-colorspace-hint=yes"] : []),
    ...(config.audio_exclusive ? ["--audio-exclusive=yes"] : []),
    ...(spdif ? [`--audio-spdif=${spdif}`] : []),
    ...(config.audio_device !== "auto" ? [`--audio-device=${config.audio_device}`] : []),
    ...config.extra_args,
  ];
}

// ---------------------------------------------------------------------------
// Player host
// ---------------------------------------------------------------------------

export type PlayerErrorCode = "player_unavailable" | "not_active" | "invalid_track";

export class PlayerError extends Error {
  readonly status: number;

  constructor(
    readonly code: PlayerErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "PlayerError";
    this.status = code === "not_active" ? 409 : code === "invalid_track" ? 400 : 503;
  }
}

export type PlayerEndReason = "eof" | "stopped" | "pause_timeout" | "error" | "replaced" | "preempted";

export interface PlayerEndInfo {
  reason: PlayerEndReason;
  positionSec: number;
  durationSec: number;
  /** What mpv says about a file it could not play (`reason: "error"`). */
  error?: string;
}

export interface PlayerStatus {
  paused: boolean;
  positionSec: number;
  durationSec: number;
}

/** Callbacks of one playback. */
export interface PlayerListener {
  onStatus?(status: PlayerStatus, cause: "pause" | "resume" | "seek"): void;
  /** mpv has opened the stream and plays it. {@link PlayerHost.play} resolves before that is known. */
  onLoaded?(): void;
  onEnded?(info: PlayerEndInfo): void;
  /** A key of {@link PlayRequest.keys} was pressed. */
  onKey?(action: string): void;
}

export interface PlayRequest {
  url: string;
  /** `Name: value` lines, sent over IPC only. */
  httpHeaders?: readonly string[];
  startSec?: number;
  title?: string | null;
  artistOrSeries?: string | null;
  durationSec?: number;
  itemId?: string | null;
  artworkUrl?: string | null;
  accountId?: string | null;
  /** mpv track ids (counted per type from 1) to start with; absent: mpv decides. */
  tracks?: { audio?: number; subtitle?: number | "no" };
  /** Subtitle files next to the stream; added once mpv has loaded it (same headers as the stream). */
  externalSubtitles?: readonly { url: string; title: string | null; lang: string | null; select?: boolean }[];
  /** Enables the 10-foot ASS HUD overlay inside mpv (Option C). */
  hud?: boolean;
  /** Message for the viewer, shown in the HUD once the picture is there. */
  notice?: string | null;
  episodeBadge?: string | null;
  chapters?: readonly HudChapter[];
  intro?: HudSegment | null;
  outro?: HudSegment | null;
  hasNextEpisode?: boolean;
  nextEpisodeTitle?: string | null;
  qualityId?: string;
  onSkipIntro?: () => void;
  onEpisodeStep?: (delta: 1 | -1) => void;
  onQualityChange?: (qualityId: string, positionSec: number) => void;
  listener?: PlayerListener;
  /**
   * The caller reports the telemetry and takes the transport commands itself (with {@link PlayerHost.sendTransport}
   * and this request): the host stays out of the media bridge and does not seek.
   */
  ownerControls?: boolean;
  /** mpv key names → words for `listener.onKey`; they replace the host's own binding of that key. */
  keys?: Readonly<Record<string, string>>;
}

export type { PlayerTrack, TrackSelection };

export interface PlayerHostOptions {
  config: MpvConfig;
  /** Which audio formats the viewer wants passed through; asked at every start. */
  audioPassthrough?: () => PlayerSettings["audio_passthrough"];
  /** `<dataDir>/state`: home of the IPC socket on POSIX. */
  stateDir: string;
  platform?: NodeJS.Platform;
  winHelper?: Partial<Pick<WinHelperClient, "getDisplayTopology" | "getAudioEndpoints">> | null;
  activity?: Pick<ActivityTracker, "setInhibitor">;
  processSpawner?: ProcessRunner;
  /** Finds (and loads) mpv; without it `config.executable` is started as it is. */
  mpv?: Pick<MpvProvider, "locate" | "missingMessage"> | null;
  socketConnector?: SocketConnector;
  /** `false`: the connector is in-memory, no socket files are touched. */
  ipcFiles?: boolean;
  now?: () => number;
  /** Timers of the pause guard (I/O timeouts always use real ones). */
  setTimeout?: (callback: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  /** How long mpv gets to quit before it is killed (default 2 s). */
  quitGraceMs?: number;
  log?: { warn(message: string): void };
}

export interface PlayerHostEvents {
  /** Playback started, paused, sought, ended or its tracks changed. */
  changed: [];
  pause_timeout: [info: { position_sec: number; item_id: string | null }];
  ended: [info: PlayerEndInfo];
}

interface Session {
  request: PlayRequest;
  ipcPath: string;
  proc: ManagedProcess;
  exited: Promise<void>;
  hasExited: boolean;
  exitError: string | null;
  /** The executable does not exist. */
  missing: boolean;
  client: MpvIpcClient | null;
  /** `loadfile` was accepted: the session is visible and its listener will hear about the end. */
  started: boolean;
  earlyEnd: PlayerEndReason | null;
  ending: Promise<void> | null;
  paused: boolean;
  pausedSince: number | null;
  pauseTimer: unknown;
  seeking: boolean;
  positionSec: number;
  durationSec: number;
  mediaTitle: string | null;
  tracks: PlayerTrack[];
  menu: TrackMenu;
  menuTimer: unknown;
  /** Set once there are pictures to show while seeking. */
  preview: SeekPreview | null;
  /** Pictures on the chapter cards, from the same source as `preview`. */
  chapterPictures: ChapterPictures | null;
  /** Left / right held down without a preview. */
  accelerator: SeekAccelerator;
  /** The last key for the HUD: when it came, and when it last did something. */
  hudKey: { key: HudKey; at: number; handledAt: number } | null;
  /** `--audio-spdif` of this playback. */
  audioSpdif: string;
  endError: string | null;
  /** 10-foot ASS HUD (enabled when `request.hud === true`). */
  hud: PlayerHud | null;
  hudTimer: unknown;
  hudFeedbackTimer: unknown;
  hudScreen: { width: number; height: number };
  hudAccent: HudAccent;
  hudAspect: HudAspect;
  hudStats: boolean;
  bufferSec: number;
  speed: number;
  subtitleDelayMs: number;
  intro: HudSegment | null;
  outro: HudSegment | null;
  chapters: HudChapter[];
  qualityId: string;
  /** The file is loaded, and the viewer was told about the track menu. */
  loaded: boolean;
  hinted: boolean;
  reconnects: number;
}

const OBSERVED = [
  "pause",
  "time-pos",
  "duration",
  "track-list",
  "aid",
  "sid",
  "eof-reached",
  "media-title",
  "vid",
  "demuxer-cache-duration",
  "speed",
  "sub-delay",
] as const;
const SOCKET_FILE = /^mpv-[0-9a-f]+\.sock$/;
const MAX_RECONNECTS = 3;
const KEY_MESSAGE = "qp-key";
const MENU_MESSAGE = "qp-tracks";
const MENU_SECTION = "qp-tracks";
const HUD_MESSAGE = "qp-hud";
const HUD_SECTION = "qp-hud";
const HUD_OSD_ID = 2;
const HUD_BINDINGS = [
  ["UP", "up"],
  ["DOWN", "down"],
  ["LEFT repeatable", "left"],
  ["RIGHT repeatable", "right"],
  ["ENTER", "ok"],
  ["SPACE", "play_pause"],
  ["ESC", "back"],
  ["BS", "back"],
  ["GO_BACK", "back"],
]
  .map(([key, action]) => `${key} script-message ${HUD_MESSAGE} ${action}\n`)
  .join("");
const MENU_TIMEOUT_MS = 20_000;
/** Keys while the track menu is open; disabling the section gives them back to mpv. */
const MENU_BINDINGS = [
  ["UP", "up"],
  ["DOWN", "down"],
  ["ENTER", "select"],
  ["ESC", "close"],
  ["BS", "close"],
  ["GO_BACK", "close"],
  ["LEFT", "close"],
  ["RIGHT", "select"],
]
  .map(([key, action]) => `${key} script-message ${MENU_MESSAGE} ${action}\n`)
  .join("");
/** "Back" and "stop" on the remote leave the player; mpv's own defaults would keep the viewer in it. */
const QUIT_KEYS = ["ESC", "BS", "GO_BACK", "STOP"] as const;
const MPV_MISSING = "mpv ist nicht installiert oder der Pfad unter player.mpv.executable stimmt nicht.";

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const TRACK_PROPERTY = { video: "vid", audio: "aid", sub: "sid" } as const;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const seconds = (v: number): number => Math.max(0, Math.floor(v));

function parseTracks(list: unknown): PlayerTrack[] {
  if (!Array.isArray(list)) return [];
  return list.flatMap((t): PlayerTrack[] => {
    // Cover art is a "video" track to mpv, but nothing anyone would switch to.
    if (typeof t?.id !== "number" || !(t.type in TRACK_PROPERTY) || t.albumart === true) return [];
    const channels = t["demux-channel-count"];
    return [
      {
        id: t.id,
        kind: t.type as PlayerTrack["kind"],
        title: text(t.title),
        lang: text(t.lang),
        codec: text(t.codec),
        channels: typeof channels === "number" ? channels : null,
        selected: t.selected === true,
        default: t.default === true,
        forced: t.forced === true,
        external: t.external === true,
      },
    ];
  });
}

export class PlayerHost extends EventEmitter<PlayerHostEvents> implements MediaTelemetryAdapter {
  readonly name = "mpv";
  private readonly platform: NodeJS.Platform;
  private readonly spawner: ProcessRunner;
  private readonly connector: SocketConnector;
  private readonly now: () => number;
  private readonly setTimer: (callback: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private session: Session | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly endings = new Set<Promise<void>>();
  private disposed = false;

  constructor(private readonly options: PlayerHostOptions) {
    super();
    this.platform = options.platform ?? process.platform;
    this.spawner = options.processSpawner ?? new ChildProcessRunner();
    this.connector = options.socketConnector ?? connectIpcSocket;
    this.now = options.now ?? Date.now;
    this.setTimer =
      options.setTimeout ??
      ((callback, ms) => {
        const timer = setTimeout(callback, ms);
        timer.unref?.();
        return timer;
      });
    this.clearTimer = options.clearTimeout ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
  }

  get active(): boolean {
    return this.current() !== null;
  }

  /** Process id of the running player. */
  get pid(): number | undefined {
    return this.current()?.proc.pid;
  }

  status(): (PlayerStatus & { pausedForSec: number }) | null {
    const s = this.current();
    if (!s) return null;
    return {
      ...this.statusOf(s),
      pausedForSec: s.pausedSince === null ? 0 : seconds((this.now() - s.pausedSince) / 1000),
    };
  }

  /**
   * The mpv to start. Throws with a message for the viewer if there is none, so that nothing else changes (the
   * screen, a running playback) before that is known.
   */
  assertAvailable(): string {
    const { mpv, config } = this.options;
    if (!mpv) return config.executable;
    const found = mpv.locate();
    if (!found) throw new PlayerError("player_unavailable", mpv.missingMessage());
    return found.file;
  }

  /** Stops the playback only if it is still the one `request` started; a later one stays. */
  stopPlayback(request: PlayRequest): Promise<void> {
    return this.enqueue(async () => {
      if (this.session?.request === request) await this.end(this.session, "preempted");
    });
  }

  /** Starts a new playback (a running one ends as `replaced`). Rejects if mpv cannot be started or loaded. */
  play(request: PlayRequest): Promise<void> {
    return this.enqueue(async () => {
      if (this.disposed) throw new PlayerError("player_unavailable", "The player is shut down");
      if (request.httpHeaders?.some((h) => /[\r\n]/.test(h))) {
        throw new PlayerError("player_unavailable", "Invalid request header");
      }
      const executable = this.assertAvailable();
      if (this.session) await this.end(this.session, "replaced");
      const ipcPath = this.createIpcPath();
      const { adapter, audio } = await this.selectDevices();
      const session = this.spawn(executable, request, ipcPath, adapter);
      this.session = session;
      try {
        await this.attach(session, this.options.connectTimeoutMs ?? 10_000);
        await this.load(session, audio);
        if (session.ending || session.hasExited) throw new Error("mpv exited during startup");
      } catch (e) {
        await this.end(session, "error");
        if (session.missing) {
          throw new PlayerError("player_unavailable", this.options.mpv?.missingMessage() ?? MPV_MISSING);
        }
        throw new PlayerError(
          "player_unavailable",
          `mpv could not start the playback: ${session.exitError ?? errMsg(e)}`,
        );
      }
      session.started = true;
      this.options.activity?.setInhibitor("foreground_media", true, "mpv playback");
      this.emit("changed");
      if (session.earlyEnd) void this.end(session, session.earlyEnd);
    });
  }

  /** Stops the playback and terminates mpv. Resolves once the process is gone. */
  stop(reason: "stopped" | "preempted" = "stopped"): Promise<void> {
    return this.enqueue(async () => {
      if (this.session) await this.end(this.session, reason);
    });
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    await this.stop();
    this.disposed = true;
    await Promise.allSettled([...this.endings]);
    this.removeAllListeners();
  }

  getTracks(): { active: boolean; tracks: PlayerTrack[] } {
    const s = this.current();
    return { active: s !== null, tracks: s ? s.tracks.map((t) => ({ ...t })) : [] };
  }

  async selectTrack({ kind, id }: TrackSelection): Promise<void> {
    const s = this.current();
    if (!s?.client) throw new PlayerError("not_active", "Nothing is playing");
    if (id !== "no" && !s.tracks.some((t) => t.kind === kind && t.id === id)) {
      throw new PlayerError("invalid_track", `There is no ${kind} track ${id}`);
    }
    if (kind === "video" && id === "no") throw new PlayerError("invalid_track", "The picture cannot be switched off");
    await s.client.command(["set_property", TRACK_PROPERTY[kind], id]);
  }

  // ---- MediaTelemetryAdapter -------------------------------------------------

  async poll(): Promise<MediaTelemetrySnapshot | null> {
    const s = this.current();
    if (!s || s.request.ownerControls) return null;
    const { request } = s;
    return {
      state: s.paused ? "paused" : "playing",
      title: request.title ?? s.mediaTitle,
      artist_or_series: request.artistOrSeries ?? null,
      position_sec: seconds(s.positionSec),
      duration_sec: seconds(s.durationSec),
      source: "mpv",
      item_id: request.itemId ?? null,
      artwork_url: request.artworkUrl ?? null,
      account_id: request.accountId ?? null,
      tracks: s.tracks.map((t) => ({ ...t })),
    };
  }

  /** `owned`: only for the playback that request started (see {@link PlayRequest.ownerControls}). */
  async sendTransport(command: MediaTransportCommand, owned?: PlayRequest): Promise<boolean> {
    const s = this.current();
    if (!s?.client || (owned ? s.request !== owned : s.request.ownerControls)) return false;
    switch (command) {
      case "play":
      case "pause":
        await s.client.command(["set_property", "pause", command === "pause"]);
        break;
      case "play_pause":
        await s.client.command(["cycle", "pause"]);
        break;
      case "stop":
        await this.stop();
        break;
      case "next":
      case "prev":
        // A file without chapters has nothing to skip to; still ours, so no other player reacts.
        await s.client.command(["add", "chapter", command === "next" ? 1 : -1]).catch(() => undefined);
        break;
    }
    return true;
  }

  /**
   * Left and right show a preview of the target instead of seeking right away. Only for the playback `request`
   * started: `false` if that one is over.
   */
  async enableSeekPreview(request: PlayRequest, source: SeekPreviewSource): Promise<boolean> {
    const s = this.current();
    if (!s?.client || s.request !== request || s.preview) return false;
    const preview = new SeekPreview({
      source,
      // The client changes with a new connection.
      command: (command) => s.client?.command(command) ?? Promise.reject(new Error("mpv connection is closed")),
      status: () => this.statusOf(s),
      setTimeout: this.setTimer,
      clearTimeout: this.clearTimer,
      now: this.now,
      ...(this.options.log ? { log: this.options.log } : {}),
    });
    s.preview = preview;
    try {
      await this.armPreview(s);
    } catch (e) {
      this.options.log?.warn(`[player] no seek preview: ${errMsg(e)}`);
      await s.client?.command(["disable-section", SEEK_SECTION]).catch(() => undefined);
      preview.dispose();
      return false;
    }
    if (s.hud && !s.ending) {
      s.chapterPictures = new ChapterPictures({
        source,
        command: (command) => s.client?.command(command) ?? Promise.reject(new Error("mpv connection is closed")),
        ...(this.options.log ? { log: this.options.log } : {}),
      });
      s.hud.pictureAspect = source.aspect;
      // The carousel may be open already, still without pictures.
      if (s.hud.carouselOpen) await this.renderHud(s);
    }
    return true;
  }

  /** Tells the viewer something in the HUD. `false`: the playback `request` started is over (or has no HUD). */
  showNotice(request: PlayRequest, message: string): boolean {
    const s = this.current();
    if (!s?.hud || s.request !== request) return false;
    this.showHudFeedback(s, message, HUD_NOTICE_MS);
    void this.renderHud(s);
    return true;
  }

  async seek(positionSec: number): Promise<boolean> {
    const s = this.current();
    if (!s?.client || s.request.ownerControls) return false;
    await s.client.command(["seek", Math.max(0, positionSec), "absolute"]);
    return true;
  }

  /** Snapshot for the experimental HTML/WebView2 player overlay (Weg 2). */
  getOverlayState(): ({ active: true } & HudSnapshot) | { active: false } {
    const s = this.current();
    if (!s || s.request.ownerControls) return { active: false };
    return { active: true, ...this.hudSnapshot(s) };
  }

  /** Executes a control action sent by the experimental HTML/WebView2 player overlay (Weg 2). */
  async dispatchOverlayAction(action: HudAction): Promise<boolean> {
    const s = this.current();
    // Like `sendTransport`: a playback with controls of its own is not ours to steer.
    if (!s?.client || s.request.ownerControls) return false;
    // Unlike the HUD, a caller may name a track that does not exist.
    if (action.type === "select_track") await this.selectTrack({ kind: action.kind, id: action.id });
    else await this.applyHudAction(s, action);
    await this.renderHud(s);
    return true;
  }

  /** Updates live metadata (segments, chapters) displayed by the 10-foot HUD. */
  updateHudMetadata(
    request: PlayRequest,
    patch: {
      intro?: HudSegment | null;
      outro?: HudSegment | null;
      chapters?: readonly HudChapter[];
      hasNextEpisode?: boolean;
    },
  ): void {
    const s = this.current();
    if (!s || s.request !== request || !s.hud) return;
    if (patch.intro !== undefined) s.intro = patch.intro;
    if (patch.outro !== undefined) s.outro = patch.outro;
    if (patch.chapters !== undefined) s.chapters = [...patch.chapters];
    if (patch.hasNextEpisode !== undefined) s.request.hasNextEpisode = patch.hasNextEpisode;
    void this.renderHud(s);
  }

  // ---- internals -------------------------------------------------------------

  private current(): Session | null {
    const s = this.session;
    return s?.started && !s.ending ? s : null;
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task, task);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private statusOf(s: Session): PlayerStatus {
    return { paused: s.paused, positionSec: s.positionSec, durationSec: s.durationSec };
  }

  private createIpcPath(): string {
    const id = randomBytes(8).toString("hex");
    if (this.platform === "win32") return `\\\\.\\pipe\\qp-mpv-${id}`;
    const dir = this.options.stateDir;
    if (this.options.ipcFiles !== false) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      // Sockets left behind by a crash.
      for (const file of readdirSync(dir)) {
        if (SOCKET_FILE.test(file)) rmSync(path.join(dir, file), { force: true });
      }
    }
    return path.join(dir, `mpv-${id}.sock`);
  }

  private async selectDevices(): Promise<{ adapter: string | null; audio: WinHelperAudioEndpoint | null }> {
    const { config, winHelper, log } = this.options;
    let adapter = config.d3d11_adapter === "auto" ? null : config.d3d11_adapter;
    let audio: WinHelperAudioEndpoint | null = null;
    if (this.platform !== "win32" || !winHelper) return { adapter, audio };

    let tv: WinHelperDisplayOutput | null = null;
    if (winHelper.getDisplayTopology && (adapter === null || config.audio_device === "auto")) {
      try {
        tv = pickTvDisplay(await winHelper.getDisplayTopology());
        if (config.d3d11_adapter === "auto") adapter = tv?.adapterName ?? null;
      } catch (e) {
        log?.warn(`[player] display topology unavailable: ${errMsg(e)}`);
      }
    }
    if (config.audio_device === "auto" && winHelper.getAudioEndpoints) {
      try {
        const result = await winHelper.getAudioEndpoints();
        if (result.supported) audio = pickTvAudioEndpoint(result.endpoints, tv);
      } catch (e) {
        log?.warn(`[player] audio endpoints unavailable: ${errMsg(e)}`);
      }
    }
    return { adapter, audio };
  }

  private spawn(executable: string, request: PlayRequest, ipcPath: string, adapter: string | null): Session {
    const { config } = this.options;
    const spdif = audioSpdif(config.audio_spdif, this.options.audioPassthrough?.());
    const args = buildMpvArgs(config, {
      ipcPath,
      platform: this.platform,
      d3d11Adapter: adapter,
      audioSpdif: spdif,
    });
    let proc: ManagedProcess;
    try {
      proc = this.spawner.spawn(executable, args);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new PlayerError("player_unavailable", MPV_MISSING);
      throw new PlayerError("player_unavailable", `mpv could not be started: ${errMsg(e)}`);
    }
    let resolveExit = (): void => {};
    const session: Session = {
      request,
      ipcPath,
      proc,
      exited: new Promise<void>((resolve) => {
        resolveExit = resolve;
      }),
      hasExited: false,
      exitError: null,
      missing: false,
      client: null,
      started: false,
      earlyEnd: null,
      ending: null,
      paused: false,
      pausedSince: null,
      pauseTimer: null,
      seeking: false,
      positionSec: request.startSec ?? 0,
      durationSec: request.durationSec ?? 0,
      mediaTitle: null,
      tracks: [],
      menu: new TrackMenu(),
      menuTimer: null,
      preview: null,
      chapterPictures: null,
      accelerator: new SeekAccelerator(this.now),
      hudKey: null,
      audioSpdif: spdif,
      endError: null,
      hud: request.hud ? new PlayerHud() : null,
      hudTimer: null,
      hudFeedbackTimer: null,
      hudScreen: { width: 1920, height: 1080 },
      hudAccent: "jellyfin",
      hudAspect: "original",
      hudStats: false,
      bufferSec: 0,
      speed: 1.0,
      subtitleDelayMs: 0,
      intro: request.intro ?? null,
      outro: request.outro ?? null,
      chapters: request.chapters ? [...request.chapters] : [],
      qualityId: request.qualityId ?? "direct",
      loaded: false,
      hinted: false,
      reconnects: 0,
    };
    proc.onExit((exit) => {
      session.hasExited = true;
      session.exitError = exit.error?.message ?? null;
      session.missing = (exit.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
      resolveExit();
      if (session.started) void this.end(session, exit.error || exit.code ? "error" : "stopped");
    });
    return session;
  }

  /** Connects (mpv needs a moment to create the socket) and observes the properties. */
  private async attach(session: Session, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let stream: Duplex;
    for (;;) {
      if (session.hasExited || session.ending) throw new Error("mpv exited");
      try {
        stream = await this.connector(session.ipcPath);
        break;
      } catch (e) {
        if (Date.now() >= deadline) throw new Error(`no IPC connection: ${errMsg(e)}`);
        await sleep(50);
      }
    }
    const client = new MpvIpcClient(stream, {
      ...(this.options.requestTimeoutMs !== undefined ? { requestTimeoutMs: this.options.requestTimeoutMs } : {}),
      onEvent: (event) => this.onEvent(session, event),
      onClose: () => void this.reconnect(session),
    });
    session.client = client;
    for (const [index, property] of OBSERVED.entries()) {
      await client.command(["observe_property", index + 1, property]);
    }
  }

  private async reconnect(session: Session): Promise<void> {
    const attempt = ++session.reconnects;
    // A quitting mpv closes the socket just before it exits.
    await sleep(100);
    if (session.hasExited || session.ending || !session.started) return;
    try {
      if (attempt > MAX_RECONNECTS) throw new Error("connection lost repeatedly");
      await this.attach(session, 2000);
      // Input sections end with the connection that defined them.
      await this.armPreview(session).catch((e: unknown) => {
        this.options.log?.warn(`[player] seek preview lost: ${errMsg(e)}`);
      });
    } catch (e) {
      if (session.hasExited || session.ending) return;
      this.options.log?.warn(`[player] lost the mpv connection: ${errMsg(e)}`);
      await this.end(session, "error");
    }
  }

  private async load(session: Session, audio: WinHelperAudioEndpoint | null): Promise<void> {
    const client = session.client!;
    const { request } = session;
    // Must precede `loadfile`: this is the only way the token reaches mpv.
    if (request.httpHeaders?.length) {
      await client.command(["set_property", "http-header-fields", [...request.httpHeaders]]);
    }
    if (audio) {
      try {
        const device = matchMpvAudioDevice(await client.command(["get_property", "audio-device-list"]), audio);
        if (device) await client.command(["set_property", "audio-device", device]);
      } catch (e) {
        this.options.log?.warn(`[player] could not select the TV audio output: ${errMsg(e)}`);
      }
    }
    if (request.startSec) await client.command(["set_property", "start", String(seconds(request.startSec))]);
    if (request.title) await client.command(["set_property", "force-media-title", request.title]);
    if (request.hud) {
      await client.command(["define-section", HUD_SECTION, HUD_BINDINGS, "force"]).catch((e: unknown) => {
        this.options.log?.warn(`[player] no HUD: ${errMsg(e)}`);
      });
      await client.command(["enable-section", HUD_SECTION]).catch(() => undefined);
    } else {
      // OK on the remote opens the track menu on top of the video; the launcher is behind mpv meanwhile.
      // Without the menu the film still plays.
      await client.command(["keybind", "ENTER", `script-message ${MENU_MESSAGE} open`]).catch((e: unknown) => {
        this.options.log?.warn(`[player] no track menu: ${errMsg(e)}`);
      });
      // The open track menu overrides these with its forced section.
      for (const key of QUIT_KEYS) {
        await client.command(["keybind", key, "quit"]).catch((e: unknown) => {
          this.options.log?.warn(`[player] could not bind ${key}: ${errMsg(e)}`);
        });
      }
    }
    // Last, so that they win over the bindings above.
    for (const [key, action] of Object.entries(request.keys ?? {})) {
      await client.command(["keybind", key, `script-message ${KEY_MESSAGE} ${action}`]).catch((e: unknown) => {
        this.options.log?.warn(`[player] could not bind ${key}: ${errMsg(e)}`);
      });
    }
    const { audio: aid, subtitle: sid } = request.tracks ?? {};
    for (const [property, id] of [
      [TRACK_PROPERTY.audio, aid],
      [TRACK_PROPERTY.sub, sid],
    ] as const) {
      if (id === undefined) continue;
      await client.command(["set_property", property, id]).catch((e: unknown) => {
        this.options.log?.warn(`[player] could not preselect a track: ${errMsg(e)}`);
      });
    }
    await client.command(["loadfile", request.url, "replace"]);
  }

  private async addSubtitles(session: Session): Promise<void> {
    for (const { url, title, lang, select } of session.request.externalSubtitles ?? []) {
      try {
        await session.client?.command(["sub-add", url, select ? "select" : "auto", title ?? "", lang ?? ""]);
      } catch (e) {
        this.options.log?.warn(`[player] could not add a subtitle file: ${errMsg(e)}`);
      }
    }
  }

  // ---- seek preview ----------------------------------------------------------

  private async armPreview(session: Session): Promise<void> {
    if (!session.preview) return;
    await session.preview.arm();
    // The section enabled last wins: an open track menu or active HUD keeps its keys.
    if (session.menu.isOpen) await session.client?.command(["enable-section", MENU_SECTION]);
    else if (session.hud) await session.client?.command(["enable-section", HUD_SECTION]);
  }

  // ---- 10-foot ASS HUD (Option C) --------------------------------------------

  private hudSnapshot(session: Session): HudSnapshot {
    const r = session.request;
    return {
      title: r.title ?? session.mediaTitle ?? "Wiedergabe",
      seriesTitle: r.artistOrSeries ?? null,
      episodeBadge: r.episodeBadge ?? null,
      positionSec: session.positionSec,
      durationSec: session.durationSec,
      bufferSec: session.positionSec + session.bufferSec,
      paused: session.paused,
      speed: session.speed,
      subtitleDelayMs: session.subtitleDelayMs,
      aspect: session.hudAspect,
      accent: session.hudAccent,
      statsVisible: session.hudStats,
      qualityId: session.qualityId,
      tracks: session.tracks,
      chapters: session.chapters,
      intro: session.intro,
      outro: session.outro,
      hasNextEpisode: r.hasNextEpisode === true,
      nextEpisodeTitle: r.nextEpisodeTitle ?? null,
      nowMs: this.now(),
    };
  }

  private async onHudMessage(session: Session, rawKey: unknown): Promise<void> {
    const hud = session.hud;
    const client = session.client;
    if (!hud || !client || typeof rawKey !== "string") return;
    const key = rawKey as HudKey;
    const now = this.now();
    const last = session.hudKey;
    const repeated = (key === "left" || key === "right") && last?.key === key && now - last.at < SEEK_HOLD_GAP_MS;
    // mpv repeats 40 times a second: nobody could stop at the button they want. Seeking has a pace of its own.
    const tooSoon = repeated && !hud.seeksWithArrows && now - last.handledAt < SEEK_REPEAT_INTERVAL_MS;
    session.hudKey = { key, at: now, handledAt: tooSoon ? last.handledAt : now };
    if (tooSoon) return;
    const snap = this.hudSnapshot(session);
    const action = hud.handleKey(key, snap, repeated);
    await this.applyHudAction(session, action);
    this.scheduleHudHide(session);
    await this.renderHud(session);
  }

  private async applyHudAction(session: Session, action: HudAction): Promise<void> {
    const client = session.client;
    if (!client) return;
    switch (action.type) {
      case "none":
        break;
      case "quit":
        await this.end(session, "stopped");
        break;
      case "open_preview":
        if (session.preview) {
          await session.preview.handle(action.direction);
        } else {
          const delta = session.accelerator.next(action.direction);
          if (delta === 0) break;
          await client.command(["seek", delta, "relative"]);
          this.showHudFeedback(session, `${delta > 0 ? "+" : ""}${delta}s`);
        }
        break;
      case "play_pause":
        await client.command(["cycle", "pause"]);
        this.showHudFeedback(session, session.paused ? "Wiedergabe" : "Pausiert");
        break;
      case "seek_absolute":
        await client.command(["seek", Math.max(0, action.positionSec), "absolute"]);
        break;
      case "seek_relative":
        await client.command(["seek", action.deltaSec, "relative"]);
        this.showHudFeedback(session, `${action.deltaSec > 0 ? "+" : ""}${action.deltaSec}s`);
        break;
      case "skip_intro":
        session.request.onSkipIntro?.();
        this.showHudFeedback(session, "Intro übersprungen");
        break;
      case "next_episode":
        session.request.onEpisodeStep?.(1);
        break;
      case "prev_episode":
        session.request.onEpisodeStep?.(-1);
        break;
      case "select_track":
        await client.command(["set_property", TRACK_PROPERTY[action.kind], action.id]);
        this.markSelected(session, action.kind, action.id);
        break;
      case "set_subtitle_delay":
        session.subtitleDelayMs = action.delayMs;
        await client.command(["set_property", "sub-delay", action.delayMs / 1000]);
        break;
      case "set_quality": {
        // `session.qualityId` stays what is playing: the new quality comes with a new playback, or not at all.
        if (!session.request.onQualityChange || action.qualityId === session.qualityId) break;
        const label = HUD_QUALITY_OPTIONS.find((q) => q.id === action.qualityId)?.label ?? action.qualityId;
        this.showHudFeedback(session, `Wechsle zu ${label} …`, HUD_NOTICE_MS);
        session.request.onQualityChange(action.qualityId, session.positionSec);
        break;
      }
      case "set_speed":
        session.speed = action.speed;
        await client.command(["set_property", "speed", action.speed]);
        // Bitstreamed audio (Atmos/DTS) cannot be time-stretched: fall back to PCM while speed !== 1.
        await client
          .command(["set_property", "audio-spdif", action.speed === 1 ? session.audioSpdif : ""])
          .catch(() => undefined);
        break;
      case "set_aspect":
        session.hudAspect = action.aspect;
        await client.command(["set_property", "panscan", action.aspect === "zoom" ? 1 : 0]);
        await client.command(["set_property", "keepaspect", action.aspect !== "stretch"]);
        break;
      case "set_accent":
        session.hudAccent = action.accent;
        break;
      case "toggle_stats":
        session.hudStats = !session.hudStats;
        await client.command(["script-binding", "stats/display-stats-toggle"]).catch(() => undefined);
        break;
      case "cancel_next_countdown":
        if (session.hud) session.hud.nextCancelled = true;
        this.showHudFeedback(session, "Autoplay abgebrochen");
        break;
    }
  }

  private showHudFeedback(session: Session, text: string, durationMs = HUD_FEEDBACK_MS): void {
    if (!session.hud) return;
    session.hud.feedbackText = text;
    this.clearTimer(session.hudFeedbackTimer);
    session.hudFeedbackTimer = this.setTimer(() => {
      if (!session.hud || session.ending) return;
      session.hud.feedbackText = null;
      void this.renderHud(session);
    }, durationMs);
  }

  private scheduleHudHide(session: Session): void {
    this.clearTimer(session.hudTimer);
    session.hudTimer = null;
    const hud = session.hud;
    if (!hud || !hud.visible || session.paused || hud.carouselOpen || hud.panelOpen) return;
    session.hudTimer = this.setTimer(() => {
      if (!session.hud || session.ending) return;
      session.hud.hide();
      void this.renderHud(session);
    }, HUD_AUTO_HIDE_MS);
  }

  private async renderHud(session: Session): Promise<void> {
    const hud = session.hud;
    const client = session.client;
    if (!hud || !client || session.ending) return;
    const size = (await client.command(["get_property", "osd-dimensions"]).catch(() => null)) as {
      w?: unknown;
      h?: unknown;
    } | null;
    if (size && typeof size.w === "number" && typeof size.h === "number" && size.w >= 320 && size.h >= 180) {
      session.hudScreen = { width: size.w, height: size.h };
    }
    if (session.ending) return;
    const snap = this.hudSnapshot(session);
    const data = hud.render(session.hudScreen, snap);
    // Not awaited: a picture may have to be downloaded first. Removes them as well, once the carousel is closed.
    void session.chapterPictures?.update(hud.carouselPictures(session.hudScreen, snap));
    const { width: res_x, height: res_y } = session.hudScreen;
    await client.command(["set_property", "sub-pos", hud.subtitlePosPct(session.hudScreen)]).catch(() => undefined);
    if (!data) {
      await client.command({ name: "osd-overlay", id: HUD_OSD_ID, format: "none", data: "" }).catch(() => undefined);
      return;
    }
    await client
      .command({ name: "osd-overlay", id: HUD_OSD_ID, format: "ass-events", data, res_x, res_y })
      .catch(() => undefined);
  }

  // ---- track menu ------------------------------------------------------------

  /** Nobody would guess that OK does something while a film runs. */
  private async hintTracks(session: Session): Promise<void> {
    // OK may belong to the caller (`keys`), then there is no menu to point at.
    if (session.request.keys?.["ENTER"] || !session.loaded || session.hinted || session.ending) return;
    if (!hasTrackChoice(session.tracks)) return;
    session.hinted = true;
    await session.client?.command(["show-text", "OK: Ton & Untertitel", 4000]).catch(() => undefined);
  }

  private async onMenuMessage(session: Session, action: unknown): Promise<void> {
    const client = session.client;
    if (!client) return;
    const { menu } = session;
    try {
      if (action === "open") {
        await session.preview?.close();
        if (!menu.open(session.tracks)) {
          await client.command(["show-text", "Keine weiteren Ton- oder Untertitelspuren", 3000]);
          return;
        }
        await client.command(["define-section", MENU_SECTION, MENU_BINDINGS, "force"]);
        await client.command(["enable-section", MENU_SECTION]);
      } else if (!menu.isOpen) {
        return;
      } else if (action === "up" || action === "down") {
        menu.move(action === "up" ? -1 : 1);
      } else if (action === "select") {
        const selection = menu.selection();
        if (selection) {
          await client.command(["set_property", TRACK_PROPERTY[selection.kind], selection.id]);
          this.markSelected(session, selection.kind, selection.id);
        }
      } else if (action === "close") {
        await this.closeMenu(session);
        return;
      }
      await this.renderMenu(session);
    } catch (e) {
      this.options.log?.warn(`[player] track menu: ${errMsg(e)}`);
      await this.closeMenu(session).catch(() => undefined);
    }
  }

  private async renderMenu(session: Session): Promise<void> {
    this.clearTimer(session.menuTimer);
    session.menuTimer = this.setTimer(() => void this.closeMenu(session).catch(() => undefined), MENU_TIMEOUT_MS);
    await session.client?.command(["show-text", session.menu.render(), MENU_TIMEOUT_MS]);
  }

  private async closeMenu(session: Session): Promise<void> {
    this.clearTimer(session.menuTimer);
    session.menuTimer = null;
    if (!session.menu.isOpen) return;
    session.menu.close();
    if (session.ending || !session.client) return;
    await session.client.command(["disable-section", MENU_SECTION]);
    await session.client.command(["show-text", "", 1]);
  }

  private markSelected(session: Session, kind: PlayerTrack["kind"], id: unknown): void {
    // Before a file is loaded mpv reports `auto` (or nothing): that says nothing about a track.
    if (typeof id !== "number" && id !== false && id !== "no") return;
    if (!session.tracks.some((t) => t.kind === kind && t.selected !== (t.id === id))) return;
    session.tracks = session.tracks.map((t) => (t.kind === kind ? { ...t, selected: t.id === id } : t));
    session.menu.update(session.tracks);
    if (session.started) this.emit("changed");
  }

  private onEvent(session: Session, event: MpvEvent): void {
    if (session.ending) return;
    switch (event.event) {
      case "property-change":
        this.onProperty(session, event.name, event.data);
        break;
      case "seek":
        session.seeking = true;
        // Somebody else jumped: the target in the preview is outdated.
        void session.preview?.close();
        break;
      case "file-loaded":
        this.guard(() => session.request.listener?.onLoaded?.());
        if (session.request.notice) {
          this.showHudFeedback(session, session.request.notice, HUD_NOTICE_MS);
          void this.renderHud(session);
        }
        void this.addSubtitles(session).then(() => {
          session.loaded = true;
          return this.hintTracks(session);
        });
        break;
      case "client-message":
        if (event.args?.[0] === KEY_MESSAGE) {
          const action = event.args[1];
          if (typeof action === "string") this.guard(() => session.request.listener?.onKey?.(action));
        } else if (event.args?.[0] === HUD_MESSAGE) void this.onHudMessage(session, event.args[1]);
        else if (event.args?.[0] === MENU_MESSAGE) void this.onMenuMessage(session, event.args[1]);
        else if (event.args?.[0] === SEEK_MESSAGE && !session.menu.isOpen) void session.preview?.handle(event.args[1]);
        break;
      case "playback-restart":
        if (!session.seeking) break;
        session.seeking = false;
        this.notify(session, "seek");
        break;
      case "end-file": {
        const reason: PlayerEndReason | null =
          event.reason === "eof"
            ? "eof"
            : event.reason === "error"
              ? "error"
              : event.reason === "quit" || event.reason === "stop"
                ? "stopped"
                : null;
        if (!reason) break;
        if (reason === "error") {
          session.endError = text(event.file_error) ?? "unknown error";
          this.options.log?.warn(`[player] mpv could not play the stream: ${session.endError}`);
        }
        if (session.started) void this.end(session, reason);
        else session.earlyEnd = reason;
        break;
      }
    }
  }

  private onProperty(session: Session, name: string | undefined, data: unknown): void {
    switch (name) {
      case "time-pos":
        // `null` while unloading: the last known position is the one to report.
        if (typeof data === "number") session.positionSec = data;
        break;
      case "duration":
        if (typeof data === "number" && data > 0) session.durationSec = data;
        break;
      case "media-title":
        session.mediaTitle = text(data);
        break;
      case "track-list":
        session.tracks = parseTracks(data);
        session.menu.update(session.tracks);
        void this.hintTracks(session);
        if (session.started) this.emit("changed");
        break;
      case "vid":
        this.markSelected(session, "video", data);
        break;
      case "aid":
        this.markSelected(session, "audio", data);
        break;
      case "sid":
        this.markSelected(session, "sub", data);
        break;
      case "pause":
        if (typeof data === "boolean") this.setPaused(session, data);
        break;
      case "demuxer-cache-duration":
        if (typeof data === "number" && data >= 0) session.bufferSec = data;
        break;
      case "speed":
        if (typeof data === "number" && data > 0) session.speed = data;
        break;
      case "sub-delay":
        if (typeof data === "number") session.subtitleDelayMs = Math.round(data * 1000);
        break;
    }
  }

  private setPaused(session: Session, paused: boolean): void {
    if (session.paused === paused) return;
    session.paused = paused;
    this.clearTimer(session.pauseTimer);
    session.pauseTimer = null;
    session.pausedSince = paused ? this.now() : null;
    if (paused) {
      session.pauseTimer = this.setTimer(
        () => this.onPauseTimeout(session),
        this.options.config.paused_timeout_min * 60_000,
      );
    }
    this.notify(session, paused ? "pause" : "resume");
  }

  private onPauseTimeout(session: Session): void {
    if (session.ending || !session.paused) return;
    this.emit("pause_timeout", {
      position_sec: seconds(session.positionSec),
      item_id: session.request.itemId ?? null,
    });
    void this.end(session, "pause_timeout");
  }

  private notify(session: Session, cause: "pause" | "resume" | "seek"): void {
    if (!session.started) return;
    this.guard(() => session.request.listener?.onStatus?.(this.statusOf(session), cause));
    this.emit("changed");
  }

  private guard(callback: () => void): void {
    try {
      callback();
    } catch (e) {
      this.options.log?.warn(`[player] listener failed: ${errMsg(e)}`);
    }
  }

  private end(session: Session, reason: PlayerEndReason): Promise<void> {
    if (!session.ending) {
      // Deferred, so `ending` is set before anything can call back in here.
      const ending = Promise.resolve().then(() => this.teardown(session, reason));
      session.ending = ending;
      this.endings.add(ending);
      void ending.finally(() => this.endings.delete(ending));
    }
    return session.ending;
  }

  private async teardown(session: Session, reason: PlayerEndReason): Promise<void> {
    this.clearTimer(session.pauseTimer);
    this.clearTimer(session.menuTimer);
    this.clearTimer(session.hudTimer);
    this.clearTimer(session.hudFeedbackTimer);
    session.preview?.dispose();
    void session.chapterPictures?.clear();
    // The last observed position, also at `eof`: a stream that broke off ends the same way, and reporting the
    // full duration would mark the item as watched.
    const info: PlayerEndInfo = {
      reason,
      positionSec: session.positionSec,
      durationSec: session.durationSec,
      ...(reason === "error" && session.endError ? { error: session.endError } : {}),
    };
    if (this.session === session) {
      this.session = null;
      this.options.activity?.setInhibitor("foreground_media", false);
    }
    if (session.started) this.emit("changed");

    const grace = this.options.quitGraceMs ?? 2000;
    const exitWithin = (): Promise<unknown> => Promise.race([session.exited, sleep(grace)]);
    if (!session.hasExited) {
      if (session.client) {
        void session.client.command(["quit"], grace).catch(() => undefined);
        await exitWithin();
      }
      if (!session.hasExited) {
        session.proc.kill();
        await exitWithin();
      }
    }
    session.client?.close();
    if (this.platform !== "win32" && this.options.ipcFiles !== false) rmSync(session.ipcPath, { force: true });

    if (session.started) {
      this.guard(() => session.request.listener?.onEnded?.(info));
      this.emit("ended", info);
    }
  }
}
