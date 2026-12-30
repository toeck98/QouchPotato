/** Reads the progress out of what the media tools print while they run. */

export interface TransferProgress {
  /** `null`: unknown. */
  progressPct: number | null;
  bytesDownloaded: number | null;
  bytesTotal: number | null;
}

export type ProgressListener = (progress: Partial<TransferProgress>) => void;
export type OutputListener = (chunk: string, stream: "stdout" | "stderr") => void;

/** Longest line that is kept; everything a parser needs is short. */
const MAX_LINE = 4096;

/** Calls `onLine` for every finished line, however the output was cut into chunks. */
export function lineSplitter(onLine: (line: string) => void): (chunk: string) => void {
  let rest = "";
  return (chunk) => {
    const lines = (rest + chunk).split(/[\r\n]+/);
    rest = (lines.pop() ?? "").slice(-MAX_LINE);
    for (const line of lines) if (line !== "") onLine(line);
  };
}

const YT_PREFIX = "qp-dl";

/** `--progress-template` of yt-dlp that {@link ytDlpProgress} understands. */
export const YT_DLP_PROGRESS_TEMPLATE = `download:${YT_PREFIX}|%(info.format_id)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s`;

/** Share of the picture if picture and sound are loaded one after the other. */
const VIDEO_SHARE = 0.9;

/** yt-dlp prints `NA` for what it does not know. */
function count(text: string | undefined): number | null {
  const value = Number(text);
  return text && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
}

/** One bar for the whole video, also if picture and sound come as two files. */
export function ytDlpProgress(onProgress: ProgressListener): OutputListener {
  let parts: string[] = [];
  const seen: string[] = [];
  const sizes: number[] = [];
  let best = 0;

  const read = (line: string): void => {
    const formats = /^\[info\] .*Downloading \d+ format\(s\): (\S+)/.exec(line)?.[1];
    if (formats) {
      parts = formats.split(",")[0]?.split("+") ?? [];
      return;
    }
    const [prefix, format = "", done, total, estimate] = line.split("|");
    if (prefix !== YT_PREFIX) return;
    const downloaded = count(done);
    if (downloaded === null) return;
    if (!seen.includes(format)) seen.push(format);
    const listed = parts.indexOf(format);
    const index = listed >= 0 ? listed : seen.indexOf(format);
    const files = Math.max(parts.length, index + 1);
    const size = count(total) ?? count(estimate);
    sizes[index] = downloaded;

    let pct: number | null = null;
    if (size !== null && size > 0) {
      const share = (i: number): number => (files === 1 ? 1 : i === 0 ? VIDEO_SHARE : (1 - VIDEO_SHARE) / (files - 1));
      let before = 0;
      for (let i = 0; i < index; i++) before += share(i);
      // The estimate of a fragmented download moves; the bar must not go back.
      best = Math.max(best, (before + share(index) * Math.min(downloaded / size, 1)) * 100);
      pct = best;
    }
    const earlier = sizes.slice(0, index).reduce((sum, n) => sum + (n ?? 0), 0);
    onProgress({
      progressPct: pct,
      bytesDownloaded: earlier + downloaded,
      // With a file still to come the total is not known yet.
      bytesTotal: index === files - 1 && size !== null ? earlier + size : null,
    });
  };
  const lines = lineSplitter(read);
  return (chunk, stream) => {
    if (stream === "stdout") lines(chunk);
  };
}

/** `HH:MM:SS.ss` */
const DURATION = /\bDuration: (\d+):(\d{2}):(\d{2}(?:\.\d+)?)/;

/**
 * ffmpeg with `-progress pipe:1`: the position comes on stdout, the length of the input is taken from what `-v info`
 * says about it on stderr.
 */
export function ffmpegProgress(onProgress: ProgressListener): OutputListener {
  let duration: number | null = null;
  let position: number | null = null;
  let size: number | null = null;

  const stderr = lineSplitter((line) => {
    if (duration !== null) return;
    const match = DURATION.exec(line);
    if (!match) return;
    const seconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
    if (seconds > 0) duration = seconds;
  });
  const stdout = lineSplitter((line) => {
    const [key, value = ""] = line.split("=", 2);
    if (key === "out_time_us") position = count(value);
    else if (key === "total_size") size = count(value);
    else if (key === "progress") {
      const ended = value.trim() === "end";
      const pct =
        duration !== null && position !== null ? Math.min((position / 1_000_000 / duration) * 100, 100) : null;
      onProgress({ progressPct: ended ? 100 : pct, bytesDownloaded: size, bytesTotal: null });
    }
  });
  return (chunk, stream) => (stream === "stdout" ? stdout : stderr)(chunk);
}
