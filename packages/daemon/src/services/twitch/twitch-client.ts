import { twitchLoginSchema } from "@qouchpotato/protocol";
import { z } from "zod";
import { readLimited } from "../metadata/json-client.js";

/**
 * Twitch: device code login of a public client (https://dev.twitch.tv/docs/authentication) and the Helix API.
 * Tokens are only sent in headers and form bodies and never appear in errors. Messages are German: the UIs show them.
 */

export type TwitchErrorCode =
  | "no_client_id"
  | "client_rejected"
  | "client_confidential"
  | "already_connected"
  | "not_connected"
  | "code_expired"
  | "access_denied"
  | "login_expired"
  | "channel_offline"
  | "nothing_live"
  | "ytdlp_missing"
  | "ytdlp_installing"
  | "stream_timeout"
  | "stream_unavailable"
  | "token_rejected"
  | "rate_limited"
  | "upstream_error"
  | "unreachable";

/** None of them is 401: API clients would take that for a rejected QouchPotato token. */
const ERRORS: Readonly<Record<TwitchErrorCode, readonly [status: number, message: string]>> = Object.freeze({
  no_client_id: [400, "Es fehlt die Client-ID deiner Twitch-App."],
  client_rejected: [400, "Twitch kennt diese Client-ID nicht."],
  client_confidential: [400, "Stelle den Client-Typ deiner Twitch-App auf „Öffentlich“ und melde dich neu an."],
  already_connected: [409, "Es ist schon ein Twitch-Konto verbunden."],
  not_connected: [503, "Es ist kein Twitch-Konto verbunden."],
  code_expired: [410, "Der Code ist abgelaufen."],
  access_denied: [403, "Die Anmeldung wurde abgelehnt."],
  login_expired: [403, "Die Twitch-Anmeldung ist abgelaufen. Bitte melde dich neu an."],
  channel_offline: [409, "Dieser Kanal ist gerade nicht live."],
  nothing_live: [409, "Gerade ist keiner deiner Kanäle live."],
  ytdlp_missing: [503, "yt-dlp ist nicht installiert. Der mpv-Player für Twitch braucht es."],
  ytdlp_installing: [
    503,
    "yt-dlp fehlt noch und wird gerade geladen. Bitte in ein paar Minuten noch einmal abspielen.",
  ],
  stream_timeout: [504, "Der Twitch-Stream hat nicht rechtzeitig geantwortet."],
  stream_unavailable: [502, "Der Twitch-Stream konnte nicht geöffnet werden."],
  token_rejected: [502, "Twitch lehnt den Zugriff ab."],
  rate_limited: [503, "Zu viele Anfragen an Twitch. Bitte versuche es gleich noch einmal."],
  upstream_error: [502, "Twitch meldet einen Fehler."],
  unreachable: [502, "Twitch ist nicht erreichbar."],
});

export class TwitchError extends Error {
  readonly status: number;

  constructor(readonly code: TwitchErrorCode) {
    const [status, message] = ERRORS[code];
    super(message);
    this.name = "TwitchError";
    this.status = status;
  }
}

const AUTH = "https://id.twitch.tv/oauth2";
const HELIX = "https://api.twitch.tv/helix";
const TIMEOUT_MS = 10_000;
const MAX_JSON_BYTES = 4 * 1024 * 1024;
/** Reading the followed channels is all QouchPotato may do. */
const SCOPES = "user:read:follows";

const token = z
  .string()
  .regex(/^[\x21-\x7e]+$/)
  .max(4096);
const tokensSchema = z.object({ access_token: token, refresh_token: token });
export type TwitchTokens = z.output<typeof tokensSchema>;

const deviceSchema = z.object({
  device_code: token,
  user_code: z.string().regex(/^[A-Za-z0-9-]{4,32}$/),
  /** Shown as a QR code and opened on phones: nothing but Twitch. */
  verification_uri: z.string().refine((value) => {
    const url = URL.canParse(value) ? new URL(value) : null;
    return url?.protocol === "https:" && /^(?:.+\.)?twitch\.tv$/.test(url.hostname);
  }),
  expires_in: z.number().positive().max(86_400),
  interval: z.number().min(1).max(60).catch(5),
});
export type TwitchDeviceLogin = z.output<typeof deviceSchema>;

const userSchema = z.object({ id: z.string().regex(/^\d{1,20}$/), login: twitchLoginSchema, display_name: z.string() });
export type TwitchUser = z.output<typeof userSchema>;

const streamSchema = z.object({
  user_login: z.string().toLowerCase().pipe(twitchLoginSchema),
  user_name: z.string().catch(""),
  game_name: z.string().catch(""),
  title: z.string().catch(""),
  viewer_count: z.number().int().min(0).catch(0),
  started_at: z.string().catch(""),
  type: z.literal("live"),
});
export interface TwitchStream {
  login: string;
  name: string;
  /** Category, mostly a game. */
  game: string | null;
  title: string | null;
  viewers: number;
  startedAt: string | null;
}

const gameSchema = z.object({ id: z.string().regex(/^\d{1,20}$/), name: z.string().min(1) });
export type TwitchGame = z.output<typeof gameSchema>;

export interface TwitchAccess {
  clientId: string;
  accessToken: string;
}

export interface TwitchStreamQuery {
  language?: string;
  gameId?: string;
  login?: string;
  first: number;
}

const list = <T extends z.ZodType>(body: unknown, schema: T): z.output<T>[] => {
  const data = (body as { data?: unknown } | null)?.data;
  return Array.isArray(data) ? data.flatMap((entry) => schema.safeParse(entry).data ?? []) : [];
};

const toStreams = (body: unknown): TwitchStream[] =>
  list(body, streamSchema).map((s) => ({
    login: s.user_login,
    name: s.user_name || s.user_login,
    game: s.game_name || null,
    title: s.title.trim() || null,
    viewers: s.viewer_count,
    startedAt: Number.isNaN(Date.parse(s.started_at)) ? null : s.started_at,
  }));

export class TwitchClient {
  constructor(private readonly fetch: typeof globalThis.fetch) {}

  async startLogin(clientId: string): Promise<TwitchDeviceLogin> {
    const { ok, body } = await this.form("device", { client_id: clientId, scopes: SCOPES });
    if (!ok) throw new TwitchError("client_rejected");
    const login = deviceSchema.safeParse(body).data;
    if (!login) throw new TwitchError("upstream_error");
    return login;
  }

  /** `null`: the user is not done yet. */
  async pollLogin(clientId: string, deviceCode: string): Promise<TwitchTokens | "slow_down" | null> {
    const { ok, body, message } = await this.form("token", {
      client_id: clientId,
      scopes: SCOPES,
      device_code: deviceCode,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    });
    if (ok) return this.tokens(body);
    if (message.includes("authorization_pending")) return null;
    if (message.includes("slow_down")) return "slow_down";
    if (message.includes("denied")) throw new TwitchError("access_denied");
    if (message.includes("client secret")) throw new TwitchError("client_confidential");
    throw new TwitchError("code_expired");
  }

  /** The refresh token is used up by this. */
  async refresh(clientId: string, refreshToken: string): Promise<TwitchTokens> {
    const { ok, body, message } = await this.form("token", {
      client_id: clientId,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    });
    if (ok) return this.tokens(body);
    if (message.includes("client secret")) throw new TwitchError("client_confidential");
    throw new TwitchError(message.includes("refresh token") ? "login_expired" : "upstream_error");
  }

  async revoke({ clientId, accessToken }: TwitchAccess): Promise<void> {
    await this.form("revoke", { client_id: clientId, token: accessToken });
  }

  async self(access: TwitchAccess): Promise<TwitchUser> {
    const [user] = list(await this.helix(access, "users", {}), userSchema);
    if (!user) throw new TwitchError("upstream_error");
    return user;
  }

  /** Followed channels that are live, most viewers first. */
  async followed(access: TwitchAccess, userId: string): Promise<TwitchStream[]> {
    return toStreams(await this.helix(access, "streams/followed", { user_id: userId, first: "100" }));
  }

  async streams(access: TwitchAccess, { language, gameId, login, first }: TwitchStreamQuery): Promise<TwitchStream[]> {
    return toStreams(
      await this.helix(access, "streams", {
        first: String(first),
        ...(language ? { language } : {}),
        ...(gameId ? { game_id: gameId } : {}),
        ...(login ? { user_login: login } : {}),
      }),
    );
  }

  async topGames(access: TwitchAccess, first: number): Promise<TwitchGame[]> {
    return list(await this.helix(access, "games/top", { first: String(first) }), gameSchema);
  }

  private tokens(body: unknown): TwitchTokens {
    const tokens = tokensSchema.safeParse(body).data;
    if (!tokens) throw new TwitchError("upstream_error");
    return tokens;
  }

  private async helix(
    { clientId, accessToken }: TwitchAccess,
    path: string,
    query: Record<string, string>,
  ): Promise<unknown> {
    const { status, body } = await this.send(`${HELIX}/${path}?${new URLSearchParams(query)}`, {
      headers: { "Client-Id": clientId, Authorization: `Bearer ${accessToken}` },
    });
    if (status === 401) throw new TwitchError("token_rejected");
    if (status === 200) return body;
    throw new TwitchError("upstream_error");
  }

  /** `ok: false`: refused with a reason. */
  private async form(
    path: string,
    fields: Record<string, string>,
  ): Promise<{ ok: boolean; body: unknown; message: string }> {
    const { status, body } = await this.send(`${AUTH}/${path}`, {
      method: "POST",
      body: new URLSearchParams(fields),
    });
    const { message, error } = (body ?? {}) as { message?: unknown; error?: unknown };
    return { ok: status === 200, body, message: `${String(message)} ${String(error)}`.toLowerCase() };
  }

  private async send(url: string, init: RequestInit): Promise<{ status: number; body: unknown }> {
    let response: Response;
    let text: string;
    try {
      response = await this.fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
      text = await readLimited(response, MAX_JSON_BYTES);
    } catch {
      // The original error can contain the URL.
      throw new TwitchError("unreachable");
    }
    const { status } = response;
    if (status === 429) throw new TwitchError("rate_limited");
    if (status >= 500) throw new TwitchError("upstream_error");
    try {
      return { status, body: text === "" ? null : JSON.parse(text) };
    } catch {
      throw new TwitchError("upstream_error");
    }
  }
}
