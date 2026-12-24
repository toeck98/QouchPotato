import {
  type PreviewReport,
  TRAILER_READY_EVENT,
  type TrailerCodec,
  type TrailerPreviewResponse,
  trailerReadyPayloadSchema,
} from "@qouchpotato/protocol";
import type { DaemonClient } from "./client.js";

/** Trailers of the dashboard cards (launcher only: the daemon refuses paired phones). */

type TrailerHttp = Pick<DaemonClient, "http">;

/** Trailer of the focused card; a missing one is loaded next and announced with {@link onTrailerReady}. */
export async function fetchTrailer(
  client: TrailerHttp,
  itemId: string,
  options: { codecs?: readonly TrailerCodec[]; signal?: AbortSignal } = {},
): Promise<TrailerPreviewResponse> {
  const { codecs, signal } = options;
  return client.http.post<TrailerPreviewResponse>(
    "/api/v1/trailers/preview",
    { item_id: itemId, ...(codecs ? { codecs } : {}) },
    signal ? { signal } : {},
  );
}

/** Returns the unsubscribe function. */
export function onTrailerReady(client: DaemonClient, listener: (itemIds: readonly string[]) => void): () => void {
  return client.onEvent((event) => {
    if (event.type !== "event" || event.name !== TRAILER_READY_EVENT) return;
    const payload = trailerReadyPayloadSchema.safeParse(event.payload).data;
    if (payload) listener(payload.item_ids);
  });
}

/** What is on screen. A lost report corrects itself with the next one. */
export function reportPreview(client: TrailerHttp, report: PreviewReport): void {
  client.http.post("/api/v1/trailers/state", report).catch(() => {});
}

/** The file cannot be decoded. */
export function reportBrokenTrailer(client: TrailerHttp, key: string): void {
  client.http.post("/api/v1/trailers/error", { key }).catch(() => {});
}
