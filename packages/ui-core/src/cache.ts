import {
  type CacheAction,
  type CacheActionResponse,
  type CacheCategory,
  type CacheClearResponse,
  type CacheFilter,
  type CacheItemsResponse,
  type CacheOverviewResponse,
  type CacheSort,
  TRAILER_ERROR_LABELS,
} from "@qouchpotato/protocol";
import type { DaemonClient } from "./client.js";

/** What the daemon keeps on disk, for the cache menu of the launcher (`/api/v1/cache*`). */

export const CACHE_PATH = "/api/v1/cache";
/** Deleting a large category takes a while. */
const CACHE_CLEAR_TIMEOUT_MS = 120_000;

type CacheHttp = Pick<DaemonClient, "http">;

export const CACHE_CATEGORY_LABELS: Readonly<Record<CacheCategory, string>> = Object.freeze({
  trailers: "Trailer",
  jellyfin_images: "Jellyfin-Bilder",
  other_images: "Andere Bilder",
  immich_photos: "Immich-Fotos",
  tools: "Werkzeuge",
});

export const CACHE_ACTION_LABELS: Readonly<Record<CacheAction, string>> = Object.freeze({
  delete: "Löschen",
  refresh: "Neu laden",
  block: "Löschen & nicht mehr laden",
});

export const CACHE_STATUS_LABELS: Readonly<Record<CacheActionResponse["status"], string>> = Object.freeze({
  deleted: "Gelöscht.",
  refreshed: "Neu geladen.",
  refreshing: "Wird im Hintergrund neu geladen.",
  blocked: "Gelöscht und wird nicht mehr geladen.",
});

/** `1,5 GB`; steps of 1024. */
export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toLocaleString("de-DE", { maximumFractionDigits: unit < 2 ? 0 : 1 })} ${units[unit]}`;
}

/** Text for the failure code of an entry; unknown codes are shown as they are. */
export function cacheErrorLabel(code: string): string {
  return (TRAILER_ERROR_LABELS as Readonly<Record<string, string>>)[code] ?? code;
}

export function fetchCacheOverview(client: CacheHttp): Promise<CacheOverviewResponse> {
  return client.http.get<CacheOverviewResponse>(CACHE_PATH);
}

export interface CacheItemsRequest {
  offset?: number;
  limit?: number;
  search?: string;
  sort?: CacheSort;
  filter?: CacheFilter;
}

export function fetchCacheItems(
  client: CacheHttp,
  category: CacheCategory,
  request: CacheItemsRequest = {},
): Promise<CacheItemsResponse> {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(request)) {
    if (value !== undefined && value !== "") query.set(name, String(value));
  }
  const suffix = query.size > 0 ? `?${query}` : "";
  return client.http.get<CacheItemsResponse>(`${CACHE_PATH}/${category}/items${suffix}`);
}

export function runCacheAction(
  client: CacheHttp,
  category: CacheCategory,
  key: string,
  action: CacheAction,
): Promise<CacheActionResponse> {
  const path = `${CACHE_PATH}/${category}/items/${encodeURIComponent(key)}`;
  return client.http.post<CacheActionResponse>(path, { action });
}

export function clearCache(client: CacheHttp, category: CacheCategory): Promise<CacheClearResponse> {
  const options = { timeoutMs: CACHE_CLEAR_TIMEOUT_MS };
  return client.http.post<CacheClearResponse>(`${CACHE_PATH}/${category}/clear`, {}, options);
}
