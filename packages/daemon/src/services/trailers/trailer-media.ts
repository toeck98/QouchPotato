import path from "node:path";
import { z } from "zod";
import type { TrailersConfig } from "../../config/schema.js";
import type { ToolResult, ToolRunner } from "../../platform/tool-runner.js";
import { ToolError } from "../../platform/tool-runner.js";
import type { OutputListener, ProgressListener } from "../download-progress.js";
import { type TrailerCodec, TrailerError } from "./trailer-types.js";

/**
 * Inspects downloaded videos and turns them into the file the launcher plays: MP4, sound at a common loudness, the
 * picture copied untouched. Only a picture the launcher cannot decode is converted.
 */

const PROBE_TIMEOUT_MS = 20_000;
const AUDIO_TIMEOUT_MS = 180_000;
const ENCODE_TIMEOUT_MS = 15 * 60_000;
const MIN_DURATION_S = 10;
/** Below this (LUFS) there is nothing to hear. */
const SILENCE_LUFS = -60;

/** No playlists: they could make ffmpeg open other files or addresses. */
const INPUT = ["-protocol_whitelist", "file", "-format_whitelist", "mov,matroska,mpegts,avi", "-i"] as const;
const FFMPEG = ["-hide_banner", "-nostdin", "-nostats", "-y"] as const;

const HARDWARE_ENCODERS = {
  h264_nvenc: ["-preset", "p5", "-rc", "vbr", "-cq", "21", "-b:v", "0"],
  h264_qsv: ["-preset", "slow", "-global_quality", "21"],
} as const;
const SOFTWARE_ENCODER = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-threads", "2"] as const;

const number = z.coerce.number().catch(0);
const probeSchema = z.object({
  streams: z.array(
    z.object({
      codec_type: z.string().catch(""),
      codec_name: z.string().catch(""),
      width: number,
      height: number,
      pix_fmt: z.string().catch(""),
      color_transfer: z.string().catch(""),
      disposition: z.object({ attached_pic: number }).optional().catch(undefined),
    }),
  ),
  format: z.object({ duration: number }),
});

export interface MediaInfo {
  duration_s: number;
  width: number;
  height: number;
  /** Name used by ffprobe, e.g. `h264`, `hevc`, `vp9`. */
  video_codec: string;
  hdr: boolean;
  /** 8 bit 4:2:0: the only H.264 that browsers decode. */
  plain: boolean;
  has_audio: boolean;
}

export interface TrailerMediaOptions {
  tools: ToolRunner;
  config: Pick<TrailersConfig, "loudness" | "reject_longer_than_s">;
  codecs: () => readonly TrailerCodec[];
  maxHeight: () => number;
}

export interface MediaJob {
  dir: string;
  signal: AbortSignal;
  /** Called right before the source is asked for the first time. */
  onContact?: () => void;
  /** How far loading the source is. */
  onProgress?: ProgressListener;
}

export class TrailerMedia {
  /** Result of the test encode; `undefined` = not tested yet. */
  private encoder: keyof typeof HARDWARE_ENCODERS | null | undefined;

  constructor(private readonly options: TrailerMediaOptions) {}

  async probe(file: string, job: MediaJob): Promise<MediaInfo> {
    const args = ["-v", "error", "-show_streams", "-show_format", "-of", "json", ...INPUT, file];
    const { code, stdout } = await this.tool("ffprobe", args, PROBE_TIMEOUT_MS, job);
    const parsed = code === 0 ? parseProbe(stdout) : null;
    const video = parsed?.streams.find((s) => s.codec_type === "video" && s.disposition?.attached_pic !== 1);
    if (!parsed || !video || video.width <= 0 || video.height <= 0) {
      throw new TrailerError("UNSUITABLE", "the file has no readable video");
    }
    return {
      duration_s: parsed.format.duration,
      width: video.width,
      height: video.height,
      video_codec: video.codec_name,
      hdr: video.color_transfer === "smpte2084" || video.color_transfer === "arib-std-b67",
      plain: video.pix_fmt === "yuv420p" || video.pix_fmt === "yuvj420p",
      has_audio: parsed.streams.some((s) => s.codec_type === "audio"),
    };
  }

  /** Length and HDR; throws if this video is not wanted at all. */
  check(info: MediaInfo): void {
    if (!(info.duration_s >= MIN_DURATION_S && info.duration_s <= this.options.config.reject_longer_than_s)) {
      throw new TrailerError("UNSUITABLE", `length of ${Math.round(info.duration_s)} s`);
    }
    if (info.hdr) throw new TrailerError("UNSUITABLE", "HDR video");
  }

  /** The launcher can decode the picture as it is. */
  playable(info: MediaInfo): boolean {
    const codec = this.options.codecs().find((c) => c === info.video_codec);
    return codec !== undefined && info.height <= this.options.maxHeight() && (codec !== "h264" || info.plain);
  }

  /** Path and description of the finished file inside the job directory. */
  async finish(
    source: string,
    info: MediaInfo,
    job: MediaJob,
    allowSoftwareEncoder: boolean,
  ): Promise<{ file: string; info: MediaInfo }> {
    const gain = info.has_audio ? await this.measureGain(source, job) : null;
    const audio =
      gain === null
        ? ["-an"]
        : [
            "-map",
            "0:a:0",
            "-af",
            `${STEREO},volume=${gain.toFixed(2)}dB`,
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            "-ar",
            "48000",
          ];
    const copy = this.playable(info);
    const video = copy ? ["-c:v", "copy"] : await this.encoderArgs(job, allowSoftwareEncoder);
    const file = path.join(job.dir, "trailer.mp4");
    const args = [...FFMPEG, "-v", "error", ...INPUT, source, "-map", "0:V:0", ...video, ...audio];
    args.push("-sn", "-dn", "-map_metadata", "-1", "-map_chapters", "-1", "-movflags", "+faststart", file);
    const { code } = await this.tool("ffmpeg", args, copy ? AUDIO_TIMEOUT_MS : ENCODE_TIMEOUT_MS, job);
    if (code !== 0) throw new TrailerError("FAILED", `ffmpeg ended with code ${code}`);
    const result = await this.probe(file, job);
    this.check(result);
    if (!this.playable(result)) throw new TrailerError("FAILED", "the finished file cannot be played");
    // A download that broke off in the middle still has a valid header.
    if (Math.abs(result.duration_s - info.duration_s) > Math.max(2, info.duration_s * 0.05)) {
      throw new TrailerError("FAILED", "the finished file is incomplete");
    }
    return { file, info: result };
  }

  /**
   * One constant gain for the whole trailer (what `loudnorm` calls linear), so its dynamics stay as they are. `null` =
   * silent.
   */
  private async measureGain(source: string, job: MediaJob): Promise<number | null> {
    const filter = `${STEREO},loudnorm=print_format=json`;
    const args = [...FFMPEG, "-v", "info", ...INPUT, source, "-map", "0:a:0", "-af", filter, "-f", "null", "-"];
    const { code, stderr } = await this.tool("ffmpeg", args, AUDIO_TIMEOUT_MS, job);
    const measured = code === 0 ? parseLoudness(stderr) : null;
    if (!measured) throw new TrailerError("FAILED", "the loudness cannot be measured");
    if (!(measured.lufs > SILENCE_LUFS)) return null;
    const { target_lufs, true_peak_db } = this.options.config.loudness;
    return Math.min(target_lufs - measured.lufs, true_peak_db - measured.peak);
  }

  private async encoderArgs(job: MediaJob, allowSoftwareEncoder: boolean): Promise<string[]> {
    const scale = ["-vf", `scale=-2:'min(${this.options.maxHeight()},ih)',format=yuv420p`];
    const encoder = await this.hardwareEncoder(job);
    if (encoder) return [...scale, "-c:v", encoder, ...HARDWARE_ENCODERS[encoder]];
    if (!allowSoftwareEncoder) throw new TrailerError("ENCODE_LATER", "no hardware encoder");
    return [...scale, ...SOFTWARE_ENCODER];
  }

  /** ffmpeg lists encoders the computer has no hardware for, so each one has to prove itself. */
  private async hardwareEncoder(job: MediaJob): Promise<keyof typeof HARDWARE_ENCODERS | null> {
    if (this.encoder !== undefined) return this.encoder;
    for (const name of Object.keys(HARDWARE_ENCODERS) as (keyof typeof HARDWARE_ENCODERS)[]) {
      const input = ["-f", "lavfi", "-i", "color=size=640x360:rate=25:duration=0.4", "-vf", "format=yuv420p"];
      const args = [...FFMPEG, "-v", "error", ...input, "-c:v", name, ...HARDWARE_ENCODERS[name], "-f", "null", "-"];
      if ((await this.tool("ffmpeg", args, PROBE_TIMEOUT_MS, job)).code === 0) {
        this.encoder = name;
        return name;
      }
    }
    this.encoder = null;
    return null;
  }

  private tool(name: "ffmpeg" | "ffprobe", args: string[], timeoutMs: number, job: MediaJob): Promise<ToolResult> {
    return runTool(this.options.tools, name, args, timeoutMs, job);
  }
}

const STEREO = "aformat=sample_fmts=flt:channel_layouts=stereo";

/** What a tool said last about its failure, short and without addresses: for the log. */
export function errorLine(stderr: string): string {
  const lines = stderr.split("\n").map((line) => line.trim());
  const line = lines.filter((l) => l.startsWith("ERROR:")).at(-1) ?? lines.filter((l) => l !== "").at(-1) ?? "";
  return line.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>").slice(0, 200);
}

/** {@link ToolRunner.run} with {@link TrailerError}s. */
export async function runTool(
  tools: ToolRunner,
  name: Parameters<ToolRunner["run"]>[0],
  args: readonly string[],
  timeoutMs: number,
  { dir, signal }: MediaJob,
  onOutput?: OutputListener,
): Promise<ToolResult> {
  try {
    return await tools.run(name, args, { timeoutMs, signal, cwd: dir, ...(onOutput ? { onOutput } : {}) });
  } catch (e) {
    if (!(e instanceof ToolError)) throw e;
    const code = { missing: "TOOL_MISSING", aborted: "ABORTED", timeout: "NETWORK" } as const;
    throw new TrailerError(code[e.reason], e.message);
  }
}

function parseProbe(stdout: string): z.output<typeof probeSchema> | null {
  try {
    return probeSchema.safeParse(JSON.parse(stdout)).data ?? null;
  } catch {
    return null;
  }
}

/** The JSON block `loudnorm` prints at the end; silence is `-inf`. */
function parseLoudness(stderr: string): { lufs: number; peak: number } | null {
  const value = (name: string): number | null => {
    const text = new RegExp(`"${name}"\\s*:\\s*"(-?(?:inf|[0-9.]{1,12}))"`).exec(stderr)?.[1];
    if (text === undefined) return null;
    return text === "-inf" ? Number.NEGATIVE_INFINITY : Number(text);
  };
  const lufs = value("input_i");
  const peak = value("input_tp");
  return lufs === null || peak === null || Number.isNaN(lufs) || Number.isNaN(peak) ? null : { lufs, peak };
}
