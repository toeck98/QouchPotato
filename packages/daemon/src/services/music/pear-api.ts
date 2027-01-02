import type { MusicRepeatMode } from "@qouchpotato/protocol";
import { WebSocket } from "ws";
import { readLimited } from "../metadata/json-client.js";
import { MusicError, type MusicHit, type MusicPlayback, NO_PLAYBACK } from "./music-backend.js";

/** Client for the "API Server" plugin of Pear Desktop, and what its answers mean. */

const TIMEOUT_MS = 5_000;
const MAX_JSON_BYTES = 8 * 1024 * 1024;
const MAX_HITS = 40;

/**
 * `params` of a YouTube Music search that only looks at playlists in the own library; the app passes them on. Its API
 * has no route that lists playlists. Value as built by ytmusicapi (`get_search_params("playlists", "library")`).
 */
export const LIBRARY_PLAYLISTS_PARAMS = "EgWKAQIoAWoKEAUQCRADEAoYBA%3D%3D";

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim().slice(0, 200) : null);
const seconds = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
/** Follows a path through objects and arrays; `undefined` as soon as something is missing. */
const at = (v: unknown, ...keys: (string | number)[]): unknown =>
  keys.reduce<unknown>((o, k) => (typeof o === "object" && o !== null ? (o as Json)[k] : undefined), v);

/** Seconds between two position reports of a song that plays; more is a jump within it. */
const MAX_STEP_SEC = 5;

const REPEAT: Readonly<Record<string, MusicRepeatMode>> = { NONE: "none", ALL: "all", ONE: "one" };

function songOf(song: Json): Partial<MusicPlayback> {
  const image = text(song["imageSrc"]);
  return {
    songId: text(song["videoId"]),
    title: text(song["title"]),
    artist: text(song["artist"]),
    album: text(song["album"]),
    artwork: typeof song["imageSrc"] === "string" && image ? song["imageSrc"] : null,
    durationSec: seconds(song["songDuration"]),
  };
}

/**
 * The app reports a song as playing as soon as it has loaded it: the one from last time after a start stays silent,
 * and the pause at its beginning is not reported. So "playing" counts only once something has moved.
 */
function prove(before: MusicPlayback, next: MusicPlayback, type: string): void {
  const loaded = type === "PLAYER_INFO" || type === "VIDEO_CHANGED";
  if (loaded) {
    // The next song of music that plays already goes on playing.
    next.unproven = next.state === "playing" && before.state !== "playing";
    if (next.unproven) next.state = "paused";
  } else if (type === "PLAYER_STATE_CHANGED") {
    next.unproven = false;
  } else if (type === "POSITION_CHANGED" && before.unproven) {
    const step = next.positionSec - before.positionSec;
    if (step > 0 && step <= MAX_STEP_SEC) {
      next.unproven = false;
      next.state = "playing";
    }
  }
}

/** Applies a message of the WebSocket; `null` = nothing QouchPotato knows. `readVolume`: see `PearVolume`. */
export function applyPearMessage(
  before: MusicPlayback,
  message: unknown,
  readVolume: (reported: number, muted: boolean) => number = (reported) => reported,
): MusicPlayback | null {
  if (!isRecord(message)) return null;
  const { type, song, position, volume, muted, repeat, shuffle, isPlaying } = message;
  if (typeof type !== "string" || !/^PLAYER_INFO$|_CHANGED$/.test(type)) return null;
  const next = { ...before };
  if (type === "PLAYER_INFO" && !isRecord(song)) Object.assign(next, NO_PLAYBACK);
  if (isRecord(song)) {
    Object.assign(next, songOf(song));
    if (typeof song["isPaused"] === "boolean") next.state = song["isPaused"] ? "paused" : "playing";
    else if (next.state === "idle") next.state = "paused";
  }
  if (typeof isPlaying === "boolean" && next.title !== null) next.state = isPlaying ? "playing" : "paused";
  if (typeof position === "number") next.positionSec = seconds(position);
  if (typeof muted === "boolean") next.muted = muted;
  if (typeof volume === "number") {
    next.volume = readVolume(Math.round(Math.min(100, Math.max(0, volume))), next.muted);
  }
  if (typeof shuffle === "boolean") next.shuffle = shuffle;
  if (typeof repeat === "string") next.repeat = REPEAT[repeat] ?? next.repeat;
  prove(before, next, type);
  return next;
}

/** Index of a song in the answer of `GET queue`, `-1` if it is not (yet) there. */
export function queueIndexOf(queue: unknown, videoId: string): number {
  const items = at(queue, "items");
  if (!Array.isArray(items)) return -1;
  return items.findLastIndex((item) => {
    const wrapped = at(item, "playlistPanelVideoWrapperRenderer", "primaryRenderer", "playlistPanelVideoRenderer");
    return at(at(item, "playlistPanelVideoRenderer") ?? wrapped, "videoId") === videoId;
  });
}

const runs = (v: unknown): string | null => {
  const parts = at(v, "runs");
  return Array.isArray(parts) ? text(parts.map((r) => at(r, "text") ?? "").join("")) : null;
};

/** What a press on the play button of an entry would start. */
function targetOf(endpoint: unknown): Pick<MusicHit, "kind" | "id"> | null {
  const list = at(endpoint, "watchPlaylistEndpoint", "playlistId");
  if (typeof list === "string" && /^[A-Za-z0-9_-]{2,128}$/.test(list)) return { kind: "list", id: list };
  const song = at(endpoint, "watchEndpoint", "videoId");
  return typeof song === "string" && /^[A-Za-z0-9_-]{11}$/.test(song) ? { kind: "song", id: song } : null;
}

function hitOf(key: string, r: unknown): MusicHit | null {
  const button = (overlay: unknown): unknown =>
    at(overlay, "musicItemThumbnailOverlayRenderer", "content", "musicPlayButtonRenderer", "playNavigationEndpoint");
  const card = key === "musicCardShelfRenderer";
  const column = (i: number): unknown => at(r, "flexColumns", i, "musicResponsiveListItemFlexColumnRenderer", "text");
  const target = card
    ? (targetOf(at(r, "title", "runs", 0, "navigationEndpoint")) ?? targetOf(button(at(r, "thumbnailOverlay"))))
    : targetOf(button(at(r, "overlay")));
  const title = runs(card ? at(r, "title") : column(0));
  if (!target || !title) return null;
  const images = at(r, "thumbnail", "musicThumbnailRenderer", "thumbnail", "thumbnails");
  const artwork = Array.isArray(images) ? at(images.at(-1), "url") : null;
  return {
    ...target,
    title,
    subtitle: runs(card ? at(r, "subtitle") : column(1)),
    artwork: typeof artwork === "string" ? artwork : null,
  };
}

/** The app passes on the raw answer of YouTube Music: takes every entry that can be played, wherever it is. */
export function parsePearSearch(answer: unknown): MusicHit[] {
  const hits = new Map<string, MusicHit>();
  const visit = (node: unknown, depth: number): void => {
    if (typeof node !== "object" || node === null || depth > 40 || hits.size >= MAX_HITS) return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "musicCardShelfRenderer" || key === "musicResponsiveListItemRenderer") {
        const hit = hitOf(key, value);
        if (hit && !hits.has(hit.id)) hits.set(hit.id, hit);
      }
      visit(value, depth + 1);
    }
  };
  visit(answer, 0);
  return [...hits.values()].slice(0, MAX_HITS);
}

export class PearApiClient {
  constructor(
    private readonly origin: string,
    private readonly token: string,
    private readonly fetchFn: typeof fetch,
  ) {}

  /** Only for a client the app knows already: for others it asks on the screen. */
  static async login(port: number, client: string, fetchFn: typeof fetch): Promise<PearApiClient> {
    const origin = `http://127.0.0.1:${port}`;
    const answer = await request(fetchFn, `${origin}/auth/${encodeURIComponent(client)}`, { method: "POST" });
    const token = at(answer, "accessToken");
    if (typeof token !== "string") throw new MusicError("music_unreachable");
    return new PearApiClient(origin, token, fetchFn);
  }

  call(method: "GET" | "POST" | "PATCH", route: string, body?: object): Promise<unknown> {
    return request(this.fetchFn, `${this.origin}/api/v1/${route}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  }

  openSocket(): WebSocket {
    const url = `${this.origin.replace("http", "ws")}/api/v1/ws?token=${encodeURIComponent(this.token)}`;
    return new WebSocket(url, { handshakeTimeout: TIMEOUT_MS, maxPayload: MAX_JSON_BYTES });
  }
}

/** The error never contains the URL: the client id in it is as good as a password. */
async function request(fetchFn: typeof fetch, url: string, init: RequestInit): Promise<unknown> {
  try {
    const res = await fetchFn(url, { ...init, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = res.status === 204 ? "" : await readLimited(res, MAX_JSON_BYTES);
    return body === "" ? null : JSON.parse(body);
  } catch (cause) {
    throw new MusicError("music_unreachable", { cause });
  }
}
