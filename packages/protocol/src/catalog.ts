import { z } from "zod";
import {
  CATALOG_ACTIONS,
  CATALOG_ITEM_KINDS,
  CATALOG_PROVIDERS,
  CATALOG_ROW_LAYOUTS,
  CATALOG_SECTIONS,
  type CatalogAction,
  type CatalogItemKind,
  type CatalogProviderId,
  type CatalogRowLayout,
  type CatalogSection,
} from "./constants.js";
import type { Equals } from "./type-utils.js";

/**
 * Media catalog of the launcher shell v2 (`/api/v1/catalog/*`): provider-neutral dashboard rows and items.
 * The enumerations live in `constants.ts` (Zod-free, also used by `settings.ts`).
 *
 * Item ids carry a provider prefix (`jf:`, `steam:`, `tw:`, `ytm:`) and are opaque to clients. Images are URLs the
 * launcher can load without credentials (signed `/img/v1/...`); a catalog response never contains provider tokens.
 */

export interface CatalogImage {
  url: string;
  blurhash?: string;
  w?: number;
  h?: number;
}

/** Viewer profile / account an item belongs to (avatar badges on media cards). */
export interface CatalogAccountBadge {
  id: string;
  name: string;
  color?: string;
  avatar_url?: string;
}

export interface CatalogItem {
  id: string;
  provider: CatalogProviderId;
  kind: CatalogItemKind;
  title: string;
  subtitle?: string;
  year?: number;
  runtime_min?: number;
  rating?: { community?: number; official?: string };
  episode?: { series: string; season: number; episode: number };
  progress_pct?: number;
  /** `CatalogBadge` values; unknown strings are allowed for forward compatibility. */
  badges: string[];
  overview?: string;
  images: { backdrop?: CatalogImage; logo?: CatalogImage; poster?: CatalogImage; thumb?: CatalogImage };
  actions: CatalogAction[];
  accounts?: CatalogAccountBadge[];
  meta?: Record<string, string | number>;
}

export interface CatalogMediaStream {
  type: string;
  codec?: string;
  language?: string;
  title?: string;
  channels?: number;
  /** Set only for streams that can be chosen for playback (the server's stream index, not a player track id). */
  index?: number;
  /** What plays without a choice, following the account's language preferences. */
  is_default?: boolean;
}

/** `GET /api/v1/catalog/item/:id`. */
export interface CatalogItemDetail extends CatalogItem {
  genres?: string[];
  directors?: string[];
  cast?: string[];
  media_streams?: CatalogMediaStream[];
  /** The item `media_streams` belongs to, if it is not this one (the next episode of a series). */
  media_item_id?: string;
}

export interface DashboardRow {
  id: string;
  title: string;
  layout: CatalogRowLayout;
  provider: CatalogProviderId;
  items: CatalogItem[];
  /** The row is a guess (e.g. "next up" derived from the play history), not a list curated by the provider. */
  heuristic?: boolean;
}

/** `GET /api/v1/catalog/:section`. */
export interface CatalogResponse {
  section: CatalogSection;
  profile?: string | null;
  /** ISO timestamp. */
  generated_at: string;
  rows: DashboardRow[];
}

/** Body of `POST /api/v1/catalog/play`. */
export interface CatalogPlayRequest {
  id: string;
  resume?: boolean;
  profile?: string;
  /** The user agreed to what `confirmation_required` asked. */
  confirm?: boolean;
  /** `CatalogMediaStream.index` of the audio stream to play. */
  audio_track_index?: number;
  /** `CatalogMediaStream.index` of the subtitle stream to show, `-1`: no subtitles. */
  subtitle_track_index?: number;
  /** `media_item_id` of the details the indices were taken from; they are ignored if another item plays. */
  media_item_id?: string;
}

/** Starting the item needs another Steam account to be signed in. */
export interface CatalogPlayConfirmation {
  kind: "steam_account";
  steam_id: string;
  persona: string;
  /** Usual duration of the switch in seconds. */
  eta_s: number;
}

export interface CatalogPlayResult {
  ok: true;
  started: boolean;
  app_id?: string;
  player?: string;
  /** Nothing was started yet: the user has to confirm first (`message` explains what). */
  confirmation_required?: boolean;
  /** What to confirm; repeat the request with `confirm: true` and `profile`. */
  confirmation?: CatalogPlayConfirmation;
  message?: string;
}

// ---------------------------------------------------------------------------
// Zod schemas
// ---------------------------------------------------------------------------

export const CATALOG_ITEM_ID_MAX_LENGTH = 256;
export const CATALOG_PROFILE_ID_MAX_LENGTH = 128;

const itemId = z.string().min(1).max(CATALOG_ITEM_ID_MAX_LENGTH);
const url = z.string().min(1).max(4096);
const label = z.string().max(512);
const count = z.number().int().min(0);

export const catalogProfileIdSchema = z.string().trim().min(1).max(CATALOG_PROFILE_ID_MAX_LENGTH);

export const catalogImageSchema = z.object({
  url,
  blurhash: z.string().max(256).optional(),
  w: z.number().int().positive().optional(),
  h: z.number().int().positive().optional(),
});

export const catalogAccountBadgeSchema = z.object({
  id: z.string().min(1).max(CATALOG_PROFILE_ID_MAX_LENGTH),
  name: z.string().max(128),
  color: z.string().max(32).optional(),
  avatar_url: url.optional(),
});

export const catalogItemSchema = z.object({
  id: itemId,
  provider: z.enum(CATALOG_PROVIDERS),
  kind: z.enum(CATALOG_ITEM_KINDS),
  title: label,
  subtitle: label.optional(),
  year: z.number().int().optional(),
  runtime_min: z.number().min(0).optional(),
  rating: z.object({ community: z.number().optional(), official: z.string().max(64).optional() }).optional(),
  episode: z.object({ series: label, season: count, episode: count }).optional(),
  progress_pct: z.number().min(0).max(100).optional(),
  badges: z.array(z.string().min(1).max(64)).max(32),
  overview: z.string().max(20_000).optional(),
  images: z.object({
    backdrop: catalogImageSchema.optional(),
    logo: catalogImageSchema.optional(),
    poster: catalogImageSchema.optional(),
    thumb: catalogImageSchema.optional(),
  }),
  actions: z.array(z.enum(CATALOG_ACTIONS)).max(16),
  accounts: z.array(catalogAccountBadgeSchema).max(32).optional(),
  meta: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
});

export const catalogMediaStreamSchema = z.object({
  type: z.string().max(64),
  codec: z.string().max(64).optional(),
  language: z.string().max(64).optional(),
  title: label.optional(),
  channels: count.optional(),
  index: count.optional(),
  is_default: z.boolean().optional(),
});

export const catalogItemDetailSchema = catalogItemSchema.extend({
  genres: z.array(label).max(100).optional(),
  directors: z.array(label).max(100).optional(),
  cast: z.array(label).max(500).optional(),
  media_streams: z.array(catalogMediaStreamSchema).max(200).optional(),
  media_item_id: itemId.optional(),
});

export const dashboardRowSchema = z.object({
  id: z.string().min(1).max(CATALOG_ITEM_ID_MAX_LENGTH),
  title: label,
  layout: z.enum(CATALOG_ROW_LAYOUTS),
  provider: z.enum(CATALOG_PROVIDERS),
  items: z.array(catalogItemSchema),
  heuristic: z.boolean().optional(),
});

export const catalogResponseSchema = z.object({
  section: z.enum(CATALOG_SECTIONS),
  profile: z.string().max(CATALOG_PROFILE_ID_MAX_LENGTH).nullable().optional(),
  generated_at: z.iso.datetime({ offset: true }),
  rows: z.array(dashboardRowSchema),
});

export const catalogPlayRequestSchema = z
  .object({
    id: itemId,
    resume: z.boolean().optional(),
    profile: catalogProfileIdSchema.optional(),
    confirm: z.boolean().optional(),
    audio_track_index: count.optional(),
    subtitle_track_index: z.number().int().min(-1).optional(),
    media_item_id: itemId.optional(),
  })
  .strict();

export const catalogPlayResultSchema = z.object({
  ok: z.literal(true),
  started: z.boolean(),
  app_id: z.string().max(128).optional(),
  player: z.string().max(128).optional(),
  confirmation_required: z.boolean().optional(),
  confirmation: z
    .object({
      kind: z.literal("steam_account"),
      steam_id: z.string().min(1).max(32),
      persona: z.string().max(128),
      eta_s: count,
    })
    .optional(),
  message: z.string().max(2048).optional(),
});

/** Payload of the `catalog_invalidated` EVENT. */
export const catalogInvalidatedPayloadSchema = z.object({
  provider: z.enum(CATALOG_PROVIDERS).optional(),
  profile: z.string().max(CATALOG_PROFILE_ID_MAX_LENGTH).optional(),
});
export type CatalogInvalidatedPayload = z.output<typeof catalogInvalidatedPayloadSchema>;

const _imageMatches: Equals<z.output<typeof catalogImageSchema>, CatalogImage> = true;
const _accountMatches: Equals<z.output<typeof catalogAccountBadgeSchema>, CatalogAccountBadge> = true;
const _itemMatches: Equals<z.output<typeof catalogItemSchema>, CatalogItem> = true;
const _detailMatches: Equals<z.output<typeof catalogItemDetailSchema>, CatalogItemDetail> = true;
const _rowMatches: Equals<z.output<typeof dashboardRowSchema>, DashboardRow> = true;
const _responseMatches: Equals<z.output<typeof catalogResponseSchema>, CatalogResponse> = true;
const _requestMatches: Equals<z.output<typeof catalogPlayRequestSchema>, CatalogPlayRequest> = true;
const _resultMatches: Equals<z.output<typeof catalogPlayResultSchema>, CatalogPlayResult> = true;
void _imageMatches;
void _accountMatches;
void _itemMatches;
void _detailMatches;
void _rowMatches;
void _responseMatches;
void _requestMatches;
void _resultMatches;
