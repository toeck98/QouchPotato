/**
 * Thin Jellyfin REST client (no SDK). Every call authenticates through the `Authorization: MediaBrowser …`
 * header of one account; access tokens never appear in URLs, errors or logs. The only secret in a query string is
 * the short-lived Quick Connect secret, because `GET /QuickConnect/Connect` accepts it nowhere else.
 *
 * Content endpoints use the Jellyfin 10.9+ routes and fall back to `/Users/{userId}/…` on 404.
 */

export type JellyfinErrorCode =
  | "not_configured"
  | "invalid_request"
  | "not_found"
  | "account_limit"
  | "pin_required"
  | "invalid_pin"
  | "pin_locked"
  | "auth_failed"
  | "upstream_error"
  | "unreachable";

/** `auth_failed` is deliberately not 401: API clients would take that for a rejected QouchPotato token. */
const ERROR_STATUS: Readonly<Record<JellyfinErrorCode, number>> = Object.freeze({
  not_configured: 503,
  invalid_request: 400,
  not_found: 404,
  account_limit: 409,
  pin_required: 403,
  invalid_pin: 403,
  pin_locked: 429,
  auth_failed: 403,
  upstream_error: 502,
  unreachable: 502,
});

export class JellyfinError extends Error {
  readonly status: number;

  constructor(
    readonly code: JellyfinErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "JellyfinError";
    this.status = ERROR_STATUS[code];
  }
}

export const JELLYFIN_TIMEOUT_MS = 7000;
const TRICKPLAY_TIMEOUT_MS = 20_000;
const MAX_TRICKPLAY_BYTES = 16 * 1024 * 1024;

export interface JellyfinUserData {
  PlaybackPositionTicks?: number;
  PlayedPercentage?: number;
  LastPlayedDate?: string;
}

export interface JellyfinMediaStream {
  Type?: string;
  Codec?: string;
  Profile?: string;
  Language?: string;
  Title?: string;
  DisplayTitle?: string;
  Channels?: number;
  Width?: number;
  VideoRangeType?: string;
  AudioSpatialFormat?: string;
  Index?: number;
  IsExternal?: boolean;
  IsDefault?: boolean;
  IsTextSubtitleStream?: boolean;
}

export interface JellyfinChapter {
  Name?: string;
  StartPositionTicks?: number;
}

export interface JellyfinItem {
  Id: string;
  Name?: string;
  OriginalTitle?: string;
  Type?: string;
  SeriesName?: string;
  SeriesId?: string;
  ParentIndexNumber?: number;
  IndexNumber?: number;
  ProductionYear?: number;
  RunTimeTicks?: number;
  CommunityRating?: number;
  OfficialRating?: string;
  Overview?: string;
  DateCreated?: string;
  Genres?: string[];
  People?: { Name?: string; Type?: string }[];
  MediaStreams?: JellyfinMediaStream[];
  /** The default indices follow the language preferences of the user who asked. */
  MediaSources?: { Id?: string; DefaultAudioStreamIndex?: number; DefaultSubtitleStreamIndex?: number }[];
  Chapters?: JellyfinChapter[];
  ImageTags?: Record<string, string>;
  BackdropImageTags?: string[];
  ImageBlurHashes?: Record<string, Record<string, string>>;
  ParentBackdropItemId?: string;
  ParentBackdropImageTags?: string[];
  ParentLogoItemId?: string;
  ParentLogoImageTag?: string;
  SeriesPrimaryImageTag?: string;
  ProviderIds?: Record<string, string>;
  RemoteTrailers?: { Url?: string; Name?: string }[];
  LocalTrailerCount?: number;
  UserData?: JellyfinUserData;
  /** `{ mediaSourceId: { width: info } }`, see `parseTrickplay`. */
  Trickplay?: unknown;
}

export interface JellyfinView {
  Id: string;
  Name?: string;
  CollectionType?: string;
}

export interface JellyfinAuthResult {
  accessToken: string;
  userId: string;
  userName: string;
  /** `PrimaryImageTag` of the user, missing without a profile picture. */
  imageTag?: string;
}

export interface JellyfinClientOptions {
  /** `http(s)://host[:port][/base]`; read on every request, so settings changes apply immediately. */
  serverUrl: () => string;
  deviceName: string;
  version: string;
  instanceId: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

interface RequestOptions {
  deviceId: string;
  token?: string;
  method?: "GET" | "POST" | "DELETE";
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
}

const IMAGE_QUERY = {
  enableImageTypes: "Primary,Backdrop,Logo,Thumb",
  fields: "Overview,MediaStreams,ImageBlurHashes",
};
const LIST_QUERY = { ...IMAGE_QUERY, fields: `${IMAGE_QUERY.fields},Genres,DateCreated` };

/** Header values must be printable ASCII and must not end their quoted string. */
const headerValue = (v: string): string => v.replace(/[^\x20-\x7e]|["\\,]/g, "_");

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

const hasId = <T extends { Id: string }>(v: unknown): v is T => isRecord(v) && typeof v["Id"] === "string";

/** Items of a `{ Items: [] }` result or of a plain array; entries without an id are dropped. */
function itemsOf<T extends { Id: string } = JellyfinItem>(body: unknown): T[] {
  const list = Array.isArray(body) ? body : isRecord(body) ? body["Items"] : [];
  return Array.isArray(list) ? list.filter((v): v is T => hasId<T>(v)) : [];
}

/** Validated base URL of the server (`http(s)`, no credentials, no query). */
export function parseServerUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new JellyfinError("not_configured", "No Jellyfin server URL is configured");
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username !== "" || url.password !== "") {
    throw new JellyfinError("not_configured", "The Jellyfin server URL must be http(s) without credentials");
  }
  url.search = "";
  url.hash = "";
  return url;
}

/** Origin (`scheme://host[:port]`) of a configured server URL, `null` if it is not usable. */
export function serverOrigin(value: string): string | null {
  try {
    return parseServerUrl(value).origin;
  } catch {
    return null;
  }
}

/** Body of `POST /Sessions/Playing[/Progress|/Stopped]`. */
export interface JellyfinPlaybackReport {
  ItemId: string;
  MediaSourceId: string;
  PlaySessionId: string;
  PositionTicks: number;
  IsPaused?: boolean;
  CanSeek?: boolean;
  PlayMethod?: "DirectPlay" | "Transcode";
}

export type JellyfinPlaybackEvent = "start" | "progress" | "stopped";

const REPORT_PATHS: Readonly<Record<JellyfinPlaybackEvent, string>> = {
  start: "/Sessions/Playing",
  progress: "/Sessions/Playing/Progress",
  stopped: "/Sessions/Playing/Stopped",
};

export interface JellyfinSegment {
  Type?: string;
  StartTicks?: number;
  EndTicks?: number;
}

export class JellyfinClient {
  private tokenAllowed: (token: string, origin: string) => boolean = () => true;

  constructor(private readonly options: JellyfinClientOptions) {}

  /** Last line of defence: `false` keeps a token from being sent to that origin. */
  restrictTokens(allowed: (token: string, origin: string) => boolean): void {
    this.tokenAllowed = allowed;
  }

  async reportPlayback(
    event: JellyfinPlaybackEvent,
    report: JellyfinPlaybackReport,
    token: string,
    deviceId: string,
  ): Promise<void> {
    await this.request(REPORT_PATHS[event], { deviceId, token, method: "POST", body: report });
  }

  /** Intro / outro segments (Jellyfin 10.10+); empty on older servers. */
  async getMediaSegments(itemId: string, token: string, deviceId: string): Promise<JellyfinSegment[]> {
    try {
      const body = await this.request(`/MediaSegments/${enc(itemId)}`, { deviceId, token });
      const items = isRecord(body) ? body["Items"] : null;
      return Array.isArray(items) ? items.filter(isRecord) : [];
    } catch (e) {
      if (e instanceof JellyfinError && e.code === "not_found") return [];
      throw e;
    }
  }

  /** One JPEG sheet of trickplay pictures. */
  async getTrickplaySheet(
    sheet: { itemId: string; mediaSourceId: string; width: number; index: number },
    token: string,
    deviceId: string,
    signal: AbortSignal,
  ): Promise<Uint8Array> {
    const { itemId, mediaSourceId, width, index } = sheet;
    const url = new URL(`${this.baseUrl()}/Videos/${enc(itemId)}/Trickplay/${width}/${index}.jpg`);
    url.searchParams.set("mediaSourceId", mediaSourceId);
    if (!this.tokenAllowed(token, url.origin)) {
      throw new JellyfinError("auth_failed", "This account belongs to another Jellyfin server, sign in again");
    }
    const fetchImpl = this.options.fetch ?? globalThis.fetch;
    const chunks: Uint8Array[] = [];
    let size = 0;
    let status: number;
    try {
      const res = await fetchImpl(url.toString(), {
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(TRICKPLAY_TIMEOUT_MS)]),
        headers: { Authorization: this.authorization(deviceId, token) },
      });
      status = res.status;
      if (!res.ok) await res.body?.cancel();
      else {
        for await (const chunk of res.body ?? []) {
          size += chunk.byteLength;
          // Leaving the loop cancels the download.
          if (size > MAX_TRICKPLAY_BYTES) break;
          chunks.push(chunk);
        }
      }
    } catch {
      throw new JellyfinError("unreachable", "The trickplay pictures cannot be loaded");
    }
    if (status === 404) throw new JellyfinError("not_found", "Not found on the Jellyfin server");
    if (status !== 200) throw new JellyfinError("upstream_error", `Jellyfin answered ${status}`);
    if (size > MAX_TRICKPLAY_BYTES) throw new JellyfinError("upstream_error", "The trickplay sheet is too large");
    return Buffer.concat(chunks);
  }

  /** Base URL without trailing slash (keeps a reverse-proxy path prefix). */
  baseUrl(): string {
    const url = parseServerUrl(this.options.serverUrl());
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  }

  deviceId(accountId: string): string {
    return `qp-${this.options.instanceId}-${accountId}`;
  }

  authorization(deviceId: string, token?: string): string {
    const parts = [
      `Client="QouchPotato"`,
      `Device="${headerValue(this.options.deviceName)}"`,
      `DeviceId="${headerValue(deviceId)}"`,
      `Version="${headerValue(this.options.version)}"`,
      ...(token ? [`Token="${headerValue(token)}"`] : []),
    ];
    return `MediaBrowser ${parts.join(", ")}`;
  }

  async initiateQuickConnect(deviceId: string): Promise<{ code: string; secret: string }> {
    const body = await this.request("/QuickConnect/Initiate", { deviceId, method: "POST" });
    if (!isRecord(body) || typeof body["Code"] !== "string" || typeof body["Secret"] !== "string") {
      throw new JellyfinError("upstream_error", "Unexpected Quick Connect answer");
    }
    return { code: body["Code"], secret: body["Secret"] };
  }

  /** True once the user entered the code and approved the request. */
  async getQuickConnectState(secret: string, deviceId: string): Promise<boolean> {
    const body = await this.request("/QuickConnect/Connect", { deviceId, query: { secret } });
    return isRecord(body) && body["Authenticated"] === true;
  }

  async authenticateWithQuickConnect(secret: string, deviceId: string): Promise<JellyfinAuthResult> {
    return this.authResult(
      await this.request("/Users/AuthenticateWithQuickConnect", { deviceId, method: "POST", body: { Secret: secret } }),
    );
  }

  /** The password is only forwarded to the server; it is neither stored nor logged. */
  async authenticateByName(username: string, password: string, deviceId: string): Promise<JellyfinAuthResult> {
    return this.authResult(
      await this.request("/Users/AuthenticateByName", {
        deviceId,
        method: "POST",
        body: { Username: username, Pw: password },
      }),
    );
  }

  /** Tag of the user's profile picture, `null` if there is none. */
  async getUserImageTag(userId: string, token: string, deviceId: string): Promise<string | null> {
    const body = await this.request(`/Users/${enc(userId)}`, { deviceId, token });
    if (!isRecord(body) || typeof body["Id"] !== "string") {
      throw new JellyfinError("upstream_error", "Unexpected user answer");
    }
    const tag = body["PrimaryImageTag"];
    return typeof tag === "string" && tag ? tag : null;
  }

  async getResume(userId: string, token: string, deviceId: string, limit: number): Promise<JellyfinItem[]> {
    const query = { mediaTypes: "Video", limit, ...IMAGE_QUERY, fields: LIST_QUERY.fields };
    return itemsOf(
      await this.withFallback(
        () => this.request("/UserItems/Resume", { deviceId, token, query: { userId, ...query } }),
        () => this.request(`/Users/${enc(userId)}/Items/Resume`, { deviceId, token, query }),
      ),
    );
  }

  async getNextUp(userId: string, token: string, deviceId: string, limit: number): Promise<JellyfinItem[]> {
    const query = { userId, limit, enableResumable: false, ...LIST_QUERY };
    return itemsOf(await this.request("/Shows/NextUp", { deviceId, token, query }));
  }

  /** What a series card plays: the next episode up, else the very first one. */
  async getSeriesEpisode(
    userId: string,
    token: string,
    deviceId: string,
    seriesId: string,
  ): Promise<JellyfinItem | null> {
    const query = { userId, seriesId, limit: 1 };
    const [next] = itemsOf(await this.request("/Shows/NextUp", { deviceId, token, query }));
    if (next) return next;
    const [first] = await this.queryItems(userId, token, deviceId, {
      parentId: seriesId,
      includeItemTypes: "Episode",
      recursive: true,
      sortBy: "ParentIndexNumber,IndexNumber",
      limit: 1,
    });
    return first ?? null;
  }

  /** The episode itself and those that follow it, also into the next season. */
  async getEpisodesFrom(
    userId: string,
    token: string,
    deviceId: string,
    seriesId: string,
    episodeId: string,
    limit: number,
  ): Promise<JellyfinItem[]> {
    const query = { userId, startItemId: episodeId, limit, ...IMAGE_QUERY };
    return itemsOf(await this.request(`/Shows/${enc(seriesId)}/Episodes`, { deviceId, token, query }));
  }

  async getRecentlyPlayedMovies(
    userId: string,
    token: string,
    deviceId: string,
    limit: number,
  ): Promise<JellyfinItem[]> {
    return this.queryItems(userId, token, deviceId, {
      includeItemTypes: "Movie",
      isPlayed: true,
      recursive: true,
      sortBy: "DatePlayed",
      sortOrder: "Descending",
      limit,
    });
  }

  /** Collections (box sets) the user can see. */
  async getCollections(userId: string, token: string, deviceId: string, limit: number): Promise<JellyfinItem[]> {
    return this.queryItems(userId, token, deviceId, {
      includeItemTypes: "BoxSet",
      recursive: true,
      sortBy: "SortName",
      limit,
    });
  }

  /** The films of a collection in the order of their release. */
  async getCollectionMovies(
    userId: string,
    token: string,
    deviceId: string,
    collectionId: string,
  ): Promise<JellyfinItem[]> {
    return this.queryItems(userId, token, deviceId, {
      parentId: collectionId,
      includeItemTypes: "Movie",
      sortBy: "PremiereDate,ProductionYear,SortName",
      sortOrder: "Ascending",
    });
  }

  async getUserViews(userId: string, token: string, deviceId: string): Promise<JellyfinView[]> {
    return itemsOf<JellyfinView>(
      await this.withFallback(
        () => this.request("/UserViews", { deviceId, token, query: { userId } }),
        () => this.request(`/Users/${enc(userId)}/Views`, { deviceId, token }),
      ),
    );
  }

  async getLatest(
    userId: string,
    token: string,
    deviceId: string,
    parentId: string,
    limit: number,
  ): Promise<JellyfinItem[]> {
    const query = { parentId, limit, ...LIST_QUERY };
    return itemsOf(
      await this.withFallback(
        () => this.request("/Items/Latest", { deviceId, token, query: { userId, ...query } }),
        () => this.request(`/Users/${enc(userId)}/Items/Latest`, { deviceId, token, query }),
      ),
    );
  }

  /** Items of all recommendation categories, in the order the server ranked them. */
  async getMovieRecommendations(userId: string, token: string, deviceId: string): Promise<JellyfinItem[]> {
    const query = { userId, categoryLimit: 3, itemLimit: 12, ...LIST_QUERY };
    const body = await this.request("/Movies/Recommendations", { deviceId, token, query });
    return Array.isArray(body) ? body.flatMap((category) => itemsOf(category)) : [];
  }

  async getSeriesRecommendations(
    userId: string,
    token: string,
    deviceId: string,
    genres: readonly string[],
    limit: number,
  ): Promise<JellyfinItem[]> {
    return this.queryItems(userId, token, deviceId, {
      includeItemTypes: "Series",
      isPlayed: false,
      sortBy: "Random",
      recursive: true,
      limit,
      ...(genres.length > 0 ? { genres: genres.join("|") } : {}),
    });
  }

  async getFavorites(userId: string, token: string, deviceId: string, limit: number): Promise<JellyfinItem[]> {
    return this.queryItems(userId, token, deviceId, {
      isFavorite: true,
      recursive: true,
      includeItemTypes: "Movie,Series,Episode",
      sortBy: "SortName",
      limit,
    });
  }

  /** Those of `ids` this user can see. */
  async getItemsByIds(
    userId: string,
    token: string,
    deviceId: string,
    ids: readonly string[],
  ): Promise<JellyfinItem[]> {
    return this.queryItems(userId, token, deviceId, { ids: ids.join(",") });
  }

  /** Most recently played episode of a series. */
  async getLastPlayedInSeries(
    userId: string,
    token: string,
    deviceId: string,
    seriesId: string,
  ): Promise<JellyfinItem | null> {
    const [item] = await this.queryItems(userId, token, deviceId, {
      parentId: seriesId,
      includeItemTypes: "Episode",
      recursive: true,
      sortBy: "DatePlayed",
      sortOrder: "Descending",
      limit: 1,
    });
    return item ?? null;
  }

  /** `null` if the item does not exist or the user may not see it. */
  getItemDetail(itemId: string, userId: string, token: string, deviceId: string): Promise<JellyfinItem | null> {
    const fields = "Overview,Genres,MediaStreams,MediaSources,People,ImageBlurHashes,Trickplay,Chapters";
    return this.getItem(itemId, userId, token, deviceId, fields);
  }

  /** HLS transcode URL (auth token travels in the `Authorization` header only, never in the query string). */
  transcodeStreamUrl(
    itemId: string,
    mediaSourceId: string,
    playSessionId: string,
    deviceId: string,
    profile: {
      maxStreamingBitrate: number;
      maxHeight: number;
      videoCodec?: string;
      audioCodec?: string;
      /** The one audio stream of the result; absent: the server decides. */
      audioStreamIndex?: number;
    },
  ): string {
    const url = new URL(`${this.baseUrl()}/Videos/${enc(itemId)}/master.m3u8`);
    url.searchParams.set("mediaSourceId", mediaSourceId);
    url.searchParams.set("playSessionId", playSessionId);
    url.searchParams.set("deviceId", deviceId);
    url.searchParams.set("videoCodec", profile.videoCodec ?? "h264");
    url.searchParams.set("audioCodec", profile.audioCodec ?? "aac");
    url.searchParams.set("maxStreamingBitrate", String(profile.maxStreamingBitrate));
    url.searchParams.set("videoBitRate", String(profile.maxStreamingBitrate));
    url.searchParams.set("maxHeight", String(profile.maxHeight));
    url.searchParams.set("audioBitRate", "256000");
    if (profile.audioStreamIndex !== undefined) {
      url.searchParams.set("audioStreamIndex", String(profile.audioStreamIndex));
    }
    url.searchParams.set("segmentContainer", "ts");
    url.searchParams.set("minSegments", "1");
    return url.toString();
  }

  /** Tells Jellyfin to stop an active transcode session when playback stops or switches quality. */
  async deleteActiveEncodings(playSessionId: string, deviceId: string, token: string): Promise<void> {
    await this.request("/Videos/ActiveEncodings", {
      deviceId,
      token,
      method: "DELETE",
      query: { deviceId, playSessionId },
    });
  }

  /** What is needed to find the trailers of an item. */
  getTrailerInfo(itemId: string, userId: string, token: string, deviceId: string): Promise<JellyfinItem | null> {
    return this.getItem(itemId, userId, token, deviceId, "ProviderIds,RemoteTrailers,LocalTrailerCount,OriginalTitle");
  }

  private async getItem(
    itemId: string,
    userId: string,
    token: string,
    deviceId: string,
    fields: string,
  ): Promise<JellyfinItem | null> {
    const query = { fields };
    try {
      const body = await this.withFallback(
        () => this.request(`/Items/${enc(itemId)}`, { deviceId, token, query: { userId, ...query } }),
        () => this.request(`/Users/${enc(userId)}/Items/${enc(itemId)}`, { deviceId, token, query }),
      );
      return hasId<JellyfinItem>(body) ? body : null;
    } catch (e) {
      if (e instanceof JellyfinError && e.code === "not_found") return null;
      throw e;
    }
  }

  /** Trailers stored next to the film or show. */
  async getLocalTrailers(
    itemId: string,
    userId: string,
    token: string,
    deviceId: string,
  ): Promise<{ Id: string; Name?: string; RunTimeTicks?: number }[]> {
    return itemsOf(
      await this.withFallback(
        () => this.request(`/Items/${enc(itemId)}/LocalTrailers`, { deviceId, token, query: { userId } }),
        () => this.request(`/Users/${enc(userId)}/Items/${enc(itemId)}/LocalTrailers`, { deviceId, token }),
      ),
    );
  }

  /** Request for the original file, or for an H.264 / AAC version converted by the server. */
  videoDownload(
    itemId: string,
    token: string,
    deviceId: string,
    converted?: { maxHeight: number },
  ): { url: string; headers: Record<string, string> } {
    const url = new URL(`${this.baseUrl()}/Videos/${enc(itemId)}/${converted ? "stream.mp4" : "stream"}`);
    if (!this.tokenAllowed(token, url.origin)) {
      throw new JellyfinError("auth_failed", "This account belongs to another Jellyfin server, sign in again");
    }
    const query: Record<string, string> = converted
      ? {
          static: "false",
          videoCodec: "h264",
          audioCodec: "aac",
          maxHeight: String(converted.maxHeight),
          videoBitRate: "20000000",
          audioBitRate: "192000",
          deviceId,
        }
      : { static: "true" };
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    return { url: url.toString(), headers: { Authorization: this.authorization(deviceId, token) } };
  }

  async getSessions(token: string, deviceId: string): Promise<unknown[]> {
    const body = await this.request("/Sessions", { deviceId, token });
    return Array.isArray(body) ? body : [];
  }

  /** JMP remote play: tells a session of this user to start the item. */
  async playOnSession(
    sessionId: string,
    itemId: string,
    startPositionTicks: number,
    token: string,
    deviceId: string,
    tracks: { audioIndex?: number; subtitleIndex?: number } = {},
  ): Promise<void> {
    await this.request(`/Sessions/${enc(sessionId)}/Playing`, {
      deviceId,
      token,
      method: "POST",
      query: {
        playCommand: "PlayNow",
        itemIds: itemId,
        startPositionTicks: startPositionTicks > 0 ? Math.round(startPositionTicks) : undefined,
        audioStreamIndex: tracks.audioIndex,
        subtitleStreamIndex: tracks.subtitleIndex,
      },
    });
  }

  async sendPlaystate(sessionId: string, command: "Stop" | "Pause", token: string, deviceId: string): Promise<void> {
    await this.request(`/Sessions/${enc(sessionId)}/Playing/${command}`, { deviceId, token, method: "POST" });
  }

  private async queryItems(
    userId: string,
    token: string,
    deviceId: string,
    query: Record<string, string | number | boolean>,
  ): Promise<JellyfinItem[]> {
    const merged = { ...LIST_QUERY, ...query };
    return itemsOf(
      await this.withFallback(
        () => this.request("/Items", { deviceId, token, query: { userId, ...merged } }),
        () => this.request(`/Users/${enc(userId)}/Items`, { deviceId, token, query: merged }),
      ),
    );
  }

  private authResult(body: unknown): JellyfinAuthResult {
    const user = isRecord(body) && isRecord(body["User"]) ? body["User"] : null;
    if (!isRecord(body) || typeof body["AccessToken"] !== "string" || !user || typeof user["Id"] !== "string") {
      throw new JellyfinError("upstream_error", "Unexpected authentication answer");
    }
    const userName = typeof user["Name"] === "string" ? user["Name"] : "Jellyfin";
    const imageTag = user["PrimaryImageTag"];
    return {
      accessToken: body["AccessToken"],
      userId: user["Id"],
      userName,
      ...(typeof imageTag === "string" && imageTag ? { imageTag } : {}),
    };
  }

  private async withFallback<T>(primary: () => Promise<T>, fallback: () => Promise<T>): Promise<T> {
    try {
      return await primary();
    } catch (e) {
      if (e instanceof JellyfinError && e.code === "not_found") return fallback();
      throw e;
    }
  }

  private async request(path: string, options: RequestOptions): Promise<unknown> {
    const url = new URL(`${this.baseUrl()}${path}`);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    if (options.token && !this.tokenAllowed(options.token, url.origin)) {
      throw new JellyfinError("auth_failed", "This account belongs to another Jellyfin server, sign in again");
    }
    const fetchImpl = this.options.fetch ?? globalThis.fetch;
    let res: Response;
    let body: unknown;
    try {
      res = await fetchImpl(url.toString(), {
        method: options.method ?? "GET",
        // A redirect could carry credentials or the password to another host.
        redirect: "error",
        signal: AbortSignal.timeout(this.options.timeoutMs ?? JELLYFIN_TIMEOUT_MS),
        headers: {
          Accept: "application/json",
          Authorization: this.authorization(options.deviceId, options.token),
          ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      });
      body = res.ok && res.status !== 204 ? await res.json() : await res.body?.cancel();
    } catch {
      throw new JellyfinError("unreachable", "The Jellyfin server cannot be reached (check the server URL)");
    }
    if (res.ok) return body;
    if (res.status === 401 || res.status === 403) {
      throw new JellyfinError("auth_failed", "Jellyfin rejected the sign-in");
    }
    if (res.status === 404) throw new JellyfinError("not_found", "Not found on the Jellyfin server");
    throw new JellyfinError("upstream_error", `Jellyfin answered ${res.status}`);
  }
}

const enc = encodeURIComponent;
