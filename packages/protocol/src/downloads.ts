import { z } from "zod";

/**
 * Every download of the appliance as one kind of job: `GET /api/v1/downloads`, `POST /api/v1/downloads/:id/retry` and
 * `EVENT download.progress`. Jobs live in memory only and are not part of the state: progress would otherwise be
 * patched to every client.
 */

export const DOWNLOAD_KINDS = [
  "trailer_youtube",
  "trailer_jellyfin",
  "trailer_steam",
  "tool",
  "winget",
  "app_update",
  "jellyfin_images",
] as const;
export type DownloadKind = (typeof DOWNLOAD_KINDS)[number];

export const DOWNLOAD_STATUSES = ["queued", "downloading", "completed", "failed", "cancelled"] as const;
export type DownloadStatus = (typeof DOWNLOAD_STATUSES)[number];

const bytes = z.number().int().min(0).nullable();

export const downloadJobSchema = z.object({
  /** Stable for the same thing: a new attempt replaces the old one (`trailer:<title>`, `tool:<name>`, …). */
  id: z.string().min(1).max(256),
  kind: z.enum(DOWNLOAD_KINDS),
  title: z.string().max(512),
  status: z.enum(DOWNLOAD_STATUSES),
  /** `null`: unknown, show an indeterminate bar. */
  progressPct: z.number().min(0).max(100).nullable(),
  bytesDownloaded: bytes,
  bytesTotal: bytes,
  /** German text of the failure. */
  error: z.string().max(512).nullable(),
  /** `POST /api/v1/downloads/:id/retry` is accepted right now. */
  retryable: z.boolean(),
  /** ISO timestamp. */
  updatedAt: z.string(),
});
export type DownloadJob = z.output<typeof downloadJobSchema>;

/** `GET /api/v1/downloads`: running and waiting jobs first, then the finished ones, newest first. */
export const downloadsResponseSchema = z.object({ ok: z.literal(true), jobs: z.array(downloadJobSchema) });
export type DownloadsResponse = z.output<typeof downloadsResponseSchema>;

export const downloadRetryResponseSchema = z.object({ ok: z.literal(true), job: downloadJobSchema });
export type DownloadRetryResponse = z.output<typeof downloadRetryResponseSchema>;

/** `EVENT.name`: the jobs that changed, at most one event per second. */
export const DOWNLOAD_PROGRESS_EVENT = "download.progress";
export const downloadProgressPayloadSchema = z.object({ jobs: z.array(downloadJobSchema) });
export type DownloadProgressPayload = z.output<typeof downloadProgressPayloadSchema>;

/** Id of the job of a trailer; `titleId` is the id of a `TrailerQueueItem`. */
export const trailerDownloadId = (titleId: string): string => `trailer:${titleId}`;
