/** PR 29: tool runner, lanes, store, fetchers and media processing of the trailers. */
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  classifyYoutubeError,
  findSteamTrailers,
  isSteamVideoUrl,
  JsonClient,
  type LaneLimits,
  ProcessToolRunner,
  type ToolName,
  type ToolResult,
  type ToolRunner,
  type TrailerCandidate,
  type TrailerCodec,
  TrailerError,
  TrailerLane,
  TrailerPipeline,
  type TrailerPipelineOptions,
  TrailerStore,
  type TrailersConfig,
  trailersSchema,
  youtubeArgs,
} from "../src/index.js";
import { JellyfinClient } from "../src/services/catalog/jellyfin-client.js";

const MASTER = ["env", "token", "value"].join("-");
const VIDEO = "aqz-KE-bpKQ";
const signal = () => new AbortController().signal;
const exe = (tool: string) => (process.platform === "win32" ? `${tool}.exe` : tool);

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "qp-trailers-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));

/** Codes instead of messages: messages may change. */
const codeOf = (work: Promise<unknown>) =>
  work.then(
    () => null,
    (e) => (e instanceof TrailerError ? e.code : e),
  );

describe("ProcessToolRunner", () => {
  // Node itself plays the tool: works the same on every platform.
  const install = (tool: ToolName) => {
    const target = path.join(dir, exe(tool));
    try {
      linkSync(process.execPath, target);
    } catch {
      copyFileSync(process.execPath, target);
    }
  };
  const run = (script: string, options: { timeoutMs?: number; signal?: AbortSignal } = {}) => {
    const runner = new ProcessToolRunner({ toolsDir: dir, env: { ...process.env, QOUCHPOTATO_API_TOKEN: MASTER } });
    return runner.run("ffmpeg", ["-e", script], { timeoutMs: 20_000, signal: signal(), cwd: dir, ...options });
  };

  it("returns output and exit code and keeps the environment of the daemon to itself", async () => {
    install("ffmpeg");
    const result = await run("console.log(JSON.stringify(process.env)); console.error('warn'); process.exit(3)");
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("warn");
    const env = JSON.parse(result.stdout) as Record<string, string>;
    expect(JSON.stringify(env)).not.toContain(MASTER);
    expect(env["TEMP"]).toBe(dir);
  });

  // On Windows the job object of the native helper does this (JobRunnerTests.cs).
  it.skipIf(process.platform === "win32")("kills the whole process group on a timeout or an abort", async () => {
    install("ffmpeg");
    const marker = path.join(dir, "alive");
    // The grandchild would write the marker if it survived.
    const child = `setTimeout(() => require("fs").writeFileSync(${JSON.stringify(marker)}, "x"), 1500)`;
    const script = `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(child)}]); setInterval(() => {}, 1000)`;
    await expect(run(script, { timeoutMs: 700 })).rejects.toMatchObject({ reason: "timeout" });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    await expect(run("setInterval(() => {}, 1000)", { signal: controller.signal })).rejects.toMatchObject({
      reason: "aborted",
    });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(existsSync(marker)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("runs the tool through the job host", async () => {
    install("ffmpeg");
    const jobHost = path.join(dir, "job-host");
    const script = `#!${process.execPath}\nconsole.log(JSON.stringify(process.argv.slice(2)));\nprocess.stdin.resume().on("end", () => process.exit(7));`;
    await writeFile(jobHost, script, { mode: 0o755 });
    const runner = new ProcessToolRunner({ toolsDir: dir, jobHost });
    const options = { signal: signal(), cwd: dir };
    // It only ends when stdin closes, which is what happens when the daemon is gone.
    await expect(runner.run("ffmpeg", ["-i", "x"], { ...options, timeoutMs: 800 })).rejects.toMatchObject({
      reason: "timeout",
    });
    await writeFile(jobHost, script.replace(/process\.stdin.*/, "process.exit(3);"), { mode: 0o755 });
    const result = await runner.run("ffmpeg", ["-i", "x"], { ...options, timeoutMs: 10_000 });
    expect(result.code).toBe(3);
    expect(JSON.parse(result.stdout)).toEqual(["--run-job", path.join(dir, "ffmpeg"), "-i", "x"]);
  });

  it("reports a missing tool and ignores relative PATH entries", async () => {
    const runner = new ProcessToolRunner({ toolsDir: dir, env: { PATH: `.${path.delimiter}bin` } });
    expect(runner.locate("yt-dlp")).toBeNull();
    const options = { timeoutMs: 1000, signal: signal(), cwd: dir };
    await expect(runner.run("yt-dlp", [], options)).rejects.toMatchObject({ reason: "missing" });
    install("yt-dlp");
    expect(runner.locate("yt-dlp")).toBe(path.join(dir, exe("yt-dlp")));
  });
});

describe("TrailerLane", () => {
  const limits: LaneLimits = {
    minGapMs: 1000,
    maxGapMs: 3000,
    perHour: 3,
    perDay: 5,
    threshold: 3,
    openMs: 6 * 3_600_000,
    maxOpenMs: 48 * 3_600_000,
  };
  const setup = () => {
    const clock = { now: 1_000_000_000 };
    const make = () =>
      new TrailerLane(
        limits,
        () => clock.now,
        () => 0.5,
      );
    return { clock, make, lane: make() };
  };

  it("keeps jobs apart and counts them per hour and day, also after a restart", () => {
    const { clock, lane, make } = setup();
    for (let i = 0; i < 3; i++) {
      expect(lane.readyIn()).toBe(0);
      lane.started();
      expect(lane.readyIn()).toBeGreaterThanOrEqual(2000);
      clock.now += 2000;
    }
    expect(lane.readyIn()).toBe(3_600_000 - 6000);
    const restarted = make();
    restarted.restore(JSON.parse(JSON.stringify(lane.snapshot())));
    expect(restarted.readyIn()).toBe(3_600_000 - 6000);
    clock.now += 3_600_000;
    lane.started();
    clock.now += 2000;
    lane.started();
    clock.now += 2 * 3_600_000;
    expect(lane.readyIn()).toBeGreaterThan(20 * 3_600_000);
  });

  it("lets urgent jobs skip distance and hourly limit within their own allowance", () => {
    const clock = { now: 1_000_000_000 };
    const make = () =>
      new TrailerLane(
        { ...limits, perHour: 1, urgent: { minGapMs: 500, perHour: 2 } },
        () => clock.now,
        () => 0.5,
      );
    const lane = make();
    lane.started();
    expect(lane.limit()).toEqual({ reason: "hourly_limit", until: clock.now + 3_600_000 });
    expect(lane.urgentReadyIn()).toBe(500);
    for (let i = 0; i < 2; i++) {
      clock.now += 500;
      expect(lane.urgentReadyIn()).toBe(0);
      lane.started();
    }
    clock.now += 500;
    expect(lane.urgentReadyIn()).toBeGreaterThan(3_000_000);
    const restarted = make();
    restarted.restore(JSON.parse(JSON.stringify(lane.snapshot())));
    expect(restarted.urgentReadyIn()).toBeGreaterThan(3_000_000);
    clock.now += 3_600_000;
    lane.started();
    clock.now += 500;
    lane.started();
    expect(lane.limit()?.reason).toBe("daily_limit");
    expect(lane.urgentReadyIn()).toBeGreaterThan(3_600_000);
  });

  it("allows nothing ahead of the normal pace after a rejection", () => {
    const lane = new TrailerLane({ ...limits, urgent: { minGapMs: 0, perHour: 5 } });
    lane.started();
    expect(lane.urgentReadyIn()).toBe(0);
    lane.finished("BOT_CHECK");
    expect(lane.urgentReadyIn()).toBe(Number.POSITIVE_INFINITY);
    lane.finished(null);
    expect(lane.urgentReadyIn()).toBe(0);
  });

  it("rests after three rejections in a row and tests with a single job", () => {
    const { clock, lane } = setup();
    expect(lane.finished("BOT_CHECK")).toBe(false);
    expect(lane.finished("RATE_LIMIT")).toBe(false);
    lane.finished("GONE"); // an answer: not blocked
    lane.finished("BOT_CHECK");
    lane.finished("NETWORK"); // says nothing
    lane.finished("BOT_CHECK");
    expect(lane.status()).toEqual({ state: "closed", until: null, reason: null });
    expect(lane.finished("BOT_CHECK")).toBe(true);
    expect(lane.status()).toMatchObject({ state: "open", reason: "BOT_CHECK" });
    expect(lane.readyIn()).toBe(limits.openMs);
    clock.now += limits.openMs;
    expect(lane.status().state).toBe("half_open");
    expect(lane.finished("BOT_CHECK")).toBe(true);
    expect(lane.readyIn()).toBe(2 * limits.openMs);
    clock.now += 2 * limits.openMs;
    lane.finished(null);
    expect(lane.status()).toEqual({ state: "closed", until: null, reason: null });
  });

  it("stops at once when the tool is broken, until it is replaced", () => {
    const { lane } = setup();
    expect(lane.finished("TOOL_OUTDATED")).toBe(true);
    lane.reset();
    expect(lane.readyIn()).toBe(0);
  });

  it("counts nothing for a job that never asked the source", () => {
    const { clock, lane } = setup();
    lane.started();
    clock.now += 100;
    lane.refund();
    lane.finished("ABORTED");
    expect(lane.readyIn()).toBe(0);
    expect(lane.snapshot()).toMatchObject({ starts: [], urgent: [], skipped: [] });
  });

  it("counts videos that do not work on their own, with limits of their own", () => {
    const { clock, make, lane } = setup();
    for (const code of ["GONE", "AGE_GATE", "UNSUITABLE"] as const) {
      // The next candidate does not wait.
      expect(lane.readyIn()).toBe(0);
      lane.started();
      lane.finished(code);
      clock.now += 1;
    }
    expect(lane.snapshot().starts).toEqual([]);
    expect(lane.snapshot().skipped).toHaveLength(3);
    expect(lane.stats()).toMatchObject({ unsuitable: 3, bot_checks: 0 });
    // Three per hour are allowed: the videos that did not work cannot go on for ever either.
    expect(lane.limit()?.reason).toBe("hourly_limit");
    const restarted = make();
    restarted.restore(JSON.parse(JSON.stringify(lane.snapshot())));
    expect(restarted.readyIn()).toBeGreaterThan(3_500_000);
    expect(restarted.stats().unsuitable).toBe(3);
  });

  it("follows limits that change and counts rejections", () => {
    const clock = { now: 1_000_000_000 };
    let perHour = 1;
    const lane = new TrailerLane(
      () => ({ ...limits, perHour }),
      () => clock.now,
    );
    lane.started();
    lane.finished("BOT_CHECK");
    expect(lane.limit()?.reason).toBe("hourly_limit");
    perHour = 2;
    expect(lane.limit()).toBeNull();
    lane.finished("RATE_LIMIT");
    expect(lane.stats()).toEqual({ bot_checks: 1, rate_limits: 1, unsuitable: 0, slowed_down_at: 0 });
  });

  it("ignores a damaged state and times from the future", () => {
    const { clock, lane } = setup();
    lane.restore("nonsense");
    lane.restore({ starts: [clock.now + 1e12], open_until: clock.now + 1e12, opens: 1 });
    expect(lane.readyIn()).toBe(limits.maxOpenMs);
  });
});

describe("TrailerStore", () => {
  const info = {
    lane: "youtube",
    duration_s: 90,
    width: 1920,
    height: 1080,
    video_codec: "vp9",
    has_audio: true,
  } as const;
  const KEY = `yt-${VIDEO}-0123abcd`;
  const add = (store: TrailerStore, key = KEY, content = "video") =>
    store.withTempDir(async (tmp) => {
      const file = path.join(tmp, "x.mp4");
      await writeFile(file, content);
      return store.commit(key, file, info);
    });

  it("keeps finished files over a restart and cleans up the rest", async () => {
    const store = new TrailerStore({ dir });
    expect(await store.open()).toEqual({ ready: 0, missing: 0, removed: 0 });
    const entry = await add(store);
    expect(entry).toMatchObject({ bytes: 5, video_codec: "vp9" });
    expect(readFileSync(store.pathOf(KEY)!, "utf8")).toBe("video");
    await add(store, "st-1-0123abcd");
    await add(store, "st-2-0123abcd");
    await store.flush();
    rmSync(path.join(dir, "files", "st-1-0123abcd.mp4"));
    await writeFile(path.join(dir, "files", "st-2-0123abcd.mp4"), "changed size");
    await writeFile(path.join(dir, "files", "stranger.mp4"), "x");
    mkdirSync(path.join(dir, "tmp", "old"));

    const again = new TrailerStore({ dir });
    expect(await again.open()).toEqual({ ready: 1, missing: 2, removed: 2 });
    expect(again.get(KEY)).toEqual(entry);
    expect(again.totalBytes()).toBe(5);
    expect(readdirSync(path.join(dir, "tmp"))).toEqual([]);
    expect(await again.delete(KEY)).toBe(true);
    expect(again.pathOf(KEY)).toBeNull();
    expect(readdirSync(path.join(dir, "files"))).toEqual([]);
    await again.flush();
  });

  it("describes the files again when the manifest is damaged", async () => {
    const log = { warn: vi.fn() };
    const first = new TrailerStore({ dir });
    await first.open();
    const entry = await add(first);
    await add(first, "st-9-0123abcd", "broken");
    await first.flush();
    await writeFile(path.join(dir, "manifest.json"), "{");
    const inspect = vi.fn(async (_file: string, lane: string) => (lane === "youtube" ? info : null));
    const store = new TrailerStore({ dir, log, inspect });
    expect(await store.open()).toEqual({ ready: 1, missing: 0, removed: 1 });
    expect(store.get(KEY)?.sha256).toBe(entry.sha256);
    expect(log.warn).toHaveBeenCalledTimes(1);
    await store.flush();
  });

  it("never builds a path from an unknown key", async () => {
    const store = new TrailerStore({ dir });
    await store.open();
    expect(store.pathOf("../../secrets")).toBeNull();
    await expect(add(store, "../evil")).rejects.toThrow("invalid trailer key");
  });

  it("remembers the state of the lanes", async () => {
    const store = new TrailerStore({ dir });
    await store.open();
    const state = {
      starts: [1],
      urgent: [1],
      skipped: [2],
      stats: { bot_checks: 1, rate_limits: 0, unsuitable: 1 },
      slowed_down_at: 3,
      rejections: 0,
      opens: 1,
      open_until: 5,
      reason: "BOT_CHECK",
    };
    store.setLaneState("youtube", state);
    await store.flush();
    const again = new TrailerStore({ dir });
    await again.open();
    expect(again.laneState("youtube")).toEqual(state);
  });
});

describe("yt-dlp", () => {
  const tools: ToolRunner = { locate: (tool) => `/tools/${tool}`, run: () => Promise.reject(new Error("unused")) };
  const options = {
    tools,
    config: trailersSchema.parse({}),
    cacheDir: "/cache",
    codecs: (): TrailerCodec[] => ["av1", "vp9", "h264"],
    maxHeight: () => 2160,
  };

  it("never uses an account and puts the id where it cannot be an option", () => {
    const args = youtubeArgs(VIDEO, "/tmp/job", options);
    expect(args.slice(-2)).toEqual(["--", `https://www.youtube.com/watch?v=${VIDEO}`]);
    expect(args).toEqual(expect.arrayContaining(["--ignore-config", "--no-cookies", "--no-cookies-from-browser"]));
    expect(args.filter((a) => /^--(cookies|username|password|exec)/.test(a))).toEqual([]);
    expect(args[args.indexOf("-f") + 1]).toContain("[vcodec~='^(av01|vp0?9|avc1)'][height<=2160][width<=3840]");
    expect(args[args.indexOf("--limit-rate") + 1]).toBe("6250000");
    expect(() => youtubeArgs("--exec=calc", "/tmp/job", options)).toThrow(TrailerError);
  });

  it("asks yt-dlp for progress that can be read back", () => {
    const args = youtubeArgs(VIDEO, "/tmp/job", options);
    expect(args).not.toContain("--no-progress");
    expect(args).toContain("--newline");
    expect(args[args.indexOf("--progress-template") + 1]).toMatch(/^download:qp-dl\|/);
  });

  it.each([
    ["Sign in to confirm you’re not a bot. Use --cookies", "BOT_CHECK"],
    ["Unable to download API page: HTTP Error 429: Too Many Requests", "RATE_LIMIT"],
    ["Sign in to confirm your age. This video may be inappropriate", "AGE_GATE"],
    ["The uploader has not made this video available in your country", "GEO"],
    ["Requested format is not available", "UNSUITABLE"],
    ["[youtube] ___________: This video is unavailable", "GONE"],
    ["Private video. Sign in if you've been granted access", "GONE"],
    ["No supported JavaScript runtime could be found", "TOOL_OUTDATED"],
    ["Unable to download webpage: <urlopen error timed out>", "NETWORK"],
    ["something else", "FAILED"],
  ])("understands %s", (message, code) => {
    expect(classifyYoutubeError(`WARNING: HTTP Error 429\nERROR: ${message}`)).toBe(code);
  });
});

describe("Steam store", () => {
  const HLS = "https://video.akamai.steamstatic.com/store_trailers/1/hls_264_master.m3u8?t=1";

  it("finds the videos of a game and only trusts the Steam servers", async () => {
    const fetch = vi.fn(async (_url: string | URL | Request) =>
      Response.json({
        620: {
          success: true,
          data: {
            movies: [
              { id: 1, name: "Gameplay", hls_h264: HLS, highlight: false },
              { id: 2, name: "Launch Trailer", hls_h264: HLS, highlight: true },
              { id: 3, name: "Evil", hls_h264: "https://evil.example/x.m3u8", highlight: true },
              { id: 4, name: "Old", mp4: { max: "http://x" } },
            ],
          },
        },
      }),
    );
    const http = new JsonClient({ name: "steam", fetch, gapMs: 0, limitPauseMs: 1 });
    const found = await findSteamTrailers(http, 620, "de");
    expect(found).toEqual([
      { lane: "steam", ref: "2", url: HLS },
      { lane: "steam", ref: "1", url: HLS },
    ]);
    expect(String(fetch.mock.calls[0]![0])).toContain("appids=620&filters=movies&l=german");
    fetch.mockResolvedValue(Response.json({ 620: { success: true, data: [] } }));
    expect(await findSteamTrailers(http, 620, "en")).toEqual([]);
  });

  it("rejects other addresses", () => {
    expect(isSteamVideoUrl(HLS)).toBe(true);
    for (const url of [
      "http://video.akamai.steamstatic.com/x",
      "https://steamstatic.com.evil.example/x",
      "https://user@video.akamai.steamstatic.com/x",
      "https://video.akamai.steamstatic.com:8443/x",
      "file:///etc/passwd",
      "x",
    ]) {
      expect(isSteamVideoUrl(url)).toBe(false);
    }
  });
});

describe("Jellyfin", () => {
  it("lists local trailers and keeps the token out of the address", async () => {
    const token = ["jf", "token", "value"].join("-");
    const fetch = vi.fn(async (_url: string | URL | Request) => Response.json([{ Id: "t1", Name: "Trailer" }]));
    const client = new JellyfinClient({
      serverUrl: () => "http://jellyfin.lan:8096/base",
      deviceName: "TV",
      version: "1",
      instanceId: "i",
      fetch,
    });
    expect(await client.getLocalTrailers("m1", "u1", token, "d")).toEqual([{ Id: "t1", Name: "Trailer" }]);
    expect(String(fetch.mock.calls[0]![0])).toBe("http://jellyfin.lan:8096/base/Items/m1/LocalTrailers?userId=u1");
    const original = client.videoDownload("t1", token, "d");
    expect(original.url).toBe("http://jellyfin.lan:8096/base/Videos/t1/stream?static=true");
    expect(original.headers["Authorization"]).toContain(token);
    const converted = client.videoDownload("t1", token, "d", { maxHeight: 1080 });
    expect(converted.url).toContain("/Videos/t1/stream.mp4?static=false&videoCodec=h264&audioCodec=aac&maxHeight=1080");
    expect(converted.url).not.toContain(token);
    client.restrictTokens(() => false);
    expect(() => client.videoDownload("t1", token, "d")).toThrow("another Jellyfin server");
  });
});

// ---------------------------------------------------------------------------

interface FakeVideo {
  codec: string;
  height?: number;
  duration?: number;
  pix_fmt?: string;
  transfer?: string;
  audio?: boolean;
  lufs?: string;
}

/** Tools that work on JSON files instead of videos. */
class FakeTools implements ToolRunner {
  readonly calls: { tool: ToolName; args: readonly string[] }[] = [];
  /** What yt-dlp and the Steam stream deliver. */
  source: FakeVideo = { codec: "vp9" };
  encoders: string[] = [];
  ytDlp: Partial<ToolResult> = {};
  truncate = false;
  hang = false;

  locate = (tool: ToolName) => `/tools/${tool}`;

  async run(
    tool: ToolName,
    args: readonly string[],
    options: { cwd: string; signal: AbortSignal },
  ): Promise<ToolResult> {
    this.calls.push({ tool, args });
    const ok = { code: 0, stdout: "", stderr: "" };
    if (tool === "yt-dlp") {
      if (this.ytDlp.code === undefined && !this.ytDlp.stdout) {
        await writeFile(path.join(options.cwd, "source.mkv"), JSON.stringify(this.source));
      }
      return { ...ok, ...this.ytDlp };
    }
    const input = args[args.lastIndexOf("-i") + 1] ?? "";
    const read = () => JSON.parse(readFileSync(tool === "ffprobe" ? args.at(-1)! : input, "utf8")) as FakeVideo;
    if (tool === "ffprobe") {
      const v = read();
      const height = v.height ?? 1080;
      const video = {
        codec_type: "video",
        codec_name: v.codec,
        width: Math.round((height * 16) / 9),
        height,
        pix_fmt: v.pix_fmt ?? "yuv420p",
        color_transfer: v.transfer ?? "bt709",
      };
      const streams = v.audio === false ? [video] : [{ codec_type: "audio", codec_name: "opus" }, video];
      return { ...ok, stdout: JSON.stringify({ streams, format: { duration: String(v.duration ?? 90) } }) };
    }
    const output = args.at(-1)!;
    if (args.includes("lavfi")) return { ...ok, code: this.encoders.includes(args[args.indexOf("-c:v") + 1]!) ? 0 : 1 };
    if (output === "-") {
      const lufs = read().lufs ?? "-13.00";
      return { ...ok, stderr: `[loudnorm]\n{\n\t"input_i" : "${lufs}",\n\t"input_tp" : "-0.50",\n}` };
    }
    if (input.startsWith("https:")) {
      await writeFile(output, JSON.stringify(this.source));
      return ok;
    }
    if (this.hang) await new Promise((resolve) => options.signal.addEventListener("abort", resolve));
    const source = read();
    const copy = args[args.indexOf("-c:v") + 1] === "copy";
    const result: FakeVideo = {
      ...source,
      ...(copy ? {} : { codec: "h264", pix_fmt: "yuv420p", height: Math.min(source.height ?? 1080, 2160) }),
      ...(args.includes("-an") ? { audio: false } : {}),
      ...(this.truncate ? { duration: 40 } : {}),
    };
    await writeFile(output, JSON.stringify(result));
    return ok;
  }
}

describe("TrailerPipeline", () => {
  const youtube: TrailerCandidate = { lane: "youtube", ref: VIDEO };
  async function setup(options: Partial<TrailerPipelineOptions> = {}, config: Partial<TrailersConfig> = {}) {
    const tools = new FakeTools();
    const store = new TrailerStore({ dir });
    await store.open();
    const pipeline = new TrailerPipeline({
      config: trailersSchema.parse(config),
      tools,
      store,
      ytDlpCacheDir: "/cache",
      ...options,
    });
    const lastFfmpeg = () => tools.calls.findLast((c) => c.tool === "ffmpeg")!.args;
    return { tools, store, pipeline, lastFfmpeg, load: (c = youtube) => pipeline.load(c, signal()) };
  }
  const tmpFiles = () => readdirSync(path.join(dir, "tmp"));

  it("says when YouTube is really asked, and only then", async () => {
    const t = await setup();
    const contact = vi.fn();
    const aborted = new AbortController();
    aborted.abort();
    expect(await codeOf(t.pipeline.load(youtube, aborted.signal, contact))).toBe("ABORTED");
    const { locate } = t.tools;
    t.tools.locate = () => null as never;
    expect(await codeOf(t.pipeline.load(youtube, signal(), contact))).toBe("TOOL_MISSING");
    t.tools.locate = locate;
    await t.pipeline.load({ lane: "steam", ref: "1", url: "https://a.steamstatic.com/x" }, signal(), contact);
    expect(contact).not.toHaveBeenCalled();
    await t.pipeline.load(youtube, signal(), contact);
    // From the cache: nobody is asked.
    await t.pipeline.load(youtube, signal(), contact);
    expect(contact).toHaveBeenCalledOnce();
  });

  it.each([1080, 2160])("asks yt-dlp for at most %ip, as the settings say", async (height) => {
    const t = await setup({ heightLimit: () => height, displayHeight: () => 2160 });
    await t.load();
    const args = t.tools.calls.find((c) => c.tool === "yt-dlp")!.args;
    expect(args[args.indexOf("-f") + 1]).toContain(`[height<=${height}]`);
  });

  it("copies the picture and evens out the loudness", async () => {
    const t = await setup();
    const { key, file } = await t.load();
    expect(key).toMatch(/^yt-aqz-KE-bpKQ-[a-f0-9]{8}$/);
    expect(file).toMatchObject({ lane: "youtube", video_codec: "vp9", height: 1080, has_audio: true });
    const args = t.lastFfmpeg();
    expect(args[args.indexOf("-c:v") + 1]).toBe("copy");
    expect(args[args.indexOf("-af") + 1]).toContain("volume=-10.00dB");
    expect(tmpFiles()).toEqual([]);
    // Already there: nothing is loaded again.
    const calls = t.tools.calls.length;
    expect((await t.load()).key).toBe(key);
    expect(t.tools.calls).toHaveLength(calls);
  });

  it("raises quiet sound only up to the peak limit and drops silent sound", async () => {
    const quiet = await setup();
    quiet.tools.source = { codec: "vp9", lufs: "-40.00" };
    await quiet.load();
    expect(quiet.lastFfmpeg().join(" ")).toContain("volume=-0.50dB");
    const silent = await setup();
    silent.tools.source = { codec: "vp9", lufs: "-inf" };
    expect((await silent.load({ lane: "steam", ref: "1", url: "https://a.steamstatic.com/x" })).file.has_audio).toBe(
      false,
    );
  });

  it.each<[string, FakeVideo]>([
    ["too long", { codec: "vp9", duration: 700 }],
    ["too short", { codec: "vp9", duration: 4 }],
    ["HDR", { codec: "vp9", transfer: "smpte2084" }],
  ])("rejects a video that is %s", async (_name, source) => {
    const t = await setup();
    t.tools.source = source;
    expect(await codeOf(t.load())).toBe("UNSUITABLE");
    expect(t.store.entries().size).toBe(0);
    expect(tmpFiles()).toEqual([]);
  });

  it("explains failures of yt-dlp", async () => {
    const t = await setup();
    t.tools.ytDlp = { code: 1, stderr: "ERROR: Sign in to confirm you're not a bot" };
    expect(await codeOf(t.load())).toBe("BOT_CHECK");
    t.tools.ytDlp = { code: 0, stdout: "[youtube] x: title does not pass filter (duration<=?600), skipping .." };
    expect(await codeOf(t.load())).toBe("UNSUITABLE");
  });

  it("does not keep a file that broke off or a job that was stopped", async () => {
    const t = await setup();
    t.tools.truncate = true;
    expect(await codeOf(t.load())).toBe("FAILED");
    t.tools.truncate = false;
    t.tools.hang = true;
    t.tools.calls.length = 0;
    const controller = new AbortController();
    const job = codeOf(t.pipeline.load(youtube, controller.signal));
    await vi.waitFor(() => expect(t.tools.calls.at(-1)?.args.at(-1)).toContain("trailer.mp4"));
    controller.abort();
    expect(await job).toBe("ABORTED");
    expect(t.store.entries().size).toBe(0);
    expect(tmpFiles()).toEqual([]);
  });

  it("only offers what the launcher can decode, up to the height of the TV", async () => {
    let decoders: TrailerCodec[] | null = null;
    let height: number | null = null;
    const t = await setup({ decoders: () => decoders, displayHeight: () => height });
    expect(t.pipeline.codecs()).toEqual(["vp9", "h264"]);
    expect(t.pipeline.maxHeight()).toBe(2160);
    const before = t.pipeline.keyOf(youtube);
    decoders = ["av1", "vp9"];
    height = 1440;
    expect(t.pipeline.codecs()).toEqual(["av1", "vp9", "h264"]);
    expect(t.pipeline.maxHeight()).toBe(1440);
    expect(t.pipeline.keyOf(youtube)).not.toBe(before);
    height = 480;
    expect(t.pipeline.maxHeight()).toBe(1080);
    expect((await setup({}, { codecs: ["h264"] })).pipeline.codecs()).toEqual(["h264"]);
  });

  describe("with a trailer from Jellyfin", () => {
    const jellyfin = (fetch: (url: string) => Response, options: Partial<TrailerPipelineOptions> = {}) => {
      const open = async (converted: boolean) => ({
        url: `http://jellyfin.lan/${converted ? "converted" : "original"}`,
        headers: { Authorization: MASTER },
      });
      const candidate: TrailerCandidate = { lane: "jellyfin", ref: "abc", open };
      const seen: { url: string; init: RequestInit | undefined }[] = [];
      const fake = (async (url: string, init?: RequestInit) => {
        seen.push({ url, init });
        return fetch(url);
      }) as typeof globalThis.fetch;
      return setup({ fetch: fake, ...options }).then((t) => ({ ...t, seen, loadLocal: () => t.load(candidate) }));
    };
    const video = (v: FakeVideo) => new Response(JSON.stringify(v));

    it("takes the original if the launcher can play it", async () => {
      const t = await jellyfin(() => video({ codec: "h264" }));
      expect((await t.loadLocal()).file.video_codec).toBe("h264");
      expect(t.seen.map((s) => s.url)).toEqual(["http://jellyfin.lan/original"]);
      expect(t.seen[0]!.init).toMatchObject({ redirect: "error", headers: { Authorization: MASTER } });
      expect(JSON.stringify(t.tools.calls)).not.toContain(MASTER);
    });

    it("lets the server convert anything else", async () => {
      const t = await jellyfin((url) => video({ codec: url.endsWith("converted") ? "h264" : "hevc" }));
      await t.loadLocal();
      expect(t.lastFfmpeg().join(" ")).toContain("-c:v copy");
    });

    it("converts here if the server refuses: in hardware, else only when nobody watches", async () => {
      let idle = false;
      const refuse = (url: string) =>
        url.endsWith("converted")
          ? new Response(null, { status: 500 })
          : video({ codec: "h264", pix_fmt: "yuv420p10le" });
      const cpu = await jellyfin(refuse, { allowSoftwareEncoder: () => idle });
      expect(await codeOf(cpu.loadLocal())).toBe("ENCODE_LATER");
      idle = true;
      await cpu.loadLocal();
      expect(cpu.lastFfmpeg().join(" ")).toContain("-c:v libx264");
      rmSync(dir, { recursive: true, force: true });
      const gpu = await jellyfin(refuse);
      gpu.tools.encoders = ["h264_qsv"];
      await gpu.loadLocal();
      expect(gpu.lastFfmpeg().join(" ")).toContain("-c:v h264_qsv");
    });

    it("tells a missing trailer from an unreachable server", async () => {
      expect(await codeOf((await jellyfin(() => new Response(null, { status: 404 }))).loadLocal())).toBe("GONE");
      const down = await jellyfin(() => {
        throw new TypeError("fetch failed");
      });
      expect(await codeOf(down.loadLocal())).toBe("NETWORK");
    });
  });
});

// Runs wherever ffmpeg is installed; the videos are made on the spot.
const real = new ProcessToolRunner({ toolsDir: path.join(tmpdir(), "no-tools") });
describe.runIf(real.locate("ffmpeg") && real.locate("ffprobe"))("with the real ffmpeg", () => {
  const make = async (name: string, ...args: string[]) => {
    const file = path.join(dir, name);
    const inputs = ["-f", "lavfi", "-i", "testsrc2=size=640x360:rate=24:duration=12"];
    inputs.push("-f", "lavfi", "-i", "sine=frequency=440:duration=12");
    const result = await real.run("ffmpeg", ["-v", "error", ...inputs, ...args, file], {
      timeoutMs: 60_000,
      signal: signal(),
      cwd: dir,
    });
    expect(result).toMatchObject({ code: 0, stderr: "" });
    return readFileSync(file);
  };
  const load = async (body: Buffer, allowSoftwareEncoder: boolean) => {
    const store = new TrailerStore({ dir: path.join(dir, "store") });
    await store.open();
    const pipeline = new TrailerPipeline({
      config: trailersSchema.parse({}),
      tools: real,
      store,
      ytDlpCacheDir: dir,
      allowSoftwareEncoder: () => allowSoftwareEncoder,
      fetch: async () => new Response(new Uint8Array(body)),
    });
    const open = async () => ({ url: "http://jellyfin.lan/x", headers: {} });
    const { key, file } = await pipeline.load({ lane: "jellyfin", ref: "real", open }, signal());
    const measured = await real.run(
      "ffmpeg",
      ["-i", store.pathOf(key)!, "-af", "loudnorm=print_format=json", "-f", "null", "-"],
      { timeoutMs: 60_000, signal: signal(), cwd: dir },
    );
    return {
      file,
      content: readFileSync(store.pathOf(key)!),
      lufs: Number(/"input_i" : "(.+?)"/.exec(measured.stderr)?.[1]),
    };
  };

  it("copies VP9 into an MP4 that starts at once, at the wanted loudness", { timeout: 60_000 }, async () => {
    const source = await make(
      "vp9.webm",
      "-c:v",
      "libvpx-vp9",
      "-deadline",
      "realtime",
      "-cpu-used",
      "8",
      "-c:a",
      "libopus",
    );
    const { file, content, lufs } = await load(source, false);
    expect(file).toMatchObject({ video_codec: "vp9", width: 640, height: 360, has_audio: true });
    expect(file.duration_s).toBeCloseTo(12, 0);
    expect(lufs).toBeGreaterThan(-24);
    expect(lufs).toBeLessThan(-22);
    // `faststart`: the index comes before the data.
    expect(content.indexOf("moov")).toBeLessThan(content.indexOf("mdat"));
  });

  it("converts what a browser cannot decode", { timeout: 60_000 }, async () => {
    const source = await make(
      "ten.mkv",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p10le",
      "-c:a",
      "aac",
    );
    expect((await load(source, true)).file).toMatchObject({ video_codec: "h264", height: 360 });
  });

  it("does not follow a playlist to other files", async () => {
    const playlist = Buffer.from(
      `#EXTM3U\n#EXT-X-TARGETDURATION:9\n#EXTINF:9,\n${path.join(dir, "x.ts")}\n#EXT-X-ENDLIST\n`,
    );
    expect(await codeOf(load(playlist, true))).toBe("UNSUITABLE");
  });
});
