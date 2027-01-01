import { randomBytes, timingSafeEqual } from "node:crypto";
import type { CatalogPlayResult, RemoteKey, TwitchPlayerMode } from "@qouchpotato/protocol";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import type { SettingsStore } from "../../core/settings-store.js";
import type { AppLaunchResult, AppManager, ForegroundClaim } from "../app-manager.js";
import type { MediaKey } from "../audio-arbiter.js";
import type { MediaTelemetryAdapter, MediaTelemetrySnapshot, MediaTransportCommand } from "../media-bridge.js";
import type { PlayerEndInfo, PlayerHost, PlayRequest } from "../player-host.js";
import { TwitchError, type TwitchStream } from "./twitch-client.js";
import type { TwitchService } from "./twitch-service.js";
import type { TwitchStreamResolver } from "./twitch-stream-resolver.js";

/**
 * Plays live streams, in one of two ways (`twitch.player`):
 *
 * - `embed` (default): the official embed of Twitch in a kiosk window of its own (`/twitch.html` of the launcher).
 * - `mpv`: the built-in player with the stream address from yt-dlp. No chat, but everything works without a mouse.
 *
 * A change of the mode counts from the next playback on; what plays is controlled the way it was started.
 *
 * The page gets no API token. A random key, valid as long as the daemon runs, lets it receive what to show and report
 * what it does – nothing else. It is passed in the fragment, which browsers send to nobody.
 */

export const TWITCH_PLAYER_PAGE = "/twitch.html";
const EVENTS_PATH = "/twitch/player/events";
const REPORT_PATH = "/twitch/player/report";
/** Title and category change during a stream. */
export const TWITCH_REFRESH_MS = 120_000;
/** The stream is over: time to pick another channel before the launcher comes back. */
export const TWITCH_OFFLINE_MS = 60_000;
/** Proxies and browsers give up on a silent connection. */
const KEEP_ALIVE_MS = 25_000;

const reportSchema = z.discriminatedUnion("event", [
  z.object({ event: z.enum(["playing", "paused", "offline"]), login: z.string().max(25) }),
  z.object({ event: z.enum(["back", "next", "previous", "chat"]) }),
]);
type PlayerReport = z.output<typeof reportSchema>;

/** What the page is told. `show` also after a reload of the page. */
export type TwitchPageMessage =
  | { type: "show"; login: string; name: string; title: string | null; game: string | null; chat: boolean }
  /** `toggle`: the page knows better than the daemon whether it plays. */
  | { type: "play" | "pause" | "toggle" };

export interface TwitchPlayerOptions {
  twitch: Pick<TwitchService, "followed" | "find">;
  apps: Pick<AppManager, "launch" | "getActiveApp" | "onLeaveApp" | "on" | "claimForeground">;
  /** Both needed for the mode `mpv`. */
  player?: TwitchPlayerHost;
  resolver?: TwitchStreamResolver;
  settings: Pick<SettingsStore, "get" | "patch">;
  /** Port of the daemon on this computer. */
  port: () => number;
  /** Something changed that `poll` reports. */
  onChanged?: () => void;
  now?: () => number;
  log?: { warn(message: string): void };
}

/** Keys of mpv's window, mapped like those of the embed page. */
const MPV_KEYS: Readonly<Record<string, string>> = {
  UP: "next",
  PGUP: "next",
  NEXT: "next",
  DOWN: "previous",
  PGDWN: "previous",
  PREV: "previous",
  ENTER: "toggle",
  SPACE: "toggle",
  // Nothing to seek in a live stream.
  LEFT: "none",
  RIGHT: "none",
};

/** Keys of the remote while the embed is on the screen, mapped like those of its page. */
const EMBED_KEYS: Readonly<Partial<Record<RemoteKey, "next" | "previous" | "chat" | "toggle" | "back">>> = {
  UP: "next",
  DOWN: "previous",
  LEFT: "chat",
  RIGHT: "chat",
  ENTER: "toggle",
  BACK: "back",
};

/** What the built-in player needs of {@link PlayerHost}. */
export type TwitchPlayerHost = Pick<
  PlayerHost,
  "assertAvailable" | "play" | "stopPlayback" | "sendTransport" | "status" | "pid"
>;

interface MpvPlayback {
  claim: ForegroundClaim;
  /** `null`: the stream ended while the next channel is still being looked up. */
  request: PlayRequest | null;
}

interface Pending {
  stream: TwitchStream;
  abort: AbortController;
}

type Send = (message: TwitchPageMessage) => void;

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class TwitchPlayer implements MediaTelemetryAdapter {
  readonly name = "twitch";
  private readonly key = randomBytes(24).toString("base64url");
  private readonly now: () => number;
  private readonly pages = new Map<Send, () => void>();
  private channel: TwitchStream | null = null;
  /** `null`: nothing can be seen (yet). */
  private state: "playing" | "paused" | null = null;
  private pausedAt = 0;
  private refreshTimer: NodeJS.Timeout | null = null;
  private offlineTimer: NodeJS.Timeout | null = null;
  /** The playback in the built-in player; `null`: none, or the embed. */
  private mpv: MpvPlayback | null = null;
  /** The channel whose address is being looked up. */
  private pending: Pending | null = null;
  /** Starts in the built-in player happen one after the other. */
  private starting: Promise<unknown> = Promise.resolve();
  /** The screen is being taken for mpv right now. */
  private claiming = false;

  constructor(private readonly options: TwitchPlayerOptions) {
    this.now = options.now ?? Date.now;
    options.apps.onLeaveApp("twitch", () => {
      // The window is closed once the next app is on the screen; until then nobody should hear it.
      this.send({ type: "pause" });
      this.setState(null);
      return this.endMpv();
    });
    options.apps.on("exited", ({ app }) => {
      if (app === "twitch") this.setState(null);
    });
  }

  /** `localhost`: Twitch allows embedding without HTTPS only there. */
  get url(): string {
    return `http://localhost:${this.options.port()}${TWITCH_PLAYER_PAGE}#${this.key}`;
  }

  get chat(): boolean {
    return this.options.settings.get().twitch.chat;
  }

  get playerMode(): TwitchPlayerMode {
    return this.options.settings.get().twitch.player;
  }

  private get onScreen(): boolean {
    return this.options.apps.getActiveApp() === "twitch";
  }

  /** Plays a channel, if it is live. */
  async play(login: string): Promise<CatalogPlayResult> {
    const stream = await this.options.twitch.find(login);
    if (!stream) throw new TwitchError("channel_offline");
    const mode = this.playerMode;
    const { started } = await this.show(stream, mode);
    if (mode === "mpv") return { ok: true, started, app_id: "twitch", player: "mpv" };
    return { ok: true, started: true, app_id: "twitch", player: "twitch_embed" };
  }

  /** Opens Twitch without a choice: the channel of the last time, else the followed one with the most viewers. */
  async open(): Promise<AppLaunchResult> {
    if (this.onScreen) {
      if (!this.mpv) return this.options.apps.launch("twitch", undefined, { url: this.url });
      const pid = this.options.player?.pid;
      this.mpv.claim.focus(pid);
      return { app: "twitch", started: false, focused: true, pid };
    }
    const last = this.channel && (await this.options.twitch.find(this.channel.login));
    const stream = last ?? (await this.options.twitch.followed())[0];
    if (!stream) throw new TwitchError("nothing_live");
    return this.show(stream);
  }

  async setPlayerMode(mode: TwitchPlayerMode): Promise<void> {
    if (mode === this.playerMode) return;
    await this.options.settings.patch({ twitch: { player: mode } });
    // What plays belongs to the other player: end it, the new one takes over with the next playback.
    this.abortPending();
    if (this.onScreen) await this.options.apps.launch("launcher");
  }

  async setChat(chat: boolean): Promise<void> {
    await this.options.settings.patch({ twitch: { chat } });
    this.sendChannel();
  }

  /** `true`: the key was for Twitch. */
  handleKey(key: MediaKey): boolean {
    if (!this.onScreen) return false;
    if (key === "channel_up" || key === "next") this.zap(1);
    else if (key === "channel_down" || key === "previous") this.zap(-1);
    else void this.sendTransport(key === "toggle" ? "play_pause" : key);
    return true;
  }

  /**
   * Keys of the remote (TV, phone, Home Assistant) for the embed. They must not be pressed on this computer: the
   * frames of Twitch take the focus of the window, and the page around them would never see the key. mpv gets its
   * keys itself.
   */
  handleRemoteKey(key: RemoteKey): boolean {
    const action = EMBED_KEYS[key];
    if (!action || !this.onScreen || this.mpv) return false;
    if (action === "toggle") this.send({ type: "toggle" });
    else this.report({ event: action });
    return true;
  }

  /** For the shutdown: ends what plays, without touching the screen. */
  stop(): Promise<void> {
    const ended = this.endMpv();
    this.setState(null);
    for (const close of [...this.pages.values()]) close();
    return ended;
  }

  // ---- media ---------------------------------------------------------------------

  async poll(): Promise<MediaTelemetrySnapshot | null> {
    const { channel, state } = this;
    if (!channel || !state) return null;
    const startedAt = channel.startedAt ? Date.parse(channel.startedAt) : Number.NaN;
    const at = state === "paused" ? this.pausedAt : this.now();
    return {
      state,
      title: channel.title ?? channel.name,
      artist_or_series: channel.game ? `${channel.name} · ${channel.game}` : channel.name,
      position_sec: Number.isNaN(startedAt) ? 0 : Math.max(0, Math.floor((at - startedAt) / 1000)),
      duration_sec: 0,
      item_id: `tw:${channel.login}`,
    };
  }

  async sendTransport(command: MediaTransportCommand): Promise<boolean> {
    if (!this.onScreen) return false;
    switch (command) {
      case "next":
        this.zap(1);
        break;
      case "prev":
        this.zap(-1);
        break;
      case "stop":
        this.leave();
        break;
      default:
        if (this.mpv) {
          const { request } = this.mpv;
          if (request) await this.options.player?.sendTransport(command, request);
        } else {
          this.send({ type: command === "play_pause" ? (this.state === "paused" ? "play" : "pause") : command });
        }
    }
    return true;
  }

  // ---- channel -------------------------------------------------------------------

  private async show(stream: TwitchStream, mode = this.playerMode): Promise<AppLaunchResult> {
    if (mode === "mpv") return this.playMpv(stream);
    this.abortPending();
    this.setState(null);
    this.channel = stream;
    this.sendChannel();
    return this.options.apps.launch("twitch", undefined, { url: this.url });
  }

  /** To the next or previous followed channel, in the order of the row in the launcher. */
  private zap(step: 1 | -1): void {
    const change = async (): Promise<void> => {
      const live = await this.options.twitch.followed();
      // Counted from the channel that was asked for last, even if it is not on the screen yet.
      const current = this.pending?.stream.login ?? this.channel?.login;
      const index = live.findIndex((s) => s.login === current);
      const next = index < 0 ? live[0] : live[(index + step + live.length) % live.length];
      if (!next || next.login === current || !this.onScreen) return;
      if (this.mpv) {
        // Back to what still plays: nothing to load.
        if (next.login === this.channel?.login && this.mpv.request) this.abortPending();
        else await this.playMpv(next);
        return;
      }
      this.setState(null);
      this.channel = next;
      this.sendChannel();
    };
    change().catch((e: unknown) => this.options.log?.warn(`[twitch] changing the channel failed: ${errMsg(e)}`));
  }

  private leave(): void {
    if (!this.onScreen) return;
    this.options.apps
      .launch("launcher")
      .catch((e: unknown) => this.options.log?.warn(`[twitch] returning to the launcher failed: ${errMsg(e)}`));
  }

  private setState(state: "playing" | "paused" | null): void {
    if (this.offlineTimer) clearTimeout(this.offlineTimer);
    this.offlineTimer = null;
    if (state === this.state) return;
    this.state = state;
    if (state === "paused") this.pausedAt = this.now();
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.refreshTimer = null;
    if (state) {
      this.refreshTimer = setInterval(() => void this.refresh(), TWITCH_REFRESH_MS);
      this.refreshTimer.unref?.();
    }
    this.options.onChanged?.();
  }

  private async refresh(): Promise<void> {
    const { channel } = this;
    if (!channel) return;
    // What is on the screen counts, not what Twitch says about it.
    const stream = await this.options.twitch.find(channel.login).catch(() => null);
    if (!stream || this.channel !== channel) return;
    this.channel = stream;
    if (stream.title !== channel.title || stream.game !== channel.game) this.sendChannel();
    this.options.onChanged?.();
  }

  // ---- built-in player -------------------------------------------------------------

  /**
   * The address is looked up first: until it is there the screen stays as it is, after a change of the channel the
   * previous one keeps playing. `started: false`: given up for another channel, or the viewer went elsewhere.
   */
  private async playMpv(stream: TwitchStream): Promise<AppLaunchResult> {
    const { apps, player, resolver } = this.options;
    if (!player || !resolver) throw new TwitchError("stream_unavailable");
    // Before anything moves: throws with a message if there is no mpv.
    player.assertAvailable();
    // The window of the embed must not go on playing behind mpv.
    if (this.onScreen && !this.mpv?.claim.active) await apps.launch("launcher");
    this.abortPending();
    const pending: Pending = { stream, abort: new AbortController() };
    this.pending = pending;
    const { signal } = pending.abort;
    // Whoever leaves what is on the screen now does not want the stream to show up any more.
    // Not the stream that was asked for before taking the screen just now.
    const unwatch = apps.onLeaveApp(apps.getActiveApp(), () => {
      if (!this.claiming) pending.abort.abort();
    });
    let url: string;
    try {
      url = await resolver.resolve(stream.login, signal).finally(unwatch);
    } catch (e) {
      const superseded = this.pending !== pending;
      if (!superseded) {
        this.pending = null;
        // The previous stream ended in the meantime: there is nothing left to watch.
        if (this.mpv && !this.mpv.request) await this.releaseMpv();
      }
      if (superseded || signal.aborted) return this.notStarted();
      throw e;
    }
    const started = this.starting.then(() => this.startMpv(player, pending, url));
    this.starting = started.catch(() => undefined);
    return started;
  }

  private async startMpv(player: TwitchPlayerHost, pending: Pending, url: string): Promise<AppLaunchResult> {
    const { stream, abort } = pending;
    if (abort.signal.aborted) {
      if (this.pending === pending) this.pending = null;
      return this.notStarted();
    }
    let playback = this.mpv;
    if (!playback?.claim.active) {
      this.claiming = true;
      const claim = await this.options.apps.claimForeground("twitch", { onLeave: () => this.endMpv() }).finally(() => {
        this.claiming = false;
      });
      if (!claim.active || abort.signal.aborted) {
        await claim.release();
        return this.notStarted();
      }
      playback = { claim, request: null };
      this.mpv = playback;
    }
    if (this.pending === pending) this.pending = null;

    const request = this.mpvRequest(stream, url);
    playback.request = request;
    this.setState(null);
    this.channel = stream;
    try {
      await player.play(request);
    } catch (e) {
      if (this.mpv === playback) await this.releaseMpv();
      throw e;
    }
    // Left while mpv was starting.
    if (this.mpv !== playback) {
      await player.stopPlayback(request);
      return this.notStarted();
    }
    playback.claim.focus(player.pid);
    const status = player.status();
    if (status) this.setState(status.paused ? "paused" : "playing");
    return { app: "twitch", started: true, focused: true, pid: player.pid };
  }

  private mpvRequest(stream: TwitchStream, url: string): PlayRequest {
    const request: PlayRequest = {
      url,
      title: stream.title ?? stream.name,
      artistOrSeries: stream.name,
      itemId: `tw:${stream.login}`,
      ownerControls: true,
      keys: MPV_KEYS,
      listener: {
        onStatus: ({ paused }) => {
          if (this.mpv?.request === request) this.setState(paused ? "paused" : "playing");
        },
        onKey: (action) => {
          if (this.mpv?.request !== request) return;
          if (action === "next") this.zap(1);
          else if (action === "previous") this.zap(-1);
          else if (action === "toggle") {
            this.sendTransport("play_pause").catch((e: unknown) =>
              this.options.log?.warn(`[twitch] pausing failed: ${errMsg(e)}`),
            );
          }
        },
        onEnded: (info) => this.mpvEnded(request, info),
      },
    };
    return request;
  }

  /** Back or stop in mpv, the end of the stream, a long pause, or mpv failed. */
  private mpvEnded(request: PlayRequest, { reason }: PlayerEndInfo): void {
    // Replaced by the next channel, or ended by us.
    if (this.mpv?.request !== request) return;
    this.mpv.request = null;
    this.setState(null);
    // The stream ending by itself does not cancel a change of the channel.
    if (this.pending && (reason === "eof" || reason === "error")) return;
    this.releaseMpv().catch((e: unknown) =>
      this.options.log?.warn(`[twitch] returning to the launcher failed: ${errMsg(e)}`),
    );
  }

  /** Ends the playback and gives the screen back to the launcher. */
  private async releaseMpv(): Promise<void> {
    const claim = this.mpv?.claim;
    await this.endMpv();
    await claim?.release();
  }

  private async endMpv(): Promise<void> {
    this.abortPending();
    const playback = this.mpv;
    if (!playback) return;
    this.mpv = null;
    this.setState(null);
    if (playback.request) await this.options.player?.stopPlayback(playback.request);
  }

  private abortPending(): void {
    this.pending?.abort.abort();
    this.pending = null;
  }

  private notStarted(): AppLaunchResult {
    return { app: "twitch", started: false, focused: false, pid: undefined };
  }

  // ---- page ----------------------------------------------------------------------

  private send(message: TwitchPageMessage): void {
    for (const send of this.pages.keys()) send(message);
  }

  private sendChannel(send: Send = (message) => this.send(message)): void {
    if (!this.channel) return;
    const { login, name, title, game } = this.channel;
    send({ type: "show", login, name, title, game, chat: this.chat });
  }

  private report(report: PlayerReport): void {
    // A page that is still closing says nothing about the built-in player.
    if (!this.onScreen || this.mpv) return;
    switch (report.event) {
      case "back":
        this.leave();
        break;
      case "next":
        this.zap(1);
        break;
      case "previous":
        this.zap(-1);
        break;
      case "chat":
        this.setChat(!this.chat).catch((e: unknown) =>
          this.options.log?.warn(`[twitch] saving the chat setting failed: ${errMsg(e)}`),
        );
        break;
      default:
        // Not a late word about the previous channel.
        if (report.login === this.channel?.login) this.follow(report.event);
    }
  }

  private follow(event: "playing" | "paused" | "offline"): void {
    this.setState(event === "offline" ? null : event);
    if (event !== "offline") return;
    this.offlineTimer = setTimeout(() => this.leave(), TWITCH_OFFLINE_MS);
    this.offlineTimer.unref?.();
  }

  private isKey(value: unknown): boolean {
    if (typeof value !== "string") return false;
    const given = Buffer.from(value);
    const key = Buffer.from(this.key);
    return given.length === key.length && timingSafeEqual(given, key);
  }

  /** Outside of `/api`: the key of the page replaces the token. */
  registerRoutes(app: FastifyInstance): void {
    const refuse = (reply: FastifyReply) => reply.code(403).send({ ok: false, error: "forbidden" });
    app.get<{ Querystring: { k?: unknown } }>(EVENTS_PATH, (req, reply) => {
      if (!this.isKey(req.query.k)) return refuse(reply);
      reply.hijack();
      const { raw } = reply;
      raw.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      const send: Send = (message) => raw.write(`data: ${JSON.stringify(message)}\n\n`);
      raw.write(": hello\n\n");
      const alive = setInterval(() => raw.write(": alive\n\n"), KEEP_ALIVE_MS);
      alive.unref?.();
      this.pages.set(send, () => raw.end());
      raw.on("error", () => {});
      raw.on("close", () => {
        clearInterval(alive);
        this.pages.delete(send);
      });
      this.sendChannel(send);
      return reply;
    });
    app.post<{ Querystring: { k?: unknown } }>(REPORT_PATH, async (req, reply) => {
      if (!this.isKey(req.query.k)) return refuse(reply);
      const report = reportSchema.safeParse(req.body);
      if (!report.success) return reply.code(400).send({ ok: false, error: "bad_request" });
      this.report(report.data);
      return { ok: true };
    });
  }
}
