import {
  CATALOG_INVALIDATED_EVENT,
  type CatalogInvalidatedPayload,
  type CatalogItemDetail,
  type CatalogPlayResult,
  type CatalogProviderId,
  type CatalogResponse,
  type CatalogSection,
  type DashboardRow,
  type ImageReloadResponse,
} from "@qouchpotato/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import type { DaemonClient } from "./client.js";
import {
  DaemonAbortError,
  type DaemonHttp,
  DaemonHttpError,
  daemonErrorMessage,
  httpErrorFrom,
  readJsonBody,
} from "./http.js";
import { useDaemonSelector } from "./react.js";

/**
 * Media catalog (PR 19): REST helpers for `/api/v1/catalog/*` and hooks that keep a section or an item current.
 * Daemons without a catalog (404) look like an empty one, so the launcher always has something to render.
 */

/** Anything with a daemon HTTP client (`DaemonClient`, `DaemonApi.client`). */
export interface CatalogApi {
  readonly http: Pick<DaemonHttp, "raw" | "get" | "post" | "timeoutMs">;
}

export const CATALOG_PATH = "/api/v1/catalog";

const NO_ROWS: readonly DashboardRow[] = Object.freeze([]);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

const withProfile = (path: string, profile: string | undefined): string =>
  profile === undefined ? path : `${path}?profile=${encodeURIComponent(profile)}`;

// ---------------------------------------------------------------------------
// REST helpers
// ---------------------------------------------------------------------------

export interface FetchCatalogSectionOptions {
  client: CatalogApi;
  section: CatalogSection;
  profile?: string;
  /** ETag of the copy the caller already has (sent as `If-None-Match`). */
  etag?: string | null;
  signal?: AbortSignal;
}

export type CatalogSectionFetch =
  /** `304`: the caller's copy is current. */
  { notModified: true; etag: string } | { notModified: false; data: CatalogResponse; etag: string | null };

function emptySection(section: CatalogSection, profile: string | undefined): CatalogResponse {
  return { section, profile: profile ?? null, generated_at: new Date(0).toISOString(), rows: [] };
}

/** Rows of a section. `404` (older daemon) or an unexpected body → no rows; other failures throw. */
export async function fetchCatalogSection(options: FetchCatalogSectionOptions): Promise<CatalogSectionFetch> {
  const { client, section, profile, etag, signal } = options;
  const res = await client.http.raw("GET", withProfile(`${CATALOG_PATH}/${section}`, profile), {
    timeoutMs: client.http.timeoutMs,
    ...(etag ? { headers: { "If-None-Match": etag } } : {}),
    ...(signal ? { signal } : {}),
  });
  if (res.status === 304 && etag) return { notModified: true, etag };
  const body = await readJsonBody(res);
  if (!res.ok && res.status !== 404) throw httpErrorFrom(res.status, body);
  if (!res.ok || !isObject(body) || !Array.isArray(body["rows"])) {
    return { notModified: false, data: emptySection(section, profile), etag: null };
  }
  return { notModified: false, data: body as unknown as CatalogResponse, etag: res.headers.get("ETag") };
}

/** Empties the daemon's image cache; the catalog follows with `catalog_invalidated`. */
export function reloadImages(client: CatalogApi): Promise<ImageReloadResponse> {
  return client.http.post<ImageReloadResponse>("/api/v1/images/reload");
}

export interface FetchCatalogDetailOptions {
  client: CatalogApi;
  id: string;
  profile?: string;
  signal?: AbortSignal;
}

/** Details of an item, `null` if the daemon does not know it. */
export async function fetchCatalogDetail(options: FetchCatalogDetailOptions): Promise<CatalogItemDetail | null> {
  const { client, id, profile, signal } = options;
  try {
    const path = withProfile(`${CATALOG_PATH}/item/${encodeURIComponent(id)}`, profile);
    const body = await client.http.get<unknown>(path, signal ? { signal } : {});
    return isObject(body) && typeof body["id"] === "string" ? (body as unknown as CatalogItemDetail) : null;
  } catch (e) {
    if (e instanceof DaemonHttpError && e.status === 404) return null;
    throw e;
  }
}

export interface PlayCatalogItemOptions {
  client: CatalogApi;
  id: string;
  /** `true`: continue at the saved position, `false`: from the beginning, absent: the provider decides. */
  resume?: boolean;
  profile?: string;
  /** The user agreed to the `confirmation` of the previous answer. */
  confirm?: boolean;
  /** `CatalogMediaStream.index` of the streams to play (`subtitleTrackIndex` -1: none); absent: the defaults. */
  audioTrackIndex?: number;
  subtitleTrackIndex?: number;
  /** `media_item_id` of the details the indices were taken from. */
  mediaItemId?: string;
  signal?: AbortSignal;
}

/** Starts an item. Every failure throws (`DaemonHttpError` with the daemon's message), including unknown items. */
export function playCatalogItem(options: PlayCatalogItemOptions): Promise<CatalogPlayResult> {
  const { client, id, resume, profile, confirm, audioTrackIndex, subtitleTrackIndex, mediaItemId, signal } = options;
  const body = {
    id,
    ...(resume !== undefined ? { resume } : {}),
    ...(profile !== undefined ? { profile } : {}),
    ...(confirm !== undefined ? { confirm } : {}),
    ...(audioTrackIndex !== undefined ? { audio_track_index: audioTrackIndex } : {}),
    ...(subtitleTrackIndex !== undefined ? { subtitle_track_index: subtitleTrackIndex } : {}),
    ...(mediaItemId !== undefined ? { media_item_id: mediaItemId } : {}),
  };
  return client.http.post<CatalogPlayResult>(`${CATALOG_PATH}/play`, body, {
    timeoutMs: PLAY_TIMEOUT_MS,
    ...(signal ? { signal } : {}),
  });
}

/** Starting Jellyfin Media Player and waiting for its session takes longer than an ordinary request. */
export const PLAY_TIMEOUT_MS = 40_000;

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

function invalidationOf(payload: unknown): CatalogInvalidatedPayload {
  if (!isObject(payload)) return {};
  const { provider, profile } = payload;
  return {
    ...(typeof provider === "string" ? { provider: provider as CatalogProviderId } : {}),
    ...(typeof profile === "string" ? { profile } : {}),
  };
}

/** True if an invalidation may concern the view of `profile` (`undefined` = the view across all profiles). */
const profileMatches = (payload: CatalogInvalidatedPayload, profile: string | undefined): boolean =>
  payload.profile === undefined || profile === undefined || payload.profile === profile;

/**
 * Calls `reload` when the catalog changed (`catalog_invalidated` accepted by `matches`), and after a reconnect:
 * events may have been missed while the socket was down, or the first request failed because the daemon was.
 */
function useCatalogRefresh(
  client: DaemonClient,
  matches: (payload: CatalogInvalidatedPayload) => boolean,
  reload: () => void,
  failed: boolean,
): void {
  const latest = useRef({ matches, reload, failed });
  latest.current = { matches, reload, failed };
  useEffect(
    () =>
      client.onEvent((event) => {
        if (event.type !== "event" || event.name !== CATALOG_INVALIDATED_EVENT) return;
        if (latest.current.matches(invalidationOf(event.payload))) latest.current.reload();
      }),
    [client],
  );
  const connected = useDaemonSelector(client, (s) => s.connected);
  const lostConnection = useRef(false);
  useEffect(() => {
    if (!connected) return;
    if (lostConnection.current || latest.current.failed) latest.current.reload();
    lostConnection.current = false;
    return () => {
      lostConnection.current = true;
    };
  }, [connected]);
}

interface CachedSection {
  data: CatalogResponse;
  etag: string | null;
}

const SECTION_CACHE_SIZE = 50;
/** Last known rows per connection: switching back to a section shows them at once while they are revalidated. */
const sectionCaches = new WeakMap<DaemonClient, Map<string, CachedSection>>();

function sectionCacheOf(client: DaemonClient): Map<string, CachedSection> {
  let cache = sectionCaches.get(client);
  if (!cache) {
    cache = new Map();
    sectionCaches.set(client, cache);
  }
  return cache;
}

function rememberSection(client: DaemonClient, key: string, value: CachedSection): void {
  const cache = sectionCacheOf(client);
  cache.delete(key);
  cache.set(key, value);
  for (const oldest of cache.keys()) {
    if (cache.size <= SECTION_CACHE_SIZE) break;
    cache.delete(oldest);
  }
}

export interface UseCatalogSectionOptions {
  client: DaemonClient;
  profile?: string;
  /** Only react to invalidations of these providers (default: all). */
  providers?: readonly CatalogProviderId[];
  /** `false`: do not fetch (e.g. the page is hidden). Default `true`. */
  enabled?: boolean;
}

export interface UseCatalogSection {
  /** `null` until the first answer; keeps the last known rows while (and if) a refresh runs (or fails). */
  data: CatalogResponse | null;
  rows: readonly DashboardRow[];
  /** No answer yet (a background refresh of known rows does not count). */
  loading: boolean;
  error: string | null;
  refresh: () => void;
}

interface SectionState {
  client: DaemonClient;
  key: string;
  data: CatalogResponse | null;
  settled: boolean;
  error: string | null;
}

/** Rows of a launcher section: stale-while-revalidate, refreshed on `catalog_invalidated` and after reconnects. */
export function useCatalogSection(section: CatalogSection, options: UseCatalogSectionOptions): UseCatalogSection {
  const { client, profile, providers, enabled = true } = options;
  const key = `${section}:${profile ?? ""}`;
  const initial = (): SectionState => {
    const data = sectionCacheOf(client).get(key)?.data ?? null;
    return { client, key, data, settled: data !== null, error: null };
  };
  const [stored, setStored] = useState<SectionState>(initial);
  // Until the effect below has run for a new section, show that section's cached rows – never the previous ones.
  const state = stored.client === client && stored.key === key ? stored : initial();

  const running = useRef<AbortController | null>(null);
  const refresh = useCallback((): void => {
    running.current?.abort();
    const controller = new AbortController();
    running.current = controller;
    const cached = sectionCacheOf(client).get(key);
    fetchCatalogSection({
      client,
      section,
      etag: cached?.etag ?? null,
      signal: controller.signal,
      ...(profile !== undefined ? { profile } : {}),
    }).then(
      (result) => {
        if (controller.signal.aborted) return;
        const next = result.notModified ? cached : { data: result.data, etag: result.etag };
        if (!next) return;
        rememberSection(client, key, next);
        setStored({ client, key, data: next.data, settled: true, error: null });
      },
      (e: unknown) => {
        // A client that was stopped (reconnect, React StrictMode) aborts requests itself: not an error to show.
        if (controller.signal.aborted || e instanceof DaemonAbortError) return;
        setStored({ client, key, data: cached?.data ?? null, settled: true, error: daemonErrorMessage(e) });
      },
    );
  }, [client, key, section, profile]);

  useEffect(() => {
    if (!enabled) return;
    refresh();
    return () => running.current?.abort();
  }, [enabled, refresh]);

  useCatalogRefresh(
    client,
    (payload) =>
      enabled &&
      profileMatches(payload, profile) &&
      (payload.provider === undefined || !providers || providers.includes(payload.provider)),
    refresh,
    enabled && state.error !== null,
  );

  return {
    data: state.data,
    rows: state.data?.rows ?? NO_ROWS,
    loading: enabled && !state.settled,
    error: state.error,
    refresh,
  };
}

export interface UseCatalogDetailOptions {
  client: DaemonClient;
  profile?: string;
}

export interface UseCatalogDetail {
  /** `null` while loading and for items the daemon does not know. */
  detail: CatalogItemDetail | null;
  loading: boolean;
  error: string | null;
  refresh: () => void;
}

interface DetailState {
  key: string | null;
  detail: CatalogItemDetail | null;
  settled: boolean;
  error: string | null;
}

/** Details of one item (`null` id: nothing selected). */
export function useCatalogDetail(itemId: string | null, options: UseCatalogDetailOptions): UseCatalogDetail {
  const { client, profile } = options;
  const key = itemId === null ? null : `${itemId}\n${profile ?? ""}`;
  const [stored, setStored] = useState<DetailState>({ key, detail: null, settled: false, error: null });
  const state: DetailState = stored.key === key ? stored : { key, detail: null, settled: false, error: null };

  const running = useRef<AbortController | null>(null);
  const refresh = useCallback((): void => {
    running.current?.abort();
    if (itemId === null) return;
    const controller = new AbortController();
    running.current = controller;
    fetchCatalogDetail({
      client,
      id: itemId,
      signal: controller.signal,
      ...(profile !== undefined ? { profile } : {}),
    }).then(
      (detail) => {
        if (!controller.signal.aborted) setStored({ key, detail, settled: true, error: null });
      },
      (e: unknown) => {
        if (controller.signal.aborted || e instanceof DaemonAbortError) return;
        setStored((prev) => ({
          key,
          detail: prev.key === key ? prev.detail : null,
          settled: true,
          error: daemonErrorMessage(e),
        }));
      },
    );
  }, [client, itemId, key, profile]);

  useEffect(() => {
    refresh();
    return () => running.current?.abort();
  }, [refresh]);

  useCatalogRefresh(
    client,
    (payload) =>
      profileMatches(payload, profile) &&
      (payload.provider === undefined || state.detail === null || state.detail.provider === payload.provider),
    refresh,
    state.error !== null,
  );

  return { detail: state.detail, loading: itemId !== null && !state.settled, error: state.error, refresh };
}
