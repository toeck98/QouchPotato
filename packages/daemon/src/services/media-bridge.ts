import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  MEDIA_SOURCES,
  type MediaSource,
  type MediaTransportActionName,
  type PlayerTrack,
} from "@qouchpotato/protocol";
import type { QouchPotatoConfig } from "../config/index.js";
import type { StateStore } from "../state/state-store.js";
import type { MediaPlaybackState, MediaState } from "../state/types.js";

/**
 * Media telemetry bridge.
 *
 * Feeds `state.media` (title, series/artist, position, duration, play/pause) from one or more
 * `MediaTelemetryAdapter`s and relays transport commands (play/pause/next/…) back to the active player:
 *
 *  - `WindowsSmtcAdapter`   – Windows 11 System Media Transport Controls via PowerShell + WinRT (no native addon)
 *  - `JellyfinMediaAdapter` – Jellyfin server `GET /Sessions` (richer metadata, remote control via REST)
 *  - `SimulatedMediaAdapter` – in-memory adapter for Linux dev / CI / `QOUCHPOTATO_SIMULATE=1`
 *
 * Mirrors the adapter layout of `bluetooth.ts` so the service lifecycle is identical on every platform.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type MediaTransportCommand = "play" | "pause" | "play_pause" | "stop" | "next" | "prev";

export const MEDIA_TRANSPORT_COMMANDS: readonly MediaTransportCommand[] = [
  "play",
  "pause",
  "play_pause",
  "stop",
  "next",
  "prev",
];

/** Public API action (`media.transport`) → adapter command. `seek` carries a position and is handled separately. */
const ACTION_COMMANDS: Readonly<Record<Exclude<MediaTransportActionName, "seek">, MediaTransportCommand>> = {
  play: "play",
  pause: "pause",
  toggle: "play_pause",
  stop: "stop",
  next: "next",
  previous: "prev",
};

export interface MediaTelemetrySnapshot {
  state: MediaPlaybackState;
  title: string | null;
  artist_or_series: string | null;
  position_sec: number;
  duration_sec: number;
  /** Adapter that produced the snapshot (`"smtc"`, `"jellyfin"`, …). */
  source?: string;
  /** Catalog item id, artwork URL and account of what is playing (players that know them). */
  item_id?: string | null;
  artwork_url?: string | null;
  account_id?: string | null;
  tracks?: readonly PlayerTrack[];
}

export interface MediaTelemetryAdapter {
  readonly name: string;
  /** Current playback, or `null` if the adapter sees no session. Rejects on transport errors. */
  poll(): Promise<MediaTelemetrySnapshot | null>;
  /** Sends a transport command to the player behind this adapter. `false` = not handled. */
  sendTransport?(command: MediaTransportCommand): Promise<boolean>;
  /** Jumps to an absolute position (seconds). `false` = not handled. */
  seek?(positionSec: number): Promise<boolean>;
  dispose?(): Promise<void> | void;
}

const IDLE_MEDIA = {
  state: "idle",
  title: null,
  artist_or_series: null,
  position_sec: 0,
  duration_sec: 0,
} as const satisfies MediaTelemetrySnapshot;

function idleSnapshot(): MediaTelemetrySnapshot {
  return { ...IDLE_MEDIA };
}

/** Full `state.media` block for idle (no playback, no interpolation basis). */
function idleMediaState(): MediaState {
  return { ...IDLE_MEDIA, position_at: null, playback_rate: 0, source: "none" };
}

/** Public `media.source` of a snapshot: internal adapters (e.g. `simulated`) are reported as `none`. */
function mediaSourceOf(snapshot: MediaTelemetrySnapshot): MediaSource {
  if (snapshot.state === "idle") return "none";
  return MEDIA_SOURCES.find((s) => s === snapshot.source) ?? "none";
}

const isActive = (s: MediaTelemetrySnapshot | null | undefined): s is MediaTelemetrySnapshot =>
  s !== null && s !== undefined && (s.state === "playing" || s.state === "paused");

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Non-empty trimmed string or `null`. */
function textOrNull(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t === "" ? null : t;
}

/** Finite, non-negative whole seconds. */
function secondsOf(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0;
}

const errorOf = (e: unknown): Error => (e instanceof Error ? e : new Error(String(e)));

/** 100-ns ticks, the time unit of both WinRT and Jellyfin. */
const TICKS_PER_SECOND = 10_000_000;
const secondsToTicks = (seconds: number): number => Math.round(Math.max(0, seconds) * TICKS_PER_SECOND);

// ---------------------------------------------------------------------------
// Windows SMTC adapter (PowerShell + WinRT)
// ---------------------------------------------------------------------------

/** Runs a PowerShell script and resolves with its (trimmed) stdout. */
export type SmtcPowerShellRunner = (script: string, timeoutMs: number) => Promise<string>;

const defaultSmtcRunner: SmtcPowerShellRunner = (script, timeoutMs) =>
  new Promise((resolve, reject) => {
    execFile(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        // UTF-16LE/base64: no quoting problems, non-ASCII titles survive.
        "-EncodedCommand",
        Buffer.from(script, "utf16le").toString("base64"),
      ],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 1024 * 1024, encoding: "utf8" },
      (err, stdout, stderr) => {
        if (err) {
          const detail = stderr.trim() || err.message;
          reject(new Error(`PowerShell SMTC command failed: ${detail}`));
          return;
        }
        resolve(stdout.trim());
      },
    );
  });

/** The background music has its own controls (`state.music`) and must not hide what is in the foreground. */
const MUSIC_APP_ID = "com.github.th-ch.youtube-music";

/** Shared WinRT preamble: loads the SMTC types and defines `Await` for `IAsyncOperation<T>`. */
const SMTC_PREAMBLE = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
})[0]
function Await($op, [Type]$type) {
  $task = $asTask.MakeGenericMethod($type).Invoke($null, @($op))
  $null = $task.Wait(-1)
  $task.Result
}
$manager = Await ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
$session = $manager.GetCurrentSession()
if ($null -ne $session -and $session.SourceAppUserModelId -eq '${MUSIC_APP_ID}') {
  $others = @($manager.GetSessions() | Where-Object { $_.SourceAppUserModelId -ne '${MUSIC_APP_ID}' })
  $session = $others | Where-Object { [string]$_.GetPlaybackInfo().PlaybackStatus -eq 'Playing' } | Select-Object -First 1
  if ($null -eq $session) { $session = $others | Select-Object -First 1 }
}
`;

const SMTC_POLL_SCRIPT = `${SMTC_PREAMBLE}
if ($null -eq $session) { '{"session":false}'; exit 0 }
$info = $session.GetPlaybackInfo()
$props = Await ($session.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
$timeline = $session.GetTimelineProperties()
[PSCustomObject]@{
  session = $true
  status = [string]$info.PlaybackStatus
  title = $props.Title
  artist = $props.Artist
  albumArtist = $props.AlbumArtist
  subtitle = $props.Subtitle
  position = [math]::Floor($timeline.Position.TotalSeconds)
  end = [math]::Floor($timeline.EndTime.TotalSeconds)
  app = $session.SourceAppUserModelId
} | ConvertTo-Json -Compress
`;

const SMTC_TRANSPORT_METHODS: Readonly<Record<MediaTransportCommand, string>> = {
  play: "TryPlayAsync",
  pause: "TryPauseAsync",
  play_pause: "TryTogglePlayPauseAsync",
  stop: "TryStopAsync",
  next: "TrySkipNextAsync",
  prev: "TrySkipPreviousAsync",
};

function smtcTransportScript(command: MediaTransportCommand): string {
  return `${SMTC_PREAMBLE}
if ($null -eq $session) { 'false'; exit 0 }
$ok = Await ($session.${SMTC_TRANSPORT_METHODS[command]}()) ([bool])
if ($ok) { 'true' } else { 'false' }
`;
}

function smtcSeekScript(positionSec: number): string {
  // The number is formatted by us (integer ticks), nothing from the request reaches the script verbatim.
  return `${SMTC_PREAMBLE}
if ($null -eq $session) { 'false'; exit 0 }
$ok = Await ($session.TryChangePlaybackPositionAsync([long]${secondsToTicks(positionSec)})) ([bool])
if ($ok) { 'true' } else { 'false' }
`;
}

/** Last output line of a transport / seek script is `true` when the player accepted the command. */
const smtcAccepted = (stdout: string): boolean => /^true$/i.test(stdout.trim().split(/\r?\n/).at(-1)?.trim() ?? "");

/**
 * Parses the compact JSON printed by the SMTC poll script. Returns `null` when there is no media session (or
 * the output is not usable). `Stopped`/`Closed`/other statuses map to `"idle"`.
 */
export function parseSmtcOutput(stdout: string): MediaTelemetrySnapshot | null {
  const text = stdout.trim();
  if (text === "") return null;
  // PowerShell may print warnings before the JSON: take the last line that looks like an object.
  const line = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .reverse()
    .find((l) => l.startsWith("{") && l.endsWith("}"));
  if (line === undefined) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(raw) || raw["session"] === false) return null;

  const status = typeof raw["status"] === "string" ? raw["status"].toLowerCase() : "";
  const state: MediaPlaybackState = status === "playing" ? "playing" : status === "paused" ? "paused" : "idle";
  return {
    state,
    title: textOrNull(raw["title"]),
    artist_or_series: textOrNull(raw["artist"]) ?? textOrNull(raw["albumArtist"]) ?? textOrNull(raw["subtitle"]),
    position_sec: secondsOf(raw["position"]),
    duration_sec: secondsOf(raw["end"]),
    source: "smtc",
  };
}

export interface WindowsSmtcAdapterOptions {
  platform?: NodeJS.Platform;
  /** Injectable PowerShell runner (deterministic unit tests). */
  run?: SmtcPowerShellRunner;
  /** Timeout for a single PowerShell call. Default 8000 ms. */
  timeoutMs?: number;
}

/**
 * Reads the current Windows media session (any player that integrates with the system media overlay: Edge,
 * Jellyfin Media Player, Spotify, …) and controls it. Needs no native toolchain – PowerShell + WinRT only.
 */
export class WindowsSmtcAdapter implements MediaTelemetryAdapter {
  readonly name = "smtc";
  private readonly platform: NodeJS.Platform;
  private readonly run: SmtcPowerShellRunner;
  private readonly timeoutMs: number;

  constructor(options: WindowsSmtcAdapterOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.run = options.run ?? defaultSmtcRunner;
    this.timeoutMs = options.timeoutMs ?? 8000;
  }

  async poll(): Promise<MediaTelemetrySnapshot | null> {
    if (this.platform !== "win32") return null;
    return parseSmtcOutput(await this.run(SMTC_POLL_SCRIPT, this.timeoutMs));
  }

  async sendTransport(command: MediaTransportCommand): Promise<boolean> {
    if (this.platform !== "win32") return false;
    return smtcAccepted(await this.run(smtcTransportScript(command), this.timeoutMs));
  }

  async seek(positionSec: number): Promise<boolean> {
    if (this.platform !== "win32") return false;
    return smtcAccepted(await this.run(smtcSeekScript(positionSec), this.timeoutMs));
  }
}

// ---------------------------------------------------------------------------
// Jellyfin adapter (GET /Sessions, POST /Sessions/{id}/Playing/{cmd})
// ---------------------------------------------------------------------------

export type MediaFetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const ticksToSeconds = (ticks: unknown): number =>
  typeof ticks === "number" && Number.isFinite(ticks) ? Math.max(0, Math.floor(ticks / TICKS_PER_SECOND)) : 0;

function jellyfinSnapshot(session: Record<string, unknown>, item: Record<string, unknown>): MediaTelemetrySnapshot {
  const playState = isRecord(session["PlayState"]) ? session["PlayState"] : {};
  const type = item["Type"];
  let artist: string | null;
  if (type === "Episode") {
    artist = textOrNull(item["SeriesName"]);
  } else if (type === "Audio") {
    const artists = Array.isArray(item["Artists"]) ? item["Artists"] : [];
    artist = textOrNull(artists[0]) ?? textOrNull(item["AlbumArtist"]);
  } else {
    const year = item["ProductionYear"];
    artist = typeof year === "number" && Number.isFinite(year) && year !== 0 ? String(year) : null;
  }
  return {
    state: playState["IsPaused"] === true ? "paused" : "playing",
    title: textOrNull(item["Name"]),
    artist_or_series: artist,
    position_sec: ticksToSeconds(playState["PositionTicks"]),
    duration_sec: ticksToSeconds(item["RunTimeTicks"]),
    source: "jellyfin",
  };
}

/**
 * Picks the session to mirror from a Jellyfin `/Sessions` response: it must have a `NowPlayingItem` (and an id
 * for remote control). With a non-empty `deviceName`, only sessions whose `DeviceName` or `Client` contains it
 * (case-insensitive) qualify – no match → `null`. Without a filter the first playing session wins. Among the
 * qualifying sessions an actively playing one is preferred over a paused one.
 */
export function parseJellyfinSessions(
  sessions: unknown,
  deviceName?: string,
): { sessionId: string; snapshot: MediaTelemetrySnapshot } | null {
  if (!Array.isArray(sessions)) return null;
  const filter = deviceName?.trim().toLowerCase() ?? "";

  const candidates: {
    id: string;
    session: Record<string, unknown>;
    item: Record<string, unknown>;
  }[] = [];
  for (const s of sessions) {
    if (!isRecord(s)) continue;
    const item = s["NowPlayingItem"];
    const id = s["Id"];
    if (!isRecord(item) || typeof id !== "string" || id === "") continue;
    if (filter !== "") {
      const haystack = [s["DeviceName"], s["Client"]].filter((v): v is string => typeof v === "string");
      if (!haystack.some((h) => h.toLowerCase().includes(filter))) continue;
    }
    candidates.push({ id, session: s, item });
  }
  if (candidates.length === 0) return null;

  const isPaused = (c: (typeof candidates)[number]): boolean =>
    isRecord(c.session["PlayState"]) && c.session["PlayState"]["IsPaused"] === true;
  const chosen = candidates.find((c) => !isPaused(c)) ?? candidates[0]!;
  return { sessionId: chosen.id, snapshot: jellyfinSnapshot(chosen.session, chosen.item) };
}

const JELLYFIN_PLAYSTATE_COMMANDS: Readonly<Record<MediaTransportCommand, string>> = {
  play: "Unpause",
  pause: "Pause",
  play_pause: "PlayPause",
  stop: "Stop",
  next: "NextTrack",
  prev: "PreviousTrack",
};

export interface JellyfinMediaAdapterOptions {
  server_url: string;
  /** Optional; without a key no `Authorization` header is sent. */
  api_key?: string;
  device_name?: string;
  fetch?: MediaFetchLike;
  /** Per-request timeout. Default 3000 ms. */
  timeoutMs?: number;
}

/** Mirrors (and controls) a Jellyfin playback session via the server's REST API. */
export class JellyfinMediaAdapter implements MediaTelemetryAdapter {
  readonly name = "jellyfin";
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly deviceName: string;
  private readonly fetchFn: MediaFetchLike;
  private readonly timeoutMs: number;
  private sessionId: string | null = null;

  constructor(options: JellyfinMediaAdapterOptions) {
    this.baseUrl = options.server_url.trim().replace(/\/+$/, "");
    this.apiKey = options.api_key?.trim() ?? "";
    this.deviceName = options.device_name?.trim() ?? "";
    this.fetchFn = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? 3000;
  }

  /** Id of the session mirrored by the last poll (target of transport commands). */
  get activeSessionId(): string | null {
    return this.sessionId;
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (this.apiKey !== "") headers["Authorization"] = `MediaBrowser Token="${this.apiKey}"`;
    return headers;
  }

  async poll(): Promise<MediaTelemetrySnapshot | null> {
    if (this.baseUrl === "") return null;
    // The key is never part of an error message: only status / transport failure text is surfaced.
    const res = await this.fetchFn(`${this.baseUrl}/Sessions`, {
      method: "GET",
      headers: this.headers(),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`Jellyfin /Sessions failed: HTTP ${res.status}`);
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new Error("Jellyfin /Sessions returned invalid JSON");
    }
    const picked = parseJellyfinSessions(body, this.deviceName);
    this.sessionId = picked?.sessionId ?? null;
    return picked?.snapshot ?? null;
  }

  async sendTransport(command: MediaTransportCommand): Promise<boolean> {
    return this.postPlaystate(JELLYFIN_PLAYSTATE_COMMANDS[command]);
  }

  async seek(positionSec: number): Promise<boolean> {
    return this.postPlaystate(`Seek?seekPositionTicks=${secondsToTicks(positionSec)}`);
  }

  private async postPlaystate(command: string): Promise<boolean> {
    const id = this.sessionId;
    if (id === null || this.baseUrl === "") return false;
    const res = await this.fetchFn(`${this.baseUrl}/Sessions/${encodeURIComponent(id)}/Playing/${command}`, {
      method: "POST",
      headers: this.headers(),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    return res.ok;
  }

  dispose(): void {
    this.sessionId = null;
  }
}

// ---------------------------------------------------------------------------
// Simulated adapter (Linux dev / CI / QOUCHPOTATO_SIMULATE=1)
// ---------------------------------------------------------------------------

/**
 * In-memory adapter. Starts idle (`poll()` → `null`) so a simulated boot never triggers the playback
 * auto-sync; tests and dev tools drive it with `setNowPlaying()` / `clear()`.
 */
export class SimulatedMediaAdapter implements MediaTelemetryAdapter {
  readonly name = "simulated";
  readonly sentCommands: MediaTransportCommand[] = [];
  readonly seeks: number[] = [];
  private current: MediaTelemetrySnapshot | null = null;

  constructor(initial: MediaTelemetrySnapshot | null = null) {
    this.setNowPlaying(initial);
  }

  setNowPlaying(snapshot: MediaTelemetrySnapshot | null): void {
    this.current = snapshot === null ? null : { source: this.name, ...snapshot };
  }

  clear(): void {
    this.current = null;
  }

  async poll(): Promise<MediaTelemetrySnapshot | null> {
    return this.current === null ? null : { ...this.current };
  }

  async sendTransport(command: MediaTransportCommand): Promise<boolean> {
    this.sentCommands.push(command);
    const cur = this.current;
    if (cur === null) return true;
    switch (command) {
      case "play":
        cur.state = "playing";
        break;
      case "pause":
        cur.state = "paused";
        break;
      case "play_pause":
        cur.state = cur.state === "playing" ? "paused" : "playing";
        break;
      case "stop":
        this.current = null;
        break;
      case "next":
      case "prev":
        cur.position_sec = 0;
        break;
    }
    return true;
  }

  async seek(positionSec: number): Promise<boolean> {
    this.seeks.push(positionSec);
    const cur = this.current;
    if (cur !== null) cur.position_sec = cur.duration_sec > 0 ? Math.min(positionSec, cur.duration_sec) : positionSec;
    return true;
  }
}

// ---------------------------------------------------------------------------
// MediaBridgeService
// ---------------------------------------------------------------------------

export interface MediaBridgeEvents {
  media_error: [error: Error];
  updated: [snapshot: MediaTelemetrySnapshot];
}

export interface MediaBridgeDeps {
  state: StateStore;
  adapters: readonly MediaTelemetryAdapter[];
}

/** Same media item/state, ignoring the progressing position. */
function sameMeta(a: MediaTelemetrySnapshot, b: MediaTelemetrySnapshot): boolean {
  return (
    a.state === b.state &&
    a.title === b.title &&
    a.artist_or_series === b.artist_or_series &&
    a.duration_sec === b.duration_sec &&
    (a.source ?? null) === (b.source ?? null) &&
    (a.item_id ?? null) === (b.item_id ?? null) &&
    (a.artwork_url ?? null) === (b.artwork_url ?? null) &&
    (a.account_id ?? null) === (b.account_id ?? null) &&
    JSON.stringify(a.tracks) === JSON.stringify(b.tracks)
  );
}

/** Poll interval (ms) in the launcher without active playback (never faster than `media.poll_interval_ms`). */
export const MEDIA_IDLE_POLL_MS = 10_000;
/** Poll interval (ms) while a game is in the foreground and no media is active. */
export const MEDIA_GAMING_POLL_MS = 30_000;
/** Position deviation (s) from the interpolated expectation that counts as a seek and is broadcast. */
export const MEDIA_SEEK_THRESHOLD_SEC = 3;
const MEDIA_GAMING_APPS: ReadonlySet<string> = new Set(["steam", "steam_game", "emulationstation"]);

export class MediaBridgeService extends EventEmitter<MediaBridgeEvents> {
  private readonly cfg: QouchPotatoConfig["media"];
  private readonly state: StateStore;
  private readonly adapters: readonly MediaTelemetryAdapter[];

  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private inflight: Promise<MediaTelemetrySnapshot> | null = null;
  private running = false;
  private disposed = false;
  private last: MediaTelemetrySnapshot;
  /** What clients currently know (last broadcast) + when: the baseline for position interpolation. */
  private published: { snapshot: MediaTelemetrySnapshot; at: number };
  private pollInFlight = false;
  private unsubscribeState: (() => void) | null = null;
  private activeAdapter: MediaTelemetryAdapter | null = null;
  /** Last error message per adapter: an unchanged failure is reported once, not every poll. */
  private readonly lastErrors = new Map<MediaTelemetryAdapter, string>();

  constructor(config: Pick<QouchPotatoConfig, "media">, deps: MediaBridgeDeps) {
    super();
    this.cfg = config.media;
    this.state = deps.state;
    this.adapters = [...deps.adapters];
    const m = this.state.getState().media;
    this.last = {
      state: m.state,
      title: m.title,
      artist_or_series: m.artist_or_series,
      position_sec: m.position_sec,
      duration_sec: m.duration_sec,
    };
    this.published = { snapshot: { ...this.last }, at: m.position_at ? Date.parse(m.position_at) : Date.now() };
  }

  get enabled(): boolean {
    return this.cfg.enabled;
  }

  /** Name of the adapter whose snapshot is currently mirrored (`null` when idle). */
  get activeSource(): string | null {
    return this.activeAdapter?.name ?? null;
  }

  async start(): Promise<void> {
    if (this.disposed || this.running) return;
    if (!this.cfg.enabled) {
      // Disabled: nobody else feeds media.*, so make sure no stale playback lingers in the state.
      this.last = idleSnapshot();
      this.published = { snapshot: idleSnapshot(), at: Date.now() };
      this.state.setMedia(idleMediaState());
      return;
    }
    this.running = true;
    this.unsubscribeState = this.state.subscribe((event) => {
      // Foreground app changed (launcher / player / game): the poll cadence may have to change.
      if (event.diff.active_app !== undefined) this.reschedule();
    });
    await this.pollOnce();
  }

  stop(): void {
    this.running = false;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    this.unsubscribeState?.();
    this.unsubscribeState = null;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.stop();
    await Promise.allSettled(this.adapters.map(async (a) => a.dispose?.()));
    this.removeAllListeners();
  }

  /**
   * Delay until the next poll: normal while media is active (or another app such as a player is in the
   * foreground), relaxed in the launcher without playback, throttled while gaming without playback.
   */
  pollDelayMs(): number {
    const normal = this.cfg.poll_interval_ms;
    if (this.last.state === "playing" || this.last.state === "paused") return normal;
    const app = this.state.getState().active_app;
    if (app === "launcher") return Math.max(normal, MEDIA_IDLE_POLL_MS);
    if (MEDIA_GAMING_APPS.has(app)) return Math.max(normal, MEDIA_GAMING_POLL_MS);
    return normal;
  }

  private reschedule(): void {
    if (!this.running || this.disposed || this.pollInFlight) return;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => void this.pollOnce(), this.pollDelayMs());
    this.pollTimer.unref?.();
  }

  private async pollOnce(): Promise<void> {
    this.pollInFlight = true;
    try {
      await this.pollNow();
    } finally {
      this.pollInFlight = false;
    }
    this.reschedule();
  }

  /**
   * Polls every adapter once, picks the winner and syncs the StateStore. Never rejects. Overlapping calls share
   * the poll that is already in flight.
   */
  pollNow(): Promise<MediaTelemetrySnapshot> {
    if (this.disposed) return Promise.resolve({ ...this.last });
    this.inflight ??= this.poll().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async poll(): Promise<MediaTelemetrySnapshot> {
    if (!this.cfg.enabled) return { ...this.last };
    const results = await Promise.all(
      this.adapters.map(async (adapter) => {
        try {
          const snapshot = await adapter.poll();
          this.lastErrors.delete(adapter);
          return { adapter, snapshot };
        } catch (err) {
          this.reportAdapterError(adapter, err);
          return { adapter, snapshot: null };
        }
      }),
    );
    if (this.disposed) return { ...this.last };

    // What the daemon plays itself wins (`mpv`, `twitch`), then Jellyfin (richest metadata, incl.
    // series/artist); otherwise the first adapter with an active (playing/paused) snapshot in configuration order.
    const active = results.filter((r): r is { adapter: MediaTelemetryAdapter; snapshot: MediaTelemetrySnapshot } =>
      isActive(r.snapshot),
    );
    const winner =
      active.find((r) => r.adapter.name === "mpv") ??
      active.find((r) => r.adapter.name === "twitch") ??
      active.find((r) => r.adapter.name === "jellyfin") ??
      active[0];
    this.activeAdapter = winner?.adapter ?? null;
    const next: MediaTelemetrySnapshot = winner
      ? { ...winner.snapshot, source: winner.snapshot.source ?? winner.adapter.name }
      : idleSnapshot();
    this.publish(next);
    return { ...this.last };
  }

  private publish(next: MediaTelemetrySnapshot): void {
    const normalized: MediaTelemetrySnapshot = {
      state: next.state,
      title: next.title,
      artist_or_series: next.artist_or_series,
      position_sec: secondsOf(next.position_sec),
      duration_sec: secondsOf(next.duration_sec),
      ...(next.source !== undefined ? { source: next.source } : {}),
      ...(next.item_id ? { item_id: next.item_id } : {}),
      ...(next.artwork_url ? { artwork_url: next.artwork_url } : {}),
      ...(next.account_id ? { account_id: next.account_id } : {}),
      ...(next.tracks?.length ? { tracks: next.tracks } : {}),
    };
    const now = Date.now();
    this.last = normalized;
    if (!this.needsBroadcast(normalized, now)) return;
    this.published = { snapshot: normalized, at: now };
    this.state.setMedia({
      state: normalized.state,
      title: normalized.title,
      artist_or_series: normalized.artist_or_series,
      position_sec: normalized.position_sec,
      duration_sec: normalized.duration_sec,
      position_at: normalized.state === "idle" ? null : new Date(now).toISOString(),
      playback_rate: normalized.state === "playing" ? 1 : 0,
      source: mediaSourceOf(normalized),
      // Absent fields of a previous item are reset to `null` by the store.
      ...(normalized.item_id ? { item_id: normalized.item_id } : {}),
      ...(normalized.artwork_url ? { artwork_url: normalized.artwork_url } : {}),
      ...(normalized.account_id ? { account_id: normalized.account_id } : {}),
      ...(normalized.tracks ? { tracks: normalized.tracks } : {}),
    });
    this.emit("updated", { ...normalized });
  }

  /**
   * Metadata/state changes always broadcast. A merely advancing position does not (clients interpolate from
   * `position_at`/`playback_rate`); only a deviation from the interpolated expectation > 3 s (seek/drift) does.
   * While paused any position change counts.
   */
  private needsBroadcast(next: MediaTelemetrySnapshot, now: number): boolean {
    const base = this.published.snapshot;
    if (!sameMeta(next, base)) return true;
    if (next.state === "idle") return false;
    if (next.state === "paused") return next.position_sec !== base.position_sec;
    const expected = base.position_sec + (now - this.published.at) / 1000;
    return Math.abs(next.position_sec - expected) > MEDIA_SEEK_THRESHOLD_SEC;
  }

  private reportAdapterError(adapter: MediaTelemetryAdapter, err: unknown): void {
    const error = errorOf(err);
    if (this.lastErrors.get(adapter) === error.message) return;
    this.lastErrors.set(adapter, error.message);
    const wrapped = new Error(`[${adapter.name}] ${error.message}`, { cause: error });
    this.emit("media_error", wrapped);
  }

  /**
   * Forwards a transport command to the player: the adapter that currently supplies the state first, then the
   * others. Resolves `true` as soon as one adapter handled it; failures are reported as `media_error`.
   */
  sendTransport(command: MediaTransportCommand): Promise<boolean> {
    return this.dispatch((adapter) => adapter.sendTransport?.(command));
  }

  /**
   * Transport action of the public API (`POST /api/v1/media/transport`, WS `media.transport`). Same routing as
   * {@link sendTransport}; a handled action triggers a poll so that clients see the result without waiting for
   * the (possibly relaxed) poll interval. `false` = no player took it, the caller may fall back to a media key.
   */
  async transport(action: MediaTransportActionName, positionSec?: number): Promise<boolean> {
    let handled: boolean;
    if (action === "seek") {
      if (positionSec === undefined) return false;
      handled = await this.dispatch((adapter) => adapter.seek?.(positionSec));
    } else {
      handled = await this.sendTransport(ACTION_COMMANDS[action]);
    }
    if (handled) void this.pollNow();
    return handled;
  }

  private async dispatch(send: (adapter: MediaTelemetryAdapter) => Promise<boolean> | undefined): Promise<boolean> {
    if (this.disposed || !this.cfg.enabled) return false;
    // The built-in player first (it declines while idle), even before the first poll saw its playback.
    const first = [this.adapters.find((a) => a.name === "mpv"), this.activeAdapter].filter((a) => !!a);
    const ordered = [...new Set([...first, ...this.adapters])];
    for (const adapter of ordered) {
      try {
        if ((await send(adapter)) === true) return true;
      } catch (err) {
        this.reportAdapterError(adapter, err);
      }
    }
    return false;
  }
}
