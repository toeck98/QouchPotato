import { z } from "zod";
import { INSTALL_MODES, type InstallMode } from "./constants.js";
import type { Equals } from "./type-utils.js";

/**
 * Self-update status (PR 15): `GET /api/v1/updates/status`, `state.updates` (v2 SNAPSHOT/PATCH) and the result of
 * the `updates.*` v2 REQUEST methods. The daemon only ever *checks* GitHub releases (read-only); the actual
 * download, verification and installation run in the native `qp-updater` (started through the broker in system
 * mode or detached through the Windows helper in user mode).
 *
 * `latest_version` is `null` while unknown (never checked, check failed without a cached release): Home Assistant's
 * `update` entity must then report `unknown`, never a false "up to date".
 */

/** Config `updates.policy`: `check_only` checks and reports but never installs; `disabled` does nothing. */
export const UPDATE_POLICIES = ["enabled", "check_only", "disabled"] as const;
export type UpdatePolicy = (typeof UPDATE_POLICIES)[number];

export const UPDATE_STATES = [
  "idle",
  "checking",
  "available",
  "up_to_date",
  /** Auto-install is waiting for the IdleGate (activity, uptime, disk space). */
  "waiting_idle",
  /** A manual install from the phone remote / Home Assistant waits until playback, games, … have ended. */
  "deferred",
  "downloading",
  "verifying",
  "installing",
  "failed",
  "rolled_back",
  /** `dev` installs, `--simulate` runs and `updates.policy: disabled`. */
  "unsupported",
] as const;
export type UpdateState = (typeof UPDATE_STATES)[number];

/** Outcome written by `qp-updater` to `<dataDir>/updates/last-result.json`. */
export const UPDATE_RESULTS = ["success", "failed", "rolled_back", "installed_unverified"] as const;
export type UpdateResult = (typeof UPDATE_RESULTS)[number];

/** Who asked for an install: the TV launcher installs right away, remote / HA requests wait for a quiet moment. */
export const UPDATE_TRIGGER_SOURCES = ["launcher", "remote", "ha"] as const;
export type UpdateTriggerSource = (typeof UPDATE_TRIGGER_SOURCES)[number];

/** Origin of a pending (`deferred` / `waiting_idle`) install. */
export const UPDATE_DEFER_SOURCES = ["remote", "ha", "auto"] as const;
export type UpdateDeferSource = (typeof UPDATE_DEFER_SOURCES)[number];

/** `409` error codes of `POST /api/v1/updates/install` (and the `updates.install` REQUEST). */
export const UPDATE_INSTALL_ERRORS = [
  "up_to_date",
  "in_progress",
  "unsupported",
  "blocked_version",
  "check_only",
  "insufficient_disk",
] as const;
export type UpdateInstallError = (typeof UPDATE_INSTALL_ERRORS)[number];

export interface LastUpdateResultDto {
  result: UpdateResult;
  from_version: string | null;
  to_version: string | null;
  /** ISO timestamp. */
  finished_at: string | null;
  /** Machine-readable failure (`ChecksumMismatch`, `InstallerFailed`, …), `null` on success. */
  failure: string | null;
  message: string | null;
}

export interface UpdateStatusDto {
  state: UpdateState;
  current_version: string;
  /** Newest stable release (`null`: unknown / never checked). */
  latest_version: string | null;
  release_url: string | null;
  /** Release notes (Markdown, truncated to 20 000 characters). */
  release_notes: string | null;
  published_at: string | null;
  /** File name of the Windows installer asset (`QouchPotato-Setup-<version>-x64.exe`). */
  installer_asset: string | null;
  installer_size: number | null;
  progress_pct: number | null;
  /** An install can be requested right now (supported, policy `enabled`, newer, not blocked, installer present). */
  can_install: boolean;
  install_mode: InstallMode;
  /** Short German explanation (why waiting / deferred / failed / unsupported), `null` otherwise. */
  reason: string | null;
  last_check_at: string | null;
  last_result: LastUpdateResultDto | null;
  /** Versions that failed or were rolled back and are never installed automatically again. */
  blocked_versions: string[];
  deferred_source: UpdateDeferSource | null;
  /** An install will start on its own as soon as the appliance is idle / the blocking activity ended. */
  install_pending: boolean;
}

// ---------------------------------------------------------------------------
// Zod schemas
// ---------------------------------------------------------------------------

const isoTimestamp = z.iso.datetime({ offset: true });
const version = z.string().min(1).max(64);

export const lastUpdateResultSchema = z.object({
  result: z.enum(UPDATE_RESULTS),
  from_version: version.nullable(),
  to_version: version.nullable(),
  finished_at: isoTimestamp.nullable(),
  failure: z.string().max(128).nullable(),
  message: z.string().max(2048).nullable(),
});

export const updateStatusSchema = z.object({
  state: z.enum(UPDATE_STATES),
  current_version: version,
  latest_version: version.nullable(),
  release_url: z.string().max(2048).nullable(),
  release_notes: z.string().max(20_000).nullable(),
  published_at: isoTimestamp.nullable(),
  installer_asset: z.string().max(256).nullable(),
  installer_size: z.number().int().min(0).nullable(),
  progress_pct: z.number().min(0).max(100).nullable(),
  can_install: z.boolean(),
  install_mode: z.enum(INSTALL_MODES),
  reason: z.string().max(512).nullable(),
  last_check_at: isoTimestamp.nullable(),
  last_result: lastUpdateResultSchema.nullable(),
  blocked_versions: z.array(version).max(1000),
  deferred_source: z.enum(UPDATE_DEFER_SOURCES).nullable(),
  install_pending: z.boolean(),
});

/** `GET /api/v1/updates/status` and `POST /api/v1/updates/check`. */
export const updateStatusResponseSchema = z.object({ ok: z.literal(true), updates: updateStatusSchema });
export type UpdateStatusResponse = z.output<typeof updateStatusResponseSchema>;

/** `POST /api/v1/updates/install`: `200 started` (handed to the updater) or `202 deferred`. */
export const updateInstallResponseSchema = z.object({
  ok: z.literal(true),
  status: z.enum(["started", "deferred"]),
  updates: updateStatusSchema,
});
export type UpdateInstallResponse = z.output<typeof updateInstallResponseSchema>;

/** `POST /api/v1/updates/cancel`: `cancelled: false` when nothing was pending. */
export const updateCancelResponseSchema = z.object({
  ok: z.literal(true),
  cancelled: z.boolean(),
  updates: updateStatusSchema,
});
export type UpdateCancelResponse = z.output<typeof updateCancelResponseSchema>;

const _statusMatches: Equals<z.output<typeof updateStatusSchema>, UpdateStatusDto> = true;
const _resultMatches: Equals<z.output<typeof lastUpdateResultSchema>, LastUpdateResultDto> = true;
void _statusMatches;
void _resultMatches;
