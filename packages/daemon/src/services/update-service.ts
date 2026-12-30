import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import * as nodeFs from "node:fs/promises";
import path from "node:path";
import {
  type InstallMode,
  type LastUpdateResultDto,
  UPDATE_RESULTS,
  type UpdateDeferSource,
  type UpdateInstallError,
  type UpdatePolicy,
  type UpdateState,
  type UpdateStatusDto,
  type UpdateTriggerSource,
} from "@qouchpotato/protocol";
import { z } from "zod";
import { GITHUB_REPO_PATTERN } from "../config/schema.js";
import type { UpdateScreenControl } from "../core/update-screen.js";
import type { BrokerClient } from "../platform/broker-client.js";
import type { WinHelperClient } from "../platform/win-helper-client.js";
import type { ActivityTracker, HardInhibitor, SoftInhibitor } from "./activity-tracker.js";

/**
 * Self-update orchestration (PR 15).
 *
 * The daemon itself never downloads or runs an installer. It only
 * 1. checks `https://api.github.com/repos/<owner>/<repo>/releases/latest` (read-only, no cookies, no tokens, no
 *    machine identifiers; ETag aware) and reports the result as {@link UpdateStatusDto},
 * 2. decides *when* an install may start ({@link IdleGate}: no playback / app / game / pairing, idle long enough,
 *    uptime, free disk space, not blocklisted), and
 * 3. hands over to the native `qp-updater`: system installs ask the privileged broker (`update_apply`), which copies
 *    the updater into its protected staging directory and starts it detached; user installs copy the updater to
 *    `<dataDir>/updates/run/<uuid>/` and start it outside the helper's kill-on-close job (`launchBreakaway`).
 *    The daemon keeps running while the updater downloads and verifies, and follows `status.json`. Only when the
 *    updater reports `waiting_for_exit` it says `BYE { reason: "update" }` and shuts down so the updater can install;
 *    a failure before that is reported with its reason and changes nothing.
 *
 * The updater reports back through `<dataDir>/updates/{last-result,blocklist,status}.json`, which are read (and
 * tolerated when missing or corrupt) on the next start as well.
 */

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const UPDATE_CHECK_INITIAL_DELAY_MS = 120_000;
export const UPDATE_CHECK_JITTER_MS = 30_000;
/** Re-evaluation interval while an install is `waiting_idle` or `deferred`. */
export const UPDATE_RETRY_INTERVAL_MS = 300_000;
/** The IdleGate requires the daemon to run at least this long before an automatic install. */
export const UPDATE_MIN_UPTIME_MS = 600_000;
export const UPDATE_DEFAULT_INSTALLER_SIZE = 150 * 1024 * 1024;
export const UPDATE_DISK_RESERVE_BYTES = 1024 * 1024 * 1024;
export const MAX_RELEASE_NOTES_LENGTH = 20_000;
/** A `status.json` of a running updater older than this is considered stale. */
export const UPDATER_STATUS_MAX_AGE_MS = 30 * 60_000;
/** Pause between the updater's `waiting_for_exit` and the daemon shutdown (lets the status reach the clients). */
export const UPDATE_SHUTDOWN_DELAY_MS = 250;
/** How often `status.json` is read while the updater downloads and verifies. */
export const UPDATE_HANDOFF_POLL_MS = 1000;
/** An updater that wrote no status by then is considered not running. */
export const UPDATE_HANDOFF_START_TIMEOUT_MS = 90_000;
/** Upper bound for download + verification (slow connections included). */
export const UPDATE_HANDOFF_TIMEOUT_MS = 60 * 60_000;
/** The broker refuses a second update run within 10 minutes (`UpdateRunLauncherOptions.MinInterval`). */
export const UPDATE_HANDOFF_MIN_INTERVAL_MS = 11 * 60_000;
/** Updater states that mean: everything is verified, the daemon has to exit now. */
const UPDATER_READY_STATES: ReadonlySet<string> = new Set(["waiting_for_exit", "installing"]);
export const GITHUB_API_ORIGIN = "https://api.github.com";
export const UPDATE_FILES = Object.freeze({
  lastResult: "last-result.json",
  blocklist: "blocklist.json",
  status: "status.json",
  runDir: "run",
});
const MAX_STATE_FILE_BYTES = 1024 * 1024;
/** `qp-updater` and the daemon share the system clock; this only absorbs rounding. */
const UPDATE_CLOCK_TOLERANCE_MS = 2000;
const MAX_BLOCKED_VERSIONS = 1000;
const FETCH_TIMEOUT_MS = 20_000;

/** File name of the Windows installer the release pipeline attaches (`release.yml`). */
export function installerAssetName(version: string): string {
  return `QouchPotato-Setup-${version}-x64.exe`;
}
export const CHECKSUMS_ASSET_NAME = "SHA256SUMS.txt";
/** ECDSA P-256 signature of the checksum file; `qp-updater` installs nothing without it. */
export const SIGNATURE_ASSET_NAME = "SHA256SUMS.sig";

/** German texts for the `UpdateFailure` names `qp-updater` writes to `last-result.json`. */
const UPDATER_FAILURE_TEXTS: Readonly<Record<string, string>> = Object.freeze({
  SignatureInvalid: "Signaturprüfung fehlgeschlagen",
  ChecksumMismatch: "Prüfsumme des Installers stimmt nicht",
  ChecksumMissing: "Prüfsumme des Installers fehlt",
  ChecksumFileInvalid: "Prüfsummendatei ist fehlerhaft",
  DownloadFailed: "Download fehlgeschlagen",
  RedirectRejected: "Download-Adresse abgelehnt",
});

/** Short German texts shown by the UIs / Home Assistant. */
export const UPDATE_REASONS = Object.freeze({
  foreground_media: "Wiedergabe läuft",
  gaming: "Spiel läuft",
  active_app_not_launcher: "Eine App ist geöffnet",
  pairing: "Gerätekopplung läuft",
  steam_switch: "Steam wird gewechselt",
  manual: "Updates sind vorübergehend angehalten",
  tv_standby: "Fernseher im Standby",
  preview_playing: "Vorschau läuft",
  cinema_mode: "Kinomodus aktiv",
  idle: "Nicht lange genug im Leerlauf",
  uptime: "Mindestlaufzeit nicht erreicht",
  disk: "Zu wenig freier Speicherplatz",
  blocklist: "Version nach fehlgeschlagenem Update gesperrt",
  devMode: "In Entwicklungsinstallationen nicht verfügbar",
  simulate: "Im Simulationsmodus nicht verfügbar",
  disabled: "Updates sind deaktiviert",
  unknownVersion: "Installierte Version unbekannt",
  noRelease: "Noch keine stabile Veröffentlichung verfügbar",
  noInstaller: "Veröffentlichung enthält keinen Windows-Installer",
  noExecutor: "Installation auf diesem System nicht möglich",
  checkOnly: "Nur Update-Prüfung erlaubt",
  starting: "Update wird gestartet",
  downloading: "Update wird heruntergeladen",
  verifying: "Signatur und Prüfsumme werden geprüft",
  unsigned: "Veröffentlichung ist nicht signiert",
  noUpdaterResponse: "Der Updater hat sich nicht gemeldet",
  handoffTimeout: "Zeitüberschreitung beim Herunterladen und Prüfen",
  handedOff: "Update wird installiert – QouchPotato startet neu",
  updaterRunning: "Update wird gerade installiert",
});

// ---------------------------------------------------------------------------
// SemVer
// ---------------------------------------------------------------------------

export interface SemVer {
  major: number;
  minor: number;
  patch: number;
}

const NUM = "(0|[1-9][0-9]{0,5})";
const RELEASE_TAG = new RegExp(`^v${NUM}\\.${NUM}\\.${NUM}$`);
const PLAIN_VERSION = new RegExp(`^v?${NUM}\\.${NUM}\\.${NUM}$`);

function toSemVer(m: RegExpExecArray | null): SemVer | null {
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

/**
 * Strict release tag: exactly `vMAJOR.MINOR.PATCH` (no leading zeros, no pre-release / build suffix, no
 * whitespace). Everything else (`1.2.3`, `v1.2`, `v1.2.3-beta.1`, `release-5`) is not a stable release.
 */
export function parseReleaseTag(tag: unknown): SemVer | null {
  return typeof tag === "string" ? toSemVer(RELEASE_TAG.exec(tag)) : null;
}

/** Plain `MAJOR.MINOR.PATCH` (an optional leading `v` is accepted) for versions read from files / package.json. */
export function parseVersion(value: unknown): SemVer | null {
  return typeof value === "string" ? toSemVer(PLAIN_VERSION.exec(value.trim())) : null;
}

export function compareSemVer(a: SemVer, b: SemVer): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

export function formatSemVer(v: SemVer): string {
  return `${v.major}.${v.minor}.${v.patch}`;
}

/** `candidate` is a strictly newer release than `current`. */
export function isNewerVersion(candidate: string, current: string): boolean {
  const a = parseVersion(candidate);
  const b = parseVersion(current);
  return a !== null && b !== null && compareSemVer(a, b) > 0;
}

// ---------------------------------------------------------------------------
// GitHub release parsing
// ---------------------------------------------------------------------------

export interface ReleaseInfo {
  /** `MAJOR.MINOR.PATCH` (without `v`). */
  version: string;
  tag: string;
  releaseUrl: string | null;
  notes: string | null;
  publishedAt: string | null;
  installer: { name: string; size: number; digest: string | null } | null;
  /** `SHA256SUMS.txt` is attached (the updater refuses releases without it). */
  hasChecksums: boolean;
  /** `SHA256SUMS.sig` is attached (ditto). */
  hasSignature: boolean;
}

export type ReleaseEvaluation =
  | { kind: "release"; release: ReleaseInfo }
  | { kind: "ignored"; reason: "draft" | "prerelease" | "none" }
  | { kind: "invalid"; message: string };

const githubAssetSchema = z.object({
  name: z.string().max(512),
  size: z.number().int().min(0).optional(),
  digest: z.string().max(256).nullable().optional(),
});

const githubReleaseSchema = z.object({
  tag_name: z.string().max(256),
  draft: z.boolean().optional(),
  prerelease: z.boolean().optional(),
  html_url: z.string().max(2048).nullable().optional(),
  body: z.string().nullable().optional(),
  published_at: z.string().max(64).nullable().optional(),
  assets: z.array(githubAssetSchema).max(1000).optional(),
});

const isoDate = z.iso.datetime({ offset: true });
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

/** Truncates release notes to {@link MAX_RELEASE_NOTES_LENGTH} characters (ellipsis included). */
export function truncateReleaseNotes(notes: string | null | undefined): string | null {
  if (typeof notes !== "string" || notes.trim() === "") return null;
  if (notes.length <= MAX_RELEASE_NOTES_LENGTH) return notes;
  let cut = notes.slice(0, MAX_RELEASE_NOTES_LENGTH - 1);
  // Never leave half a surrogate pair behind.
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return `${cut}…`;
}

/** Validates one `releases/latest` document (drafts, pre-releases and non-SemVer tags are never offered). */
export function evaluateRelease(raw: unknown): ReleaseEvaluation {
  const parsed = githubReleaseSchema.safeParse(raw);
  if (!parsed.success) return { kind: "invalid", message: "Unerwartete Antwort von GitHub" };
  const r = parsed.data;
  if (r.draft === true) return { kind: "ignored", reason: "draft" };
  if (r.prerelease === true) return { kind: "ignored", reason: "prerelease" };
  const semver = parseReleaseTag(r.tag_name);
  if (!semver) return { kind: "invalid", message: `Ungültige Versionsnummer im Release (${r.tag_name.slice(0, 40)})` };
  const version = formatSemVer(semver);
  const assets = r.assets ?? [];
  const wanted = installerAssetName(version);
  const installerAsset = assets.find((a) => a.name === wanted);
  const htmlUrl = typeof r.html_url === "string" && r.html_url.startsWith("https://github.com/") ? r.html_url : null;
  const publishedAt =
    typeof r.published_at === "string" && isoDate.safeParse(r.published_at).success ? r.published_at : null;
  return {
    kind: "release",
    release: {
      version,
      tag: r.tag_name,
      releaseUrl: htmlUrl,
      notes: truncateReleaseNotes(r.body),
      publishedAt,
      installer: installerAsset
        ? {
            name: installerAsset.name,
            size: installerAsset.size ?? 0,
            digest:
              typeof installerAsset.digest === "string" && DIGEST_PATTERN.test(installerAsset.digest)
                ? installerAsset.digest
                : null,
          }
        : null,
      hasChecksums: assets.some((a) => a.name === CHECKSUMS_ASSET_NAME),
      hasSignature: assets.some((a) => a.name === SIGNATURE_ASSET_NAME),
    },
  };
}

// ---------------------------------------------------------------------------
// Fetch (injectable)
// ---------------------------------------------------------------------------

export interface UpdateFetchInit {
  method: "GET";
  headers: Record<string, string>;
  redirect: "error";
  credentials: "omit";
  signal?: AbortSignal;
}

export interface UpdateFetchResponse {
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}

export type UpdateFetch = (url: string, init: UpdateFetchInit) => Promise<UpdateFetchResponse>;

/** `https://api.github.com/repos/<owner>/<name>/releases/latest` – the only URL the daemon ever requests. */
export function latestReleaseUrl(repo: string): string {
  if (!GITHUB_REPO_PATTERN.test(repo)) throw new TypeError(`Invalid update repository "${repo}"`);
  const [owner, name] = repo.split("/") as [string, string];
  return `${GITHUB_API_ORIGIN}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/releases/latest`;
}

class CheckFailure extends Error {}

// ---------------------------------------------------------------------------
// Persisted updater results (<dataDir>/updates/*.json, written by qp-updater)
// ---------------------------------------------------------------------------

const lastResultFileSchema = z.object({
  result: z.enum(UPDATE_RESULTS),
  from_version: z.string().max(64).nullable().optional(),
  to_version: z.string().max(64).nullable().optional(),
  finished_at: z.string().max(64).nullable().optional(),
  failure: z.string().max(4096).nullable().optional(),
  message: z.string().max(100_000).nullable().optional(),
});

const blocklistFileSchema = z.object({
  versions: z
    .array(z.union([z.string().max(64), z.object({ version: z.string().max(64) })]))
    .max(10_000)
    .default([]),
});

const statusFileSchema = z.object({
  state: z.string().max(64),
  target_version: z.string().max(64).nullable().optional(),
  updated_at: z.string().max(64).nullable().optional(),
  message: z.string().max(100_000).nullable().optional(),
});

const normalizeVersion = (v: string | null | undefined): string | null => {
  const s = parseVersion(v);
  return s ? formatSemVer(s) : null;
};
const isoOrNull = (v: string | null | undefined): string | null =>
  typeof v === "string" && isoDate.safeParse(v).success ? v : null;
const clip = (v: string | null | undefined, max: number): string | null =>
  typeof v === "string" && v !== "" ? v.slice(0, max) : null;

export function parseLastResultFile(raw: unknown): LastUpdateResultDto | null {
  const r = lastResultFileSchema.safeParse(raw);
  if (!r.success) return null;
  return {
    result: r.data.result,
    from_version: normalizeVersion(r.data.from_version),
    to_version: normalizeVersion(r.data.to_version),
    finished_at: isoOrNull(r.data.finished_at),
    failure: clip(r.data.failure, 128),
    message: clip(r.data.message, 2048),
  };
}

export function parseBlocklistFile(raw: unknown): string[] | null {
  const r = blocklistFileSchema.safeParse(raw);
  if (!r.success) return null;
  const out: string[] = [];
  for (const entry of r.data.versions) {
    const v = normalizeVersion(typeof entry === "string" ? entry : entry.version);
    if (v && !out.includes(v)) out.push(v);
    if (out.length >= MAX_BLOCKED_VERSIONS) break;
  }
  return out;
}

export interface UpdaterProgress {
  state: "downloading" | "verifying" | "installing";
  target: string | null;
  updatedAt: number;
}

/** Maps a fresh, non-terminal `status.json` of a running updater onto the DTO states. */
export function parseUpdaterStatusFile(raw: unknown, nowMs: number): UpdaterProgress | null {
  const r = statusFileSchema.safeParse(raw);
  if (!r.success) return null;
  const at = isoOrNull(r.data.updated_at);
  const updatedAt = at ? Date.parse(at) : Number.NaN;
  if (!Number.isFinite(updatedAt) || nowMs - updatedAt > UPDATER_STATUS_MAX_AGE_MS || updatedAt - nowMs > 60_000) {
    return null;
  }
  const s = r.data.state.toLowerCase();
  const state =
    s === "downloading" || s === "downloading_installer" || s === "downloading_checksums" || s === "resolving_latest"
      ? "downloading"
      : s === "verifying" || s === "verifying_checksum" || s === "verifying_signature"
        ? "verifying"
        : s === "installing" ||
            s === "waiting_for_exit" ||
            s === "signaling_shutdown" ||
            s === "verifying_install" ||
            s === "rolling_back"
          ? "installing"
          : null;
  return state ? { state, target: normalizeVersion(r.data.target_version), updatedAt } : null;
}

// ---------------------------------------------------------------------------
// IdleGate
// ---------------------------------------------------------------------------

export type IdleGateBlocker = HardInhibitor | SoftInhibitor | "idle" | "uptime" | "disk" | "blocklist";

export interface IdleGateResult {
  ok: boolean;
  blocker: IdleGateBlocker | null;
  /** German UI text of the blocker. */
  reason: string | null;
}

export interface IdleGateCheck {
  /**
   * `auto`: everything (idle threshold, uptime, disk, blocklist). `manual` (remote / HA request): only *blocking
   * activity* (playback, app, game, pairing, …), disk space and the blocklist – no idle-timeout wait, no uptime.
   */
  mode: "auto" | "manual";
  idleThresholdMs: number;
  targetVersion: string;
  installerSize: number | null;
  blocked: ReadonlySet<string>;
}

export interface IdleGateOptions {
  activity: Pick<ActivityTracker, "canAutoUpdateIdle" | "getSnapshot">;
  /** Epoch ms the daemon started. */
  startedAt: number;
  now?: () => number;
  /** Free bytes on the volume of `diskDir`; `null` / throwing = unknown (the check is skipped). */
  getFreeDiskBytes?: ((dir: string) => Promise<number | null>) | null;
  diskDir: string;
  minUptimeMs?: number;
}

/** Hard inhibitors in the order their reason is reported (most visible first). */
const HARD_ORDER: readonly HardInhibitor[] = [
  "foreground_media",
  "gaming",
  "active_app_not_launcher",
  "pairing",
  "steam_switch",
  "manual",
  "tv_standby",
];
/** A TV in standby is no reason to postpone an install somebody explicitly asked for. */
const MANUAL_IGNORED: ReadonlySet<HardInhibitor> = new Set(["tv_standby"]);

/** Free disk space needed for an install: 3 × installer (download + extraction + last-good copy) + 1 GiB. */
export function requiredFreeBytes(installerSize: number | null): number {
  const size = installerSize && installerSize > 0 ? installerSize : UPDATE_DEFAULT_INSTALLER_SIZE;
  return 3 * size + UPDATE_DISK_RESERVE_BYTES;
}

export async function defaultFreeDiskBytes(dir: string): Promise<number | null> {
  try {
    const s = await nodeFs.statfs(dir);
    const free = Number(s.bavail) * Number(s.bsize);
    return Number.isFinite(free) && free >= 0 ? free : null;
  } catch {
    return null;
  }
}

/**
 * Decides whether an install may start right now, built on the {@link ActivityTracker} (PR 13). Never interrupts
 * playback, apps, games or pairing; the blocking condition is reported as a short German reason.
 */
export class IdleGate {
  private readonly opts: IdleGateOptions;
  private readonly now: () => number;

  constructor(options: IdleGateOptions) {
    this.opts = options;
    this.now = options.now ?? Date.now;
  }

  async evaluate(check: IdleGateCheck): Promise<IdleGateResult> {
    const now = this.now();
    if (check.blocked.has(check.targetVersion)) return block("blocklist", UPDATE_REASONS.blocklist);

    const activity = this.opts.activity;
    if (check.mode === "auto") {
      if (!activity.canAutoUpdateIdle(check.idleThresholdMs, now)) return this.activityBlocker(now, "auto");
      if (now - this.opts.startedAt < (this.opts.minUptimeMs ?? UPDATE_MIN_UPTIME_MS)) {
        return block("uptime", UPDATE_REASONS.uptime);
      }
    } else {
      const busy = this.activityBlocker(now, "manual");
      if (!busy.ok) return busy;
    }

    const probe = this.opts.getFreeDiskBytes === undefined ? defaultFreeDiskBytes : this.opts.getFreeDiskBytes;
    if (probe) {
      let free: number | null = null;
      try {
        free = await probe(this.opts.diskDir);
      } catch {
        free = null; // degrade: unknown free space never blocks
      }
      if (typeof free === "number" && Number.isFinite(free) && free < requiredFreeBytes(check.installerSize)) {
        return block("disk", UPDATE_REASONS.disk);
      }
    }
    return { ok: true, blocker: null, reason: null };
  }

  /** Only the activity part (no uptime, disk or blocklist): may the daemon stop for the install right now? */
  evaluateActivity(mode: "auto" | "manual", idleThresholdMs: number): IdleGateResult {
    const now = this.now();
    if (mode === "auto" && this.opts.activity.canAutoUpdateIdle(idleThresholdMs, now)) {
      return { ok: true, blocker: null, reason: null };
    }
    return this.activityBlocker(now, mode);
  }

  /** The first blocking activity (hard inhibitors, then unexpired soft inhibitors, then – auto only – idle time). */
  private activityBlocker(now: number, mode: "auto" | "manual"): IdleGateResult {
    const snap = this.opts.activity.getSnapshot(now);
    const hard = new Set(snap.hard_inhibitors.map((h) => h.kind));
    for (const kind of HARD_ORDER) {
      if (!hard.has(kind) || (mode === "manual" && MANUAL_IGNORED.has(kind))) continue;
      return block(kind, UPDATE_REASONS[kind]);
    }
    const soft = snap.effective_soft_inhibitors[0];
    if (soft) return block(soft, UPDATE_REASONS[soft]);
    return mode === "auto" ? block("idle", UPDATE_REASONS.idle) : { ok: true, blocker: null, reason: null };
  }
}

function block(blocker: IdleGateBlocker, reason: string): IdleGateResult {
  return { ok: false, blocker, reason };
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type UpdateServiceErrorCode = UpdateInstallError | "handoff_failed" | "nothing_pending";

export class UpdateServiceError extends Error {
  constructor(
    readonly code: UpdateServiceErrorCode,
    message: string,
    readonly status: number = code === "handoff_failed" ? 502 : 409,
  ) {
    super(message);
    this.name = "UpdateServiceError";
  }
}

// ---------------------------------------------------------------------------
// UpdateService
// ---------------------------------------------------------------------------

/** The part of the runtime settings the update service uses (`settings.updates`). */
export interface UpdateSettingsView {
  auto_check: boolean;
  auto_install: boolean;
  check_interval_hours: number;
  idle_minutes: number;
  deferred_version: string | null;
  last_check_at: string | null;
}

export interface UpdateSettingsSource {
  get(): { readonly updates: Readonly<UpdateSettingsView> };
  subscribe?(
    listener: (
      settings: { readonly updates: Readonly<UpdateSettingsView> },
      previous: { readonly updates: Readonly<UpdateSettingsView> },
    ) => void,
  ): () => void;
  patch?(patch: { updates: { last_check_at: string } }): Promise<unknown>;
}

export interface UpdateServiceFs {
  readFile(file: string, encoding: "utf8"): Promise<string>;
  stat(file: string): Promise<{ size: number }>;
  mkdir(dir: string, options: { recursive: true }): Promise<unknown>;
  copyFile(src: string, dest: string, mode?: number): Promise<void>;
}

export interface UpdateServiceLogger {
  info(message: string): void;
  warn(message: string): void;
}

export interface UpdateServiceOptions {
  /** Version of the running daemon (`MAJOR.MINOR.PATCH`). */
  currentVersion: string;
  installMode: InstallMode;
  /** Simulated platform adapters: never installs, reports `unsupported`. */
  simulate: boolean;
  policy: UpdatePolicy;
  /** `owner/name` (validated again here). */
  repo: string;
  /** `<dataDir>/updates`. */
  updatesDir: string;
  /** App directory containing `install.json` and `bin/qp-updater.exe`. */
  installDir: string;
  settings: UpdateSettingsSource;
  activity: Pick<ActivityTracker, "canAutoUpdateIdle" | "getSnapshot">;
  /** System mode: privileged broker (`update_apply`). */
  broker?: Pick<BrokerClient, "requestUpdateApply"> | null;
  /** User mode: helper that starts the updater outside its kill-on-close job. */
  winHelper?: Pick<WinHelperClient, "launchBreakaway"> | null;
  /** Default: `globalThis.fetch`. */
  fetch?: UpdateFetch;
  now?: () => number;
  /** `[0, 1)` source for the start-up jitter (default `Math.random`). */
  random?: () => number;
  /** Epoch ms the daemon started (IdleGate uptime). Default: construction time. */
  startedAt?: number;
  getFreeDiskBytes?: ((dir: string) => Promise<number | null>) | null;
  fs?: UpdateServiceFs;
  /** PID the updater waits for (default `process.pid`). */
  pid?: number;
  newId?: () => string;
  /** Every status change (the daemon mirrors it into `state.updates`). */
  onStatus?: (status: UpdateStatusDto) => void;
  /**
   * Called once when the updater has verified everything: say `BYE { reason: "update" }`, flush the stores and stop
   * the daemon.
   */
  requestShutdown?: () => Promise<void> | void;
  /** Full screen native update screen (installed Windows only). */
  screen?: UpdateScreenControl | null;
  log?: UpdateServiceLogger;
  /** Overrides of the timing constants (tests). */
  timing?: Partial<UpdateTiming>;
}

export interface UpdateTiming {
  initialDelayMs: number;
  jitterMs: number;
  retryMs: number;
  shutdownDelayMs: number;
  handoffPollMs: number;
  handoffStartTimeoutMs: number;
  handoffTimeoutMs: number;
}

interface PendingInstall {
  source: UpdateDeferSource;
}

/** One started updater run that has not reported its verdict yet. */
interface Handoff {
  version: string;
  trigger: UpdateTriggerSource | "auto";
  startedAt: number;
  /** The updater wrote a status of this run. */
  reported: boolean;
}

const isInstallable = (r: ReleaseInfo): boolean => r.installer !== null && r.hasChecksums && r.hasSignature;

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const IN_FLIGHT_STATES: ReadonlySet<UpdateState> = new Set(["downloading", "verifying", "installing"]);

export class UpdateService {
  private readonly opts: UpdateServiceOptions;
  private readonly now: () => number;
  private readonly fs: UpdateServiceFs;
  private readonly gate: IdleGate;
  private readonly current: SemVer | null;
  private readonly unsupportedReason: string | null;
  private readonly timing: UpdateTiming;

  private state: UpdateState;
  private reason: string | null;
  private release: ReleaseInfo | null = null;
  private cache: { etag: string; evaluation: ReleaseEvaluation } | null = null;
  private lastCheckAt: string | null = null;
  private lastCheckMs: number | null = null;
  private lastResult: LastUpdateResultDto | null = null;
  private blocked: string[] = [];
  private pending: PendingInstall | null = null;
  /** Auto-install of this version was cancelled by the user (until a newer release or a restart). */
  private autoDismissed: string | null = null;
  private updaterProgress: UpdaterProgress | null = null;
  private handoff: "none" | "running" | "done" = "none";
  private handoffTimer: ReturnType<typeof setTimeout> | null = null;
  /** Earliest next automatic hand-off after a run the daemon did not exit for. */
  private handoffNotBefore = 0;

  private started = false;
  private stopped = false;
  private initialDueAt: number | null = null;
  private checkTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private checkInflight: Promise<UpdateStatusDto> | null = null;
  private evaluating: Promise<void> | null = null;
  private unsubscribe: (() => void) | null = null;
  private lastEmitted = "";

  constructor(options: UpdateServiceOptions) {
    this.opts = options;
    this.now = options.now ?? Date.now;
    this.fs = options.fs ?? nodeFs;
    this.timing = {
      initialDelayMs: options.timing?.initialDelayMs ?? UPDATE_CHECK_INITIAL_DELAY_MS,
      jitterMs: options.timing?.jitterMs ?? UPDATE_CHECK_JITTER_MS,
      retryMs: options.timing?.retryMs ?? UPDATE_RETRY_INTERVAL_MS,
      shutdownDelayMs: options.timing?.shutdownDelayMs ?? UPDATE_SHUTDOWN_DELAY_MS,
      handoffPollMs: options.timing?.handoffPollMs ?? UPDATE_HANDOFF_POLL_MS,
      handoffStartTimeoutMs: options.timing?.handoffStartTimeoutMs ?? UPDATE_HANDOFF_START_TIMEOUT_MS,
      handoffTimeoutMs: options.timing?.handoffTimeoutMs ?? UPDATE_HANDOFF_TIMEOUT_MS,
    };
    this.current = parseVersion(options.currentVersion);
    if (!GITHUB_REPO_PATTERN.test(options.repo)) throw new TypeError(`Invalid update repository "${options.repo}"`);
    this.gate = new IdleGate({
      activity: options.activity,
      startedAt: options.startedAt ?? this.now(),
      now: this.now,
      diskDir: options.updatesDir,
      ...(options.getFreeDiskBytes !== undefined ? { getFreeDiskBytes: options.getFreeDiskBytes } : {}),
    });
    this.unsupportedReason =
      options.policy === "disabled"
        ? UPDATE_REASONS.disabled
        : options.installMode === "dev"
          ? UPDATE_REASONS.devMode
          : options.simulate
            ? UPDATE_REASONS.simulate
            : this.current === null
              ? UPDATE_REASONS.unknownVersion
              : null;
    this.state = this.unsupportedReason ? "unsupported" : "idle";
    this.reason = this.unsupportedReason;
    this.lastCheckAt = isoOrNull(this.safeSettings()?.last_check_at);
  }

  /** Checks (and installs) at all: not `dev`, not simulated, not `policy: disabled`. */
  get supported(): boolean {
    return this.unsupportedReason === null;
  }

  /** The machinery to start the updater exists (broker in system mode, helper in user mode). */
  get canExecute(): boolean {
    if (!this.supported) return false;
    if (this.opts.installMode === "system") return Boolean(this.opts.broker);
    if (this.opts.installMode === "user") return Boolean(this.opts.winHelper);
    return false;
  }

  // ---- lifecycle -------------------------------------------------------------

  /** Loads the updater's result files, publishes the first status and schedules the checks. Never throws. */
  async start(): Promise<void> {
    if (this.started || this.stopped) return;
    this.started = true;
    await this.loadPersisted();
    if (this.stopped) return;
    this.unsubscribe =
      this.opts.settings.subscribe?.((s, prev) => this.onSettingsChanged(s.updates, prev.updates)) ?? null;
    this.emit();
    if (this.supported) {
      const r = this.opts.random ?? Math.random;
      const jitter = Math.round((r() * 2 - 1) * this.timing.jitterMs);
      this.initialDueAt = this.now() + Math.max(0, this.timing.initialDelayMs + jitter);
      this.scheduleChecks();
    }
  }

  /** Clears every timer and the settings subscription. Idempotent. */
  stop(): void {
    // Stopped for another reason while the updater still downloads: nobody would take the screen away.
    if (this.handoff === "running") this.opts.screen?.close();
    this.stopped = true;
    this.clearCheckTimer();
    this.clearRetryTimer();
    this.clearHandoffTimer();
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  // ---- queries -----------------------------------------------------------------

  status(): UpdateStatusDto {
    const release = this.release;
    const newer = this.releaseIsNewer();
    const progress = this.activeProgress();
    return {
      state: this.state,
      current_version: this.current ? formatSemVer(this.current) : this.opts.currentVersion.slice(0, 64) || "0.0.0",
      latest_version: release?.version ?? null,
      release_url: release?.releaseUrl ?? null,
      release_notes: release?.notes ?? null,
      published_at: release?.publishedAt ?? null,
      installer_asset: release?.installer?.name ?? null,
      installer_size: release?.installer ? release.installer.size : null,
      progress_pct: null,
      can_install:
        this.canExecute &&
        this.opts.policy === "enabled" &&
        newer &&
        release !== null &&
        isInstallable(release) &&
        !this.blocked.includes(release.version) &&
        this.handoff === "none" &&
        progress === null &&
        !IN_FLIGHT_STATES.has(this.state),
      install_mode: this.opts.installMode,
      reason: this.reason,
      last_check_at: this.lastCheckAt,
      last_result: this.lastResult ? { ...this.lastResult } : null,
      blocked_versions: [...this.blocked],
      deferred_source: this.pending?.source ?? null,
      install_pending: this.pending !== null,
    };
  }

  // ---- check -------------------------------------------------------------------

  /** Checks the latest GitHub release now (single flight). Never throws; failures end in `state: "failed"`. */
  check(): Promise<UpdateStatusDto> {
    if (!this.supported || this.stopped || this.handoff !== "none") return Promise.resolve(this.status());
    this.checkInflight ??= this.runCheck().finally(() => {
      this.checkInflight = null;
    });
    return this.checkInflight;
  }

  private async runCheck(): Promise<UpdateStatusDto> {
    if (!this.pending && this.activeProgress() === null) this.setState("checking", null);
    let evaluation: ReleaseEvaluation;
    try {
      evaluation = await this.fetchLatest();
    } catch (e) {
      const message = e instanceof CheckFailure ? e.message : `Update-Prüfung fehlgeschlagen: ${errMsg(e)}`;
      this.opts.log?.warn(`[updates] check failed: ${errMsg(e)}`);
      if (!this.pending && this.handoff === "none" && this.activeProgress() === null) {
        this.setState("failed", message.slice(0, 512));
      }
      this.scheduleChecks();
      return this.status();
    }
    const nowMs = this.now();
    this.lastCheckMs = nowMs;
    this.lastCheckAt = new Date(nowMs).toISOString();
    this.persistLastCheck(this.lastCheckAt);
    this.applyEvaluation(evaluation);
    this.scheduleChecks();
    await this.maybeAutoInstall();
    return this.status();
  }

  private async fetchLatest(): Promise<ReleaseEvaluation> {
    const fetchFn: UpdateFetch =
      this.opts.fetch ?? ((url, init) => globalThis.fetch(url, init) as Promise<UpdateFetchResponse>);
    const headers: Record<string, string> = {
      "User-Agent": `QouchPotato/${this.current ? formatSemVer(this.current) : "0.0.0"}`,
      Accept: "application/vnd.github+json",
    };
    if (this.cache) headers["If-None-Match"] = this.cache.etag;
    const res = await fetchFn(latestReleaseUrl(this.opts.repo), {
      method: "GET",
      headers,
      redirect: "error",
      credentials: "omit",
      ...(this.opts.fetch ? {} : { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }),
    });
    if (res.status === 304) {
      if (!this.cache) throw new CheckFailure("Update-Prüfung fehlgeschlagen: 304 ohne zwischengespeicherte Daten");
      return this.cache.evaluation;
    }
    if (res.status === 404) return { kind: "ignored", reason: "none" };
    if (res.status === 403 || res.status === 429) {
      throw new CheckFailure("Update-Prüfung fehlgeschlagen: GitHub-Anfragelimit erreicht");
    }
    if (res.status !== 200) throw new CheckFailure(`Update-Prüfung fehlgeschlagen: HTTP ${res.status}`);
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new CheckFailure("Update-Prüfung fehlgeschlagen: ungültige Antwort");
    }
    const evaluation = evaluateRelease(body);
    const etag = res.headers.get("etag");
    this.cache = etag && etag.length <= 256 ? { etag, evaluation } : null;
    return evaluation;
  }

  private applyEvaluation(evaluation: ReleaseEvaluation): void {
    if (this.handoff !== "none" || this.activeProgress() !== null) {
      // An updater is running right now: only refresh the release metadata, its progress stays the state.
      this.release = evaluation.kind === "release" ? evaluation.release : null;
      this.emit();
      return;
    }
    if (evaluation.kind === "invalid") {
      this.release = null;
      if (!this.pending) this.setState("failed", evaluation.message);
      return;
    }
    if (evaluation.kind === "ignored") {
      this.release = null;
      this.cancelPendingSilently();
      this.setState("up_to_date", UPDATE_REASONS.noRelease);
      return;
    }
    const previous = this.release?.version;
    this.release = evaluation.release;
    if (previous !== evaluation.release.version) this.autoDismissed = null;
    if (!this.releaseIsNewer()) {
      this.cancelPendingSilently();
      this.setState("up_to_date", null);
      return;
    }
    if (this.pending) {
      this.emit(); // release metadata may have changed; the pending state stays
      return;
    }
    this.setState("available", this.availableReason());
  }

  private availableReason(): string | null {
    const release = this.release;
    if (!release) return null;
    if (this.blocked.includes(release.version)) return UPDATE_REASONS.blocklist;
    if (!release.installer) return UPDATE_REASONS.noInstaller;
    if (!isInstallable(release)) return UPDATE_REASONS.unsigned;
    if (this.opts.policy === "check_only") return UPDATE_REASONS.checkOnly;
    if (!this.canExecute) return UPDATE_REASONS.noExecutor;
    return null;
  }

  // ---- install -----------------------------------------------------------------

  /**
   * Manual install. `launcher` (the TV, which shows its own confirmation dialog) hands over right away even while
   * something is playing; `remote` / `ha` requests are `deferred` while playback, an app, a game or pairing is
   * active and run automatically as soon as that ends. Throws {@link UpdateServiceError} (`409` codes).
   */
  async install(source: UpdateTriggerSource): Promise<{ status: "started" | "deferred" }> {
    this.assertCanRequestInstall();
    if (!this.release && this.checkInflight === null) await this.check();
    if (this.checkInflight) await this.checkInflight;
    this.assertCanRequestInstall();
    const release = this.release;
    if (!release || !this.releaseIsNewer()) {
      throw new UpdateServiceError("up_to_date", "Es ist keine neuere Version verfügbar");
    }
    if (this.blocked.includes(release.version)) {
      throw new UpdateServiceError("blocked_version", `Version ${release.version} ist gesperrt`);
    }
    if (!release.installer) throw new UpdateServiceError("unsupported", UPDATE_REASONS.noInstaller);
    if (!isInstallable(release)) throw new UpdateServiceError("unsupported", UPDATE_REASONS.unsigned);

    const gate = await this.gate.evaluate({
      mode: "manual",
      idleThresholdMs: this.idleThresholdMs(),
      targetVersion: release.version,
      installerSize: release.installer.size || null,
      blocked: new Set(this.blocked),
    });
    if (gate.blocker === "disk") throw new UpdateServiceError("insufficient_disk", UPDATE_REASONS.disk);
    if (gate.blocker === "blocklist") throw new UpdateServiceError("blocked_version", UPDATE_REASONS.blocklist);
    if (source === "launcher" || gate.ok) {
      await this.executeInstall(source);
      return { status: "started" };
    }
    this.pending = { source };
    this.setState("deferred", gate.reason);
    this.scheduleRetry();
    this.opts.log?.info(`[updates] install of ${release.version} requested by ${source}, deferred: ${gate.reason}`);
    return { status: "deferred" };
  }

  /** Cancels a `deferred` / `waiting_idle` install. `409 in_progress` once the updater was started. */
  cancel(): { cancelled: boolean } {
    if (this.handoff !== "none") {
      throw new UpdateServiceError("in_progress", "Das Update wurde bereits gestartet");
    }
    if (!this.pending) return { cancelled: false };
    if (this.pending.source === "auto" && this.release) this.autoDismissed = this.release.version;
    this.pending = null;
    this.clearRetryTimer();
    this.setState(this.settledState(), this.state === "failed" ? this.reason : this.availableReason());
    this.opts.log?.info("[updates] pending install cancelled");
    return { cancelled: true };
  }

  /**
   * Re-evaluates a pending install right away (the daemon calls it when playback / the active app changed), so a
   * deferred install starts as soon as the blocking activity ends instead of at the next 5-minute retry.
   */
  reevaluate(): Promise<void> {
    if (!this.pending || this.handoff !== "none" || this.stopped) return Promise.resolve();
    this.evaluating ??= this.evaluatePending().finally(() => {
      this.evaluating = null;
    });
    return this.evaluating;
  }

  private assertCanRequestInstall(): void {
    if (!this.supported) throw new UpdateServiceError("unsupported", this.unsupportedReason ?? "nicht unterstützt");
    if (this.opts.policy === "check_only") throw new UpdateServiceError("check_only", UPDATE_REASONS.checkOnly);
    if (!this.canExecute) throw new UpdateServiceError("unsupported", UPDATE_REASONS.noExecutor);
    if (this.handoff !== "none" || this.activeProgress() !== null || IN_FLIGHT_STATES.has(this.state)) {
      throw new UpdateServiceError("in_progress", UPDATE_REASONS.updaterRunning);
    }
  }

  private async maybeAutoInstall(): Promise<void> {
    const release = this.release;
    const settings = this.safeSettings();
    if (
      !release ||
      !isInstallable(release) ||
      !settings?.auto_install ||
      this.opts.policy !== "enabled" ||
      !this.canExecute ||
      this.handoff !== "none" ||
      this.activeProgress() !== null ||
      !this.releaseIsNewer() ||
      this.blocked.includes(release.version) ||
      settings.deferred_version === release.version ||
      this.autoDismissed === release.version
    ) {
      return;
    }
    if (this.pending) return; // already waiting (auto) or a manual request is deferred
    this.pending = { source: "auto" };
    await this.reevaluate();
  }

  private async evaluatePending(): Promise<void> {
    const pending = this.pending;
    const release = this.release;
    if (!pending || !release?.installer || this.handoff !== "none") return;
    if (!this.releaseIsNewer() || this.blocked.includes(release.version) || !isInstallable(release)) {
      this.cancelPendingSilently();
      this.setState(this.settledState(), this.availableReason());
      return;
    }
    if (this.now() < this.handoffNotBefore) {
      this.scheduleRetry();
      return;
    }
    const gate = await this.gate.evaluate({
      mode: pending.source === "auto" ? "auto" : "manual",
      idleThresholdMs: this.idleThresholdMs(),
      targetVersion: release.version,
      installerSize: release.installer.size || null,
      blocked: new Set(this.blocked),
    });
    if (this.pending !== pending || this.handoff !== "none" || this.stopped) return;
    if (!gate.ok) {
      this.setState(pending.source === "auto" ? "waiting_idle" : "deferred", gate.reason);
      this.scheduleRetry();
      return;
    }
    try {
      await this.executeInstall(pending.source === "auto" ? "auto" : pending.source);
    } catch (e) {
      this.opts.log?.warn(`[updates] automatic install failed to start: ${errMsg(e)}`);
    }
  }

  /** Starts the native updater and follows it; see {@link pollHandoff}. */
  private async executeInstall(trigger: UpdateTriggerSource | "auto"): Promise<void> {
    const release = this.release;
    if (!release?.installer) throw new UpdateServiceError("unsupported", UPDATE_REASONS.noInstaller);
    this.pending = null;
    this.clearRetryTimer();
    this.clearCheckTimer();
    this.handoff = "running";
    this.setState("downloading", UPDATE_REASONS.starting);
    const pid = this.opts.pid ?? process.pid;
    const handoff: Handoff = { version: release.version, trigger, startedAt: this.now(), reported: false };
    try {
      if (this.opts.installMode === "system") {
        if (!this.opts.broker) throw new Error("QouchPotatoBroker ist nicht eingerichtet");
        await this.opts.broker.requestUpdateApply({ version: release.version, pid });
      } else {
        await this.launchUserUpdater(release.version, pid);
      }
    } catch (e) {
      this.handoff = "none";
      const message = `Update konnte nicht gestartet werden: ${errMsg(e)}`.slice(0, 512);
      this.opts.log?.warn(`[updates] ${message}`);
      this.setState("failed", message);
      this.scheduleChecks();
      throw new UpdateServiceError("handoff_failed", message);
    }
    this.opts.log?.info(
      `[updates] updater started for ${release.version} (${this.opts.installMode} mode, trigger ${trigger}); waiting for its verification`,
    );
    await this.opts.screen?.show(release.version);
    if (this.stopped) this.opts.screen?.close();
    this.watchHandoff(handoff);
  }

  private watchHandoff(handoff: Handoff): void {
    this.clearHandoffTimer();
    if (this.stopped) return;
    this.handoffTimer = setTimeout(() => {
      this.handoffTimer = null;
      this.pollHandoff(handoff).catch((e) =>
        this.opts.log?.warn(`[updates] following the updater failed: ${errMsg(e)}`),
      );
    }, this.timing.handoffPollMs);
    (this.handoffTimer as { unref?: () => void }).unref?.();
  }

  /**
   * Reads `status.json` of the running updater. The daemon stays up while it downloads and verifies; a failure is
   * reported here, and only `waiting_for_exit` leads to the shutdown.
   */
  private async pollHandoff(handoff: Handoff): Promise<void> {
    const status = await this.readHandoffStatus(handoff);
    if (this.stopped || this.handoff !== "running") return;
    if (status) {
      handoff.reported = true;
      if (status.state === "failed") {
        const reason = await this.updaterFailureReason(handoff, status.message);
        this.failHandoff(reason);
        return;
      }
      if (UPDATER_READY_STATES.has(status.state)) {
        this.shutdownForInstall(handoff);
        return;
      }
      if (status.state === "downloading") this.setState("downloading", UPDATE_REASONS.downloading);
      else if (status.state === "verifying") this.setState("verifying", UPDATE_REASONS.verifying);
    }
    const elapsed = this.now() - handoff.startedAt;
    if (!handoff.reported && elapsed >= this.timing.handoffStartTimeoutMs) {
      this.failHandoff(UPDATE_REASONS.noUpdaterResponse);
    } else if (elapsed >= this.timing.handoffTimeoutMs) {
      this.failHandoff(UPDATE_REASONS.handoffTimeout);
    } else {
      this.followScreen(handoff);
      this.watchHandoff(handoff);
    }
  }

  /**
   * During the download the screen stays, unless somebody starts using the appliance and the request did not come
   * from the TV itself: the screen must not cover a film. It comes back if the install goes ahead.
   */
  private followScreen({ trigger }: Handoff): void {
    const screen = this.opts.screen;
    if (!screen) return;
    if (trigger !== "launcher") {
      const gate = this.gate.evaluateActivity(trigger === "auto" ? "auto" : "manual", this.idleThresholdMs());
      if (!gate.ok) {
        screen.close();
        return;
      }
    }
    screen.keepAlive();
  }

  /** `status.json` if it was written by this run (same target, not older than the start). */
  private async readHandoffStatus(handoff: Handoff): Promise<{ state: string; message: string | null } | null> {
    const raw = await this.readJson(path.join(this.opts.updatesDir, UPDATE_FILES.status));
    const parsed = statusFileSchema.safeParse(raw);
    if (!parsed.success || normalizeVersion(parsed.data.target_version) !== handoff.version) return null;
    const at = isoOrNull(parsed.data.updated_at);
    if (!at || Date.parse(at) < handoff.startedAt - UPDATE_CLOCK_TOLERANCE_MS) return null;
    return { state: parsed.data.state.toLowerCase(), message: clip(parsed.data.message, 2048) };
  }

  private async updaterFailureReason(handoff: Handoff, statusMessage: string | null): Promise<string> {
    const raw = await this.readJson(path.join(this.opts.updatesDir, UPDATE_FILES.lastResult));
    const result = raw === undefined ? null : parseLastResultFile(raw);
    const isThisRun =
      result?.to_version === handoff.version &&
      result.finished_at !== null &&
      Date.parse(result.finished_at) >= handoff.startedAt - UPDATE_CLOCK_TOLERANCE_MS;
    if (result && isThisRun) this.lastResult = result;
    const text = (isThisRun && result?.failure && UPDATER_FAILURE_TEXTS[result.failure]) || "Update fehlgeschlagen";
    return statusMessage ? `${text}: ${statusMessage}` : text;
  }

  /** The updater gave up or never answered: keep running and say why. */
  private failHandoff(reason: string): void {
    this.handoff = "none";
    const message = reason.slice(0, 512);
    this.opts.log?.warn(`[updates] ${message}`);
    this.setState("failed", message);
    this.opts.screen?.fail(message);
    this.scheduleChecks();
  }

  /** Everything is verified. Playback may have started during the download, so look again before stopping. */
  private shutdownForInstall(handoff: Handoff): void {
    const { trigger } = handoff;
    if (trigger !== "launcher") {
      const gate = this.gate.evaluateActivity(trigger === "auto" ? "auto" : "manual", this.idleThresholdMs());
      if (!gate.ok) {
        // The updater gives up after its exit timeout without changing anything.
        this.handoff = "none";
        this.handoffNotBefore = handoff.startedAt + UPDATE_HANDOFF_MIN_INTERVAL_MS;
        this.pending = { source: trigger };
        this.setState(trigger === "auto" ? "waiting_idle" : "deferred", gate.reason);
        this.scheduleRetry();
        this.scheduleChecks();
        this.opts.screen?.close();
        this.opts.log?.info(`[updates] install of ${handoff.version} postponed: ${gate.reason}`);
        return;
      }
    }
    this.handoff = "done";
    this.setState("installing", UPDATE_REASONS.handedOff);
    this.opts.log?.info(`[updates] ${handoff.version} verified; shutting down for the install`);
    const shutdownLater = (): void => {
      const timer = setTimeout(() => {
        Promise.resolve()
          .then(() => this.opts.requestShutdown?.())
          .catch((e) => this.opts.log?.warn(`[updates] shutdown after handoff failed: ${errMsg(e)}`));
      }, this.timing.shutdownDelayMs);
      (timer as { unref?: () => void }).unref?.();
    };
    const screen = this.opts.screen;
    if (!screen) {
      shutdownLater();
      return;
    }
    // It has to be up before the daemon (and with it the helper that starts it) goes away.
    void screen.show(handoff.version).then(() => {
      screen.keepAlive();
      shutdownLater();
    });
  }

  /** User mode: copy `qp-updater.exe` out of the app directory and start it outside the helper's job. */
  private async launchUserUpdater(version: string, pid: number): Promise<void> {
    const helper = this.opts.winHelper;
    if (!helper) throw new Error("Windows-Hilfsprogramm (qp-winhelper) ist nicht eingerichtet");
    const p = process.platform === "win32" ? path.win32 : path;
    const source = p.join(this.opts.installDir, "bin", "qp-updater.exe");
    const runDir = p.join(this.opts.updatesDir, UPDATE_FILES.runDir, (this.opts.newId ?? randomUUID)());
    const target = p.join(runDir, "qp-updater.exe");
    await this.fs.mkdir(runDir, { recursive: true });
    await this.fs.copyFile(source, target, fsConstants.COPYFILE_EXCL);
    await helper.launchBreakaway({
      executable: target,
      args: ["install", "--install-dir", this.opts.installDir, "--target", version, "--pid", String(pid)],
      cwd: runDir,
    });
  }

  // ---- scheduling ------------------------------------------------------------------

  private scheduleChecks(): void {
    this.clearCheckTimer();
    if (!this.started || this.stopped || !this.supported || this.handoff !== "none") return;
    const settings = this.safeSettings();
    if (!settings?.auto_check) return;
    const now = this.now();
    let due: number;
    if (this.lastCheckMs === null && this.initialDueAt !== null) {
      due = this.initialDueAt;
    } else {
      const intervalMs = Math.min(720, Math.max(1, settings.check_interval_hours)) * 3_600_000;
      due = (this.lastCheckMs ?? now) + intervalMs;
    }
    this.checkTimer = setTimeout(
      () => {
        this.checkTimer = null;
        void this.check();
      },
      Math.max(0, due - now),
    );
    (this.checkTimer as { unref?: () => void }).unref?.();
  }

  private scheduleRetry(): void {
    this.clearRetryTimer();
    if (this.stopped || !this.pending) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.reevaluate();
    }, this.timing.retryMs);
    (this.retryTimer as { unref?: () => void }).unref?.();
  }

  private clearCheckTimer(): void {
    if (this.checkTimer) clearTimeout(this.checkTimer);
    this.checkTimer = null;
  }

  private clearHandoffTimer(): void {
    if (this.handoffTimer) clearTimeout(this.handoffTimer);
    this.handoffTimer = null;
  }

  private clearRetryTimer(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private onSettingsChanged(next: Readonly<UpdateSettingsView>, prev: Readonly<UpdateSettingsView>): void {
    if (this.stopped || !this.supported) return;
    if (next.auto_check !== prev.auto_check || next.check_interval_hours !== prev.check_interval_hours) {
      this.scheduleChecks();
    }
    if (next.auto_install !== prev.auto_install || next.deferred_version !== prev.deferred_version) {
      if (this.pending?.source === "auto" && (!next.auto_install || next.deferred_version === this.release?.version)) {
        this.cancelPendingSilently();
        this.setState(this.settledState(), this.availableReason());
      } else {
        void this.maybeAutoInstall();
      }
    } else if (next.idle_minutes !== prev.idle_minutes && this.pending) {
      void this.reevaluate();
    }
  }

  // ---- persisted files -------------------------------------------------------------

  private async loadPersisted(): Promise<void> {
    const dir = this.opts.updatesDir;
    const lastResult = await this.readJson(path.join(dir, UPDATE_FILES.lastResult));
    if (lastResult !== undefined) {
      this.lastResult = parseLastResultFile(lastResult);
      if (!this.lastResult) this.opts.log?.warn(`[updates] ignoring invalid ${UPDATE_FILES.lastResult}`);
    }
    const blocklist = await this.readJson(path.join(dir, UPDATE_FILES.blocklist));
    if (blocklist !== undefined) {
      const versions = parseBlocklistFile(blocklist);
      if (versions) this.blocked = versions;
      else this.opts.log?.warn(`[updates] ignoring invalid ${UPDATE_FILES.blocklist}`);
    }
    if (!this.supported) return;
    const status = await this.readJson(path.join(dir, UPDATE_FILES.status));
    if (status !== undefined) {
      const progress = parseUpdaterStatusFile(status, this.now());
      if (
        progress &&
        (progress.target === null ||
          this.current === null ||
          isNewerVersion(progress.target, formatSemVer(this.current)))
      ) {
        this.updaterProgress = progress;
        this.state = progress.state;
        this.reason = UPDATE_REASONS.updaterRunning;
        return;
      }
    }
    // A recent failed / rolled back update stays visible until the next check.
    const r = this.lastResult;
    const finished = r?.finished_at ? Date.parse(r.finished_at) : Number.NaN;
    if (r && (r.result === "failed" || r.result === "rolled_back") && this.now() - finished < 86_400_000) {
      this.state = r.result;
      this.reason = r.message ?? (r.result === "rolled_back" ? "Update zurückgerollt" : "Update fehlgeschlagen");
    }
  }

  /** Parsed JSON, `undefined` if missing / unreadable / corrupt (logged, never fatal). */
  private async readJson(file: string): Promise<unknown> {
    try {
      const st = await this.fs.stat(file);
      if (st.size > MAX_STATE_FILE_BYTES) {
        this.opts.log?.warn(`[updates] ${path.basename(file)} is too large, ignored`);
        return undefined;
      }
      return JSON.parse((await this.fs.readFile(file, "utf8")).replace(/^﻿/, "")) as unknown;
    } catch (e) {
      if ((e as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
        this.opts.log?.warn(`[updates] cannot read ${path.basename(file)}: ${errMsg(e)}`);
      }
      return undefined;
    }
  }

  private persistLastCheck(iso: string): void {
    const patch = this.opts.settings.patch;
    if (!patch) return;
    patch
      .call(this.opts.settings, { updates: { last_check_at: iso } })
      .catch((e: unknown) => this.opts.log?.warn(`[updates] saving last_check_at failed: ${errMsg(e)}`));
  }

  // ---- helpers ---------------------------------------------------------------------

  /** Progress of an updater that is still running (from `status.json`); expires after 30 minutes. */
  private activeProgress(): UpdaterProgress | null {
    const p = this.updaterProgress;
    if (p && this.now() - p.updatedAt > UPDATER_STATUS_MAX_AGE_MS) {
      this.updaterProgress = null;
      if (IN_FLIGHT_STATES.has(this.state) && this.handoff === "none") {
        this.state = this.settledState();
        this.reason = null;
      }
      return null;
    }
    return p;
  }

  private releaseIsNewer(): boolean {
    return (
      this.release !== null && this.current !== null && isNewerVersion(this.release.version, formatSemVer(this.current))
    );
  }

  private settledState(): UpdateState {
    if (this.pending) return this.pending.source === "auto" ? "waiting_idle" : "deferred";
    if (this.releaseIsNewer()) return "available";
    if (this.release || this.lastCheckAt) return "up_to_date";
    return "idle";
  }

  private cancelPendingSilently(): void {
    this.pending = null;
    this.clearRetryTimer();
  }

  private idleThresholdMs(): number {
    const minutes = this.safeSettings()?.idle_minutes ?? 30;
    return Math.max(1, minutes) * 60_000;
  }

  private safeSettings(): Readonly<UpdateSettingsView> | null {
    try {
      return this.opts.settings.get().updates;
    } catch {
      return null;
    }
  }

  private setState(state: UpdateState, reason: string | null): void {
    this.state = state;
    this.reason = reason;
    this.emit();
  }

  private emit(): void {
    const status = this.status();
    const key = JSON.stringify(status);
    if (key === this.lastEmitted) return;
    this.lastEmitted = key;
    try {
      this.opts.onStatus?.(status);
    } catch (e) {
      this.opts.log?.warn(`[updates] status listener failed: ${errMsg(e)}`);
    }
  }
}
