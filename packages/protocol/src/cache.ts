import { z } from "zod";

/**
 * What the daemon keeps on disk: `GET /api/v1/cache`, `GET /api/v1/cache/:category/items`,
 * `POST /api/v1/cache/:category/items/:key` and `POST /api/v1/cache/:category/clear`.
 */

export const CACHE_IMAGE_CATEGORIES = ["jellyfin_images", "other_images", "immich_photos"] as const;
export type CacheImageCategory = (typeof CACHE_IMAGE_CATEGORIES)[number];

export const CACHE_CATEGORIES = ["trailers", ...CACHE_IMAGE_CATEGORIES, "tools"] as const;
export type CacheCategory = (typeof CACHE_CATEGORIES)[number];

/** `block`: delete and never load again (trailers only). */
export const CACHE_ACTIONS = ["delete", "refresh", "block"] as const;
export type CacheAction = (typeof CACHE_ACTIONS)[number];

/** All descending: biggest, newest, most recently used first. */
export const CACHE_SORTS = ["size", "date", "last_accessed"] as const;
export type CacheSort = (typeof CACHE_SORTS)[number];

export const CACHE_FILTERS = ["all", "failed"] as const;
export type CacheFilter = (typeof CACHE_FILTERS)[number];

export const CACHE_PAGE_SIZE = 50;
export const CACHE_PAGE_MAX = 200;

/** Query string of the item list. */
export const cacheItemsQuerySchema = z
  .object({
    offset: z.coerce.number().int().min(0).default(0),
    limit: z.coerce.number().int().min(1).max(CACHE_PAGE_MAX).default(CACHE_PAGE_SIZE),
    search: z.string().trim().max(200).default(""),
    sort: z.enum(CACHE_SORTS).default("date"),
    filter: z.enum(CACHE_FILTERS).default("all"),
  })
  .strict();
export type CacheItemsQuery = z.output<typeof cacheItemsQuerySchema>;

export const cacheActionRequestSchema = z.object({ action: z.enum(CACHE_ACTIONS) }).strict();

export const cacheOverviewResponseSchema = z.object({
  ok: z.literal(true),
  categories: z.array(
    z.object({
      category: z.enum(CACHE_CATEGORIES),
      /** Files on disk, those of PIN protected accounts included. */
      count: z.number().int().min(0),
      bytes: z.number().int().min(0),
      failed: z.number().int().min(0),
      /** `null`: no limit. */
      limit_bytes: z.number().int().min(0).nullable(),
      /** The limit counts for all categories that report `true` together. */
      shared_limit: z.boolean(),
      retention_days: z.number().int().min(0).nullable(),
    }),
  ),
});
export type CacheOverviewResponse = z.output<typeof cacheOverviewResponseSchema>;
export type CacheCategorySummary = CacheOverviewResponse["categories"][number];

export const cacheItemSchema = z.object({
  key: z.string(),
  category: z.enum(CACHE_CATEGORIES),
  /** `null`: not known, e.g. a file from before the index existed. */
  title: z.string().nullable(),
  /** Image provider, source of a trailer or version of a tool. */
  source: z.string().nullable(),
  /** Without query and credentials. */
  source_url: z.string().nullable(),
  bytes: z.number().int().min(0),
  created_at: z.string().nullable(),
  last_accessed_at: z.string().nullable(),
  mime_type: z.string().nullable(),
  /** Signed and relative; images only. */
  preview_url: z.string().nullable(),
  /** Accounts that have it (Jellyfin). */
  profile_ids: z.array(z.string()),
  /** Only of PIN protected accounts; listed only with `cache.show_protected_in_cache`. */
  protected: z.boolean(),
  /** Code of the last failure. */
  error: z.string().nullable(),
  /** What `POST …/items/:key` accepts for it. */
  actions: z.array(z.enum(CACHE_ACTIONS)),
});
export type CacheItem = z.output<typeof cacheItemSchema>;

export const cacheItemsResponseSchema = z.object({
  ok: z.literal(true),
  category: z.enum(CACHE_CATEGORIES),
  /** Matching items, all pages. */
  total: z.number().int().min(0),
  offset: z.number().int().min(0),
  limit: z.number().int().min(1),
  /** Items left out because they belong to PIN protected accounts. */
  hidden: z.number().int().min(0),
  items: z.array(cacheItemSchema),
});
export type CacheItemsResponse = z.output<typeof cacheItemsResponseSchema>;

export const cacheActionResponseSchema = z.object({
  ok: z.literal(true),
  /** `refreshing`: it is loaded again in the background. */
  status: z.enum(["deleted", "refreshed", "refreshing", "blocked"]),
});
export type CacheActionResponse = z.output<typeof cacheActionResponseSchema>;

export const cacheClearResponseSchema = z.object({ ok: z.literal(true), removed: z.number().int().min(0) });
export type CacheClearResponse = z.output<typeof cacheClearResponseSchema>;
