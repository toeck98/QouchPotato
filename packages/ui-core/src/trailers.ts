import {
  type PreviewReport,
  TRAILER_READY_EVENT,
  type TrailerCodec,
  type TrailerItemResponse,
  type TrailerPauseReason,
  type TrailerPreviewResponse,
  type TrailerQueueItem,
  type TrailerQueueResponse,
  type TrailerSyncAction,
  type TrailerSyncState,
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

/** What is still to be loaded. */
export function fetchTrailerQueue(client: TrailerHttp): Promise<TrailerQueueResponse> {
  return client.http.get<TrailerQueueResponse>("/api/v1/trailers/queue");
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

const clock = (at: Date): string => at.toLocaleTimeString("de-DE", { timeStyle: "short" });

/** The hourly and daily limit of YouTube: nothing is wrong, so it does not sound like it. */
function limitPause(reason: "hourly_limit" | "daily_limit", until: string): string {
  const at = new Date(until);
  if (reason === "hourly_limit") return `Kurze Pause, damit YouTube nicht sperrt. Weiter um ${clock(at)}.`;
  const tomorrow = at.toDateString() === new Date().toDateString() ? "" : "morgen ";
  return `Pause, damit YouTube nicht sperrt. Weiter ${tomorrow}um ${clock(at)}.`;
}

function waitLabel({ reason, until }: NonNullable<TrailerSyncState["waiting"]>): string {
  if (reason !== "network") return limitPause(reason, until);
  return `Pause nach Netzwerkfehlern, weiter um ${clock(new Date(until))}`;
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
  if (state.paused_reasons.includes("vpn")) return "YouTube-Trailer warten, solange das VPN aktiv ist.";
  if (!state.youtube_stats?.slowed_down_at) return null;
  return "YouTube hat einen Download abgelehnt, deshalb steht das Tempo jetzt auf „Schonend“.";
}

/** Rejections counted on this computer, `null` = there were none. */
export function trailerYoutubeStats({ youtube_stats }: TrailerSyncState): string | null {
  const { bot_checks = 0, rate_limits = 0 } = youtube_stats ?? {};
  if (bot_checks + rate_limits === 0) return null;
  return `Von YouTube abgelehnt: ${bot_checks}× Bot-Prüfung, ${rate_limits}× zu viele Anfragen`;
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

const SOURCES: Readonly<Record<NonNullable<TrailerQueueItem["source"]>, string>> = {
  jellyfin: "Jellyfin",
  steam: "Steam",
  youtube: "YouTube",
};

const ITEM_WAITS: Readonly<Record<NonNullable<TrailerQueueItem["wait"]>, string>> = {
  paused: "Downloads angehalten",
  vpn: "VPN ist aktiv",
  tools: "Werkzeuge fehlen noch",
  retry: "neuer Versuch später",
  later: "wird umgewandelt, wenn niemand schaut",
  source_blocked: "Quelle lehnt gerade ab",
  hourly_limit: "Kurze Pause, damit YouTube nicht sperrt",
  daily_limit: "Pause, damit YouTube nicht sperrt",
  network: "Pause nach Netzwerkfehlern",
  idle_only: "Vorrat, wird in Ruhezeiten geladen",
};

const ITEM_ERRORS: Readonly<Record<string, string>> = {
  ...FAILED_BY,
  NOT_FOUND: "kein Trailer gefunden",
  GONE: "Video nicht mehr verfügbar",
  AGE_GATE: "Video hat eine Altersbeschränkung",
  GEO: "Video ist hier gesperrt",
  UNSUITABLE: "Video ist ungeeignet",
  ENCODE_LATER: "wartet auf Umwandlung",
};

/** Source, reason and last failure of a queue entry, in one line. */
export function trailerQueueDetail(item: TrailerQueueItem): string {
  const provider = SOURCES[item.provider];
  const parts = [item.source ? SOURCES[item.source] : item.status === "failed" ? provider : "Quelle wird gesucht"];
  if (item.priority === 0 && item.status !== "failed") parts.push("bevorzugt");
  if ((item.wait === "hourly_limit" || item.wait === "daily_limit") && item.until) {
    parts.push(limitPause(item.wait, item.until));
  } else if (item.wait) {
    const until = item.until
      ? ` bis ${new Date(item.until).toLocaleString("de-DE", { dateStyle: "short", timeStyle: "short" })}`
      : "";
    parts.push(`${ITEM_WAITS[item.wait]}${until}`);
  }
  if (item.error) parts.push(ITEM_ERRORS[item.error] ?? item.error);
  return parts.join(" · ");
}
