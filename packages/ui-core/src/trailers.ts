import {
  type PreviewReport,
  TRAILER_READY_EVENT,
  type TrailerCodec,
  type TrailerItemResponse,
  type TrailerPauseReason,
  type TrailerPreviewResponse,
  type TrailerSyncAction,
  type TrailerSyncState,
  type TrailerWaitReason,
  trailerReadyPayloadSchema,
} from "@qouchpotato/protocol";
import type { DaemonClient } from "./client.js";

/** Trailers of the dashboard cards. The daemon gives their addresses to the launcher only, not to paired phones. */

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

/** Which trailer a card has and who chose it. */
export function fetchTrailerItem(
  client: TrailerHttp,
  itemId: string,
  signal?: AbortSignal,
): Promise<TrailerItemResponse> {
  const path = `/api/v1/trailers/item/${encodeURIComponent(itemId)}`;
  return client.http.get<TrailerItemResponse>(path, signal ? { signal } : {});
}

/** `video`: YouTube link or id, `null` = no trailer, `undefined` = choose automatically again. */
export function overrideTrailer(
  client: TrailerHttp,
  itemId: string,
  video: string | null | undefined,
): Promise<TrailerItemResponse> {
  const body = { item_id: itemId, ...(video === undefined ? {} : { video }) };
  return client.http.post<TrailerItemResponse>("/api/v1/trailers/override", body);
}

export function controlTrailers(client: TrailerHttp, action: TrailerSyncAction): Promise<unknown> {
  return client.http.post("/api/v1/trailers/sync", { action });
}

const PAUSED_BY: Readonly<Record<TrailerPauseReason, string>> = {
  gaming: "es läuft ein Spiel",
  foreground_media: "es läuft etwas",
  vpn: "das VPN ist aktiv",
  app: "eine App ist offen",
  disk: "zu wenig freier Speicherplatz",
  manual: "von Hand angehalten",
};

const WAITS_FOR: Readonly<Record<TrailerWaitReason, string>> = {
  hourly_limit: "Stundenlimit für YouTube erreicht",
  daily_limit: "Tageslimit für YouTube erreicht",
  network: "Pause nach Netzwerkfehlern",
};

function waitLabel({ reason, until }: NonNullable<TrailerSyncState["waiting"]>): string {
  const time = new Date(until).toLocaleTimeString("de-DE", { timeStyle: "short" });
  return `${WAITS_FOR[reason]}, weiter um ${time}`;
}

/** One line about the downloads. */
export function trailerSyncLabel(state: TrailerSyncState): string {
  const reasons = state.paused_reasons.filter((reason) => reason !== "vpn").map((reason) => PAUSED_BY[reason]);
  switch (state.phase) {
    case "disabled":
      return "Ausgeschaltet";
    case "paused":
      return `Angehalten: ${reasons.join(", ")}`;
    case "downloading":
      return "Trailer werden geladen";
    case "scanning":
    case "resolving":
      return "Trailer werden gesucht";
    default:
      if (state.queued === 0) return "Alles geladen";
      return state.waiting ? waitLabel(state.waiting) : "Wartet auf den nächsten Download";
  }
}

/** Why there is currently nothing new from YouTube, `null` = there is no reason. */
export function trailerYoutubeNotice(state: TrailerSyncState): string | null {
  if (state.phase === "disabled") return null;
  const { state: breaker, until } = state.youtube_breaker;
  if (breaker === "open") {
    const time = until ? new Date(until).toLocaleString("de-DE", { dateStyle: "short", timeStyle: "short" }) : null;
    return `YouTube lehnt gerade Downloads ab.${time ? ` Nächster Versuch: ${time}.` : ""}`;
  }
  return state.paused_reasons.includes("vpn") ? "YouTube-Trailer warten, solange das VPN aktiv ist." : null;
}

const FAILED_BY: Readonly<Record<string, string>> = {
  BOT_CHECK: "YouTube verlangt eine Bestätigung",
  RATE_LIMIT: "zu viele Anfragen",
  NETWORK: "Netzwerkproblem",
  TOOL_MISSING: "ein Werkzeug fehlt",
  TOOL_OUTDATED: "yt-dlp ist veraltet",
  FAILED: "Fehler beim Verarbeiten (Details im Protokoll)",
};

/** What keeps trailers from loading, for the settings on the TV; `null` = nothing is known to be wrong. */
export function trailerProblem(state: TrailerSyncState): string | null {
  if (state.phase === "disabled") return null;
  if (state.tools === "installing") return "Die Werkzeuge für Trailer werden geladen (ca. 190 MB).";
  if (state.tools === "failed") {
    const reason = state.tool_error ? ` (${state.tool_error})` : "";
    return `Die Werkzeuge für Trailer konnten nicht geladen werden${reason}.`;
  }
  if (!state.last_error) return null;
  return `Der letzte Download ist fehlgeschlagen: ${FAILED_BY[state.last_error] ?? state.last_error}.`;
}
