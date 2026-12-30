import { createWriteStream } from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { TrailersConfig } from "../../config/schema.js";
import type { ToolRunner } from "../../platform/tool-runner.js";
import type { ProgressListener } from "../download-progress.js";
import { fetchSteamTrailer } from "./steam-trailers.js";
import { type MediaInfo, type MediaJob, TrailerMedia } from "./trailer-media.js";
import type { TrailerFile, TrailerFileInfo, TrailerStore } from "./trailer-store.js";
import {
  type TrailerCandidate,
  type TrailerCodec,
  type TrailerDownload,
  TrailerError,
  type TrailerLaneId,
  trailerKey,
  trailerVariant,
} from "./trailer-types.js";
import { fetchYoutube, MAX_TRAILER_BYTES } from "./youtube-fetcher.js";

/** Turns a candidate into a finished file: load, check, adjust the sound, move into the store. */

const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

export interface TrailerPipelineOptions {
  config: TrailersConfig;
  tools: ToolRunner;
  store: TrailerStore;
  /** `--cache-dir` of yt-dlp. */
  ytDlpCacheDir: string;
  /** Codecs the launcher reported; `null` = nothing known yet. */
  decoders?: () => readonly TrailerCodec[] | null;
  /** Height of the TV mode; `null` = unknown. */
  displayHeight?: () => number | null;
  /** Upper limit from the settings of the launcher. */
  heightLimit?: () => number;
  /** Converting on the CPU is acceptable right now (nobody is watching). */
  allowSoftwareEncoder?: () => boolean;
  fetch?: typeof fetch;
}

export class TrailerPipeline {
  private readonly media: TrailerMedia;

  constructor(private readonly options: TrailerPipelineOptions) {
    this.media = new TrailerMedia({
      tools: options.tools,
      config: options.config,
      codecs: () => this.codecs(),
      maxHeight: () => this.maxHeight(),
    });
  }

  codecs(): readonly TrailerCodec[] {
    const { codecs } = this.options.config;
    if (codecs !== "auto") return codecs;
    // H.264 always works; it is what everything else is converted to.
    const reported = this.options.decoders?.() ?? ["vp9"];
    return (["av1", "vp9", "h264"] as const).filter((codec) => codec === "h264" || reported.includes(codec));
  }

  maxHeight(): number {
    // Not below 1080: a TV that is off or in a low mode for a moment must not shrink the trailers.
    const display = Math.max(this.options.displayHeight?.() ?? 2160, 1080);
    return Math.min(this.options.config.max_height, this.options.heightLimit?.() ?? 2160, display);
  }

  /** File name for the current settings. */
  keyOf(candidate: Pick<TrailerCandidate, "lane" | "ref">): string {
    return trailerKey(candidate, trailerVariant(this.options.config, this.codecs(), this.maxHeight()));
  }

  /**
   * Rejects with a {@link TrailerError}; nothing is left behind then. `onContact` is only called for YouTube, once
   * yt-dlp is about to run.
   */
  async load(
    candidate: TrailerCandidate,
    signal: AbortSignal,
    onContact?: () => void,
    onProgress?: ProgressListener,
  ): Promise<{ key: string; file: TrailerFile }> {
    const { store } = this.options;
    const key = this.keyOf(candidate);
    const existing = store.get(key);
    if (existing) return { key, file: existing };
    try {
      return await store.withTempDir(async (dir) => {
        const job: MediaJob = {
          dir,
          signal,
          ...(onContact ? { onContact } : {}),
          ...(onProgress ? { onProgress } : {}),
        };
        const allowSoftware = this.options.allowSoftwareEncoder?.() ?? false;
        const { source, info } = await this.fetch(candidate, job);
        // Sound and picture are worked on now: how long that takes is unknown.
        onProgress?.({ progressPct: null });
        const done = await this.media.finish(source, info, job, allowSoftware);
        if (signal.aborted) throw new TrailerError("ABORTED", "aborted");
        return { key, file: await store.commit(key, done.file, fileInfo(candidate.lane, done.info)) };
      });
    } catch (e) {
      if (e instanceof TrailerError) throw e;
      if (signal.aborted) throw new TrailerError("ABORTED", "aborted");
      // The message could contain a path or an address.
      throw new TrailerError("FAILED", `unexpected ${(e as NodeJS.ErrnoException)?.code ?? "error"}`);
    }
  }

  /** For {@link TrailerStore} when its manifest is lost. */
  async inspect(file: string, lane: TrailerLaneId, dir: string, signal: AbortSignal): Promise<TrailerFileInfo | null> {
    const info = await this.media.probe(file, { dir, signal });
    return this.media.playable(info) ? fileInfo(lane, info) : null;
  }

  private async fetch(candidate: TrailerCandidate, job: MediaJob): Promise<{ source: string; info: MediaInfo }> {
    const inspect = async (source: string) => {
      const info = await this.media.probe(source, job);
      this.media.check(info);
      return { source, info };
    };
    const { tools, config } = this.options;
    switch (candidate.lane) {
      case "youtube": {
        const options = {
          tools,
          config,
          cacheDir: this.options.ytDlpCacheDir,
          codecs: () => this.codecs(),
          maxHeight: () => this.maxHeight(),
        };
        return inspect(await fetchYoutube(candidate.ref, job, options));
      }
      case "steam":
        return inspect(await fetchSteamTrailer(candidate.url, job, tools));
      case "jellyfin": {
        const original = await inspect(await this.download(await candidate.open(false), job, "original"));
        if (this.media.playable(original.info)) return original;
        // The server has the time and the hardware for it. If it refuses, this computer has to.
        try {
          return await inspect(await this.download(await candidate.open(true), job, "converted"));
        } catch (e) {
          if (job.signal.aborted) throw e;
          return original;
        }
      }
    }
  }

  private async download({ url, headers }: TrailerDownload, job: MediaJob, name: string): Promise<string> {
    const file = path.join(job.dir, name);
    const signal = AbortSignal.any([job.signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]);
    let size = 0;
    /** `null`: the server does not say, e.g. while it converts. */
    let total: number | null = null;
    const limit = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        size += chunk.length;
        const progressPct = total === null ? null : (size / total) * 100;
        job.onProgress?.({ progressPct, bytesDownloaded: size, bytesTotal: total });
        done(size > MAX_TRAILER_BYTES ? new TrailerError("UNSUITABLE", "too large") : null, chunk);
      },
    });
    try {
      // A redirect must not carry the token to another host.
      const response = await (this.options.fetch ?? globalThis.fetch)(url, { headers, redirect: "error", signal });
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => {});
        throw new TrailerError(response.status === 404 ? "GONE" : "NETWORK", `HTTP ${response.status}`);
      }
      total = Number(response.headers.get("content-length")) || null;
      job.onProgress?.({ progressPct: total === null ? null : 0, bytesDownloaded: 0, bytesTotal: total });
      const body = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
      await pipeline(body, limit, createWriteStream(file), { signal });
      return file;
    } catch (e) {
      if (e instanceof TrailerError) throw e;
      throw new TrailerError(job.signal.aborted ? "ABORTED" : "NETWORK", "the download failed");
    }
  }
}

const fileInfo = (lane: TrailerLaneId, info: MediaInfo): TrailerFileInfo => ({
  lane,
  duration_s: info.duration_s,
  width: info.width,
  height: info.height,
  video_codec: info.video_codec,
  has_audio: info.has_audio,
});
