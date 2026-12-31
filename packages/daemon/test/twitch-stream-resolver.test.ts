/** Twitch in the built-in player: the address of a live stream from yt-dlp. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createYtDlpStreamResolver,
  simulatedTwitchStreamResolver,
  ToolError,
  type ToolResult,
  type ToolRunner,
  type ToolRunOptions,
  twitchYtDlpArgs,
} from "../src/index.js";

const URL_OK = "https://video-weaver.fra05.hls.ttvnw.net/v1/playlist/abc.m3u8";

describe("Twitch stream resolver", () => {
  let dir: string;
  let installed: boolean;
  let answer: () => Promise<ToolResult>;
  const run = vi.fn((_tool: string, _args: readonly string[], _options: ToolRunOptions) => answer());
  const tools: ToolRunner = { run, locate: () => (installed ? "/tools/yt-dlp" : null) };
  const signal = new AbortController().signal;
  const resolver = (more: { install?: () => boolean; log?: { warn(message: string): void } } = {}) =>
    createYtDlpStreamResolver({ tools, dir: path.join(dir, "cache"), timeoutMs: 1234, ...more });

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "qp-twitch-"));
    installed = true;
    answer = async () => ({ code: 0, stdout: `${URL_OK}\n`, stderr: "" });
    run.mockClear();
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("asks yt-dlp for one address, without cookies or configuration", async () => {
    expect(await resolver().resolve("anna_1", signal)).toBe(URL_OK);
    const [tool, args, options] = run.mock.calls[0] as [string, string[], ToolRunOptions];
    expect(tool).toBe("yt-dlp");
    expect(args).toEqual(expect.arrayContaining(["--ignore-config", "--no-playlist", "--no-warnings", "-g"]));
    expect(args.slice(-2)).toEqual(["--", "https://www.twitch.tv/anna_1"]);
    expect(options).toMatchObject({ timeoutMs: 1234, signal, cwd: path.join(dir, "cache") });
  });

  it.each(["", "Anna", "a b", "../x", "-x", "a?b=1", "a".repeat(26)])("refuses the login %j", async (login) => {
    expect(() => twitchYtDlpArgs(login)).toThrow();
    await expect(resolver().resolve(login, signal)).rejects.toMatchObject({ code: "stream_unavailable" });
    expect(run).not.toHaveBeenCalled();
  });

  it("says that yt-dlp is missing, or that it is being loaded", async () => {
    installed = false;
    await expect(resolver().resolve("anna", signal)).rejects.toMatchObject({ code: "ytdlp_missing", status: 503 });
    const install = vi.fn(() => true);
    await expect(resolver({ install }).resolve("anna", signal)).rejects.toMatchObject({ code: "ytdlp_installing" });
    expect(install).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
  });

  it("tells a timeout, a missing tool and an abort apart", async () => {
    answer = () => Promise.reject(new ToolError("timeout", "yt-dlp"));
    await expect(resolver().resolve("anna", signal)).rejects.toMatchObject({ code: "stream_timeout", status: 504 });
    answer = () => Promise.reject(new ToolError("missing", "yt-dlp"));
    await expect(resolver().resolve("anna", signal)).rejects.toMatchObject({ code: "ytdlp_missing" });
    answer = () => Promise.reject(new ToolError("aborted", "yt-dlp"));
    await expect(resolver().resolve("anna", signal)).rejects.toMatchObject({ reason: "aborted" });
  });

  it("maps the errors of yt-dlp", async () => {
    const log = { warn: vi.fn() };
    const fail = (stderr: string) => async () => ({ code: 1, stdout: "", stderr });
    answer = fail("ERROR: [twitch:stream] anna: The channel is not currently live\n");
    await expect(resolver({ log }).resolve("anna", signal)).rejects.toMatchObject({ code: "channel_offline" });
    answer = fail("WARNING: x\nERROR: something else\n");
    await expect(resolver({ log }).resolve("anna", signal)).rejects.toMatchObject({
      code: "stream_unavailable",
      message: "Der Twitch-Stream konnte nicht geöffnet werden.",
    });
    expect(log.warn).toHaveBeenCalledExactlyOnceWith("[twitch] yt-dlp ended with code 1: ERROR: something else");
  });

  it.each(["", "not a url", "http://example.com/a.m3u8", "file:///etc/passwd"])("refuses %j", async (stdout) => {
    answer = async () => ({ code: 0, stdout, stderr: "" });
    await expect(resolver().resolve("anna", signal)).rejects.toMatchObject({ code: "stream_unavailable" });
  });

  it("needs nothing in simulate mode", async () => {
    expect(await simulatedTwitchStreamResolver.resolve("anna", signal)).toMatch(/^https:.*anna/);
  });
});
