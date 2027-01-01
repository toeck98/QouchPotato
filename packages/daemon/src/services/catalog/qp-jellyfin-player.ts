import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { CatalogInvalidatedPayload, CatalogPlayResult } from "@qouchpotato/protocol";
import type { ToolRunner } from "../../platform/tool-runner.js";
import type { MediaUrlSigner } from "../../security/media-signer.js";
import type { AppManager, ForegroundClaim } from "../app-manager.js";
import { HUD_QUALITY_OPTIONS } from "../player/player-hud.js";
import { parseTrickplay, TrickplayLoader } from "../player/trickplay.js";
import type { PlayerEndInfo, PlayerHost, PlayerStatus, PlayRequest } from "../player-host.js";
import { CatalogError } from "./catalog-service.js";
import type { JellyfinAccountManager, JellyfinCredentials } from "./jellyfin-account-manager.js";
import { type JellyfinClient, type JellyfinItem, type JellyfinPlaybackEvent, serverOrigin } from "./jellyfin-client.js";
import { JELLYFIN_IMAGE_PROVIDER, type JellyfinPlayRequest } from "./jellyfin-provider.js";
import { mpvTracks, resolveTracks, type TrackChoice } from "./jellyfin-tracks.js";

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
  /** The outro segment of what is playing (`null`: none / playback over). */
  outro_segment: [segment: Segment | null];
}

interface Playback {
  item: JellyfinItem;
  owner: JellyfinCredentials;
  mediaSourceId: string;
  playSessionId: string;
  playMethod: "DirectPlay" | "Transcode";
  qualityId: string;
  request: JellyfinPlayRequest;
  playRequest: PlayRequest | null;
  claim: ForegroundClaim | null;
  intro: Segment | null;
  outro: Segment | null;
  trickplay: TrickplayLoader | null;
  /** `POST /Sessions/Playing` was queued; progress may follow. */
  reporting: boolean;
  /** mpv could open the stream. */
  loaded: boolean;
  /** Quality to return to if this one cannot be played; `null`: not started by a change of quality. */
  fallbackQualityId: string | null;
  ended: boolean;
  timer: unknown;
  /** Reports are sent one after the other (start → progress → stopped). */
  reports: Promise<void>;
}

interface StartOptions {
  qualityId?: string;
  fallbackQualityId?: string;
  /** Shown to the viewer once the picture is there. */
  notice?: string;
}

const qualityLabel = (id: string): string => HUD_QUALITY_OPTIONS.find((q) => q.id === id)?.label ?? id;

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

  /** Outro of what is playing, `null` if the server knows none. */
  get outroSegment(): Segment | null {
    return this.current?.outro ?? null;
  }

  play(request: JellyfinPlayRequest, qualityId = "direct"): Promise<CatalogPlayResult> {
    return this.enqueue(() => this.start(request, { qualityId }));
  }

  /**
   * Restarts the current item at `positionSec` using either Direct Play or Jellyfin HLS transcoding. If that does not
   * work, the viewer is told so and the playback goes on in the quality it had: here if nothing was started, in
   * {@link finish} if mpv cannot play the new stream.
   */
  async switchQuality(qualityId: string, positionSec?: number): Promise<CatalogPlayResult | null> {
    const active = this.current;
    if (!active || active.qualityId === qualityId) return null;
    const pos = positionSec ?? this.options.host.status()?.positionSec ?? 0;
    return this.enqueue(async () => {
      // Ended or replaced while this was waiting.
      if (this.current !== active) return null;
      const request = this.requestAt(active, pos);
      try {
        return await this.start(request, { qualityId, fallbackQualityId: active.qualityId });
      } catch (e) {
        this.warn(`[player] switching to ${qualityId} failed: ${errMsg(e)}`);
        const notice = this.switchFailed(qualityId, active.qualityId);
        if (active.playRequest && this.options.host.showNotice(active.playRequest, notice)) return null;
        // The old playback had already made way.
        return this.start(request, { qualityId: active.qualityId, notice });
      }
    });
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

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task, task);
    this.queue = result.catch(() => undefined);
    return result;
  }

  /** What `playback` plays, from `positionSec` on. A series card would be resolved anew, maybe to another episode. */
  private requestAt(playback: Playback, positionSec: number): JellyfinPlayRequest {
    return { ...playback.request, itemId: playback.item.Id, resume: true, positionTicks: ticks(positionSec) };
  }

  private switchFailed(qualityId: string, fallbackQualityId: string): string {
    return `${qualityLabel(qualityId)} nicht möglich – weiter mit ${qualityLabel(fallbackQualityId)}`;
  }

  private async start(request: JellyfinPlayRequest, startOptions: StartOptions = {}): Promise<CatalogPlayResult> {
    const { qualityId = "direct", fallbackQualityId = null, notice = null } = startOptions;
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
    const playSessionId = randomUUID();
    const quality = HUD_QUALITY_OPTIONS.find((q) => q.id === qualityId) ?? HUD_QUALITY_OPTIONS[0]!;
    const isTranscode = quality.maxStreamingBitrate !== null && quality.maxHeight !== null;
    const playMethod: "DirectPlay" | "Transcode" = isTranscode ? "Transcode" : "DirectPlay";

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
      playSessionId,
      playMethod,
      qualityId: quality.id,
      request,
      playRequest: null,
      claim,
      intro: null,
      outro: null,
      trickplay: null,
      reporting: false,
      loaded: false,
      fallbackQualityId,
      ended: false,
      timer: null,
      reports: Promise.resolve(),
    };
    const episode = item.Type === "Episode";
    const episodeBadge =
      episode && typeof item.ParentIndexNumber === "number" && typeof item.IndexNumber === "number"
        ? `S${String(item.ParentIndexNumber).padStart(2, "0")} E${String(item.IndexNumber).padStart(2, "0")}`
        : null;
    const chapters = (item.Chapters ?? [])
      .filter((c): c is { Name?: string; StartPositionTicks: number } => typeof c.StartPositionTicks === "number")
      .map((c, idx) => ({ title: c.Name ?? `Kapitel ${idx + 1}`, startSec: c.StartPositionTicks / TICKS_PER_SECOND }));
    const choice = trackChoiceFor(request, item);
    const selection = mpvTracks(base, item, mediaSourceId, choice);
    const { audioIndex } = resolveTracks(item, choice);
    const url = isTranscode
      ? client.transcodeStreamUrl(item.Id, mediaSourceId, playSessionId, deviceId, {
          maxStreamingBitrate: quality.maxStreamingBitrate!,
          maxHeight: quality.maxHeight!,
          ...(audioIndex !== undefined ? { audioStreamIndex: audioIndex } : {}),
        })
      : `${base}/Videos/${encodeURIComponent(item.Id)}/stream?static=true&mediaSourceId=${encodeURIComponent(mediaSourceId)}`;
    const playRequest: PlayRequest = {
      url,
      httpHeaders: [`Authorization: ${client.authorization(deviceId, token)}`],
      startSec: Math.floor(resumeTicks / TICKS_PER_SECOND),
      title: item.Name ?? null,
      artistOrSeries: (episode ? item.SeriesName : item.ProductionYear?.toString()) ?? null,
      durationSec: Math.floor((item.RunTimeTicks ?? 0) / TICKS_PER_SECOND),
      itemId: `jf:${item.Id}`,
      artworkUrl: this.artworkUrl(item),
      accountId: account.id,
      // A transcoded stream has one audio track (chosen in the URL) and no subtitles: the ids of the file are wrong
      // there, and mpv would play it without sound.
      tracks: isTranscode ? { subtitle: "no" } : selection.tracks,
      externalSubtitles: selection.externalSubtitles,
      hud: true,
      notice,
      episodeBadge,
      chapters,
      hasNextEpisode: episode && Boolean(this.options.nextEpisode),
      qualityId: quality.id,
      onSkipIntro: () => void this.skipIntro(),
      onEpisodeStep: (delta) => {
        if (delta === 1 && episode && this.options.nextEpisode) {
          void this.options
            .nextEpisode({ itemId: item.Id, seriesId: item.SeriesId ?? null, accountId: account.id })
            .then((next) => (next ? this.play(next) : undefined))
            .catch(() => undefined);
        }
      },
      onQualityChange: (nextQualityId, posSec) => {
        // Nobody waits for it: a rejection left alone would end the daemon.
        this.switchQuality(nextQualityId, posSec).catch((e: unknown) =>
          this.warn(`[player] the playback could not go on after switching the quality: ${errMsg(e)}`),
        );
      },
      listener: {
        onLoaded: () => {
          playback.loaded = true;
        },
        onStatus: (status) => {
          if (playback.reporting && !playback.ended) this.report(playback, "progress", status);
        },
        onEnded: (info) => this.track(this.finish(playback, info)),
      },
    };
    playback.playRequest = playRequest;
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
      PlayMethod: playback.playMethod,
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
      if (playback.ended) return;
      const intro = segments.find((s) => s.Type === "Intro");
      const outro = segments.find((s) => s.Type === "Outro");
      if (intro && typeof intro.StartTicks === "number" && typeof intro.EndTicks === "number") {
        playback.intro = { startSec: intro.StartTicks / TICKS_PER_SECOND, endSec: intro.EndTicks / TICKS_PER_SECOND };
        this.emit("intro_segment", playback.intro);
      }
      if (outro && typeof outro.StartTicks === "number" && typeof outro.EndTicks === "number") {
        playback.outro = { startSec: outro.StartTicks / TICKS_PER_SECOND, endSec: outro.EndTicks / TICKS_PER_SECOND };
        this.emit("outro_segment", playback.outro);
      }
      if (playback.playRequest && (playback.intro || playback.outro)) {
        this.options.host.updateHudMetadata(playback.playRequest, {
          intro: playback.intro,
          outro: playback.outro,
        });
      }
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
    if (playback.outro) this.emit("outro_segment", null);
    if (playback.playMethod === "Transcode") {
      void this.options.client
        .deleteActiveEncodings(playback.playSessionId, playback.owner.deviceId, playback.owner.token)
        .catch(() => undefined);
    }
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
      // mpv accepts any URL and reports only later that the server sent nothing playable.
      const fallback = info.reason === "error" && !playback.loaded ? playback.fallbackQualityId : null;
      try {
        // A replaced playback holds a stale claim: releasing it does nothing.
        if (fallback !== null) {
          const request = this.requestAt(playback, info.positionSec);
          const notice = this.switchFailed(playback.qualityId, fallback);
          await this.enqueue(async () => {
            // Unless the viewer started something else or left the player meanwhile.
            if (this.current || (playback.claim && !playback.claim.active)) return;
            await this.start(request, { qualityId: fallback, notice });
          });
        } else if (next) await this.play(next);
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
