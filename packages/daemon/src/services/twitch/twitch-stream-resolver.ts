import { mkdir } from "node:fs/promises";
import { twitchLoginSchema } from "@qouchpotato/protocol";
import { ToolError, type ToolRunner } from "../../platform/tool-runner.js";
import { TwitchError } from "./twitch-client.js";

/**
 * Finds the HLS address of a live channel with yt-dlp, for the built-in player: without account, without cookies,
 * without a configuration file. The address carries a short-lived signature, so it is never logged.
 */

export const TWITCH_RESOLVE_TIMEOUT_MS = 30_000;

export interface TwitchStreamResolver {
  /**
   * Rejects with a {@link TwitchError}; after `signal` was aborted with whatever ended the work, which callers
   * ignore.
   */
  resolve(login: string, signal: AbortSignal): Promise<string>;
}

export interface YtDlpStreamResolverOptions {
  tools: ToolRunner;
  /** Working directory of yt-dlp, created if needed. */
  dir: string;
  timeoutMs?: number;
  /** Starts loading a missing yt-dlp; `false`: that is not possible here. */
  install?: () => boolean;
  log?: { warn(message: string): void };
}

export function twitchYtDlpArgs(login: string): string[] {
  // Checked right where it matters: this ends up on a command line.
  if (!twitchLoginSchema.safeParse(login).success) throw new TwitchError("stream_unavailable");
  return [
    "--ignore-config",
    "--no-plugin-dirs",
    "--no-cookies",
    "--no-cookies-from-browser",
    "--no-cache-dir",
    "--no-playlist",
    "--no-warnings",
    ...["--socket-timeout", "10"],
    // One address with picture and sound: mpv gets a single URL.
    ...["-f", "b"],
    "-g",
    "--",
    `https://www.twitch.tv/${login}`,
  ];
}

export function createYtDlpStreamResolver(options: YtDlpStreamResolverOptions): TwitchStreamResolver {
  const { tools, dir, log } = options;
  return {
    async resolve(login, signal) {
      const args = twitchYtDlpArgs(login);
      if (!tools.locate("yt-dlp")) {
        throw new TwitchError(options.install?.() ? "ytdlp_installing" : "ytdlp_missing");
      }
      await mkdir(dir, { recursive: true });
      const result = await tools
        .run("yt-dlp", args, { timeoutMs: options.timeoutMs ?? TWITCH_RESOLVE_TIMEOUT_MS, signal, cwd: dir })
        .catch((e: unknown) => {
          if (!(e instanceof ToolError) || e.reason === "aborted") throw e;
          throw new TwitchError(e.reason === "timeout" ? "stream_timeout" : "ytdlp_missing");
        });
      if (result.code !== 0) {
        if (/not currently live|is offline/i.test(result.stderr)) throw new TwitchError("channel_offline");
        const reason = result.stderr.split("\n").find((line) => line.startsWith("ERROR:"));
        log?.warn(`[twitch] yt-dlp ended with code ${result.code}: ${reason?.slice(0, 300) ?? "no message"}`);
        throw new TwitchError("stream_unavailable");
      }
      const url = result.stdout.split("\n", 1)[0]?.trim() ?? "";
      if (!URL.canParse(url) || new URL(url).protocol !== "https:") throw new TwitchError("stream_unavailable");
      return url;
    },
  };
}

/** `--simulate`: no yt-dlp and no network; the simulated mpv "plays" whatever it gets. */
export const simulatedTwitchStreamResolver: TwitchStreamResolver = {
  async resolve(login) {
    return `https://simulated.invalid/twitch/${login}.m3u8`;
  },
};
