/** PR 4 of 0.3: one list of downloads with progress and „Wiederholen“ for every kind. */
import { copyFileSync, linkSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type DownloadJob,
  downloadProgressPayloadSchema,
  downloadsResponseSchema,
  type UpdateStatusDto,
} from "@qouchpotato/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DaemonApiServer,
  type DaemonApiDeps,
  DownloadRegistry,
  ffmpegProgress,
  ProcessToolRunner,
  StateStore,
  type TransferProgress,
  trackUpdateDownload,
  WingetAppInstaller,
  YT_DLP_PROGRESS_TEMPLATE,
  ytDlpProgress,
} from "../src/index.js";
import { waitFor } from "./helpers/fakes.js";

const MASTER = "master-token-0123456789";
const AUTH = { authorization: `Bearer ${MASTER}` };
const ref = { id: "trailer:jf:1", kind: "trailer_youtube", title: "Film" } as const;

let api: DaemonApiServer | null = null;
afterEach(async () => {
  vi.useRealTimers();
  await api?.stop();
  api = null;
});

const collect = () => {
  const seen: Partial<TransferProgress>[] = [];
  return { seen, listener: (progress: Partial<TransferProgress>) => void seen.push(progress) };
};

describe("yt-dlp progress", () => {
  const line = (format: string, done: number | string, total: number | string, estimate: number | string = "NA") =>
    `qp-dl|${format}|${done}|${total}|${estimate}\n`;

  it("reads percent and bytes, also from lines cut into pieces", () => {
    const { seen, listener } = collect();
    const read = ytDlpProgress(listener);
    const text = `[youtube] abc: Downloading webpage\n${line("18", 250, 1000)}`;
    for (let i = 0; i < text.length; i += 7) read(text.slice(i, i + 7), "stdout");
    expect(seen).toEqual([{ progressPct: 25, bytesDownloaded: 250, bytesTotal: 1000 }]);
  });

  it("shows picture and sound as one bar that only goes forward", () => {
    const { seen, listener } = collect();
    const read = ytDlpProgress(listener);
    read("[info] abc: Downloading 1 format(s): 248+251\n", "stdout");
    read(line("248", 500, "NA", 1000), "stdout");
    // The estimate grows: the bar must not go back.
    read(line("248", 600, "NA", 2000), "stdout");
    read(line("248", 2000, 2000), "stdout");
    read(line("251", 50, 100), "stdout");
    read(line("251", 100, 100), "stdout");
    expect(seen.map((p) => Math.round(p.progressPct ?? -1))).toEqual([45, 45, 90, 95, 100]);
    expect(seen[0]).toMatchObject({ bytesDownloaded: 500, bytesTotal: null });
    expect(seen.at(-1)).toMatchObject({ bytesDownloaded: 2100, bytesTotal: 2100 });
  });

  it("is indeterminate without any size and ignores everything else", () => {
    const { seen, listener } = collect();
    const read = ytDlpProgress(listener);
    read(line("18", 4096, "NA"), "stdout");
    read(line("18", "NA", "NA"), "stdout");
    read(line("18", 1, 2), "stderr");
    read("[download] Destination: source.mkv\n", "stdout");
    expect(seen).toEqual([{ progressPct: null, bytesDownloaded: 4096, bytesTotal: null }]);
  });

  it("asks for exactly the fields it reads", () => {
    expect(YT_DLP_PROGRESS_TEMPLATE.startsWith("download:qp-dl|%(info.format_id)s|")).toBe(true);
    expect(YT_DLP_PROGRESS_TEMPLATE.split("|")).toHaveLength(5);
  });
});

describe("ffmpeg progress", () => {
  const block = (us: number | string, size: number, state = "continue") =>
    `frame=1\nout_time_us=${us}\nout_time=00:00:00\ntotal_size=${size}\nprogress=${state}\n`;

  it("takes the length from stderr and the position from stdout", () => {
    const { seen, listener } = collect();
    const read = ffmpegProgress(listener);
    read("[info]   Duration: 00:02:00.00, start: 0.000000, bitrate: N/A\n", "stderr");
    read("[info]   Duration: 00:00:01.00, start: 0.000000\n", "stderr");
    read(block(30_000_000, 1000), "stdout");
    read(block(130_000_000, 5000), "stdout");
    read(block("N/A", 6000, "end"), "stdout");
    expect(seen).toEqual([
      { progressPct: 25, bytesDownloaded: 1000, bytesTotal: null },
      { progressPct: 100, bytesDownloaded: 5000, bytesTotal: null },
      { progressPct: 100, bytesDownloaded: 6000, bytesTotal: null },
    ]);
  });

  it("is indeterminate while the length is unknown", () => {
    const { seen, listener } = collect();
    const read = ffmpegProgress(listener);
    read("[info]   Duration: N/A, start: 0\n", "stderr");
    read(block(30_000_000, 1000), "stdout");
    expect(seen).toEqual([{ progressPct: null, bytesDownloaded: 1000, bytesTotal: null }]);
  });
});

describe("ProcessToolRunner output", () => {
  it("hands on what the tool prints while it runs", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "qp-output-"));
    try {
      // Node itself plays the tool.
      const target = path.join(dir, process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg");
      try {
        linkSync(process.execPath, target);
      } catch {
        copyFileSync(process.execPath, target);
      }
      const chunks = { stdout: "", stderr: "" };
      const result = await new ProcessToolRunner({ toolsDir: dir }).run(
        "ffmpeg",
        ["-e", "process.stdout.write('grün'); process.stderr.write('rot')"],
        {
          timeoutMs: 20_000,
          signal: new AbortController().signal,
          cwd: dir,
          onOutput: (chunk, stream) => {
            chunks[stream] += chunk;
            throw new Error("a broken listener must not matter");
          },
        },
      );
      expect(result).toEqual({ code: 0, stdout: "grün", stderr: "rot" });
      expect(chunks).toEqual({ stdout: "grün", stderr: "rot" });
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
});

describe("DownloadRegistry", () => {
  it("tells about progress at most once per second and never loses the last state", async () => {
    vi.useFakeTimers({ now: 0 });
    const registry = new DownloadRegistry();
    const events: { at: number; jobs: DownloadJob[] }[] = [];
    registry.onChange((jobs) => events.push({ at: Date.now(), jobs }));
    registry.set(ref, { status: "downloading" });
    for (let i = 1; i <= 35; i++) {
      await vi.advanceTimersByTimeAsync(100);
      registry.progress(ref.id, { progressPct: i, bytesDownloaded: i * 10 });
    }
    registry.set(ref, { status: "completed" });
    await vi.advanceTimersByTimeAsync(5000);
    expect(events.length).toBeGreaterThan(2);
    for (let i = 1; i < events.length; i++) {
      expect((events[i]?.at ?? 0) - (events[i - 1]?.at ?? 0)).toBeGreaterThanOrEqual(1000);
    }
    expect(events.at(-1)?.jobs).toEqual([
      expect.objectContaining({ status: "completed", progressPct: 100, bytesDownloaded: 350 }),
    ]);
  });

  it("bundles the changes of several jobs into one event", async () => {
    vi.useFakeTimers({ now: 0 });
    const registry = new DownloadRegistry();
    const listener = vi.fn();
    registry.onChange(listener);
    registry.set(ref, { status: "downloading" });
    registry.set({ id: "tool:deno", kind: "tool", title: "deno" }, { status: "downloading" });
    await vi.advanceTimersByTimeAsync(10);
    expect(listener).toHaveBeenCalledOnce();
    expect(listener.mock.calls[0]?.[0]).toHaveLength(2);
  });

  it("repeats a failed job once", async () => {
    const registry = new DownloadRegistry();
    const retry = vi.fn();
    registry.set(ref, { status: "failed", error: "kaputt" }, retry);
    expect(registry.get(ref.id)).toMatchObject({ retryable: true, error: "kaputt" });
    const first = registry.retry(ref.id, { source: "launcher" });
    await expect(registry.retry(ref.id, { source: "launcher" })).rejects.toMatchObject({
      code: "not_retryable",
      status: 409,
    });
    await expect(first).resolves.toMatchObject({ status: "queued", error: null, retryable: false });
    expect(retry).toHaveBeenCalledExactlyOnceWith({ source: "launcher" });
    await expect(registry.retry("nope", { source: "launcher" })).rejects.toMatchObject({ status: 404 });
  });

  it("keeps the failure if the new attempt cannot even start", async () => {
    const registry = new DownloadRegistry();
    registry.set(ref, { status: "failed", error: "kaputt" }, () => {
      throw new Error("nein");
    });
    await expect(registry.retry(ref.id, { source: "launcher" })).rejects.toThrow("nein");
    expect(registry.get(ref.id)).toMatchObject({ status: "failed", error: "kaputt", retryable: true });
  });

  it("lists running ones first and drops only old finished ones", () => {
    let now = 0;
    const registry = new DownloadRegistry({ now: () => now++ });
    registry.set({ ...ref, id: "failed" }, { status: "failed", error: "x" });
    for (let i = 0; i < 120; i++) registry.set({ ...ref, id: `done${i}` }, { status: "completed" });
    registry.set({ ...ref, id: "waiting" }, { status: "queued" });
    registry.set({ ...ref, id: "running" }, { status: "downloading" });
    const ids = registry.list().map((job) => job.id);
    expect(ids.slice(0, 2)).toEqual(["running", "waiting"]);
    expect(ids).toHaveLength(103);
    expect(ids).toContain("failed");
    expect(ids).not.toContain("done0");
  });
});

describe("winget jobs", () => {
  it("runs without a percentage, fails and can be installed again", async () => {
    const codes = [0x8a150107, 0];
    const downloads = new DownloadRegistry();
    const installer = new WingetAppInstaller({
      downloads,
      detect: () => false,
      run: async ([command]) => ({ code: command === "install" ? (codes.shift() ?? 0) : command === "list" ? 1 : 0 }),
    });
    await installer.install("steam");
    await waitFor(() => downloads.get("winget:steam")?.status === "failed");
    expect(downloads.get("winget:steam")).toMatchObject({
      kind: "winget",
      title: "Steam",
      progressPct: null,
      error: "Keine Internetverbindung.",
      retryable: true,
    });
    await downloads.retry("winget:steam", { source: "launcher" });
    await waitFor(() => downloads.get("winget:steam")?.status === "completed");
  });
});

const updateStatus = (patch: Partial<UpdateStatusDto>): UpdateStatusDto => ({
  state: "available",
  current_version: "0.2.0",
  latest_version: "0.3.0",
  release_url: null,
  release_notes: null,
  published_at: null,
  installer_asset: null,
  installer_size: null,
  progress_pct: null,
  can_install: true,
  install_mode: "system",
  reason: null,
  last_check_at: null,
  last_result: null,
  blocked_versions: [],
  deferred_source: null,
  install_pending: false,
  ...patch,
});

describe("self-update job", () => {
  const ID = "app_update:0.3.0";
  const tracked = () => {
    const downloads = new DownloadRegistry();
    const install = vi.fn(async () => {});
    return { downloads, install, follow: trackUpdateDownload(downloads, install) };
  };

  it("follows download, failure and another attempt", async () => {
    const { downloads, install, follow } = tracked();
    follow(updateStatus({}));
    expect(downloads.list()).toEqual([]);
    follow(updateStatus({ state: "downloading", progress_pct: 40, can_install: false }));
    expect(downloads.get(ID)).toMatchObject({ status: "downloading", progressPct: 40, title: "QouchPotato 0.3.0" });
    follow(updateStatus({ state: "failed", reason: "Download fehlgeschlagen" }));
    expect(downloads.get(ID)).toMatchObject({ status: "failed", retryable: true, error: "Download fehlgeschlagen" });
    // A later check does not forget the failure.
    follow(updateStatus({ state: "checking" }));
    expect(downloads.get(ID)).toMatchObject({ status: "failed", retryable: true });
    await downloads.retry(ID, { source: "remote" });
    expect(install).toHaveBeenCalledExactlyOnceWith("remote");
    // `install()` checks first if it knows no release: that must not end the job.
    follow(updateStatus({ state: "checking" }));
    expect(downloads.get(ID)?.status).toBe("queued");
  });

  it("waits while the install is deferred and is cancelled with it", () => {
    const { downloads, follow } = tracked();
    follow(updateStatus({ state: "deferred", install_pending: true }));
    expect(downloads.get(ID)?.status).toBe("queued");
    follow(updateStatus({ state: "available" }));
    expect(downloads.get(ID)?.status).toBe("cancelled");
  });

  it("cannot repeat a version that is blocked after a rollback", async () => {
    const { downloads, follow } = tracked();
    const rolledBack = updateStatus({
      state: "rolled_back",
      latest_version: null,
      can_install: false,
      reason: "Update zurückgerollt",
      blocked_versions: ["0.3.0"],
      last_result: {
        result: "rolled_back",
        from_version: "0.2.0",
        to_version: "0.3.0",
        finished_at: null,
        failure: null,
        message: null,
      },
    });
    follow(rolledBack);
    expect(downloads.get(ID)).toMatchObject({
      status: "failed",
      retryable: false,
      error: "Version nach fehlgeschlagenem Update gesperrt",
    });
    follow(updateStatus({ can_install: false, blocked_versions: ["0.3.0"] }));
    await expect(downloads.retry(ID, { source: "launcher" })).rejects.toMatchObject({ status: 409 });
    follow(updateStatus({ latest_version: "0.3.1", blocked_versions: ["0.3.0"] }));
    expect(downloads.list()).toEqual([]);
  });
});

describe("downloads API", () => {
  function makeApi() {
    const downloads = new DownloadRegistry();
    const state = new StateStore();
    api = new DaemonApiServer({ server: { host: "127.0.0.1", port: 0, auth_token: MASTER } }, {
      state,
      downloads,
      rateLimit: false,
    } as unknown as DaemonApiDeps);
    return { api, downloads };
  }
  const retry = (id: string, headers: Record<string, string> = AUTH, remoteAddress?: string) =>
    api!.app.inject({
      method: "POST",
      url: `/api/v1/downloads/${encodeURIComponent(id)}/retry`,
      headers,
      ...(remoteAddress ? { remoteAddress } : {}),
    });
  async function pair(role: "device" | "ha") {
    const { code } = (await api!.app.inject({ method: "POST", url: "/api/v1/pairing/start", headers: AUTH })).json();
    const res = await api!.app.inject({
      method: "POST",
      url: "/api/v1/pairing/complete",
      payload: { code, device_name: "Phone", role },
    });
    return { authorization: `Bearer ${res.json().token}` };
  }

  it("lists every job", async () => {
    const { downloads } = makeApi();
    downloads.set(ref, { status: "downloading", progressPct: 12.34, bytesDownloaded: 5, bytesTotal: 40 });
    const res = await api!.app.inject({ method: "GET", url: "/api/v1/downloads", headers: await pair("device") });
    expect(res.statusCode).toBe(200);
    expect(downloadsResponseSchema.parse(res.json()).jobs).toEqual([
      expect.objectContaining({ ...ref, status: "downloading", progressPct: 12.3, retryable: false, error: null }),
    ]);
  });

  it("repeats failed jobs and refuses the others", async () => {
    const { downloads } = makeApi();
    const again = vi.fn(() => downloads.set(ref, { status: "downloading" }));
    downloads.set(ref, { status: "failed", error: "Netzwerkproblem" }, again);
    const ok = await retry(ref.id);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().job).toMatchObject({ id: ref.id, status: "downloading" });
    const busy = await retry(ref.id);
    expect(busy.statusCode).toBe(409);
    expect(busy.json().error).toBe("not_retryable");
    downloads.set({ ...ref, id: "blocked" }, { status: "failed", error: "gesperrt" }, null);
    expect((await retry("blocked")).statusCode).toBe(409);
    expect((await retry("missing")).statusCode).toBe(404);
    expect(again).toHaveBeenCalledOnce();
    const body = await api!.app.inject({
      method: "POST",
      url: `/api/v1/downloads/${ref.id}/retry`,
      headers: AUTH,
      payload: { force: true },
    });
    expect(body.statusCode).toBe(400);
  });

  it("does not allow more than the action itself would", async () => {
    const { downloads } = makeApi();
    const again = vi.fn();
    const fail = (id: string, kind: DownloadJob["kind"]) =>
      downloads.set({ id, kind, title: id }, { status: "failed", error: "x" }, again);
    fail("trailer:1", "trailer_steam");
    fail("tool:deno", "tool");
    fail("winget:steam", "winget");
    fail("app_update:0.3.0", "app_update");
    const device = await pair("device");
    expect((await retry("trailer:1", device)).statusCode).toBe(200);
    expect((await retry("app_update:0.3.0", device)).statusCode).toBe(200);
    expect(again).toHaveBeenLastCalledWith({ source: "remote" });
    expect((await retry("tool:deno", device)).statusCode).toBe(403);
    expect((await retry("winget:steam", device)).statusCode).toBe(403);
    // The master token from another machine is not the TV either.
    expect((await retry("winget:steam", AUTH, "192.0.2.7")).statusCode).toBe(403);
    expect(again).toHaveBeenCalledTimes(2);
    expect((await retry("winget:steam")).statusCode).toBe(200);
    expect((await retry("tool:deno")).statusCode).toBe(200);
  });

  it("sends changes as EVENT download.progress, not as state", async () => {
    const { downloads } = makeApi();
    const broadcast = vi.spyOn(api!, "broadcastEvent");
    downloads.set(ref, { status: "downloading" });
    await waitFor(() => broadcast.mock.calls.length > 0);
    const [name, payload] = broadcast.mock.calls[0] ?? [];
    expect(name).toBe("download.progress");
    expect(downloadProgressPayloadSchema.parse(payload).jobs).toMatchObject([{ id: ref.id }]);
    expect(broadcast.mock.calls[0]?.[2]?.({ protocol: 2, topics: new Set(), role: "device", deviceId: "d" })).toBe(
      true,
    );
  });
});
