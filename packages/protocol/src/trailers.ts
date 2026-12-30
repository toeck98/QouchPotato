import { z } from "zod";
import { CATALOG_ITEM_ID_MAX_LENGTH } from "./catalog.js";
import { PREVIEW_PHASES } from "./state.js";

/** Trailers of the dashboard cards: `POST /api/v1/trailers/preview` and `EVENT trailer_ready`. */

export const TRAILER_CODECS = ["av1", "vp9", "h264"] as const;
export type TrailerCodec = (typeof TRAILER_CODECS)[number];

/**
 * `ready`: `trailer` is set. `pending`: it is being loaded, `trailer_ready` follows. `unavailable`: there is none that
 * works. `disabled`: trailers are off, in general or for the accounts of this card.
 */
export const TRAILER_STATUSES = ["ready", "pending", "unavailable", "disabled"] as const;
export type TrailerStatus = (typeof TRAILER_STATUSES)[number];

const itemId = z.string().min(1).max(CATALOG_ITEM_ID_MAX_LENGTH);

/** The focused card. A trailer that is missing is loaded next. */
export const trailerPreviewRequestSchema = z
  .object({
    item_id: itemId,
    /** What this browser decodes smoothly; decides which files are loaded from now on. */
    codecs: z.array(z.enum(TRAILER_CODECS)).min(1).max(TRAILER_CODECS.length).optional(),
  })
  .strict();
export type TrailerPreviewRequest = z.output<typeof trailerPreviewRequestSchema>;

export const trailerRefSchema = z.object({
  key: z.string().min(1).max(128),
  /** Signed and relative; valid for some hours. */
  url: z.string().min(1).max(4096),
  duration_s: z.number().positive(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  has_audio: z.boolean(),
});
export type TrailerRef = z.output<typeof trailerRefSchema>;

export const trailerPreviewResponseSchema = z.object({
  ok: z.literal(true),
  status: z.enum(TRAILER_STATUSES),
  trailer: trailerRefSchema.optional(),
});
export type TrailerPreviewResponse = z.output<typeof trailerPreviewResponseSchema>;

/** `POST /api/v1/trailers/error`: the file cannot be played; it is replaced by another trailer. */
export const trailerErrorRequestSchema = z.object({ key: z.string().min(1).max(128) }).strict();

/** `POST /api/v1/trailers/state`: what the launcher shows right now (→ `state.preview`). */
export const previewReportSchema = z
  .object({ phase: z.enum(PREVIEW_PHASES), item_id: itemId.nullable(), muted: z.boolean() })
  .strict();
export type PreviewReport = z.output<typeof previewReportSchema>;

/** `GET /api/v1/trailers/item/:id`: which trailer a card has and who chose it. */
export const trailerItemResponseSchema = z.object({
  ok: z.literal(true),
  status: z.enum(TRAILER_STATUSES),
  /** `video`: a YouTube video chosen by hand; `none`: this title should have no trailer. */
  choice: z.enum(["auto", "video", "none"]),
  source: z.enum(["jellyfin", "steam", "youtube"]).nullable(),
  /** YouTube id of the trailer. */
  video: z.string().nullable(),
});
export type TrailerItemResponse = z.output<typeof trailerItemResponseSchema>;

/**
 * `POST /api/v1/trailers/override`: another trailer for all cards that share it (e.g. the episodes of a season).
 * `video`: link or id of a YouTube video, `null` = no trailer, absent = choose automatically again.
 */
export const trailerOverrideRequestSchema = z
  .object({ item_id: itemId, video: z.string().trim().min(1).max(500).nullable().optional() })
  .strict();
export type TrailerOverrideRequest = z.output<typeof trailerOverrideRequestSchema>;

/** `POST /api/v1/trailers/sync`. A pause ends with a restart at the latest; `clear` empties the cache. */
export const TRAILER_SYNC_ACTIONS = ["refresh", "pause", "resume", "clear"] as const;
export type TrailerSyncAction = (typeof TRAILER_SYNC_ACTIONS)[number];
export const trailerSyncRequestSchema = z.object({ action: z.enum(TRAILER_SYNC_ACTIONS) }).strict();

/** `GET /api/v1/trailers/queue`: what is still to be loaded. Read on demand, not part of the state. */
export const TRAILER_QUEUE_LIMIT = 50;
export const TRAILER_QUEUE_STATUSES = ["running", "queued", "waiting", "failed"] as const;
export type TrailerQueueStatus = (typeof TRAILER_QUEUE_STATUSES)[number];

export const TRAILER_QUEUE_WAITS = [
  "paused",
  "vpn",
  "tools",
  "retry",
  "later",
  "source_blocked",
  "hourly_limit",
  "daily_limit",
  "network",
  "idle_only",
] as const;
export type TrailerQueueWait = (typeof TRAILER_QUEUE_WAITS)[number];

export const trailerQueueItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  /** Season of a show, if the trailer is for a later one. */
  season: z.number().int().nullable(),
  provider: z.enum(["jellyfin", "steam"]),
  /** Source that is loaded from; `null`: still looking for one, or none. */
  source: z.enum(["jellyfin", "steam", "youtube"]).nullable(),
  status: z.enum(TRAILER_QUEUE_STATUSES),
  /** 0 = the card looked at, 4 = stock for the future. */
  priority: z.number().int().min(0).max(4),
  wait: z.enum(TRAILER_QUEUE_WAITS).nullable(),
  /** ISO time the wait ends, if known. */
  until: z.string().nullable(),
  /** Code of the last failure; `NOT_FOUND`: there is no trailer. */
  error: z.string().nullable(),
});
export type TrailerQueueItem = z.output<typeof trailerQueueItemSchema>;

export const trailerQueueResponseSchema = z.object({
  ok: z.literal(true),
  enabled: z.boolean(),
  /** All of them, also those beyond the limit of `items`. */
  counts: z.object({
    running: z.number().int(),
    queued: z.number().int(),
    waiting: z.number().int(),
    failed: z.number().int(),
  }),
  items: z.array(trailerQueueItemSchema).max(TRAILER_QUEUE_LIMIT),
});
export type TrailerQueueResponse = z.output<typeof trailerQueueResponseSchema>;

/** German texts for the codes of failed trailer downloads (`TrailerQueueItem.error`, `DownloadJob.error`). */
export const TRAILER_ERROR_LABELS: Readonly<Record<string, string>> = Object.freeze({
  BOT_CHECK: "YouTube verlangt eine Bestätigung",
  RATE_LIMIT: "zu viele Anfragen",
  NETWORK: "Netzwerkproblem",
  TOOL_MISSING: "ein Werkzeug fehlt",
  TOOL_OUTDATED: "yt-dlp ist veraltet",
  FAILED: "Fehler beim Verarbeiten (Details im Protokoll)",
  NOT_FOUND: "kein Trailer gefunden",
  GONE: "Video nicht mehr verfügbar",
  AGE_GATE: "Video hat eine Altersbeschränkung",
  GEO: "Video ist hier gesperrt",
  UNSUITABLE: "Video ist ungeeignet",
  ENCODE_LATER: "wartet auf Umwandlung",
});

/** `POST /api/v1/images/reload`: empties the image cache and renews the catalog. */
export const imageReloadResponseSchema = z.object({ ok: z.literal(true), removed: z.number().int().min(0) });
export type ImageReloadResponse = z.output<typeof imageReloadResponseSchema>;

/** `EVENT.name`: trailers a client asked for are ready now. */
export const TRAILER_READY_EVENT = "trailer_ready";
export const trailerReadyPayloadSchema = z.object({ item_ids: z.array(itemId) });
export type TrailerReadyPayload = z.output<typeof trailerReadyPayloadSchema>;
