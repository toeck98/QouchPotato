import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type UpdateStatusDto,
  updateCancelResponseSchema,
  updateInstallResponseSchema,
  updateStatusResponseSchema,
  updateStatusSchema,
} from "@qouchpotato/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { type DaemonApiDeps, DaemonApiServer, isEmptyBody, updateSourceFor } from "../src/api/server.js";
import { createDaemon, type QouchPotatoDaemon } from "../src/bootstrap.js";
import { loadConfig } from "../src/config/index.js";
import { resolveInstallContext } from "../src/core/install-context.js";
import { routePermission, roleAllows } from "../src/security/pairing.js";
import { ActivityTracker, type HardInhibitor } from "../src/services/activity-tracker.js";
import {
  compareSemVer,
  evaluateRelease,
  IdleGate,
  type IdleGateCheck,
  installerAssetName,
  isNewerVersion,
  latestReleaseUrl,
  MAX_RELEASE_NOTES_LENGTH,
  parseBlocklistFile,
  parseLastResultFile,
  parseReleaseTag,
  parseVersion,
  requiredFreeBytes,
  UPDATE_REASONS,
  UpdateService,
  type UpdateFetch,
  type UpdateFetchInit,
  type UpdateServiceOptions,
  type UpdateSettingsView,
} from "../src/services/update-service.js";
import { StateStore } from "../src/state/state-store.js";
import { writeUpdaterStatus } from "./support/updater-status.js";

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const MIN = 60_000;
const HOUR = 60 * MIN;
const CURRENT = "0.2.7";
const LATEST = "0.9.0";
const REPO = "toeck98/QouchPotato";
// Built at runtime (no literal secrets in the repo).
const TOKEN = ["update", "tests", "master", String(process.pid)].join("-");
const AUTH = { authorization: `Bearer ${TOKEN}` };

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function release(over: Record<string, unknown> = {}) {
  const tag = (over["tag_name"] as string | undefined) ?? `v${LATEST}`;
  const version = tag.replace(/^v/, "");
  return {
    tag_name: tag,
    draft: false,
    prerelease: false,
    html_url: `https://github.com/${REPO}/releases/tag/${tag}`,
    body: "## Neu\n- Self-Update",
    published_at: "2026-12-01T10:00:00Z",
    assets: [
      { name: installerAssetName(version), size: 120 * MiB, digest: null },
      { name: "SHA256SUMS.txt", size: 400 },
      { name: "SHA256SUMS.sig", size: 71 },
    ],
    ...over,
  };
}

interface FakeReply {
  status: number;
  body?: unknown;
  etag?: string;
}

/** Fake `api.github.com` that records every request. */
class FakeGitHub {
  readonly calls: { url: string; init: UpdateFetchInit }[] = [];
  reply: FakeReply | Error = { status: 200, body: release(), etag: '"etag-1"' };
  readonly fetch: UpdateFetch = async (url, init) => {
    this.calls.push({ url, init: structuredClone({ ...init, signal: undefined }) });
    const r = this.reply;
    if (r instanceof Error) throw r;
    return {
      status: r.status,
      headers: { get: (name: string) => (name.toLowerCase() === "etag" ? (r.etag ?? null) : null) },
      json: async () => structuredClone(r.body),
    };
  };
}

/** Settings source with the `SettingsStore` surface the service uses. */
class MemorySettings {
  value: { updates: UpdateSettingsView };
  private readonly listeners = new Set<
    (s: { updates: UpdateSettingsView }, p: { updates: UpdateSettingsView }) => void
  >();
  constructor(over: Partial<UpdateSettingsView> = {}) {
    this.value = {
      updates: {
        auto_check: true,
        auto_install: false,
        check_interval_hours: 24,
        idle_minutes: 30,
        deferred_version: null,
        last_check_at: null,
        ...over,
      },
    };
  }
  get() {
    return this.value;
  }
  subscribe(l: (s: { updates: UpdateSettingsView }, p: { updates: UpdateSettingsView }) => void) {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  async patch(p: { updates: Partial<UpdateSettingsView> }) {
    const previous = this.value;
    this.value = { updates: { ...previous.updates, ...p.updates } };
    for (const l of this.listeners) l(this.value, previous);
    return this.value;
  }
}

/** Real ActivityTracker on a controllable clock with toggleable derived hard inhibitors. */
function makeActivity(now: () => number) {
  const hard: Partial<Record<HardInhibitor, boolean>> = {};
  const tracker = new ActivityTracker({
    now,
    pollIntervalMs: 0,
    hardSources: {
      foreground_media: () => hard.foreground_media === true,
      gaming: () => hard.gaming === true,
      active_app_not_launcher: () => hard.active_app_not_launcher === true,
      pairing: () => hard.pairing === true,
    },
  });
  return { tracker, hard };
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "qp-updates-"));
  mkdirSync(path.join(dir, "updates"), { recursive: true });
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

interface Fixture {
  service: UpdateService;
  github: FakeGitHub;
  settings: MemorySettings;
  activity: ReturnType<typeof makeActivity>;
  broker: { requestUpdateApply: ReturnType<typeof vi.fn> };
  shutdown: ReturnType<typeof vi.fn>;
  statuses: UpdateStatusDto[];
  clock: { now: number };
  disk: { free: number | null };
  /** What the fake updater reports right after it was started (`null`: it stays silent). */
  updater: { state: string | null };
}

/**
 * A system-mode service, long past the minimum uptime, idle for 2 h, plenty of disk space. `clock.now` drives the
 * service and the ActivityTracker (or real Date.now() under fake timers when `fakeClock` is false).
 */
function makeService(
  over: Partial<UpdateServiceOptions> = {},
  settingsOver: Partial<UpdateSettingsView> = {},
  { fakeClock = true }: { fakeClock?: boolean } = {},
): Fixture {
  const clock = { now: Date.parse("2026-12-23T12:00:00Z") };
  const now = fakeClock ? () => clock.now : () => Date.now();
  const startedAt = now() - 2 * HOUR;
  const activity = makeActivity(now);
  if (fakeClock) clock.now += 2 * HOUR; // nobody touched anything for 2 h
  const github = new FakeGitHub();
  const settings = new MemorySettings(settingsOver);
  const updater: { state: string | null } = { state: "waiting_for_exit" };
  const broker = {
    requestUpdateApply: vi.fn(async () => {
      if (updater.state) {
        writeUpdaterStatus(path.join(dir, "updates"), { state: updater.state, version: LATEST, at: now() });
      }
      return { accepted: true, runId: "x", updaterPid: 9 };
    }),
  };
  const shutdown = vi.fn(async () => {});
  const statuses: UpdateStatusDto[] = [];
  const disk = { free: (500 * GiB) as number | null };
  const service = new UpdateService({
    currentVersion: CURRENT,
    installMode: "system",
    simulate: false,
    policy: "enabled",
    repo: REPO,
    updatesDir: path.join(dir, "updates"),
    installDir: path.join(dir, "app"),
    settings,
    activity: activity.tracker,
    broker,
    fetch: github.fetch,
    now,
    random: () => 0.5,
    startedAt: fakeClock ? startedAt : Date.now() - 2 * HOUR,
    getFreeDiskBytes: async () => disk.free,
    pid: 4242,
    requestShutdown: shutdown,
    onStatus: (s) => statuses.push(s),
    timing: { shutdownDelayMs: 0, handoffPollMs: 1 },
    ...over,
  });
  return { service, github, settings, activity, broker, shutdown, statuses, clock, disk, updater };
}

const flushTimers = () => new Promise((r) => setTimeout(r, 5));

// ---------------------------------------------------------------------------
// SemVer
// ---------------------------------------------------------------------------

describe("SemVer", () => {
  it.each(["v0.0.1", "v1.2.3", "v10.20.30", "v999999.0.0"])("accepts the clean release tag %s", (tag) => {
    expect(parseReleaseTag(tag)).not.toBeNull();
  });

  it.each([
    "1.2.3",
    "v1.2",
    "v1.2.3.4",
    "v1.2.3-beta.1",
    "v1.2.3-rc1",
    "v1.2.3+build.5",
    "v01.2.3",
    "v1.02.3",
    " v1.2.3",
    "v1.2.3\n",
    "V1.2.3",
    "release-1.2.3",
    "latest",
    "",
  ])("rejects %j as a release tag", (tag) => {
    expect(parseReleaseTag(tag)).toBeNull();
  });

  it("compares numerically and requires strictly newer", () => {
    const v = (s: string) => parseVersion(s)!;
    expect(compareSemVer(v("0.10.0"), v("0.9.9"))).toBeGreaterThan(0);
    expect(compareSemVer(v("1.0.0"), v("0.99.99"))).toBeGreaterThan(0);
    expect(compareSemVer(v("1.2.3"), v("v1.2.3"))).toBe(0);
    expect(isNewerVersion("0.2.8", "0.2.7")).toBe(true);
    expect(isNewerVersion("0.2.7", "0.2.7")).toBe(false);
    expect(isNewerVersion("0.2.6", "0.2.7")).toBe(false);
    expect(isNewerVersion("garbage", "0.2.7")).toBe(false);
  });

  it("builds the only URL the daemon requests and refuses anything but owner/name", () => {
    expect(latestReleaseUrl(REPO)).toBe("https://api.github.com/repos/toeck98/QouchPotato/releases/latest");
    for (const bad of ["https://evil.example/x", "owner", "a/b/c", "../x", "owner/..", "-x/y", "o/ n"]) {
      expect(() => latestReleaseUrl(bad)).toThrow();
    }
  });
});

// ---------------------------------------------------------------------------
// GitHub release fixtures
// ---------------------------------------------------------------------------

describe("GitHub release evaluation", () => {
  it("extracts version, installer asset, checksums, digest and a github.com release URL", () => {
    const digest = `sha256:${"ab".repeat(32)}`;
    const r = evaluateRelease(
      release({
        assets: [
          { name: installerAssetName(LATEST), size: 1234, digest },
          { name: "SHA256SUMS.txt", size: 10 },
          { name: "QouchPotato-0.9.0-win-x64.zip", size: 99 },
        ],
      }),
    );
    expect(r).toEqual({
      kind: "release",
      release: {
        version: LATEST,
        tag: `v${LATEST}`,
        releaseUrl: `https://github.com/${REPO}/releases/tag/v${LATEST}`,
        notes: "## Neu\n- Self-Update",
        publishedAt: "2026-12-01T10:00:00Z",
        installer: { name: "QouchPotato-Setup-0.9.0-x64.exe", size: 1234, digest },
        hasChecksums: true,
        hasSignature: false,
      },
    });
  });

  it("ignores drafts and pre-releases, rejects non-SemVer tags and malformed documents", () => {
    expect(evaluateRelease(release({ draft: true }))).toEqual({ kind: "ignored", reason: "draft" });
    expect(evaluateRelease(release({ prerelease: true }))).toEqual({ kind: "ignored", reason: "prerelease" });
    expect(evaluateRelease(release({ tag_name: "v1.0.0-beta.2" })).kind).toBe("invalid");
    expect(evaluateRelease(release({ tag_name: "nightly" })).kind).toBe("invalid");
    expect(evaluateRelease({ nope: true }).kind).toBe("invalid");
    expect(evaluateRelease(null).kind).toBe("invalid");
  });

  it("drops a non-GitHub release URL and an unexpected digest format", () => {
    const r = evaluateRelease(
      release({
        html_url: "https://evil.example/download",
        assets: [{ name: installerAssetName(LATEST), size: 5, digest: "md5:abc" }],
      }),
    );
    if (r.kind !== "release") throw new Error("expected release");
    expect(r.release.releaseUrl).toBeNull();
    expect(r.release.installer?.digest).toBeNull();
    expect(r.release.hasChecksums).toBe(false);
  });

  it("only accepts the exact installer asset name", () => {
    const r = evaluateRelease(
      release({
        assets: [
          { name: "QouchPotato-Setup-0.9.0-arm64.exe", size: 5 },
          { name: "setup.exe", size: 1 },
        ],
      }),
    );
    if (r.kind !== "release") throw new Error("expected release");
    expect(r.release.installer).toBeNull();
  });

  it(`truncates release notes to ${MAX_RELEASE_NOTES_LENGTH} characters`, () => {
    const r = evaluateRelease(release({ body: "x".repeat(25_000) }));
    if (r.kind !== "release") throw new Error("expected release");
    expect(r.release.notes).toHaveLength(MAX_RELEASE_NOTES_LENGTH);
    expect(r.release.notes?.endsWith("…")).toBe(true);
    const exact = evaluateRelease(release({ body: "y".repeat(MAX_RELEASE_NOTES_LENGTH) }));
    if (exact.kind !== "release") throw new Error("expected release");
    expect(exact.release.notes).toHaveLength(MAX_RELEASE_NOTES_LENGTH);
    expect(exact.release.notes?.endsWith("y")).toBe(true);
  });
});

describe("UpdateService: checks", () => {
  it("reports a newer release as available (schema-valid DTO)", async () => {
    const f = makeService();
    const s = await f.service.check();
    expect(updateStatusSchema.parse(s)).toEqual(s);
    expect(s).toMatchObject({
      state: "available",
      current_version: CURRENT,
      latest_version: LATEST,
      installer_asset: installerAssetName(LATEST),
      installer_size: 120 * MiB,
      can_install: true,
      install_mode: "system",
      install_pending: false,
      deferred_source: null,
    });
    expect(s.last_check_at).toBe(new Date(f.clock.now).toISOString());
    // persisted into settings.updates.last_check_at
    expect(f.settings.value.updates.last_check_at).toBe(s.last_check_at);
  });

  it("sends no cookies, no auth tokens and no machine identifiers – only UA, Accept and the ETag", async () => {
    const f = makeService();
    await f.service.check();
    await f.service.check();
    expect(f.github.calls).toHaveLength(2);
    for (const call of f.github.calls) {
      expect(call.url).toBe("https://api.github.com/repos/toeck98/QouchPotato/releases/latest");
      expect(call.init.method).toBe("GET");
      expect(call.init.credentials).toBe("omit");
      expect(call.init.redirect).toBe("error");
      const names = Object.keys(call.init.headers).map((h) => h.toLowerCase());
      expect(names).not.toContain("authorization");
      expect(names).not.toContain("cookie");
      expect(call.init.headers["User-Agent"]).toBe(`QouchPotato/${CURRENT}`);
      expect(call.init.headers["Accept"]).toBe("application/vnd.github+json");
      expect(JSON.stringify(call)).not.toContain(String(process.pid));
    }
    expect(Object.keys(f.github.calls[0]!.init.headers).sort()).toEqual(["Accept", "User-Agent"]);
    expect(Object.keys(f.github.calls[1]!.init.headers).sort()).toEqual(["Accept", "If-None-Match", "User-Agent"]);
    expect(f.github.calls[1]!.init.headers["If-None-Match"]).toBe('"etag-1"');
  });

  it("keeps the cached release on 304 Not Modified", async () => {
    const f = makeService();
    await f.service.check();
    f.github.reply = { status: 304 };
    const s = await f.service.check();
    expect(s).toMatchObject({ state: "available", latest_version: LATEST, can_install: true });
  });

  it("drafts / pre-releases / no releases: latest_version stays null (HA shows unknown)", async () => {
    for (const reply of [
      { status: 200, body: release({ draft: true }) },
      { status: 200, body: release({ prerelease: true }) },
      { status: 404, body: { message: "Not Found" } },
    ]) {
      const f = makeService();
      f.github.reply = reply;
      const s = await f.service.check();
      expect(s.latest_version).toBeNull();
      expect(s.state).toBe("up_to_date");
      expect(s.can_install).toBe(false);
    }
  });

  it("a non-SemVer tag or a failed request is 'failed' with latest_version null, never a fake up-to-date", async () => {
    const f = makeService();
    f.github.reply = { status: 200, body: release({ tag_name: "v1.0.0-rc.1" }) };
    let s = await f.service.check();
    expect(s).toMatchObject({ state: "failed", latest_version: null, can_install: false });
    expect(s.reason).toContain("Versionsnummer");

    const g = makeService();
    g.github.reply = new Error("getaddrinfo ENOTFOUND api.github.com");
    s = await g.service.check();
    expect(s).toMatchObject({ state: "failed", latest_version: null, last_check_at: null });

    const h = makeService();
    h.github.reply = { status: 403, body: {} };
    expect((await h.service.check()).reason).toContain("Anfragelimit");
  });

  it("same or older version: up_to_date with the known latest version", async () => {
    const f = makeService();
    f.github.reply = { status: 200, body: release({ tag_name: `v${CURRENT}` }) };
    expect(await f.service.check()).toMatchObject({ state: "up_to_date", latest_version: CURRENT, can_install: false });
  });

  it("missing installer asset: available but not installable", async () => {
    const f = makeService();
    f.github.reply = { status: 200, body: release({ assets: [{ name: "SHA256SUMS.txt", size: 1 }] }) };
    const s = await f.service.check();
    expect(s).toMatchObject({ state: "available", installer_asset: null, can_install: false });
    expect(s.reason).toBe(UPDATE_REASONS.noInstaller);
    await expect(f.service.install("launcher")).rejects.toMatchObject({ code: "unsupported", status: 409 });
    expect(f.broker.requestUpdateApply).not.toHaveBeenCalled();
  });

  it("dev / simulate / policy disabled are unsupported and never touch the network", async () => {
    for (const over of [{ installMode: "dev" as const }, { simulate: true }, { policy: "disabled" as const }]) {
      const f = makeService(over);
      await f.service.start();
      const s = await f.service.check();
      expect(s).toMatchObject({ state: "unsupported", can_install: false, latest_version: null });
      await expect(f.service.install("launcher")).rejects.toMatchObject({ code: "unsupported" });
      expect(f.github.calls).toHaveLength(0);
      f.service.stop();
    }
  });

  it("check_only checks and reports but never installs", async () => {
    const f = makeService({ policy: "check_only" }, { auto_install: true });
    const s = await f.service.check();
    expect(s).toMatchObject({ state: "available", can_install: false, reason: UPDATE_REASONS.checkOnly });
    await expect(f.service.install("launcher")).rejects.toMatchObject({ code: "check_only" });
    expect(f.broker.requestUpdateApply).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Schedule (fake timers)
// ---------------------------------------------------------------------------

describe("UpdateService: schedule", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-23T12:00:00Z"));
  });

  it("first check ~2 min after start with ±30 s jitter", async () => {
    for (const [random, dueMs] of [
      [0, 90_000],
      [0.5, 120_000],
      [0.999_999, 150_000],
    ] as const) {
      const f = makeService({ random: () => random }, {}, { fakeClock: false });
      await f.service.start();
      await vi.advanceTimersByTimeAsync(dueMs - 1);
      expect(f.github.calls).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.github.calls).toHaveLength(1);
      f.service.stop();
    }
  });

  it("repeats every check_interval_hours and reloads the interval live on a settings patch", async () => {
    const f = makeService({}, { check_interval_hours: 24 }, { fakeClock: false });
    await f.service.start();
    await vi.advanceTimersByTimeAsync(2 * MIN);
    expect(f.github.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(24 * HOUR - 1);
    expect(f.github.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.github.calls).toHaveLength(2);

    // PATCH /api/v1/settings { updates: { check_interval_hours: 1 } } – no restart needed.
    await vi.advanceTimersByTimeAsync(30 * MIN);
    await f.settings.patch({ updates: { check_interval_hours: 1 } });
    await vi.advanceTimersByTimeAsync(30 * MIN - 1);
    expect(f.github.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.github.calls).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(f.github.calls).toHaveLength(4);

    // auto_check off stops the schedule, on again resumes it.
    await f.settings.patch({ updates: { auto_check: false } });
    await vi.advanceTimersByTimeAsync(10 * HOUR);
    expect(f.github.calls).toHaveLength(4);
    await f.settings.patch({ updates: { auto_check: true } });
    await vi.advanceTimersByTimeAsync(1);
    expect(f.github.calls).toHaveLength(5); // overdue → checks right away
    f.service.stop();
  });

  it("auto_check off: no scheduled checks at all (manual checks still work)", async () => {
    const f = makeService({}, { auto_check: false }, { fakeClock: false });
    await f.service.start();
    await vi.advanceTimersByTimeAsync(48 * HOUR);
    expect(f.github.calls).toHaveLength(0);
    await f.service.check();
    expect(f.github.calls).toHaveLength(1);
    f.service.stop();
  });

  it("waiting_idle retries every 5 minutes and installs once the box is idle", async () => {
    // Idle threshold 10 min: the tracker has seen no input since start (T0).
    const f = makeService({}, { auto_install: true, idle_minutes: 10 }, { fakeClock: false });
    f.activity.hard.foreground_media = true;
    await f.service.start();
    await vi.advanceTimersByTimeAsync(2 * MIN);
    let s = f.service.status();
    expect(s).toMatchObject({
      state: "waiting_idle",
      reason: "Wiedergabe läuft",
      install_pending: true,
      deferred_source: "auto",
    });
    await vi.advanceTimersByTimeAsync(5 * MIN); // T0 + 7 min: still playing
    expect(f.broker.requestUpdateApply).not.toHaveBeenCalled();

    f.activity.hard.foreground_media = false;
    await vi.advanceTimersByTimeAsync(5 * MIN); // T0 + 12 min: idle 12 min ≥ 10 min
    expect(f.broker.requestUpdateApply).toHaveBeenCalledWith({ version: LATEST, pid: 4242 });
    s = f.service.status();
    expect(s).toMatchObject({ install_pending: false, can_install: false });
    await vi.waitFor(() => expect(f.shutdown).toHaveBeenCalledTimes(1));
    expect(f.service.status().state).toBe("installing");
    f.service.stop();
  });

  it("deferred manual installs retry every 5 minutes as well", async () => {
    const f = makeService({}, {}, { fakeClock: false });
    f.activity.hard.pairing = true;
    await f.service.check();
    await expect(f.service.install("ha")).resolves.toEqual({ status: "deferred" });
    expect(f.service.status()).toMatchObject({ state: "deferred", reason: "Gerätekopplung läuft" });
    f.activity.hard.pairing = false; // pairing ended without a state change event
    await vi.advanceTimersByTimeAsync(5 * MIN - 1);
    expect(f.broker.requestUpdateApply).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.broker.requestUpdateApply).toHaveBeenCalledTimes(1);
    f.service.stop();
  });
});

// ---------------------------------------------------------------------------
// IdleGate matrix
// ---------------------------------------------------------------------------

describe("IdleGate", () => {
  type Row = {
    name: string;
    setup: (ctx: {
      hard: Partial<Record<HardInhibitor, boolean>>;
      tracker: ActivityTracker;
      clock: { now: number };
      gate: { startedAt: number; free: number | null; blocked: Set<string> };
    }) => void;
    mode?: "auto" | "manual";
    blocker: string | null;
    reason?: string;
  };

  const rows: Row[] = [
    { name: "nothing blocks", setup: () => {}, blocker: null },
    {
      name: "active_app",
      setup: ({ hard }) => (hard.active_app_not_launcher = true),
      blocker: "active_app_not_launcher",
      reason: "Eine App ist geöffnet",
    },
    {
      name: "gaming (wins over active app)",
      setup: ({ hard }) => {
        hard.active_app_not_launcher = true;
        hard.gaming = true;
      },
      blocker: "gaming",
      reason: "Spiel läuft",
    },
    {
      name: "media",
      setup: ({ hard }) => (hard.foreground_media = true),
      blocker: "foreground_media",
      reason: "Wiedergabe läuft",
    },
    { name: "pairing", setup: ({ hard }) => (hard.pairing = true), blocker: "pairing", reason: "Gerätekopplung läuft" },
    {
      name: "uptime < 10 min",
      setup: ({ gate, clock }) => (gate.startedAt = clock.now - 9 * MIN),
      blocker: "uptime",
      reason: "Mindestlaufzeit nicht erreicht",
    },
    {
      name: "low disk",
      setup: ({ gate }) => (gate.free = requiredFreeBytes(100 * MiB) - 1),
      blocker: "disk",
      reason: "Zu wenig freier Speicherplatz",
    },
    {
      name: "blocklist",
      setup: ({ gate }) => gate.blocked.add(LATEST),
      blocker: "blocklist",
      reason: UPDATE_REASONS.blocklist,
    },
    {
      name: "idle < threshold",
      setup: ({ tracker, clock }) => tracker.recordActivity("ui", clock.now - 29 * MIN),
      blocker: "idle",
      reason: "Nicht lange genug im Leerlauf",
    },
    {
      name: "soft inhibitor (preview playing, not expired)",
      setup: ({ tracker, clock }) => tracker.setSoftInhibitor("preview_playing", true, "trailer", clock.now - MIN),
      blocker: "preview_playing",
      reason: "Vorschau läuft",
    },
    {
      name: "expired soft inhibitor no longer blocks",
      setup: ({ tracker, clock }) => tracker.setSoftInhibitor("cinema_mode", true, "x", clock.now - 6 * MIN),
      blocker: null,
    },
    { name: "unknown free disk space degrades to 'ok'", setup: ({ gate }) => (gate.free = null), blocker: null },
    {
      name: "exactly the required disk space is enough",
      setup: ({ gate }) => (gate.free = requiredFreeBytes(100 * MiB)),
      blocker: null,
    },
    // manual (remote / HA) requests: only blocking activity, no idle-timeout, no uptime
    {
      name: "manual: recent activity does not defer",
      mode: "manual",
      setup: ({ tracker, clock }) => tracker.recordActivity("ui", clock.now - 1000),
      blocker: null,
    },
    {
      name: "manual: uptime does not defer",
      mode: "manual",
      setup: ({ gate, clock }) => (gate.startedAt = clock.now - MIN),
      blocker: null,
    },
    {
      name: "manual: media defers",
      mode: "manual",
      setup: ({ hard }) => (hard.foreground_media = true),
      blocker: "foreground_media",
    },
    { name: "manual: game defers", mode: "manual", setup: ({ hard }) => (hard.gaming = true), blocker: "gaming" },
    {
      name: "manual: TV standby does not defer",
      mode: "manual",
      setup: ({ tracker }) => tracker.setInhibitor("tv_standby", true),
      blocker: null,
    },
    {
      name: "auto: TV standby blocks (ActivityTracker hard inhibitor)",
      setup: ({ tracker }) => tracker.setInhibitor("tv_standby", true),
      blocker: "tv_standby",
    },
  ];

  it.each(rows)("$name", async (row) => {
    const clock = { now: Date.parse("2026-12-23T03:00:00Z") };
    const { tracker, hard } = makeActivity(() => clock.now);
    clock.now += 2 * HOUR;
    const gateCfg = { startedAt: clock.now - 3 * HOUR, free: (100 * GiB) as number | null, blocked: new Set<string>() };
    row.setup({ hard, tracker, clock, gate: gateCfg });
    const gate = new IdleGate({
      activity: tracker,
      startedAt: gateCfg.startedAt,
      now: () => clock.now,
      diskDir: dir,
      getFreeDiskBytes: async () => gateCfg.free,
    });
    const check: IdleGateCheck = {
      mode: row.mode ?? "auto",
      idleThresholdMs: 30 * MIN,
      targetVersion: LATEST,
      installerSize: 100 * MiB,
      blocked: gateCfg.blocked,
    };
    const r = await gate.evaluate(check);
    expect(r.blocker).toBe(row.blocker);
    expect(r.ok).toBe(row.blocker === null);
    if (row.reason) expect(r.reason).toBe(row.reason);
  });

  it("disk requirement: 3 × installer (default 150 MiB) + 1 GiB; a throwing probe degrades to 'ok'", async () => {
    expect(requiredFreeBytes(null)).toBe(3 * 150 * MiB + GiB);
    expect(requiredFreeBytes(200 * MiB)).toBe(600 * MiB + GiB);
    const clock = { now: 10 * HOUR };
    const { tracker } = makeActivity(() => clock.now);
    clock.now += 5 * HOUR;
    const gate = new IdleGate({
      activity: tracker,
      startedAt: 0,
      now: () => clock.now,
      diskDir: dir,
      getFreeDiskBytes: async () => {
        throw new Error("statfs unsupported");
      },
    });
    const r = await gate.evaluate({
      mode: "auto",
      idleThresholdMs: MIN,
      targetVersion: LATEST,
      installerSize: null,
      blocked: new Set(),
    });
    expect(r.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Manual triggers
// ---------------------------------------------------------------------------

describe("UpdateService: manual install semantics", () => {
  it("launcher installs immediately even while something plays", async () => {
    const f = makeService();
    f.activity.hard.foreground_media = true;
    await expect(f.service.install("launcher")).resolves.toEqual({ status: "started" });
    expect(f.github.calls).toHaveLength(1); // checked first, since nothing was known yet
    expect(f.broker.requestUpdateApply).toHaveBeenCalledWith({ version: LATEST, pid: 4242 });
    expect(f.service.status()).toMatchObject({ state: "downloading", can_install: false });
    await vi.waitFor(() => expect(f.shutdown).toHaveBeenCalledTimes(1));
    expect(f.service.status().state).toBe("installing");
    // nothing can be cancelled or started twice once the updater runs
    expect(() => f.service.cancel()).toThrow(expect.objectContaining({ code: "in_progress" }));
    await expect(f.service.install("launcher")).rejects.toMatchObject({ code: "in_progress" });
    expect(await f.service.check()).toMatchObject({ state: "installing" });
    expect(f.github.calls).toHaveLength(1);
  });

  it.each(["remote", "ha"] as const)("%s defers while busy and runs as soon as the activity ends", async (source) => {
    const f = makeService();
    f.activity.hard.gaming = true;
    await f.service.check();
    await expect(f.service.install(source)).resolves.toEqual({ status: "deferred" });
    expect(f.service.status()).toMatchObject({
      state: "deferred",
      deferred_source: source,
      install_pending: true,
      reason: "Spiel läuft",
    });
    expect(f.broker.requestUpdateApply).not.toHaveBeenCalled();

    await f.service.reevaluate(); // still gaming
    expect(f.broker.requestUpdateApply).not.toHaveBeenCalled();

    // The game ended a moment ago – a deferred manual request does NOT wait for the 30 min idle timeout.
    f.activity.hard.gaming = false;
    f.activity.tracker.recordActivity("ui", f.clock.now - 1000);
    await f.service.reevaluate();
    expect(f.broker.requestUpdateApply).toHaveBeenCalledWith({ version: LATEST, pid: 4242 });
    await vi.waitFor(() => expect(f.shutdown).toHaveBeenCalledTimes(1));
    f.service.stop();
  });

  it("cancel() drops a deferred install; nothing runs when the activity ends", async () => {
    const f = makeService();
    f.activity.hard.foreground_media = true;
    await f.service.check();
    await f.service.install("remote");
    expect(f.service.cancel()).toEqual({ cancelled: true });
    expect(f.service.status()).toMatchObject({ state: "available", install_pending: false, deferred_source: null });
    f.activity.hard.foreground_media = false;
    await f.service.reevaluate();
    expect(f.broker.requestUpdateApply).not.toHaveBeenCalled();
    expect(f.service.cancel()).toEqual({ cancelled: false });
  });

  it("cancelling an automatic install keeps it from re-arming for the same version", async () => {
    const f = makeService({}, { auto_install: true });
    f.activity.hard.foreground_media = true;
    await f.service.check();
    expect(f.service.status().state).toBe("waiting_idle");
    expect(f.service.cancel()).toEqual({ cancelled: true });
    await f.service.check();
    expect(f.service.status()).toMatchObject({ state: "available", install_pending: false });
    f.service.stop();
  });

  it("409 errors: up_to_date, blocked_version, insufficient_disk, unsupported without broker", async () => {
    const upToDate = makeService();
    upToDate.github.reply = { status: 200, body: release({ tag_name: `v${CURRENT}` }) };
    await expect(upToDate.service.install("remote")).rejects.toMatchObject({ code: "up_to_date", status: 409 });

    const lowDisk = makeService();
    lowDisk.disk.free = GiB;
    await expect(lowDisk.service.install("launcher")).rejects.toMatchObject({ code: "insufficient_disk" });
    await expect(lowDisk.service.install("ha")).rejects.toMatchObject({ code: "insufficient_disk" });

    const noBroker = makeService({ broker: null });
    expect((await noBroker.service.check()).can_install).toBe(false);
    await expect(noBroker.service.install("launcher")).rejects.toMatchObject({ code: "unsupported" });

    writeFileSync(
      path.join(dir, "updates", "blocklist.json"),
      JSON.stringify({ schema_version: 1, versions: [{ version: LATEST, reason: "rolled_back" }] }),
    );
    const blocked = makeService({}, { auto_install: true });
    await blocked.service.start();
    const s = await blocked.service.check();
    expect(s).toMatchObject({
      state: "available",
      can_install: false,
      blocked_versions: [LATEST],
      install_pending: false,
    });
    await expect(blocked.service.install("launcher")).rejects.toMatchObject({ code: "blocked_version" });
    expect(blocked.broker.requestUpdateApply).not.toHaveBeenCalled();
    blocked.service.stop();
  });

  it("a failed handoff is reported (502 handoff_failed) and leaves the daemon running", async () => {
    const f = makeService();
    f.broker.requestUpdateApply.mockRejectedValueOnce(
      Object.assign(new Error("pipe not found"), { code: "unavailable" }),
    );
    await expect(f.service.install("launcher")).rejects.toMatchObject({ code: "handoff_failed", status: 502 });
    expect(f.service.status()).toMatchObject({ state: "failed", can_install: true });
    expect(f.service.status().reason).toContain("pipe not found");
    await flushTimers();
    expect(f.shutdown).not.toHaveBeenCalled();
  });

  it("user mode copies qp-updater.exe into updates/run/<uuid>/ and starts it outside the helper's job", async () => {
    const appBin = path.join(dir, "app", "bin");
    mkdirSync(appBin, { recursive: true });
    writeFileSync(path.join(appBin, "qp-updater.exe"), "MZ-updater");
    const launchBreakaway = vi.fn(async () => ({ pid: 77, mode: "breakaway" as const }));
    const f = makeService({ installMode: "user", broker: null, winHelper: { launchBreakaway }, newId: () => "run-1" });
    await f.service.install("launcher");
    const runDir = path.join(dir, "updates", "run", "run-1");
    const exe = path.join(runDir, "qp-updater.exe");
    expect(readFileSync(exe, "utf8")).toBe("MZ-updater");
    expect(launchBreakaway).toHaveBeenCalledWith({
      executable: exe,
      args: ["install", "--install-dir", path.join(dir, "app"), "--target", LATEST, "--pid", "4242"],
      cwd: runDir,
    });
    const { executable } = (launchBreakaway.mock.calls[0] as unknown as [{ executable: string }])[0];
    expect(executable.startsWith(path.join(dir, "app"))).toBe(false); // never runs from {app}
    expect(f.broker.requestUpdateApply).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Handoff: the daemon only stops once the updater has verified the release
// ---------------------------------------------------------------------------

describe("UpdateService: updater handoff", () => {
  const report = (f: Fixture, state: string, over: { version?: string; at?: number; message?: string } = {}) =>
    writeUpdaterStatus(path.join(dir, "updates"), { state, version: LATEST, at: f.clock.now, ...over });
  const state = (f: Fixture) => f.service.status().state;

  it("keeps running while the updater downloads and verifies, and stops on waiting_for_exit", async () => {
    const f = makeService();
    f.updater.state = "downloading";
    await f.service.install("launcher");
    await vi.waitFor(() => expect(f.service.status().reason).toBe(UPDATE_REASONS.downloading));
    report(f, "verifying");
    await vi.waitFor(() => expect(state(f)).toBe("verifying"));
    await flushTimers();
    expect(f.shutdown).not.toHaveBeenCalled();
    expect(() => f.service.cancel()).toThrow(expect.objectContaining({ code: "in_progress" }));

    report(f, "waiting_for_exit");
    await vi.waitFor(() => expect(f.shutdown).toHaveBeenCalledTimes(1));
    expect(f.service.status()).toMatchObject({ state: "installing", reason: UPDATE_REASONS.handedOff });
  });

  it("a failed verification is reported with its reason and leaves the daemon running", async () => {
    const f = makeService();
    f.updater.state = "downloading";
    await f.service.install("launcher");
    const message = "Signature check of SHA256SUMS.txt (v0.9.0) failed: the signature does not match.";
    writeFileSync(
      path.join(dir, "updates", "last-result.json"),
      JSON.stringify({
        schema_version: 1,
        result: "failed",
        from_version: CURRENT,
        to_version: LATEST,
        finished_at: new Date(f.clock.now).toISOString(),
        failure: "SignatureInvalid",
        message,
      }),
    );
    report(f, "failed", { message });

    await vi.waitFor(() => expect(state(f)).toBe("failed"));
    expect(f.service.status()).toMatchObject({
      reason: `Signaturprüfung fehlgeschlagen: ${message}`,
      can_install: true,
      last_result: { result: "failed", failure: "SignatureInvalid" },
    });
    await flushTimers();
    expect(f.shutdown).not.toHaveBeenCalled();
    f.service.stop();
  });

  it("ignores the status of an earlier run or another version and reports a silent updater", async () => {
    const f = makeService();
    f.updater.state = null;
    report(f, "waiting_for_exit", { at: f.clock.now - HOUR });
    await f.service.install("launcher");
    await flushTimers();
    report(f, "waiting_for_exit", { version: "0.8.0" });
    await flushTimers();
    expect(state(f)).toBe("downloading");

    f.clock.now += 2 * MIN;
    await vi.waitFor(() => expect(state(f)).toBe("failed"));
    expect(f.service.status().reason).toBe(UPDATE_REASONS.noUpdaterResponse);
    expect(f.shutdown).not.toHaveBeenCalled();
    f.service.stop();
  });

  it("gives up on an updater that never finishes", async () => {
    const f = makeService();
    f.updater.state = "downloading";
    await f.service.install("launcher");
    await vi.waitFor(() => expect(f.service.status().reason).toBe(UPDATE_REASONS.downloading));
    f.clock.now += 61 * MIN;
    await vi.waitFor(() => expect(state(f)).toBe("failed"));
    expect(f.service.status().reason).toBe(UPDATE_REASONS.handoffTimeout);
    expect(f.shutdown).not.toHaveBeenCalled();
    f.service.stop();
  });

  describe("update screen", () => {
    const fakeScreen = () => ({ show: vi.fn(async () => {}), keepAlive: vi.fn(), fail: vi.fn(), close: vi.fn() });

    it("is up from the start of the download until the daemon hands over", async () => {
      const screen = fakeScreen();
      const f = makeService({ screen });
      f.updater.state = "downloading";
      await f.service.install("launcher");
      expect(screen.show).toHaveBeenCalledWith(LATEST);
      await vi.waitFor(() => expect(screen.keepAlive).toHaveBeenCalled());
      expect(f.shutdown).not.toHaveBeenCalled();

      report(f, "waiting_for_exit");
      await vi.waitFor(() => expect(f.shutdown).toHaveBeenCalledTimes(1));
      expect(screen.show.mock.invocationCallOrder.at(-1)).toBeLessThan(f.shutdown.mock.invocationCallOrder[0]!);
      f.service.stop(); // the daemon stopping for the install leaves the screen up
      expect(screen.close).not.toHaveBeenCalled();
      expect(screen.fail).not.toHaveBeenCalled();
    });

    it("shows why the update did not go on", async () => {
      const screen = fakeScreen();
      const f = makeService({ screen });
      f.updater.state = "downloading";
      await f.service.install("launcher");
      report(f, "failed", { message: "HTTP 404" });
      await vi.waitFor(() => expect(state(f)).toBe("failed"));
      expect(screen.fail).toHaveBeenCalledWith(f.service.status().reason);
      f.service.stop();
    });

    it("gets out of the way of a film started during a remote install", async () => {
      const screen = fakeScreen();
      const f = makeService({ screen });
      f.updater.state = "downloading";
      await f.service.install("remote");
      f.activity.hard.foreground_media = true;
      await vi.waitFor(() => expect(screen.close).toHaveBeenCalled());
      expect(state(f)).toBe("downloading");
      f.service.stop();
    });

    it("goes away when the daemon stops while the updater still downloads", async () => {
      const screen = fakeScreen();
      const f = makeService({ screen });
      f.updater.state = "downloading";
      await f.service.install("launcher");
      f.service.stop();
      expect(screen.close).toHaveBeenCalledTimes(1);
    });
  });

  it("does not stop for a remote install if playback started during the download", async () => {
    const f = makeService();
    f.updater.state = "downloading";
    await f.service.install("remote");
    f.activity.hard.foreground_media = true;
    report(f, "waiting_for_exit");

    await vi.waitFor(() => expect(state(f)).toBe("deferred"));
    expect(f.service.status()).toMatchObject({ reason: "Wiedergabe läuft", deferred_source: "remote" });
    expect(f.shutdown).not.toHaveBeenCalled();

    f.activity.hard.foreground_media = false;
    await f.service.reevaluate(); // the broker would refuse another run this soon
    expect(f.broker.requestUpdateApply).toHaveBeenCalledTimes(1);

    f.clock.now += 11 * MIN;
    f.updater.state = "waiting_for_exit";
    await f.service.reevaluate();
    expect(f.broker.requestUpdateApply).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(f.shutdown).toHaveBeenCalledTimes(1));
    f.service.stop();
  });

  it("a release check that was still running does not overwrite the updater's progress", async () => {
    const f = makeService();
    f.updater.state = "downloading";
    await f.service.check();
    const inflight = f.service.check();
    const install = f.service.install("launcher");
    await Promise.all([inflight, install]);
    await vi.waitFor(() => expect(f.service.status().reason).toBe(UPDATE_REASONS.downloading));
    expect(state(f)).toBe("downloading");
    f.service.stop();
  });

  it("stop() ends following the updater", async () => {
    const f = makeService();
    f.updater.state = "downloading";
    await f.service.install("launcher");
    f.service.stop();
    report(f, "waiting_for_exit");
    await flushTimers();
    expect(f.shutdown).not.toHaveBeenCalled();
  });

  it("a release without SHA256SUMS.sig is never handed to the updater", async () => {
    const f = makeService({}, { auto_install: true });
    f.github.reply = {
      status: 200,
      body: release({
        assets: [
          { name: installerAssetName(LATEST), size: MiB },
          { name: "SHA256SUMS.txt", size: 400 },
        ],
      }),
    };
    expect(await f.service.check()).toMatchObject({
      state: "available",
      reason: UPDATE_REASONS.unsigned,
      can_install: false,
      install_pending: false,
    });
    await expect(f.service.install("launcher")).rejects.toMatchObject({ code: "unsupported" });
    expect(f.broker.requestUpdateApply).not.toHaveBeenCalled();
    f.service.stop();
  });
});

// ---------------------------------------------------------------------------
// Startup reconciliation
// ---------------------------------------------------------------------------

describe("UpdateService: startup files", () => {
  const write = (name: string, content: string) => writeFileSync(path.join(dir, "updates", name), content);

  it("loads last-result.json and blocklist.json (normalised, deduplicated)", async () => {
    write(
      "last-result.json",
      `﻿${JSON.stringify({
        schema_version: 1,
        result: "rolled_back",
        from_version: "0.2.6",
        to_version: "v0.2.8",
        finished_at: "2026-12-23T11:00:00Z",
        failure: "InstallerFailed",
        message: "Installer exit code 2",
      })}`,
    );
    write(
      "blocklist.json",
      JSON.stringify({ versions: [{ version: "0.2.8" }, "v0.2.8", "not-a-version", { version: "1.0.0" }] }),
    );
    const f = makeService();
    await f.service.start();
    const s = f.service.status();
    expect(s.last_result).toEqual({
      result: "rolled_back",
      from_version: "0.2.6",
      to_version: "0.2.8",
      finished_at: "2026-12-23T11:00:00Z",
      failure: "InstallerFailed",
      message: "Installer exit code 2",
    });
    expect(s.blocked_versions).toEqual(["0.2.8", "1.0.0"]);
    expect(s.state).toBe("rolled_back"); // recent: visible until the next check
    expect(f.statuses.at(-1)).toEqual(s);
    f.service.stop();
  });

  it("tolerates missing and corrupt files without blocking the start", async () => {
    const warn = vi.fn();
    write("last-result.json", "{ this is not json");
    write("blocklist.json", JSON.stringify({ versions: "nope" }));
    write("status.json", "\u0000\u0001");
    const f = makeService({ log: { info() {}, warn } });
    await expect(f.service.start()).resolves.toBeUndefined();
    expect(f.service.status()).toMatchObject({ state: "idle", last_result: null, blocked_versions: [] });
    expect(warn).toHaveBeenCalled();
    f.service.stop();

    rmSync(path.join(dir, "updates"), { recursive: true, force: true });
    const g = makeService();
    await g.service.start();
    expect(g.service.status()).toMatchObject({ state: "idle", last_result: null });
    g.service.stop();
  });

  it("a fresh status.json of a running updater blocks new installs; a stale one is ignored", async () => {
    const f = makeService();
    write(
      "status.json",
      JSON.stringify({
        state: "downloading",
        target_version: LATEST,
        updated_at: new Date(f.clock.now - MIN).toISOString(),
      }),
    );
    await f.service.start();
    expect(f.service.status()).toMatchObject({ state: "downloading", can_install: false });
    await expect(f.service.install("launcher")).rejects.toMatchObject({ code: "in_progress" });
    f.service.stop();

    const g = makeService();
    write(
      "status.json",
      JSON.stringify({
        state: "installing",
        target_version: LATEST,
        updated_at: new Date(g.clock.now - 2 * HOUR).toISOString(),
      }),
    );
    await g.service.start();
    expect(g.service.status().state).toBe("idle");
    g.service.stop();
  });

  it("parsers reject garbage", () => {
    expect(parseLastResultFile({ result: "exploded" })).toBeNull();
    expect(parseLastResultFile("x")).toBeNull();
    expect(parseBlocklistFile({ versions: [1, 2] })).toBeNull();
    expect(parseBlocklistFile({})).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// REST + WebSocket v2
// ---------------------------------------------------------------------------

function apiDeps(state: StateStore, updates: UpdateService | undefined, activity?: ActivityTracker) {
  return {
    state,
    apps: { launch: vi.fn(async (app: string) => ({ app, started: true, focused: true, pid: 1 })) },
    input: { routeKey: vi.fn(), sendText: vi.fn() },
    vpn: { connect: vi.fn(), disconnect: vi.fn() },
    ambilight: { enabled: true, applyState: vi.fn(async () => null), handleTvStandby: vi.fn(), handleTvWake: vi.fn() },
    cec: { powerOnTv: vi.fn(() => true), standbyTv: vi.fn(() => true) },
    power: { suspend: vi.fn(), reboot: vi.fn(), poweroff: vi.fn() },
    identity: { instanceId: "11111111-2222-4333-8444-555555555555", installMode: "system" as const },
    ...(activity ? { activity } : {}),
    ...(updates ? { updates } : {}),
  } as unknown as DaemonApiDeps;
}

async function pair(api: DaemonApiServer, role: "device" | "ha"): Promise<string> {
  const start = await api.app.inject({ method: "POST", url: "/api/v1/pairing/start", headers: AUTH });
  const res = await api.app.inject({
    method: "POST",
    url: "/api/v1/pairing/complete",
    payload: { code: start.json().code, device_name: `test-${role}`, role },
  });
  expect(res.statusCode).toBe(201);
  return res.json().token as string;
}

describe("REST /api/v1/updates/*", () => {
  let api: DaemonApiServer;
  let f: Fixture;
  let state: StateStore;

  beforeEach(() => {
    state = new StateStore();
    f = makeService({ onStatus: (s) => state.setUpdates(s) });
    api = new DaemonApiServer({ server: { host: "127.0.0.1", port: 0, auth_token: TOKEN } }, apiDeps(state, f.service));
  });
  afterEach(async () => {
    f.service.stop();
    await api.close();
  });

  const post = (
    url: string,
    extra: { payload?: string; headers?: Record<string, string> } = {},
    headers: Record<string, string> = AUTH,
  ) =>
    api.app.inject({
      method: "POST",
      url,
      headers: { ...headers, ...extra.headers },
      ...(extra.payload !== undefined ? { payload: extra.payload } : {}),
    });

  it("GET status for master, device and ha (schema-valid); 401 without a token", async () => {
    const device = await pair(api, "device");
    const ha = await pair(api, "ha");
    for (const token of [TOKEN, device, ha]) {
      const res = await api.app.inject({
        method: "GET",
        url: "/api/v1/updates/status",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode).toBe(200);
      expect(updateStatusResponseSchema.parse(res.json()).updates.current_version).toBe(CURRENT);
    }
    expect((await api.app.inject({ method: "GET", url: "/api/v1/updates/status" })).statusCode).toBe(401);
  });

  it("role policy: every role holds the 'updates' permission for all four routes", () => {
    for (const [method, url] of [
      ["GET", "/api/v1/updates/status"],
      ["POST", "/api/v1/updates/check"],
      ["POST", "/api/v1/updates/install"],
      ["POST", "/api/v1/updates/cancel"],
    ] as const) {
      expect(routePermission(method, url)).toBe("updates");
      for (const role of ["master", "device", "ha"] as const) expect(roleAllows(role, "updates")).toBe(true);
    }
  });

  it.each(["/api/v1/updates/check", "/api/v1/updates/install", "/api/v1/updates/cancel"])(
    "%s rejects every non-empty body with 400",
    async (url) => {
      const bodies: { payload: string; type: string }[] = [
        { payload: JSON.stringify({ version: "9.9.9" }), type: "application/json" },
        { payload: JSON.stringify({ source: "launcher" }), type: "application/json" },
        { payload: JSON.stringify([]), type: "application/json" },
        { payload: "null", type: "application/json" },
        { payload: '"x"', type: "application/json" },
        { payload: "url=https://evil.example/setup.exe", type: "application/x-www-form-urlencoded" },
        { payload: "hello", type: "text/plain" },
      ];
      for (const b of bodies) {
        const res = await post(url, { payload: b.payload, headers: { "content-type": b.type } });
        expect(res.statusCode, `${b.type} ${b.payload}`).toBe(400);
      }
      expect(f.broker.requestUpdateApply).not.toHaveBeenCalled();
    },
  );

  it("check accepts an empty body / {} and is rate limited to 1 per minute", async () => {
    const first = await post("/api/v1/updates/check");
    expect(first.statusCode).toBe(200);
    expect(updateStatusResponseSchema.parse(first.json()).updates).toMatchObject({
      state: "available",
      latest_version: LATEST,
    });
    const second = await post("/api/v1/updates/check", {
      payload: "{}",
      headers: { "content-type": "application/json" },
    });
    expect(second.statusCode).toBe(429);
    expect(f.github.calls).toHaveLength(1);
  });

  it("an empty body with a JSON content type is treated as 'no body'", async () => {
    const res = await post("/api/v1/updates/cancel", { headers: { "content-type": "application/json" } });
    expect(res.statusCode).toBe(200);
    expect(updateCancelResponseSchema.parse(res.json()).cancelled).toBe(false);
  });

  it("install: device → 202 deferred while playing (header cannot escalate), master → 200 started", async () => {
    f.activity.hard.foreground_media = true;
    const device = await pair(api, "device");
    const deferred = await post(
      "/api/v1/updates/install",
      {},
      {
        authorization: `Bearer ${device}`,
        "x-qp-update-source": "launcher",
      },
    );
    expect(deferred.statusCode).toBe(202);
    expect(updateInstallResponseSchema.parse(deferred.json())).toMatchObject({
      ok: true,
      status: "deferred",
      updates: { state: "deferred", deferred_source: "remote", install_pending: true },
    });
    expect(state.getState().updates).toMatchObject({ state: "deferred" });

    const cancel = await post("/api/v1/updates/cancel");
    expect(cancel.statusCode).toBe(200);
    expect(cancel.json()).toMatchObject({ ok: true, cancelled: true, updates: { install_pending: false } });

    const started = await post("/api/v1/updates/install");
    expect(started.statusCode).toBe(200);
    expect(started.json()).toMatchObject({ ok: true, status: "started" });
    expect(f.broker.requestUpdateApply).toHaveBeenCalledTimes(1);

    const late = await post("/api/v1/updates/cancel");
    expect(late.statusCode).toBe(409);
    expect(late.json()).toMatchObject({ ok: false, error: "in_progress" });
  });

  it("ha token installs as 'ha'; a master may declare itself remote / ha but never more", async () => {
    expect(updateSourceFor("ha", "launcher")).toBe("ha");
    expect(updateSourceFor("device", "launcher")).toBe("remote");
    expect(updateSourceFor("master", undefined)).toBe("launcher");
    expect(updateSourceFor("master", "HA")).toBe("ha");
    expect(updateSourceFor("master", "other")).toBe("launcher");
    f.activity.hard.foreground_media = true;
    const ha = await pair(api, "ha");
    const res = await post("/api/v1/updates/install", {}, { authorization: `Bearer ${ha}` });
    expect(res.statusCode).toBe(202);
    expect(res.json().updates.deferred_source).toBe("ha");
  });

  it("maps service errors to 409 { error: <code> }", async () => {
    f.github.reply = { status: 200, body: release({ tag_name: `v${CURRENT}` }) };
    const res = await post("/api/v1/updates/install");
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ ok: false, error: "up_to_date" });
  });

  it("503 updates_unavailable without an update service", async () => {
    const bare = new DaemonApiServer(
      { server: { host: "127.0.0.1", port: 0, auth_token: TOKEN } },
      apiDeps(new StateStore(), undefined),
    );
    const res = await bare.app.inject({ method: "GET", url: "/api/v1/updates/status", headers: AUTH });
    expect(res.statusCode).toBe(503);
    await bare.close();
  });

  it("isEmptyBody accepts only nothing / {}", () => {
    expect(isEmptyBody(undefined)).toBe(true);
    expect(isEmptyBody("")).toBe(true);
    expect(isEmptyBody({})).toBe(true);
    for (const v of [null, [], { a: 1 }, "x", 0, false, Object.create(null)]) expect(isEmptyBody(v)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// WebSocket v2
// ---------------------------------------------------------------------------

interface Client {
  ws: WebSocket;
  send(msg: unknown): void;
  next(predicate?: (m: any) => boolean): Promise<any>;
}

function connect(url: string, token = TOKEN): Promise<Client> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } });
    const messages: any[] = [];
    const waiters: { pred: (m: any) => boolean; res: (m: any) => void }[] = [];
    ws.on("message", (d) => {
      const m = JSON.parse(d.toString());
      const w = waiters.findIndex((x) => x.pred(m));
      if (w >= 0) waiters.splice(w, 1)[0]!.res(m);
      else messages.push(m);
    });
    ws.on("error", reject);
    ws.on("open", () =>
      resolve({
        ws,
        send: (msg) => ws.send(JSON.stringify(msg)),
        next(pred = () => true) {
          const i = messages.findIndex(pred);
          if (i >= 0) return Promise.resolve(messages.splice(i, 1)[0]);
          return new Promise((res, rej) => {
            const t = setTimeout(() => rej(new Error("timeout waiting for ws message")), 3000);
            waiters.push({ pred, res: (m) => (clearTimeout(t), res(m)) });
          });
        },
      }),
    );
  });
}

describe("WebSocket v2 updates.* REQUESTs", () => {
  let api: DaemonApiServer;
  let f: Fixture;
  const sockets: WebSocket[] = [];

  beforeEach(() => {
    const state = new StateStore();
    f = makeService({
      onStatus: (s) => state.setUpdates(s),
      requestShutdown: async () => {
        await api.closeWithBye("update", { message: "QouchPotato wird aktualisiert", graceMs: 200 });
      },
    });
    api = new DaemonApiServer({ server: { host: "127.0.0.1", port: 0, auth_token: TOKEN } }, apiDeps(state, f.service));
  });
  afterEach(async () => {
    for (const ws of sockets.splice(0)) ws.terminate();
    f.service.stop();
    await api.close();
  });

  async function hello(kind: string, token = TOKEN): Promise<Client> {
    const info = api.address ?? (await api.start({ host: "127.0.0.1", port: 0 }));
    const c = await connect(`ws://127.0.0.1:${info.port}/ws`, token);
    sockets.push(c.ws);
    c.send({ type: "HELLO", protocol_version: 2, client_kind: kind });
    await c.next((m) => m.type === "HELLO_ACK");
    c.send({ type: "SUBSCRIBE", topics: ["state", "events"] });
    await c.next((m) => m.type === "SNAPSHOT");
    return c;
  }

  const request = async (c: Client, id: string, method: string, params?: unknown) => {
    c.send({ type: "REQUEST", id, method, ...(params !== undefined ? { params } : {}) });
    return c.next((m) => m.type === "RESPONSE" && m.id === id);
  };

  it("rejects any non-empty params and rate limits updates.check", async () => {
    const c = await hello("launcher");
    for (const [i, method] of ["updates.check", "updates.install", "updates.cancel"].entries()) {
      for (const [j, params] of [{ version: "1.0.0" }, [], "x", null, 1].entries()) {
        const r = await request(c, `bad-${i}-${j}`, method, params);
        expect(r.ok, `${method} ${JSON.stringify(params)}`).toBe(false);
        expect(r.error.code).toBe("validation_error");
      }
    }
    const ok = await request(c, "c1", "updates.check", {});
    expect(ok.ok).toBe(true);
    expect(updateStatusSchema.parse(ok.result)).toMatchObject({ latest_version: LATEST });
    const limited = await request(c, "c2", "updates.check");
    expect(limited.ok).toBe(false);
    expect(limited.error.code).toBe("rate_limited");
    expect(f.github.calls).toHaveLength(1);
    expect(f.broker.requestUpdateApply).not.toHaveBeenCalled();
  });

  it("ha client: install defers while playing, cancel works, state.updates is patched", async () => {
    f.activity.hard.foreground_media = true;
    await f.service.check();
    const ha = await pair(api, "ha");
    const c = await hello("ha", ha);
    const r = await request(c, "i1", "updates.install");
    expect(r).toMatchObject({ ok: true, result: { status: "deferred", updates: { deferred_source: "ha" } } });
    const patch = await c.next((m) => m.type === "PATCH" && JSON.stringify(m.ops).includes("deferred"));
    expect(patch.ops.length).toBeGreaterThan(0);
    const cancel = await request(c, "x1", "updates.cancel");
    expect(cancel).toMatchObject({ ok: true, result: { cancelled: true } });
  });

  it("a launcher install hands over and every v2 client gets BYE { reason: 'update' }", async () => {
    await f.service.check();
    const launcher = await hello("launcher");
    const remote = await pair(api, "device");
    const other = await hello("remote", remote);
    const resp = await request(launcher, "go", "updates.install");
    expect(resp).toMatchObject({ ok: true, result: { status: "started" } });
    expect(f.broker.requestUpdateApply).toHaveBeenCalledWith({ version: LATEST, pid: 4242 });
    for (const c of [launcher, other]) {
      expect(await c.next((m) => m.type === "BYE")).toEqual({
        type: "BYE",
        reason: "update",
        message: "QouchPotato wird aktualisiert",
      });
    }
  });
});

// ---------------------------------------------------------------------------
// createDaemon wiring
// ---------------------------------------------------------------------------

describe("createDaemon: self-update wiring (user mode, fake helper + GitHub)", () => {
  let daemon: QouchPotatoDaemon | null = null;
  afterEach(async () => {
    await daemon?.stop();
    daemon = null;
  });

  it("mirrors status into state.updates, installs via launchBreakaway, says BYE update and shuts down", async () => {
    const installDir = path.join(dir, "app");
    mkdirSync(path.join(installDir, "bin"), { recursive: true });
    writeFileSync(path.join(installDir, "bin", "qp-updater.exe"), "MZ");
    const github = new FakeGitHub();
    const launchBreakaway = vi.fn(async () => {
      writeUpdaterStatus(path.join(dir, "data", "updates"), {
        state: "waiting_for_exit",
        version: LATEST,
        at: Date.now(),
      });
      return { pid: 501, mode: "breakaway" as const };
    });
    const onUpdateShutdown = vi.fn();
    const base = loadConfig();
    daemon = createDaemon({
      config: {
        ...base,
        server: { ...base.server, host: "127.0.0.1", port: 0, auth_token: TOKEN },
        apps: { ...base.apps, launcher: { ...base.apps.launcher, auto_launch: false } },
      },
      simulate: true,
      installContext: resolveInstallContext({
        mode: "user",
        dataDir: path.join(dir, "data"),
        installDir,
        installJsonPath: null,
        env: {},
      }),
      env: {},
      staticUi: {},
      logger: { info() {}, warn() {}, error() {} },
      winHelper: { getIdleMs: async () => ({ supported: false }), launchBreakaway },
      // Exercise the real flow inside a simulated daemon: fake GitHub, plenty of disk, an old enough "start".
      updateOptions: {
        simulate: false,
        fetch: github.fetch,
        getFreeDiskBytes: async () => 500 * GiB,
        newId: () => "run-x",
        timing: { shutdownDelayMs: 0, handoffPollMs: 1 },
      },
      onUpdateShutdown,
    });
    const d = daemon;
    const info = await d.start();
    expect(d.state.getState().updates).toMatchObject({ state: "idle", install_mode: "user", latest_version: null });

    const check = await fetch(`${info.url}/api/v1/updates/check`, { method: "POST", headers: AUTH });
    expect(check.status).toBe(200);
    expect(d.state.getState().updates).toMatchObject({ state: "available", latest_version: LATEST, can_install: true });

    const c = await connect(`ws://127.0.0.1:${info.port}/ws`);
    c.send({ type: "HELLO", protocol_version: 2, client_kind: "launcher" });
    await c.next((m) => m.type === "HELLO_ACK");

    const install = await fetch(`${info.url}/api/v1/updates/install`, { method: "POST", headers: AUTH });
    expect(install.status).toBe(200);
    expect(await install.json()).toMatchObject({ ok: true, status: "started" });
    expect(await c.next((m) => m.type === "BYE")).toMatchObject({ reason: "update" });
    const runDir = path.join(dir, "data", "updates", "run", "run-x");
    expect(launchBreakaway).toHaveBeenCalledWith({
      executable: path.join(runDir, "qp-updater.exe"),
      args: ["install", "--install-dir", installDir, "--target", LATEST, "--pid", String(process.pid)],
      cwd: runDir,
    });
    await vi.waitFor(() => expect(onUpdateShutdown).toHaveBeenCalledTimes(1));
    c.ws.terminate();
  });
});

// ---------------------------------------------------------------------------
// misc
// ---------------------------------------------------------------------------

describe("StateStore.setUpdates", () => {
  it("adds / replaces state.updates and emits a diff only on change", () => {
    const store = new StateStore();
    const events: unknown[] = [];
    store.subscribe((e) => events.push(e.diff));
    expect(store.getState().updates).toBeUndefined();
    const f = makeService();
    const s = f.service.status();
    expect(store.setUpdates(s)).toEqual({ updates: s });
    expect(store.setUpdates(structuredClone(s))).toBeNull();
    expect(events).toHaveLength(1);
    expect(Object.isFrozen(store.getState().updates)).toBe(true);
    expect(existsSync(dir)).toBe(true);
  });
});
