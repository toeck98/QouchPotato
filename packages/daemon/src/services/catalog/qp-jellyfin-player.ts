import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { CatalogInvalidatedPayload, CatalogPlayResult } from "@qouchpotato/protocol";
import type { ToolRunner } from "../../platform/tool-runner.js";
import type { MediaUrlSigner } from "../../security/media-signer.js";
import type { AppManager, ForegroundClaim } from "../app-manager.js";
import { parseTrickplay, TrickplayLoader } from "../player/trickplay.js";
import type { PlayerEndInfo, PlayerHost, PlayerStatus, PlayRequest } from "../player-host.js";
import { CatalogError } from "./catalog-service.js";
import type { JellyfinAccountManager, JellyfinCredentials } from "./jellyfin-account-manager.js";
import { type JellyfinClient, type JellyfinItem, type JellyfinPlaybackEvent, serverOrigin } from "./jellyfin-client.js";
import { JELLYFIN_IMAGE_PROVIDER, type JellyfinPlayRequest } from "./jellyfin-provider.js";
import { mpvTracks, type TrackChoice } from "./jellyfin-tracks.js";

/**
 * Plays a Jellyfin item in the built-in mpv player and reports the progress under the token of exactly the account
 * that was resolved for it. The token travels only over mpv's IPC socket and in `Authorization` headers to the
 * server that issued it.
 */

const TICKS_PER_SECOND = 10_000_000;
export const PROGRESS_INTERVAL_MS = 10_000;
/** Lifetime of the now-playing artwork URL: longer than any single film with pauses. */
const ARTWORK_TTL_S = 24 * 3600;
const ITEM_ID = /^[A-Za-z0-9-]{1,64}$/;
const IMAGE_TAG = /^[A-Za-z0-9]{1,64}$/;

export interface Segment {
  startSec: number;
  endSec: number;
}

export interface FinishedEpisode {
  itemId: string;
  seriesId: string | null;
  accountId: string;
}

export interface QpJellyfinPlayerOptions {
  accounts: Pick<JellyfinAccountManager, "credentials" | "accountOrigin">;
  client: JellyfinClient;
  signer: MediaUrlSigner;
  host: PlayerHost;
  /** Screen handover (active app, FocusGuard, return to the launcher). */
  apps?: Pick<AppManager, "claimForeground"> | null;
  catalog?: { invalidate(payload?: CatalogInvalidatedPayload): void };
  /** What happens to the playback when the user switches to another app. */
  onLeave?: "stop" | "pause" | "keep";
  /** Next-episode autoplay: asked when an episode ran to its end; `null` = return to the launcher. */
  nextEpisode?: (finished: FinishedEpisode) => Promise<JellyfinPlayRequest | null>;
  setTimeout?: (callback: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  /** Pictures while seeking: ffmpeg and a directory for temporary files. `null`: mpv seeks as usual. */
  trickplay?: { tools: ToolRunner; dir: string } | null;
  log?: { warn(message: string): void };
}

export interface QpJellyfinPlayerEvents {
  /** The intro segment of what is playing (`null`: none / playback over). */
  intro_segment: [segment: Segment | null];
}

interface Playback {
  item: JellyfinItem;
  owner: JellyfinCredentials;
  mediaSourceId: string;
  playSessionId: string;
  claim: ForegroundClaim | null;
  intro: Segment | null;
  trickplay: TrickplayLoader | null;
  /** `POST /Sessions/Playing` was queued; progress may follow. */
  reporting: boolean;
  ended: boolean;
  timer: unknown;
  /** Reports are sent one after the other (start → progress → stopped). */
  reports: Promise<void>;
}

/** A series card plays its next (or first) episode. */
export async function resolvePlayableItem(
  client: JellyfinClient,
  itemId: string,
  { account, token, deviceId }: JellyfinCredentials,
): Promise<JellyfinItem> {
  const detail = (id: string) => client.getItemDetail(id, account.user_id, token, deviceId);
  let item = ITEM_ID.test(itemId) ? await detail(itemId) : null;
  if (item?.Type === "Series") {
    const episode = await client.getSeriesEpisode(account.user_id, token, deviceId, item.Id);
    item = episode ? await detail(episode.Id) : null;
  }
  if (!item || !ITEM_ID.test(item.Id)) throw new CatalogError("not_found", "Unknown catalog item");
  return item;
}

/** Where to resume `item` (the episode a series card resolves to carries its own position). */
export function resumePositionTicks(request: JellyfinPlayRequest, item: JellyfinItem): number {
  if (!request.resume) return 0;
  return item.Id === request.itemId ? request.positionTicks : (item.UserData?.PlaybackPositionTicks ?? 0);
}

/** The viewer's stream choice, unless it was made for another item (a series that moved on since). */
export function trackChoiceFor(request: JellyfinPlayRequest, item: JellyfinItem): TrackChoice {
  if (request.mediaItemId !== undefined && request.mediaItemId !== item.Id) return {};
  const { audioIndex, subtitleIndex } = request;
  return {
    ...(audioIndex !== undefined ? { audioIndex } : {}),
    ...(subtitleIndex !== undefined ? { subtitleIndex } : {}),
  };
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const ticks = (sec: number): number => Math.round(Math.max(0, sec) * TICKS_PER_SECOND);

export class QpJellyfinPlayer extends EventEmitter<QpJellyfinPlayerEvents> {
  private current: Playback | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly pending = new Set<Promise<unknown>>();
  private lastWarning = "";
  private disposed = false;

  constructor(private readonly options: QpJellyfinPlayerOptions) {
    super();
  }

  /** Intro of what is playing, `null` if the server knows none. */
  get introSegment(): Segment | null {
    return this.current?.intro ?? null;
  }

  play(request: JellyfinPlayRequest): Promise<CatalogPlayResult> {
    const result = this.queue.then(
      () => this.start(request),
      () => this.start(request),
    );
    this.queue = result.catch(() => undefined);
    return result;
  }

  /** Jumps behind the intro if the position is inside it. */
  async skipIntro(): Promise<boolean> {
    const intro = this.introSegment;
    const status = this.options.host.status();
    if (!intro || !status || status.positionSec < intro.startSec || status.positionSec >= intro.endSec) return false;
    return this.options.host.seek(intro.endSec);
  }

  stop(): Promise<void> {
    return this.options.host.stop();
  }

  /** Stops the playback (reporting it to Jellyfin) without touching the screen. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.options.host.stop();
    await Promise.allSettled([...this.pending]);
    this.removeAllListeners();
  }

  // ---- internals -------------------------------------------------------------

  private async start(request: JellyfinPlayRequest): Promise<CatalogPlayResult> {
    if (this.disposed) throw new CatalogError("provider_unavailable", "The player is shut down");
    const { accounts, client, host, apps, onLeave = "stop" } = this.options;

    const owner = (await accounts.credentials()).find((c) => c.account.id === request.accountId);
    const base = client.baseUrl();
    if (!owner || serverOrigin(base) !== accounts.accountOrigin(request.accountId)) {
      throw new CatalogError("provider_unavailable", "Sign in to this Jellyfin account again");
    }
    const { account, token, deviceId } = owner;
    const item = await resolvePlayableItem(client, request.itemId, owner);
    const source = item.MediaSources?.[0]?.Id;
    const mediaSourceId = source && ITEM_ID.test(source) ? source : item.Id;
    const resumeTicks = resumePositionTicks(request, item);

    // Before the screen changes hands: without a player nothing should move.
    host.assertAvailable();
    const claim = apps
      ? await apps.claimForeground("jellyfin", {
          onLeave: async () => {
            if (onLeave === "stop") await host.stop("preempted");
            else if (onLeave === "pause") await host.sendTransport("pause");
          },
        })
      : null;
    const playback: Playback = {
      item,
      owner,
      mediaSourceId,
      playSessionId: randomUUID(),
      claim,
      intro: null,
      trickplay: null,
      reporting: false,
      ended: false,
      timer: null,
      reports: Promise.resolve(),
    };
    const episode = item.Type === "Episode";
    const selection = mpvTracks(base, item, mediaSourceId, trackChoiceFor(request, item));
    const playRequest: PlayRequest = {
      url: `${base}/Videos/${encodeURIComponent(item.Id)}/stream?static=true&mediaSourceId=${encodeURIComponent(mediaSourceId)}`,
      httpHeaders: [`Authorization: ${client.authorization(deviceId, token)}`],
      startSec: Math.floor(resumeTicks / TICKS_PER_SECOND),
      title: item.Name ?? null,
      artistOrSeries: (episode ? item.SeriesName : item.ProductionYear?.toString()) ?? null,
      durationSec: Math.floor((item.RunTimeTicks ?? 0) / TICKS_PER_SECOND),
      itemId: `jf:${item.Id}`,
      artworkUrl: this.artworkUrl(item),
      accountId: account.id,
      tracks: selection.tracks,
      externalSubtitles: selection.externalSubtitles,
      listener: {
        onStatus: (status) => {
          if (playback.reporting && !playback.ended) this.report(playback, "progress", status);
        },
        onEnded: (info) => this.track(this.finish(playback, info)),
      },
    };
    try {
      await host.play(playRequest);
    } catch (e) {
      await claim?.release();
      throw e;
    }

    // Something else took the screen while mpv was starting.
    if (claim && !claim.active && onLeave !== "keep") {
      if (onLeave === "stop") await host.stop("preempted");
      else await host.sendTransport("pause");
    }
    if (!playback.ended) {
      this.current = playback;
      claim?.focus(host.pid);
      playback.reporting = true;
      this.report(playback, "start", host.status() ?? { paused: false, positionSec: 0, durationSec: 0 });
      this.scheduleProgress(playback);
      this.track(this.loadSegments(playback));
      this.track(this.loadTrickplay(playback, playRequest));
    }
    return { ok: true, started: true, app_id: "jellyfin", player: "qp_mpv" };
  }

  private artworkUrl(item: JellyfinItem): string | null {
    const candidates: [string | undefined, string, string | undefined][] = [
      [item.SeriesId, "Primary", item.SeriesPrimaryImageTag],
      [item.Id, "Primary", item.ImageTags?.["Primary"]],
      [item.Id, "Backdrop", item.BackdropImageTags?.[0]],
    ];
    for (const [id, type, tag] of candidates) {
      if (id && tag && ITEM_ID.test(id) && IMAGE_TAG.test(tag)) {
        return this.options.signer.buildSignedPath(
          "img",
          JELLYFIN_IMAGE_PROVIDER,
          `${id}~${type}~${tag}`,
          ARTWORK_TTL_S,
        );
      }
    }
    return null;
  }

  private report(playback: Playback, event: JellyfinPlaybackEvent, status: PlayerStatus): Promise<void> {
    const { token, deviceId } = playback.owner;
    const body = {
      ItemId: playback.item.Id,
      MediaSourceId: playback.mediaSourceId,
      PlaySessionId: playback.playSessionId,
      PositionTicks: ticks(status.positionSec),
      IsPaused: status.paused,
      CanSeek: true,
      PlayMethod: "DirectPlay" as const,
    };
    playback.reports = playback.reports.then(async () => {
      try {
        await this.options.client.reportPlayback(event, body, token, deviceId);
        this.lastWarning = "";
      } catch (e) {
        this.warn(`[player] reporting the playback to Jellyfin failed: ${errMsg(e)}`);
      }
    });
    this.track(playback.reports);
    return playback.reports;
  }

  private scheduleProgress(playback: Playback): void {
    const set =
      this.options.setTimeout ??
      ((callback: () => void, ms: number) => {
        const timer = setTimeout(callback, ms);
        timer.unref?.();
        return timer;
      });
    playback.timer = set(() => {
      if (playback.ended) return;
      const status = this.options.host.status();
      if (status) this.report(playback, "progress", status);
      this.scheduleProgress(playback);
    }, PROGRESS_INTERVAL_MS);
  }

  private async loadSegments(playback: Playback): Promise<void> {
    const { token, deviceId } = playback.owner;
    try {
      const segments = await this.options.client.getMediaSegments(playback.item.Id, token, deviceId);
      const intro = segments.find((s) => s.Type === "Intro");
      if (playback.ended || !intro || typeof intro.StartTicks !== "number" || typeof intro.EndTicks !== "number")
        return;
      playback.intro = { startSec: intro.StartTicks / TICKS_PER_SECOND, endSec: intro.EndTicks / TICKS_PER_SECOND };
      this.emit("intro_segment", playback.intro);
    } catch (e) {
      this.warn(`[player] media segments unavailable: ${errMsg(e)}`);
    }
  }

  /** Without trickplay data or ffmpeg, or if anything fails, nothing changes about seeking. */
  private async loadTrickplay(playback: Playback, request: PlayRequest): Promise<void> {
    const { client, host, log, trickplay } = this.options;
    const info = parseTrickplay(playback.item.Trickplay, playback.mediaSourceId);
    if (!trickplay || !info || playback.ended || !trickplay.tools.locate("ffmpeg")) return;
    const { token, deviceId } = playback.owner;
    const source = { itemId: playback.item.Id, mediaSourceId: playback.mediaSourceId, width: info.width };
    const loader = new TrickplayLoader({
      info,
      fetchSheet: (index, signal) => client.getTrickplaySheet({ ...source, index }, token, deviceId, signal),
      tools: trickplay.tools,
      dir: trickplay.dir,
      ...(log ? { log } : {}),
    });
    // Set before the first wait, so that `finish` always finds it.
    playback.trickplay = loader;
    try {
      if (await loader.start(host.status()?.positionSec ?? 0)) await host.enableSeekPreview(request, loader);
    } catch (e) {
      this.warn(`[player] no seek preview: ${errMsg(e)}`);
    }
  }

  private async finish(playback: Playback, info: PlayerEndInfo): Promise<void> {
    playback.ended = true;
    const clear = this.options.clearTimeout ?? ((h: unknown) => clearTimeout(h as NodeJS.Timeout));
    clear(playback.timer);
    if (this.current === playback) this.current = null;
    if (playback.intro) this.emit("intro_segment", null);
    // Not awaited here: removing files must not delay the way back to the launcher.
    const removed = playback.trickplay?.finish();

    const accountId = playback.owner.account.id;
    const stopped = this.report(playback, "stopped", {
      paused: false,
      positionSec: info.positionSec,
      durationSec: info.durationSec,
    }).then(() => this.options.catalog?.invalidate({ provider: "jellyfin", profile: accountId }));

    if (!this.disposed && info.reason !== "preempted") {
      let next: JellyfinPlayRequest | null = null;
      if (info.reason === "eof" && playback.item.Type === "Episode" && this.options.nextEpisode) {
        next = await this.options
          .nextEpisode({ itemId: playback.item.Id, seriesId: playback.item.SeriesId ?? null, accountId })
          .catch(() => null);
      }
      try {
        // A replaced playback holds a stale claim: releasing it does nothing.
        if (next) await this.play(next);
        else await playback.claim?.release();
      } catch (e) {
        this.warn(`[player] returning from the playback failed: ${errMsg(e)}`);
        await playback.claim?.release();
      }
    }
    await removed;
    await stopped;
  }

  private track(promise: Promise<unknown>): void {
    this.pending.add(promise);
    void promise.finally(() => this.pending.delete(promise)).catch(() => undefined);
  }

  private warn(message: string): void {
    if (message === this.lastWarning) return;
    this.lastWarning = message;
    this.options.log?.warn(message);
  }
}
