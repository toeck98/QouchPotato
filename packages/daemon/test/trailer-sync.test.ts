/** PR 31: which trailers are loaded, in which order, when it pauses and what is deleted. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type CatalogItem,
  type CatalogResponse,
  type CatalogSection,
  defaultSettings,
  type TrailerSettings,
  trailerQueueResponseSchema,
  trailerSyncStateSchema,
} from "@qouchpotato/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ActivityTracker,
  CatalogService,
  createTrailerIntegration,
  DownloadRegistry,
  JsonClient,
  laneStateSchema,
  metadataSchema,
  type ProgressListener,
  planTrailers,
  type ResolvedTrailers,
  SettingsStore,
  StateStore,
  type StoredCandidate,
  type TrailerCandidate,
  TrailerError,
  type TrailerErrorCode,
  TrailerIndex,
  TrailerResolver,
  TrailerStore,
  TrailerSync,
  type TrailerSyncOptions,
  type TrailerTitle,
  titleOf,
  trailerKey,
  trailersSchema,
} from "../src/index.js";
import { waitFor } from "./helpers/fakes.js";

const MB = 1024 ** 2;
const DAY = 24 * 3_600_000;

let dir: string;
const cleanup: (() => Promise<unknown>)[] = [];
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "qp-sync-"));
});
afterEach(async () => {
  for (const stop of cleanup.splice(0)) await stop();
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

const movie = (id: string, account = "a", extra: Partial<CatalogItem> = {}): CatalogItem => ({
  id: `jf:${id}`,
  provider: "jellyfin",
  kind: "movie",
  title: id,
  badges: [],
  images: {},
  actions: [],
  accounts: [{ id: account, name: account, color: "#fff" }],
  ...extra,
});
const view = (section: CatalogSection, ...rows: CatalogItem[][]): CatalogResponse => ({
  section,
  profile: null,
  generated_at: "2026-12-24T00:00:00Z",
  rows: rows.map((items, i) => ({ id: `r${i}`, title: `r${i}`, provider: "jellyfin", items })) as never,
});
const ids = (count: number, prefix = "m") => Array.from({ length: count }, (_, i) => `${prefix}${i}`);

describe("planTrailers", () => {
  it("puts the first cards of every row first and lists every title once", () => {
    const plan = planTrailers(
      {
        home: view(
          "home",
          ids(5).map((id) => movie(id)),
          [movie("m4"), movie("x")],
        ),
        sections: [view("movies", [movie("m0"), movie("only-section")])],
        stock: [view("home", [movie("x"), movie("stock", "b")])],
      },
      { scope: "all" },
    );
    expect(plan.map((w) => [w.title.ref, w.priority])).toEqual([
      ["m0", 1],
      ["m1", 1],
      ["m2", 1],
      ["m4", 1],
      ["x", 1],
      ["m3", 2],
      ["only-section", 3],
      ["stock", 4],
    ]);
  });

  it("plans only what is visible: no whole libraries and no stock, unless somebody waits for it", () => {
    const games = view("games", [movie("installed")], [movie("owned"), movie("wanted")]);
    (games.rows[1] as { id: string }).id = "steam_library_1";
    const views = { home: view("home", [movie("home")]), sections: [games], stock: [view("home", [movie("s", "b")])] };
    const refs = (options?: Parameters<typeof planTrailers>[1]) => planTrailers(views, options).map((w) => w.title.ref);
    expect(refs()).toEqual(["home", "installed"]);
    expect(refs({ keep: new Set(["jf:wanted"]) })).toEqual(["home", "installed", "wanted"]);
    expect(refs({ scope: "all" })).toEqual(["home", "installed", "owned", "wanted", "s"]);
  });

  it("lets the accounts take turns within a priority", () => {
    const home = view(
      "home",
      ids(3).map((id) => movie(id, "alice")),
      ids(3, "k").map((id) => movie(id, "kids")),
    );
    const plan = planTrailers({ home, sections: [], stock: [] });
    expect(plan.map((w) => w.title.ref)).toEqual(["m0", "k0", "m1", "k1", "m2", "k2"]);
  });

  it("skips cards whose accounts turned trailers off", () => {
    const home = view("home", [movie("off", "a", { meta: { trailers_enabled: "false" } }), movie("on")]);
    expect(planTrailers({ home, sections: [], stock: [] }).map((w) => w.title.ref)).toEqual(["on"]);
  });

  it("gives all episodes of a season one trailer", () => {
    const episode = (season: number, number: number) =>
      movie(`e${season}${number}`, "a", {
        kind: "episode",
        episode: { series: "Show", season, episode: number },
        meta: { series_id: "show" },
      });
    expect([episode(1, 1), episode(1, 2), episode(3, 1), episode(3, 9)].map((e) => titleOf(e)?.id)).toEqual([
      "jf:show",
      "jf:show",
      "jf:show:s3",
      "jf:show:s3",
    ]);
    expect(titleOf(movie("show", "a", { kind: "series" }))?.id).toBe("jf:show");
    expect(titleOf(movie("e", "a", { kind: "episode" }))).toBeNull();
  });
});

describe("TrailerIndex", () => {
  it("survives a restart and looks everything up again when the sources change", async () => {
    const file = path.join(dir, "titles.json");
    const first = new TrailerIndex({ file, sources: "one" });
    await first.open();
    const entry = first.seen("jf:1", "jellyfin");
    entry.candidates = [{ lane: "youtube", ref: "aqz-KE-bpKQ" }];
    entry.resolve_at = Date.now() + DAY;
    first.block({ lane: "youtube", ref: "blocked" }, DAY);
    await first.flush();

    const same = new TrailerIndex({ file, sources: "one" });
    await same.open();
    expect(same.titles.get("jf:1")).toEqual(entry);
    expect(same.isBlocked({ lane: "youtube", ref: "blocked" })).toBe(true);
    expect(same.isBlocked({ lane: "youtube", ref: "other" })).toBe(false);

    const other = new TrailerIndex({ file, sources: "two" });
    await other.open();
    expect(other.titles.get("jf:1")).toMatchObject({ candidates: entry.candidates, resolve_at: 0 });
  });

  it("starts empty with a damaged file", async () => {
    const file = path.join(dir, "titles.json");
    writeFileSync(file, "{");
    const warn = vi.fn();
    const index = new TrailerIndex({ file, sources: "", log: { warn } });
    await index.open();
    expect(index.titles.size).toBe(0);
    expect(warn).toHaveBeenCalledOnce();
  });

  it("does not forget titles while their server is off", () => {
    let now = 0;
    const index = new TrailerIndex({ file: path.join(dir, "t.json"), sources: "", now: () => now });
    index.seen("jf:1", "jellyfin");
    index.seen("steam:1", "steam");
    now = 30 * DAY;
    index.seen("steam:2", "steam");
    index.prune(14 * DAY);
    expect([...index.titles.keys()]).toEqual(["jf:1", "steam:2"]);
  });
});

/** A sync with a real cache; downloads are made up. */
async function setup(
  options: {
    views?: Partial<Record<CatalogSection, CatalogResponse>> & Record<string, CatalogResponse>;
    accounts?: { ids: string[]; all: boolean };
    settings?: Partial<TrailerSettings>;
    candidates?: (title: TrailerTitle) => ResolvedTrailers;
    result?: (candidate: TrailerCandidate, attempt: number) => TrailerErrorCode | number | Promise<number>;
    /** `false`: the job ends before it reaches YouTube. */
    contact?: (candidate: TrailerCandidate, attempt: number) => boolean;
    idle?: boolean;
    free?: number;
    sync?: Partial<TrailerSyncOptions>;
    now?: () => number;
  } = {},
) {
  const now = options.now ?? Date.now;
  const settings: TrailerSettings = { ...defaultSettings().trailers, min_free_gb: 1, ...options.settings };
  const views = options.views ?? { home: view("home", [movie("m0")]) };
  const catalog = Object.assign(new CatalogService(), {
    getSection: vi.fn(async (section: CatalogSection, account?: string) => ({
      response: views[account ? `${section}:${account}` : section] ?? view(section),
      etag: "",
    })),
    getDetail: vi.fn(async (id: string) => movie(id.slice(3))),
  });
  const state = new StateStore();
  const store = new TrailerStore({ dir: path.join(dir, "cache"), now });
  const index = new TrailerIndex({ file: path.join(dir, "cache", "titles.json"), sources: "", now });
  const loads: string[] = [];
  const env = { idle: options.idle ?? false, free: options.free ?? 500 * 1024 ** 3, settings, views };
  const keyOf = (c: Pick<TrailerCandidate, "lane" | "ref">) => trailerKey(c, "0a1b2c3d");
  const pipeline = {
    keyOf,
    codecs: () => ["vp9", "h264"] as const,
    load: async (
      candidate: TrailerCandidate,
      signal: AbortSignal,
      onContact?: () => void,
      onProgress?: ProgressListener,
    ) => {
      loads.push(candidate.ref);
      onProgress?.({ progressPct: 40, bytesDownloaded: 400, bytesTotal: 1000 });
      const attempt = loads.filter((ref) => ref === candidate.ref).length;
      if (options.contact?.(candidate, attempt) !== false) onContact?.();
      const aborted = new Promise<never>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new TrailerError("ABORTED", "aborted")));
      });
      const result = await Promise.race([options.result?.(candidate, attempt) ?? 1, aborted]);
      if (typeof result === "string") throw new TrailerError(result, result);
      const key = keyOf(candidate);
      const file = await store.withTempDir(async (tmp) => {
        await writeFile(path.join(tmp, "x"), Buffer.alloc(result * 1000));
        const info = { duration_s: 90, width: 1920, height: 1080, video_codec: "vp9", has_audio: true };
        return store.commit(key, path.join(tmp, "x"), { lane: candidate.lane, ...info });
      });
      return { key, file };
    },
  };
  const resolve = vi.fn(async (title: TrailerTitle): Promise<ResolvedTrailers> => {
    return options.candidates?.(title) ?? { candidates: [{ lane: "jellyfin", ref: title.ref }], complete: true };
  });
  const sync = new TrailerSync({
    config: trailersSchema.parse({}),
    settings: () => env.settings,
    accounts: () => options.accounts ?? { ids: ["a"], all: true },
    catalog,
    state,
    resolver: { resolve, prepare: (c: StoredCandidate) => c as TrailerCandidate },
    pipeline,
    store,
    index,
    idle: () => env.idle,
    freeBytes: async () => env.free,
    timings: { startDelayMs: 0, debounceMs: 5, minDistanceMs: 0, resumeMs: 60, pollMs: 20, publishMs: 1 },
    now,
    ...options.sync,
  });
  cleanup.push(() => sync.stop());
  await sync.start();
  const settled = () => vi.waitFor(() => expect(state.getState().trailers?.phase).toBe("idle"), { timeout: 3000 });
  return { sync, state, store, index, catalog, resolve, loads, env, settled, keyOf };
}

const VIDEO = "aqz-KE-bpKQ";
const playing = { state: "playing", source: "mpv" } as const;

describe("TrailerSync", () => {
  it("lists what is still to be loaded: running first, then waiting and failed", async () => {
    let release = (_megabytes: number) => {};
    const t = await setup({
      views: { home: view("home", [movie("slow"), movie("next"), movie("none")]) },
      candidates: (title) => ({
        candidates: title.ref === "none" ? [] : [{ lane: "jellyfin", ref: title.ref }],
        complete: true,
      }),
      result: (c) => (c.ref === "slow" ? new Promise<number>((resolve) => (release = resolve)) : 1),
    });
    await waitFor(() => t.sync.queue().counts.failed === 1 && t.sync.queue().counts.running === 1);
    const queue = trailerQueueResponseSchema.parse({ ok: true, ...t.sync.queue() });
    expect(queue.counts).toEqual({ running: 1, queued: 1, waiting: 0, failed: 1 });
    expect(queue.items.map(({ title, status, source, error }) => [title, status, source, error])).toEqual([
      ["slow", "running", "jellyfin", null],
      ["next", "queued", "jellyfin", null],
      ["none", "failed", null, "NOT_FOUND"],
    ]);
    // The limit cuts the list, not the counts.
    expect(t.sync.queue(1)).toMatchObject({ counts: { queued: 1 }, items: [{ title: "slow" }] });
    t.sync.pause(true);
    await waitFor(() => t.sync.queue().counts.running === 0);
    expect(t.sync.queue().items[0]).toMatchObject({ status: "waiting", wait: "paused" });
    release(1);
    t.sync.pause(false);
  });

  it("says why a download failed", async () => {
    const t = await setup({ result: () => "NETWORK" });
    await waitFor(() => t.sync.queue().counts.waiting === 1);
    const [item] = t.sync.queue().items;
    expect(item).toMatchObject({ status: "waiting", wait: "retry", error: "NETWORK" });
    expect(Date.parse(item?.until ?? "")).toBeGreaterThan(Date.now());
  });

  it("loads a deleted trailer again, but not one that was set to have none", async () => {
    const t = await setup();
    await waitFor(() => t.sync.cached()[0]?.titles.length === 1);
    const [file] = t.sync.cached();
    expect(file?.titles).toEqual([{ id: "jf:m0", name: "m0", provider: "jellyfin", profileIds: ["a"], wanted: true }]);

    await t.sync.remove(file!.key);
    t.sync.reload(["jf:m0"]);
    await waitFor(() => t.loads.length === 2 && t.sync.cached().length === 1);

    // What the cache menu does for "block".
    t.env.settings.overrides = [{ title: "jf:m0", video: null }];
    t.sync.dropped(["jf:m0"]);
    await t.sync.remove(file!.key);
    t.sync.refresh();
    await t.settled();
    expect(t.sync.cached()).toEqual([]);
    expect(t.loads).toHaveLength(2);
  });

  it("lists failed titles in the cache and tries them again", async () => {
    const t = await setup({ result: (_candidate, attempt) => (attempt === 1 ? "GONE" : 1) });
    await waitFor(() => t.sync.cached().some((c) => c.error === "GONE"));
    expect(t.sync.cached()).toMatchObject([{ key: "jf:m0", bytes: 0 }]);
    // Right after the file is stored the title does not point to it yet: that is not a failure.
    const commit = t.store.commit.bind(t.store);
    const stored: unknown[] = [];
    vi.spyOn(t.store, "commit").mockImplementation(async (...args) => {
      const file = await commit(...args);
      stored.push(...t.sync.cached());
      return file;
    });
    t.sync.reload(["jf:m0"]);
    await waitFor(() => t.sync.cached().some((c) => c.titles.length > 0 && c.bytes > 0));
    expect(stored).toMatchObject([{ error: null, titles: [] }]);
    expect(t.sync.cached()).toMatchObject([{ error: null }]);
  });

  it("has an empty queue while trailers are off", async () => {
    const t = await setup({ settings: { enabled: false } });
    expect(t.sync.queue()).toMatchObject({ enabled: false, items: [] });
  });

  it("fills the cache in the order of importance and reports its state", async () => {
    const t = await setup({
      views: {
        home: view(
          "home",
          ids(5).map((id) => movie(id)),
        ),
        movies: view("movies", [movie("later")]),
      },
    });
    await waitFor(() => t.state.getState().trailers?.ready === 6);
    expect(t.loads).toEqual(["m0", "m1", "m2", "m3", "m4", "later"]);
    await t.settled();
    const status = trailerSyncStateSchema.parse(t.state.getState().trailers);
    expect(status).toMatchObject({ phase: "idle", queued: 0, failed: 0, paused_reasons: [], disk_budget_mb: 51_200 });
  });

  it("does not load or look up anything twice, also after a restart", async () => {
    const first = await setup();
    await waitFor(() => first.loads.length === 1);
    await first.settled();
    first.catalog.invalidate();
    await waitFor(() => first.catalog.getSection.mock.calls.length > 4);
    await first.settled();
    expect(first.resolve).toHaveBeenCalledOnce();
    await first.sync.stop();
    const second = await setup();
    await waitFor(() => second.state.getState().trailers?.ready === 1);
    await second.settled();
    expect(second.loads).toEqual([]);
    expect(second.resolve).not.toHaveBeenCalled();
  });

  it("keeps files made with other settings as long as they can be played", async () => {
    const t = await setup();
    await waitFor(() => t.store.entries().size === 1);
    await t.sync.stop();
    const again = await setup({ sync: {} });
    const [key] = [...again.store.entries().keys()];
    expect(key).toBe(again.keyOf({ lane: "jellyfin", ref: "m0" }));
    await again.sync.stop();
    const other = await setup({
      sync: {
        pipeline: {
          keyOf: (c) => trailerKey(c, "ffffffff"),
          codecs: () => ["vp9"],
          load: () => Promise.reject(new Error("must not be loaded")),
        },
      },
    });
    await waitFor(() => other.state.getState().trailers?.ready === 1);
  });

  it("takes the next video when one does not work and never asks for it again", async () => {
    const candidates = (): ResolvedTrailers => ({
      candidates: [
        { lane: "jellyfin", ref: "bad" },
        { lane: "steam", ref: "good", url: "https://x" },
      ],
      complete: true,
    });
    const t = await setup({ candidates, result: (c) => (c.ref === "bad" ? "GONE" : 1) });
    await waitFor(() => t.state.getState().trailers?.ready === 1);
    expect(t.loads).toEqual(["bad", "good"]);
    expect(t.index.titles.get("jf:m0")?.key).toBe(t.keyOf({ lane: "steam", ref: "good" }));
  });

  it("counts titles without any trailer as failed and asks again after a week", async () => {
    let now = Date.now();
    const t = await setup({ candidates: () => ({ candidates: [], complete: true }), now: () => now });
    await waitFor(() => t.state.getState().trailers?.failed === 1);
    expect(t.resolve).toHaveBeenCalledOnce();
    now += 6 * DAY;
    await new Promise((r) => setTimeout(r, 60));
    expect(t.resolve).toHaveBeenCalledOnce();
    now += DAY;
    await waitFor(() => t.resolve.mock.calls.length === 2);
  });

  it("does not let a source that is throttled hold up the others", async () => {
    const t = await setup({
      views: { home: view("home", [movie("y0"), movie("y1"), movie("y2"), movie("y3"), movie("local")]) },
      candidates: ({ ref }) => ({
        candidates: [{ lane: ref.startsWith("y") ? "youtube" : "jellyfin", ref }],
        complete: true,
      }),
      result: (c) => (c.lane === "youtube" ? "BOT_CHECK" : 1),
      sync: {
        config: trailersSchema.parse({ youtube: { min_interval_s: 10, max_interval_s: 10 } }),
        random: () => 0,
      },
    });
    await waitFor(() => t.loads.length === 2);
    await t.settled();
    // One attempt, then the distance between two YouTube jobs.
    expect(t.loads.sort()).toEqual(["local", "y0"]);
  });

  it("loads the card somebody looks at ahead of the hourly limit, and says why the rest waits", async () => {
    let now = Date.now();
    const info = vi.fn();
    const t = await setup({
      views: { home: view("home", [movie("y0"), movie("y1"), movie("y2")]) },
      candidates: ({ ref }) => ({ candidates: [{ lane: "youtube", ref }], complete: true }),
      now: () => now,
      sync: {
        config: trailersSchema.parse({ youtube: { max_per_hour: 1 } }),
        log: { info, warn: () => {} },
      },
    });
    await waitFor(() => t.state.getState().trailers?.waiting?.reason === "hourly_limit");
    expect(t.loads).toEqual(["y0"]);
    expect(t.state.getState().trailers?.waiting?.until).toBe(new Date(now + 3_600_000).toISOString());
    expect(info.mock.calls.filter(([line]) => String(line).includes("hourly_limit"))).toHaveLength(1);

    now += 6000;
    expect(await t.sync.preview("jf:y2")).toEqual({ status: "pending" });
    await waitFor(() => t.loads.length === 2);
    await new Promise((r) => setTimeout(r, 60));
    expect(t.loads).toEqual(["y0", "y2"]);
  });

  it.each([
    ["another app", { active_app: "youtube" }, 1],
    ["a film", { media: playing }, 0],
  ] as const)("lets a running download finish for another app, not for a film: %s", async (_name, patch, files) => {
    let release = (_size: number): void => {};
    const t = await setup({ result: () => new Promise<number>((r) => (release = r)) });
    await waitFor(() => t.loads.length === 1);
    t.state.update(patch);
    await new Promise((r) => setTimeout(r, 40));
    release(1);
    await new Promise((r) => setTimeout(r, 40));
    await waitFor(() => t.store.entries().size === files);
  });

  it("stops for a game, starts over some time after it and forgets nothing", async () => {
    let release = (_mb: number): void => {};
    const t = await setup({
      result: (_c, attempt) => (attempt === 1 ? new Promise<number>((r) => (release = r)) : 1),
    });
    await waitFor(() => t.loads.length === 1);
    const game = { running_appid: 1, title: "x", started_at: "2026-12-24T00:00:00Z", source: "steam" } as const;
    t.state.setGaming(game);
    await waitFor(() => t.state.getState().trailers?.phase === "paused");
    expect(t.state.getState().trailers?.paused_reasons).toEqual(["gaming"]);
    release(1);
    t.state.setGaming(null);
    await new Promise((r) => setTimeout(r, 30));
    expect(t.loads).toHaveLength(1);
    await waitFor(() => t.state.getState().trailers?.ready === 1);
    expect(t.loads).toHaveLength(2);
  });

  it.each([
    ["a film", "foreground_media", { media: playing }],
    ["another app", "app", { active_app: "youtube" }],
  ] as const)("does not start while %s is running", async (_name, reason, patch) => {
    const t = await setup({ sync: { timings: { startDelayMs: 40, publishMs: 1, resumeMs: 20, pollMs: 10 } } });
    t.state.update(patch);
    await waitFor(() => t.state.getState().trailers?.paused_reasons.includes(reason) === true);
    await new Promise((r) => setTimeout(r, 80));
    expect(t.loads).toEqual([]);
  });

  it("only stops YouTube for the VPN", async () => {
    const t = await setup({
      views: { home: view("home", [movie("y"), movie("local")]) },
      candidates: ({ ref }) => ({ candidates: [{ lane: ref === "y" ? "youtube" : "jellyfin", ref }], complete: true }),
      sync: { timings: { startDelayMs: 40, publishMs: 1, resumeMs: 20, pollMs: 10 } },
    });
    t.state.update({ vpn: { connected: true } });
    await waitFor(() => t.state.getState().trailers?.ready === 1);
    expect(t.loads).toEqual(["local"]);
    t.state.update({ vpn: { connected: false } });
    await waitFor(() => t.state.getState().trailers?.ready === 2);
  });

  it("loads nothing when it is switched off, paused by hand or the drive is full", async () => {
    const off = await setup({ settings: { enabled: false } });
    await waitFor(() => off.state.getState().trailers?.phase === "disabled");
    const full = await setup({ free: 100 * MB });
    await waitFor(() => full.state.getState().trailers?.paused_reasons.includes("disk") === true);
    expect([...off.loads, ...full.loads]).toEqual([]);
    full.env.free = 500 * 1024 ** 3;
    await waitFor(() => full.loads.length === 1);
    full.sync.pause(true);
    await waitFor(() => full.state.getState().trailers?.phase === "paused");
    full.sync.pause(false);
    await waitFor(() => full.state.getState().trailers?.phase === "idle");
  });

  it("uses the video somebody chose, none at all, or the found one again", async () => {
    const t = await setup();
    await waitFor(() => t.state.getState().trailers?.ready === 1);
    expect(await t.sync.describe("jf:m0")).toMatchObject({ status: "ready", choice: "auto", source: "jellyfin" });
    const ready = vi.fn();
    t.sync.on("ready", ready);
    const choose = async (video: string | null) => {
      t.env.settings = { ...t.env.settings, overrides: [{ title: "jf:m0", video }] };
      t.sync.chosen("jf:m0", "jf:m0");
    };
    t.index.block({ lane: "youtube", ref: VIDEO }, DAY);
    await choose(VIDEO);
    await waitFor(() => ready.mock.calls.length === 1);
    expect(t.loads).toEqual(["m0", VIDEO]);
    expect(await t.sync.describe("jf:m0")).toEqual({
      title: "jf:m0",
      status: "ready",
      choice: "video",
      source: "youtube",
      video: VIDEO,
    });
    expect((await t.sync.preview("jf:m0")).key).toBe(t.keyOf({ lane: "youtube", ref: VIDEO }));

    await choose(null);
    expect(await t.sync.preview("jf:m0")).toEqual({ status: "unavailable" });
    expect(await t.sync.describe("jf:m0")).toMatchObject({ status: "unavailable", choice: "none", source: null });

    t.env.settings = { ...t.env.settings, overrides: [] };
    t.sync.chosen("jf:m0", "jf:m0");
    expect((await t.sync.preview("jf:m0")).key).toBe(t.keyOf({ lane: "jellyfin", ref: "m0" }));
    expect(t.loads).toHaveLength(2);
  });

  it("says when the chosen video does not work", async () => {
    const t = await setup({
      settings: { overrides: [{ title: "jf:m0", video: VIDEO }] },
      result: (c) => (c.lane === "youtube" ? "GONE" : 1),
    });
    await waitFor(() => t.state.getState().trailers?.failed === 1);
    expect(await t.sync.describe("jf:m0")).toMatchObject({ status: "unavailable", choice: "video", video: VIDEO });
  });

  it("empties the cache and loads everything again", async () => {
    const t = await setup();
    await waitFor(() => t.state.getState().trailers?.ready === 1);
    t.sync.pause(true);
    await t.sync.clear();
    expect(t.store.entries().size).toBe(0);
    expect(await t.sync.describe("jf:m0")).toMatchObject({ status: "pending" });
    expect(t.loads).toHaveLength(1);
    t.sync.pause(false);
    await waitFor(() => t.loads.length === 2);
    await waitFor(() => t.store.entries().size === 1);
  });

  it("loads the focused card first", async () => {
    let release = (_size: number): void => {};
    const t = await setup({
      views: {
        home: view(
          "home",
          ids(6).map((id) => movie(id)),
        ),
      },
      result: (c) => (c.ref === "m0" ? new Promise<number>((r) => (release = r)) : 1),
    });
    await waitFor(() => t.loads.length === 1);
    expect(await t.sync.preview("jf:new")).toEqual({ status: "pending" });
    await waitFor(() => t.resolve.mock.calls.some(([title]) => title.ref === "new"));
    await new Promise((r) => setTimeout(r, 20));
    release(1);
    await waitFor(() => t.state.getState().trailers?.ready === 7);
    expect(t.loads.slice(0, 3)).toEqual(["m0", "new", "m1"]);
  });

  it("answers for a card and tells when its trailer is ready", async () => {
    let release = (_size: number): void => {};
    const episode = (id: string) =>
      movie(id, "a", {
        kind: "episode",
        episode: { series: "S", season: 1, episode: 1 },
        meta: { series_id: "show" },
      });
    const t = await setup({
      views: { home: view("home", [episode("e1"), episode("e2"), movie("none")]) },
      candidates: ({ ref }) => ({ candidates: ref === "none" ? [] : [{ lane: "jellyfin", ref }], complete: true }),
      result: () => new Promise<number>((r) => (release = r)),
    });
    const ready = vi.fn();
    t.sync.on("ready", ready);
    await waitFor(() => t.loads.length === 1);
    expect(await t.sync.preview("jf:e1")).toEqual({ status: "pending" });
    expect(await t.sync.preview("jf:e2")).toEqual({ status: "pending" });
    await waitFor(() => (t.index.titles.get("jf:none")?.resolve_at ?? 0) > 0);
    expect(await t.sync.preview("jf:none")).toEqual({ status: "unavailable" });
    release(1);
    await waitFor(() => ready.mock.calls.length === 1);
    expect(ready).toHaveBeenCalledWith(["jf:e1", "jf:e2"]);
    const key = t.keyOf({ lane: "jellyfin", ref: "show" });
    expect(await t.sync.preview("jf:e2")).toEqual({ status: "ready", key });
    expect(t.store.get(key)?.last_served_at).toBeGreaterThan(0);

    await t.sync.broken(key);
    expect(t.store.get(key)).toBeUndefined();
    expect(await t.sync.preview("jf:e2")).toEqual({ status: "unavailable" });
    t.env.settings = { ...t.env.settings, enabled: false };
    expect(await t.sync.preview("jf:e2")).toEqual({ status: "disabled" });
  });

  it("loads the stock of accounts that are not shown only when nobody is there", async () => {
    const t = await setup({
      settings: { load_scope: "all" },
      accounts: { ids: ["a", "b"], all: false },
      views: {
        home: view("home", [movie("mine")]),
        "home:a": view("home", [movie("mine")]),
        "home:b": view("home", [movie("theirs", "b")]),
      },
    });
    await waitFor(() => t.state.getState().trailers?.ready === 1);
    await new Promise((r) => setTimeout(r, 60));
    expect(t.loads).toEqual(["mine"]);
    t.env.idle = true;
    await waitFor(() => t.loads.length === 2);
  });

  it("loads hidden accounts only for a card somebody looks at, by default", async () => {
    const t = await setup({
      accounts: { ids: ["a", "b"], all: false },
      views: {
        home: view("home", [movie("mine")]),
        "home:b": view("home", [movie("theirs", "b")]),
      },
      idle: true,
    });
    await waitFor(() => t.state.getState().trailers?.ready === 1);
    await t.settled();
    expect(t.loads).toEqual(["mine"]);
    expect(t.catalog.getSection).not.toHaveBeenCalledWith("home", "b");
  });

  it("leaves slow conversions for later", async () => {
    const t = await setup({ result: (_c, attempt) => (attempt === 1 ? "ENCODE_LATER" : 1) });
    await waitFor(() => t.loads.length === 1);
    await new Promise((r) => setTimeout(r, 60));
    expect(t.loads).toHaveLength(1);
    t.env.idle = true;
    await waitFor(() => t.state.getState().trailers?.ready === 1);
  });

  it("waits longer after every network failure", async () => {
    let now = Date.now();
    const t = await setup({ result: () => "NETWORK", now: () => now });
    await waitFor(() => t.loads.length === 1);
    now += 5 * 60_000;
    await waitFor(() => t.loads.length === 2);
    now += 5 * 60_000;
    await new Promise((r) => setTimeout(r, 60));
    expect(t.loads).toHaveLength(2);
    now += 5 * 60_000;
    await waitFor(() => t.loads.length === 3);
  });

  it("deletes what left the dashboard 14 days ago, whoever watched it", async () => {
    let now = Date.now();
    const views = { home: view("home", [movie("old"), movie("kept", "b")]) };
    const t = await setup({ views, now: () => now });
    await waitFor(() => t.state.getState().trailers?.ready === 2);
    await t.settled();
    t.env.views["home"] = view("home", [movie("kept", "b")]);
    now += 13 * DAY;
    t.sync.refresh();
    await waitFor(() => t.catalog.getSection.mock.calls.length >= 8);
    await t.settled();
    expect(t.store.entries().size).toBe(2);
    now += 2 * DAY;
    t.sync.refresh();
    await waitFor(() => t.store.entries().size === 1);
    expect([...t.store.entries().keys()]).toEqual([t.keyOf({ lane: "jellyfin", ref: "kept" })]);
  });

  it("stays within the budget and does not swap equally important trailers", async () => {
    // Real sizes: 100 kB each, room for three.
    const budget = 0.0003;
    const t = await setup({
      views: {
        home: view(
          "home",
          ids(8).map((id) => movie(id)),
        ),
      },
      settings: { max_cache_gb: budget },
      result: () => 100,
    });
    await waitFor(() => t.loads.length === 3);
    await t.settled();
    await new Promise((r) => setTimeout(r, 80));
    expect(t.loads).toEqual(["m0", "m1", "m2"]);
    // A new first card is worth more than one further back.
    t.env.views["home"] = view("home", [movie("n0"), movie("n1"), movie("n2"), movie("m0"), movie("m1")]);
    t.sync.refresh();
    await waitFor(() => t.loads.length === 6);
    await t.settled();
    const refs = [...t.store.entries().keys()].map((key) => key.split("-")[1]);
    expect(refs.sort()).toEqual(["n0", "n1", "n2"]);
    expect(t.store.totalBytes()).toBeLessThanOrEqual(budget * 1024 ** 3);
  });

  it("installs the tools first and resets sources that missed them", async () => {
    const installed: (() => void)[] = [];
    const tools = vi.fn(() => new Promise<boolean>((r) => installed.push(() => r(true))));
    const t = await setup({ sync: { tools } });
    await waitFor(() => installed.length === 1);
    await new Promise((r) => setTimeout(r, 40));
    expect(t.loads).toEqual([]);
    installed[0]?.();
    await waitFor(() => t.state.getState().trailers?.ready === 1);
  });
});

describe("TrailerSync and the limits of YouTube", () => {
  const youtube = (title: TrailerTitle): ResolvedTrailers => ({
    candidates: [{ lane: "youtube", ref: title.ref }],
    complete: true,
  });
  const game = { running_appid: 1, title: "x", started_at: "2026-12-24T00:00:00Z", source: "steam" } as const;

  it.each([
    ["does not count a job that was aborted before it reached YouTube", false, 2],
    ["counts an aborted job that had reached YouTube", true, 1],
  ] as const)("%s", async (_name, contacted, loads) => {
    const t = await setup({
      candidates: youtube,
      contact: (_c, attempt) => attempt > 1 || contacted,
      result: (_c, attempt) => (attempt === 1 ? new Promise<number>(() => {}) : 1),
      sync: { config: trailersSchema.parse({ youtube: { max_per_hour: 1 } }) },
    });
    await waitFor(() => t.loads.length === 1);
    t.state.setGaming(game);
    await waitFor(() => t.state.getState().trailers?.phase === "paused");
    t.state.setGaming(null);
    await waitFor(() =>
      contacted ? t.state.getState().trailers?.waiting?.reason === "hourly_limit" : t.loads.length === 2,
    );
    expect(t.loads).toHaveLength(loads);
  });

  it("tries the next video at once when one does not work and counts it on its own", async () => {
    // One download of this hour is already used up.
    const before = new TrailerStore({ dir: path.join(dir, "cache") });
    await before.open();
    before.setLaneState("youtube", { ...laneStateSchema.parse({}), starts: [Date.now() - 20 * 60_000] });
    await before.flush();
    const t = await setup({
      candidates: () => ({
        candidates: [
          { lane: "youtube", ref: "bad" },
          { lane: "youtube", ref: "good" },
        ],
        complete: true,
      }),
      result: (c) => (c.ref === "bad" ? "GONE" : 1),
      // Without the shortcut the next job would be ten minutes away; had the bad video counted, the hour were full.
      sync: {
        config: trailersSchema.parse({ youtube: { min_interval_s: 600, max_interval_s: 600, max_per_hour: 2 } }),
      },
    });
    await waitFor(() => t.state.getState().trailers?.ready === 1);
    expect(t.loads).toEqual(["bad", "good"]);
    expect(t.state.getState().trailers?.youtube_stats).toMatchObject({ unsuitable: 1, bot_checks: 0 });
  });

  it.each(["BOT_CHECK", "RATE_LIMIT"] as const)("falls back to the gentle pace after %s", async (code) => {
    const warn = vi.fn();
    const slowDown = vi.fn(async () => {
      t.env.settings = { ...t.env.settings, pace: "gentle" };
      t.sync.refresh();
    });
    const t: Awaited<ReturnType<typeof setup>> = await setup({
      candidates: youtube,
      result: () => code,
      sync: { slowDown, log: { info: () => {}, warn } },
    });
    await waitFor(() => t.state.getState().trailers?.youtube_stats?.slowed_down_at != null);
    expect(slowDown).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("pace reduced from normal to gentle"));
    const status = trailerSyncStateSchema.parse(t.state.getState().trailers);
    expect(status.youtube_stats?.[code === "BOT_CHECK" ? "bot_checks" : "rate_limits"]).toBe(1);
    // Choosing a faster pace again removes the note, the count stays.
    t.env.settings = { ...t.env.settings, pace: "fast" };
    t.sync.refresh();
    await waitFor(() => t.state.getState().trailers?.youtube_stats?.slowed_down_at === null);
    expect(t.sync.status().youtube_stats).toMatchObject({ [code === "BOT_CHECK" ? "bot_checks" : "rate_limits"]: 1 });
  });

  it("keeps to the limits of the chosen pace, also when it changes", async () => {
    const before = new TrailerStore({ dir: path.join(dir, "cache") });
    await before.open();
    before.setLaneState("youtube", {
      ...laneStateSchema.parse({}),
      starts: Array<number>(60).fill(Date.now() - 60_000),
    });
    await before.flush();
    const t = await setup({ candidates: youtube, settings: { pace: "gentle" } });
    await waitFor(() => t.state.getState().trailers?.waiting?.reason === "hourly_limit");
    expect(t.loads).toEqual([]);
    t.env.settings = { ...t.env.settings, pace: "normal" };
    t.sync.refresh();
    await waitFor(() => t.loads.length === 1);
  });

  it("looks everything up again when KinoCheck is switched on", async () => {
    const t = await setup({ settings: { kinocheck: false } });
    await waitFor(() => t.state.getState().trailers?.ready === 1);
    await t.settled();
    t.env.settings = { ...t.env.settings, kinocheck: true };
    t.sync.refresh();
    await waitFor(() => t.resolve.mock.calls.length === 2);
    t.env.settings = { ...t.env.settings, kinocheck: false };
    t.sync.refresh();
    await t.settled();
    expect(t.resolve).toHaveBeenCalledTimes(2);
  });
});

describe("TrailerSync and the search on YouTube", () => {
  const nothing = (): ResolvedTrailers => ({ candidates: [], complete: true });
  type Search = NonNullable<TrailerSyncOptions["search"]>;
  /** Searches that reach YouTube. */
  const searching = (answer: (title: TrailerTitle, attempt: number) => string[] | TrailerErrorCode) => {
    let attempt = 0;
    return vi.fn<Search>(async (title, { onContact }) => {
      onContact?.();
      const result = answer(title, ++attempt);
      if (typeof result === "string") throw new TrailerError(result, result);
      return result;
    });
  };

  it("searches only for titles that nobody knows a trailer for and loads what it finds", async () => {
    const search = searching(() => [VIDEO]);
    const t = await setup({
      views: { home: view("home", [movie("known"), movie("rare")]) },
      candidates: ({ ref }) =>
        ref === "rare" ? nothing() : { candidates: [{ lane: "jellyfin", ref }], complete: true },
      sync: { search },
    });
    await waitFor(() => t.state.getState().trailers?.ready === 2);
    expect(search.mock.calls.map(([title]) => title.ref)).toEqual(["rare"]);
    expect(t.loads).toContain(VIDEO);
    expect(t.index.titles.get("jf:rare")).toMatchObject({
      candidates: [],
      searched: [{ lane: "youtube", ref: VIDEO }],
      key: t.keyOf({ lane: "youtube", ref: VIDEO }),
    });
  });

  it("also searches when every known video stopped working", async () => {
    const search = searching(() => [VIDEO]);
    const t = await setup({
      candidates: () => ({ candidates: [{ lane: "youtube", ref: "deleted" }], complete: true }),
      result: (c) => (c.ref === "deleted" ? "GONE" : 1),
      sync: { search },
    });
    await waitFor(() => t.loads.includes("deleted"));
    await waitFor(() => t.index.titles.get("jf:m0")?.searched.length === 1);
    expect(search).toHaveBeenCalledOnce();
    expect(t.sync.queue().counts.failed).toBe(0);
  });

  it("calls a title without trailer only after the search, and searches again after three days", async () => {
    let now = Date.now();
    let release = (_found: string[]) => {};
    const search = vi.fn<Search>(() => new Promise((resolve) => (release = resolve)));
    const t = await setup({ candidates: nothing, sync: { search }, now: () => now });
    await waitFor(() => search.mock.calls.length === 1);
    expect(await t.sync.preview("jf:m0")).toEqual({ status: "pending" });
    expect(t.sync.queue().counts).toMatchObject({ queued: 1, failed: 0 });
    release([]);
    await waitFor(() => t.sync.queue().counts.failed === 1);
    expect(t.sync.queue().items[0]).toMatchObject({ error: "NOT_FOUND" });
    expect(await t.sync.preview("jf:m0")).toEqual({ status: "unavailable" });
    now += 2 * DAY;
    await new Promise((r) => setTimeout(r, 60));
    expect(search).toHaveBeenCalledOnce();
    now += DAY;
    await waitFor(() => search.mock.calls.length === 2);
    release([]);
  });

  it("does not search during the VPN", async () => {
    const vpn = searching(() => []);
    const connected = await setup({
      candidates: nothing,
      sync: { search: vpn, timings: { startDelayMs: 40, publishMs: 1, resumeMs: 20, pollMs: 10 } },
    });
    connected.state.update({ vpn: { connected: true } });
    await waitFor(() => (connected.index.titles.get("jf:m0")?.resolve_at ?? 0) > 0);
    await new Promise((r) => setTimeout(r, 60));
    expect(vpn).not.toHaveBeenCalled();
    connected.state.update({ vpn: { connected: false } });
    await waitFor(() => vpn.mock.calls.length === 1);
  });

  it("does not search for a title that was set to have no trailer", async () => {
    const none = searching(() => []);
    const chosen = await setup({
      views: { home: view("home", [movie("off")]) },
      candidates: nothing,
      settings: { overrides: [{ title: "jf:off", video: null }] },
      sync: { search: none },
    });
    await waitFor(() => (chosen.index.titles.get("jf:off")?.resolve_at ?? 0) > 0);
    await chosen.settled();
    expect(none).not.toHaveBeenCalled();
  });

  it.each(["NETWORK", "TOOL_MISSING"] as const)("does not try one title after the other after %s", async (code) => {
    const search = searching(() => code);
    const t = await setup({
      views: { home: view("home", [movie("x"), movie("y")]) },
      candidates: nothing,
      // Nothing was asked: without the rest the next title would follow at once.
      sync: { search: vi.fn<Search>((title, { signal }) => search(title, { signal })) },
    });
    await waitFor(() => (t.index.titles.get("jf:x")?.search_at ?? 0) > 0);
    await new Promise((r) => setTimeout(r, 80));
    expect(search).toHaveBeenCalledOnce();
  });

  it("rests after a broken tool, also after a restart, until there is a new yt-dlp", async () => {
    const warn = vi.fn();
    const broken = searching(() => "TOOL_OUTDATED");
    const rejected = await setup({
      views: { home: view("home", [movie("x"), movie("y")]) },
      candidates: nothing,
      sync: { search: broken, log: { info: () => {}, warn } },
    });
    await waitFor(() => warn.mock.calls.some(([m]) => String(m).includes("searching YouTube is paused until")));
    await new Promise((r) => setTimeout(r, 60));
    expect(broken).toHaveBeenCalledOnce();
    expect(rejected.store.laneState("search")?.reason).toBe("TOOL_OUTDATED");
    rejected.sync.ytDlpUpdated();
    expect(rejected.store.laneState("search")?.open_until).toBe(0);
  });

  it("keeps what is known when a service cannot be asked", async () => {
    let now = Date.now();
    let complete = true;
    const t = await setup({
      candidates: () => ({
        candidates: [{ lane: "jellyfin", ref: complete ? "german" : "english" }],
        complete,
      }),
      now: () => now,
    });
    await waitFor(() => t.state.getState().trailers?.ready === 1);
    await t.settled();
    complete = false;
    now += 8 * DAY;
    await waitFor(() => t.resolve.mock.calls.length === 2);
    await waitFor(() => t.index.titles.get("jf:m0")?.candidates.length === 2);
    expect(t.index.titles.get("jf:m0")?.candidates.map((c) => c.ref)).toEqual(["german", "english"]);
    expect(t.loads).toEqual(["german"]);
  });
});

describe("TrailerResolver", () => {
  const title = (extra: Partial<TrailerTitle> = {}): TrailerTitle => ({
    id: "jf:1",
    provider: "jellyfin",
    name: "Film",
    kind: "movie",
    ref: "1",
    accounts: ["a", "b"],
    ...extra,
  });
  const setupResolver = (options: { youtube?: boolean; steam?: unknown; item?: unknown } = {}) => {
    const credential = (id: string, trailers_enabled: boolean) => ({
      account: { id, user_id: `user-${id}`, trailers_enabled },
      token: `token-${id}`,
      deviceId: `device-${id}`,
    });
    const client = {
      getTrailerInfo: vi.fn(async () => options.item as never),
      getLocalTrailers: vi.fn(async () => [{ Id: "local1" }]),
      videoDownload: vi.fn((id: string, token: string) => ({ url: id, headers: { token } })),
    };
    const youtube = { candidates: [{ video_id: "aqz-KE-bpKQ" }], complete: true } as never;
    const metadata = { videoTrailers: vi.fn(async () => youtube), gameTrailers: vi.fn(async () => youtube) };
    const steamFetch = vi.fn(async () => Response.json(options.steam ?? {}));
    const resolver = new TrailerResolver({
      jellyfin: {
        client,
        accounts: { credentials: async () => [credential("a", false), credential("b", true)] as never },
      },
      metadata,
      steam: new JsonClient({ name: "Steam", fetch: steamFetch as never, gapMs: 0, limitPauseMs: 1000 }),
      youtube: options.youtube ?? true,
      language: () => "de",
      maxHeight: () => 1080,
    });
    return { resolver, client, metadata, steamFetch };
  };

  it("prefers local files and asks with an account that wants trailers", async () => {
    const t = setupResolver({
      item: {
        Id: "1",
        LocalTrailerCount: 1,
        ProviderIds: { Tmdb: "603", Imdb: "tt0133093" },
        RemoteTrailers: [{ Url: "https://youtu.be/aqz-KE-bpKQ" }, {}],
      },
    });
    const { candidates, complete } = await t.resolver.resolve(title());
    expect(candidates).toEqual([
      { lane: "jellyfin", ref: "local1" },
      { lane: "youtube", ref: "aqz-KE-bpKQ" },
    ]);
    expect(complete).toBe(true);
    expect(t.client.getTrailerInfo).toHaveBeenCalledWith("1", "user-b", "token-b", "device-b");
    expect(t.metadata.videoTrailers).toHaveBeenCalledWith({
      kind: "movie",
      tmdb: 603,
      imdb: "tt0133093",
      remote_trailers: [{ url: "https://youtu.be/aqz-KE-bpKQ" }],
    });
    const [local] = candidates;
    const prepared = local ? t.resolver.prepare(local, title()) : null;
    if (prepared?.lane !== "jellyfin") throw new Error("expected a Jellyfin candidate");
    expect(await prepared.open(false)).toEqual({ url: "local1", headers: { token: "token-b" } });
  });

  it("does not call a result final when the server cannot be asked", async () => {
    const t = setupResolver();
    t.client.getTrailerInfo.mockRejectedValue(new Error("offline"));
    expect(await t.resolver.resolve(title())).toEqual({ candidates: [], complete: false });
  });

  it("asks the online services although the local files cannot be listed", async () => {
    const t = setupResolver({ item: { Id: "1", LocalTrailerCount: 1 } });
    t.client.getLocalTrailers.mockRejectedValue(new Error("HTTP 500"));
    expect(await t.resolver.resolve(title())).toEqual({
      candidates: [{ lane: "youtube", ref: "aqz-KE-bpKQ" }],
      complete: false,
    });
  });

  it("describes films and shows for the search, but never games", async () => {
    const t = setupResolver({ item: { Id: "1", Name: "Matrix", OriginalTitle: "The Matrix", ProductionYear: 1999 } });
    expect(await t.resolver.query(title())).toEqual({ kind: "movie", names: ["Matrix", "The Matrix"], year: 1999 });
    expect(await t.resolver.query(title({ kind: "tv", season: 2 }))).toMatchObject({ kind: "tv", season: 2 });
    expect(await t.resolver.query(title({ provider: "steam", kind: "game" }))).toBeNull();
    const deleted = setupResolver();
    deleted.client.getTrailerInfo.mockResolvedValue(null as never);
    expect(await deleted.resolver.query(title())).toBeNull();
    t.client.getTrailerInfo.mockRejectedValue(new Error("offline"));
    await expect(t.resolver.query(title())).rejects.toMatchObject({ code: "NETWORK" });
  });

  it("asks nobody about YouTube when it is off", async () => {
    const t = setupResolver({ youtube: false, item: { Id: "1" } });
    expect(await t.resolver.resolve(title())).toEqual({ candidates: [], complete: true });
    expect(t.metadata.videoTrailers).not.toHaveBeenCalled();
  });

  it("takes games from the store, then from IGDB; shortcuts by name", async () => {
    const hls_h264 = "https://video.akamai.steamstatic.com/store_trailers/1/hls_264_master.m3u8";
    const steam = { "620": { data: { movies: [{ id: 7, name: "Launch Trailer", hls_h264, highlight: true }] } } };
    const game = title({ provider: "steam", kind: "game", ref: "620", name: "Portal 2" });
    const store = setupResolver({ steam });
    expect(await store.resolver.resolve(game)).toEqual({
      candidates: [{ lane: "steam", ref: "7", url: hls_h264 }],
      complete: true,
    });
    expect(store.metadata.gameTrailers).not.toHaveBeenCalled();

    const empty = setupResolver();
    expect((await empty.resolver.resolve(game)).candidates).toEqual([{ lane: "youtube", ref: "aqz-KE-bpKQ" }]);
    expect(empty.metadata.gameTrailers).toHaveBeenCalledWith({ steam_appid: 620 });
    await empty.resolver.resolve({ ...game, ref: "3000000000" });
    expect(empty.metadata.gameTrailers).toHaveBeenLastCalledWith({ name: "Portal 2" });
    expect(empty.steamFetch).toHaveBeenCalledOnce();
  });
});

describe("createTrailerIntegration", () => {
  it("connects everything, reacts to the settings and stops cleanly", async () => {
    const settings = new SettingsStore({ file: path.join(dir, "settings.json") });
    const state = new StateStore();
    const fetchMock = vi.fn(async () => Response.json({}));
    const getDisplayTopology = vi.fn(async () => ({ supported: true, adapters: [], displays: [], decoders: [] }));
    const trailers = createTrailerIntegration({
      config: trailersSchema.parse({}),
      metadata: metadataSchema.parse({}),
      settings,
      state,
      catalog: new CatalogService(),
      jellyfin: { client: {} as never, accounts: { credentials: async () => [] } as never },
      activity: new ActivityTracker(),
      helper: { getDisplayTopology },
      dirs: { trailers: path.join(dir, "t"), ytDlp: path.join(dir, "y"), tools: path.join(dir, "tools") },
      installDir: dir,
      secret: async () => null,
      platform: "linux",
      fetch: fetchMock as never,
    });
    cleanup.push(() => trailers.stop());
    await trailers.start();
    expect(trailers.summary()).toMatchObject({ phase: "idle", ready: 0, youtube: "closed", tools: null });
    // A change of the settings does not wait for the delay after the start.
    await settings.patch({ trailers: { enabled: false } });
    await waitFor(() => state.getState().trailers?.phase === "disabled", 5000);
    await settings.patch({ trailers: { enabled: true } });
    await waitFor(() => getDisplayTopology.mock.calls.length > 0, 5000);
    expect(await trailers.api.override("jf:1", null)).toBeNull();
    await trailers.stop();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("trailer settings", () => {
  const load = async (trailers: Record<string, unknown>) => {
    const file = path.join(dir, "settings.json");
    writeFileSync(file, JSON.stringify({ schema_version: 1, trailers }));
    const store = new SettingsStore({ file });
    expect(await store.load()).toEqual([]);
    return store.get().trailers;
  };

  it("replaces defaults saved before there were trailers, but nothing somebody chose", async () => {
    const saved = { max_height: 1080, max_cache_gb: 5, retention_days: 30 };
    const defaults = { max_height: 1080, max_cache_gb: 50, retention_days: 14, min_free_gb: 100 };
    expect(await load(saved)).toMatchObject(defaults);
    expect(await load({ ...saved, max_cache_gb: 80 })).toMatchObject({ ...defaults, max_cache_gb: 80 });
    expect(await load({ ...saved, min_free_gb: 100 })).toMatchObject({ ...defaults, ...saved });
  });
});

describe("trailer settings for 0.3", () => {
  const load = async (trailers: Record<string, unknown>) => {
    const file = path.join(dir, "settings.json");
    writeFileSync(file, JSON.stringify({ schema_version: 1, trailers: { min_free_gb: 100, ...trailers } }));
    const store = new SettingsStore({ file });
    expect(await store.load()).toEqual([]);
    return store.get().trailers;
  };

  it("starts with the normal pace, 1080p, visible titles and KinoCheck", async () => {
    const defaults = { max_height: 1080, pace: "normal", load_scope: "visible", kinocheck: true };
    expect(defaultSettings().trailers).toMatchObject(defaults);
    expect(await load({})).toMatchObject(defaults);
  });

  it("replaces the saved 4K default, but keeps a chosen resolution", async () => {
    expect((await load({ max_height: 2160 })).max_height).toBe(1080);
    expect((await load({ max_height: 720 })).max_height).toBe(720);
    expect((await load({ max_height: 2160, pace: "normal" })).max_height).toBe(2160);
  });

  it("keeps 4K across a restart once it was chosen", async () => {
    const file = path.join(dir, "settings.json");
    const first = new SettingsStore({ file });
    await first.patch({ trailers: { max_height: 2160 } }, { flush: true });
    const second = new SettingsStore({ file });
    await second.load();
    expect(second.get().trailers.max_height).toBe(2160);
  });
});

describe("TrailerSync diagnosis", () => {
  it("logs a download that fails because of this computer and forgets it after a success", async () => {
    const warn = vi.fn();
    const t = await setup({
      views: { home: view("home", [movie("a"), movie("b")]) },
      result: (candidate) => (candidate.ref === "a" ? "FAILED" : 1),
      sync: { log: { info: () => {}, warn } },
    });
    await waitFor(() => t.loads.includes("b"));
    await t.settled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("download failed (FAILED)"));
    expect(t.state.getState().trailers?.last_error).toBeUndefined();
  });

  it("says why the tools are missing", async () => {
    const t = await setup({ sync: { tools: async () => false, toolError: () => "HTTP 404 from github.com" } });
    await waitFor(() => t.state.getState().trailers?.tools === "failed");
    expect(t.state.getState().trailers?.tool_error).toBe("HTTP 404 from github.com");
    expect(trailerSyncStateSchema.safeParse(t.state.getState().trailers).success).toBe(true);
  });
});

describe("TrailerSync downloads", () => {
  const ID = "trailer:jf:m0";

  it("shows the progress of the running download and then that it is done", async () => {
    let release = (_megabytes: number) => {};
    const downloads = new DownloadRegistry();
    const t = await setup({
      result: () => new Promise<number>((resolve) => (release = resolve)),
      sync: { downloads },
    });
    await waitFor(() => downloads.get(ID)?.progressPct === 40);
    expect(downloads.get(ID)).toMatchObject({ kind: "trailer_jellyfin", title: "m0", status: "downloading" });
    release(1);
    await waitFor(() => downloads.get(ID)?.status === "completed");
    await t.settled();
  });

  it("repeats a title that is blocked after a failure", async () => {
    const downloads = new DownloadRegistry();
    const t = await setup({ result: (_c, attempt) => (attempt === 1 ? "GONE" : 1), sync: { downloads } });
    await waitFor(() => downloads.get(ID)?.status === "failed");
    expect(downloads.get(ID)).toMatchObject({ retryable: true, error: "Video nicht mehr verfügbar" });
    await t.settled();
    expect(t.loads).toEqual(["m0"]);
    expect(t.index.isBlocked({ lane: "jellyfin", ref: "m0" })).toBe(true);
    await downloads.retry(ID, { source: "launcher" });
    await waitFor(() => downloads.get(ID)?.status === "completed");
    expect(t.loads).toEqual(["m0", "m0"]);
  });

  it("does not wait for the pause after a network error", async () => {
    const downloads = new DownloadRegistry();
    const t = await setup({ result: (_c, attempt) => (attempt === 1 ? "NETWORK" : 1), sync: { downloads } });
    await waitFor(() => t.sync.queue().counts.waiting === 1);
    await downloads.retry(ID, { source: "launcher" });
    await waitFor(() => downloads.get(ID)?.status === "completed");
    expect(t.loads).toHaveLength(2);
  });

  it("does not leave a title waiting when there is nothing to load", async () => {
    const downloads = new DownloadRegistry();
    const t = await setup({ result: () => "GONE", sync: { downloads } });
    await waitFor(() => downloads.get(ID)?.status === "failed");
    await t.settled();
    downloads.set({ id: ID, kind: "trailer_jellyfin", title: "m0" }, { status: "queued" });
    await waitFor(() => downloads.get(ID)?.status === "failed");
  });

  it("offers titles that failed before a restart again, and forgets them with the trailers", async () => {
    const first = await setup({ result: () => "UNSUITABLE" });
    await waitFor(() => first.sync.queue().counts.failed === 1);
    await first.sync.stop();
    const downloads = new DownloadRegistry();
    const t = await setup({ sync: { downloads } });
    await waitFor(() => downloads.get(ID)?.status === "failed");
    expect(downloads.get(ID)?.retryable).toBe(true);
    t.env.settings = { ...t.env.settings, enabled: false };
    t.sync.refresh();
    await waitFor(() => downloads.get(ID) === undefined);
    expect(() => t.sync.retryDownload("jf:m0")).toThrow("ausgeschaltet");
  });
});
