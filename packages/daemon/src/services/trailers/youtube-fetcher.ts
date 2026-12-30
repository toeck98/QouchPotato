import * as fs from "node:fs/promises";
import path from "node:path";
import type { TrailersConfig } from "../../config/schema.js";
import type { ToolRunner } from "../../platform/tool-runner.js";
import { YT_DLP_PROGRESS_TEMPLATE, ytDlpProgress } from "../download-progress.js";
import { isYoutubeId } from "../metadata/trailer-candidates.js";
import { errorLine, type MediaJob, runTool } from "./trailer-media.js";
import { type TrailerCodec, TrailerError, type TrailerErrorCode } from "./trailer-types.js";

/** Loads a YouTube video with yt-dlp: without account, without cookies, without a configuration file. */

const TIMEOUT_MS = 10 * 60_000;
export const MAX_TRAILER_BYTES = 1500 * 1024 * 1024;

const CODEC_PATTERN: Readonly<Record<TrailerCodec, string>> = { av1: "av01", vp9: "vp0?9", h264: "avc1" };

export interface YoutubeFetcherOptions {
  tools: ToolRunner;
  config: Pick<TrailersConfig, "youtube" | "reject_longer_than_s">;
  /** `--cache-dir` of yt-dlp. */
  cacheDir: string;
  codecs: () => readonly TrailerCodec[];
  maxHeight: () => number;
}

export function youtubeArgs(videoId: string, dir: string, options: YoutubeFetcherOptions): string[] {
  // Checked again right where it matters: this ends up on a command line.
  if (!isYoutubeId(videoId)) throw new TrailerError("FAILED", "invalid video id");
  const { tools, config } = options;
  const height = options.maxHeight();
  const codecs = options.codecs().map((codec) => CODEC_PATTERN[codec]);
  const video = [
    `[vcodec~='^(${codecs.join("|")})']`,
    `[height<=${height}]`,
    `[width<=${Math.ceil((height * 16) / 9)}]`,
    "[fps<=?60]",
    "[dynamic_range=SDR]",
  ].join("");
  const ffmpeg = tools.locate("ffmpeg");
  const deno = tools.locate("deno");
  return [
    "--ignore-config",
    "--no-plugin-dirs",
    "--no-cookies",
    "--no-cookies-from-browser",
    "--no-playlist",
    // One line per step and at most one per second, in a form that can be read back.
    "--newline",
    ...["--progress-delta", "1", "--progress-template", YT_DLP_PROGRESS_TEMPLATE],
    ...["--cache-dir", options.cacheDir],
    ...(ffmpeg ? ["--ffmpeg-location", ffmpeg] : []),
    ...(deno ? ["--js-runtimes", `deno:${deno}`] : []),
    ...["--match-filters", `!is_live & duration<=?${config.reject_longer_than_s}`],
    // Resolution first, then the most modern codec.
    ...["-f", `bv${video}+ba/b${video}`],
    ...["-S", "res,fps,vcodec"],
    ...["--merge-output-format", "mkv"],
    ...["--max-filesize", String(MAX_TRAILER_BYTES)],
    ...["--limit-rate", String(Math.round((config.youtube.rate_limit_mbit * 1_000_000) / 8))],
    ...["--socket-timeout", "30", "--retries", "2", "--fragment-retries", "3", "--sleep-requests", "1"],
    ...["--paths", dir, "-o", "source.%(ext)s"],
    "--",
    `https://www.youtube.com/watch?v=${videoId}`,
  ];
}

/** Returns the path of the loaded file. */
export async function fetchYoutube(videoId: string, job: MediaJob, options: YoutubeFetcherOptions): Promise<string> {
  const args = youtubeArgs(videoId, job.dir, options);
  // What ends here never reached YouTube and must not count against its limits.
  if (job.signal.aborted) throw new TrailerError("ABORTED", "aborted");
  if (!options.tools.locate("yt-dlp")) throw new TrailerError("TOOL_MISSING", "yt-dlp is missing");
  job.onContact?.();
  const progress = job.onProgress ? ytDlpProgress(job.onProgress) : undefined;
  const { code, stdout, stderr } = await runTool(options.tools, "yt-dlp", args, TIMEOUT_MS, job, progress);
  if (code !== 0) {
    const reason = classifyYoutubeError(stderr);
    throw new TrailerError(reason, `yt-dlp ended with code ${code}: ${errorLine(stderr)}`);
  }
  const files = await fs.readdir(job.dir);
  const file = files.find((name) => /^source\.(?:mkv|mp4|webm)$/.test(name));
  // Skipped by a filter: yt-dlp calls that a success.
  if (!file) {
    const reason = /does not pass filter|larger than max-filesize/i.test(stdout) ? "too long or too large" : "no file";
    throw new TrailerError("UNSUITABLE", reason);
  }
  return path.join(job.dir, file);
}

const ERRORS: readonly (readonly [RegExp, TrailerErrorCode])[] = [
  [/confirm you.{1,8}re not a bot/i, "BOT_CHECK"],
  [/HTTP Error 429|too many requests/i, "RATE_LIMIT"],
  [/confirm your age|age.restricted/i, "AGE_GATE"],
  [/not (?:made this video )?available (?:in|from) your (?:country|location)/i, "GEO"],
  [/requested format is not available/i, "UNSUITABLE"],
  [/no supported javascript runtime|(?:nsig|signature|n challenge) .{0,40}failed|unable to extract/i, "TOOL_OUTDATED"],
  [/private video|video (?:is )?(?:unavailable|not available|private)|been removed|terminated|members.only/i, "GONE"],
  [/timed out|timeout|connection|resolve|unreachable|HTTP Error 5\d\d|incomplete|EOF/i, "NETWORK"],
];

export function classifyYoutubeError(stderr: string): TrailerErrorCode {
  // Warnings about formats that were not needed must not decide.
  const errors = stderr.split("\n").filter((line) => line.startsWith("ERROR:"));
  const text = errors.length > 0 ? errors.join("\n") : stderr;
  return ERRORS.find(([pattern]) => pattern.test(text))?.[1] ?? "FAILED";
}
