import { randomBytes, timingSafeEqual } from "node:crypto";
import type { CatalogPlayResult } from "@qouchpotato/protocol";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import type { SettingsStore } from "../../core/settings-store.js";
import type { AppLaunchResult, AppManager } from "../app-manager.js";
import type { MediaKey } from "../audio-arbiter.js";
import type { MediaTelemetryAdapter, MediaTelemetrySnapshot, MediaTransportCommand } from "../media-bridge.js";
import { TwitchError, type TwitchStream } from "./twitch-client.js";
import type { TwitchService } from "./twitch-service.js";

/**
 * Plays live streams with the official embed of Twitch, in a kiosk window of its own (`/twitch.html` of the launcher).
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
  | { type: "play" | "pause" };

export interface TwitchPlayerOptions {
  twitch: Pick<TwitchService, "followed" | "find">;
  apps: Pick<AppManager, "launch" | "getActiveApp" | "onLeaveApp" | "on">;
  settings: Pick<SettingsStore, "get" | "patch">;
  /** Port of the daemon on this computer. */
  port: () => number;
  /** Something changed that `poll` reports. */
  onChanged?: () => void;
  now?: () => number;
  log?: { warn(message: string): void };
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

  constructor(private readonly options: TwitchPlayerOptions) {
    this.now = options.now ?? Date.now;
    options.apps.onLeaveApp("twitch", () => {
      // The window is closed once the next app is on the screen; until then nobody should hear it.
      this.send({ type: "pause" });
      this.setState(null);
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

  private get onScreen(): boolean {
    return this.options.apps.getActiveApp() === "twitch";
  }

  /** Plays a channel, if it is live. */
  async play(login: string): Promise<CatalogPlayResult> {
    const stream = await this.options.twitch.find(login);
    if (!stream) throw new TwitchError("channel_offline");
    await this.show(stream);
    return { ok: true, started: true, app_id: "twitch", player: "twitch_embed" };
  }

  /** Opens Twitch without a choice: the channel of the last time, else the followed one with the most viewers. */
  async open(): Promise<AppLaunchResult> {
    if (this.onScreen) return this.options.apps.launch("twitch", undefined, { url: this.url });
    const last = this.channel && (await this.options.twitch.find(this.channel.login));
    const stream = last ?? (await this.options.twitch.followed())[0];
    if (!stream) throw new TwitchError("nothing_live");
    return this.show(stream);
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

  stop(): void {
    this.setState(null);
    for (const close of [...this.pages.values()]) close();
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
        this.send({ type: command === "play_pause" ? (this.state === "paused" ? "play" : "pause") : command });
    }
    return true;
  }

  // ---- channel -------------------------------------------------------------------

  private async show(stream: TwitchStream): Promise<AppLaunchResult> {
    this.setState(null);
    this.channel = stream;
    this.sendChannel();
    return this.options.apps.launch("twitch", undefined, { url: this.url });
  }

  /** To the next or previous followed channel, in the order of the row in the launcher. */
  private zap(step: 1 | -1): void {
    const change = async (): Promise<void> => {
      const live = await this.options.twitch.followed();
      const index = live.findIndex((s) => s.login === this.channel?.login);
      const next = index < 0 ? live[0] : live[(index + step + live.length) % live.length];
      if (!next || next.login === this.channel?.login || !this.onScreen) return;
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
    if (!this.onScreen) return;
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
