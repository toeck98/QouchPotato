import { z } from "zod";
import type { JsonClient } from "./json-client.js";
import { CredentialsRejectedError, ServiceUnavailableError } from "./json-client.js";
import { isYoutubeId, looksLikeTrailer, type YoutubeCandidate } from "./trailer-candidates.js";

/**
 * Game trailers from IGDB (https://api-docs.igdb.com). Needs an own *confidential* Twitch application: the client
 * secret is exchanged for an app token that only lives in memory.
 */

const API = "https://api.igdb.com/v4";
const TOKEN_URL = "https://id.twitch.tv/oauth2/token";
/** `external_game_source` of Steam. */
const STEAM = 1;
/** Renew the app token this long before it expires. */
const TOKEN_MARGIN_MS = 3_600_000;

const videosSchema = z
  .array(
    z
      .object({ name: z.string().catch(""), video_id: z.string() })
      .nullable()
      .catch(null),
  )
  .catch([]);
const gameSchema = z.object({ name: z.string(), videos: videosSchema });
type Game = z.output<typeof gameSchema>;
const externalGameSchema = z.object({ url: z.string().optional().catch(undefined), game: gameSchema });
const tokenSchema = z.object({ access_token: z.string().min(1), expires_in: z.number().positive() });

/** IGDB also lists developer diaries, interviews and soundtracks. */
const TRAILER_NAME = /trailer|teaser|launch|announce|gameplay/i;
/** Best first; a trailer without one of these words comes last. */
const NAME_ORDER = [/launch/i, /release date/i, /^(?:official )?trailer$/i, /announce/i, /gameplay/i];

export interface IgdbOptions {
  clientId: string;
  clientSecret: () => Promise<string | null>;
  now?: () => number;
}

export class IgdbClient {
  private token: { value: string; expiresAt: number } | null = null;
  private readonly now: () => number;

  constructor(
    private readonly http: JsonClient,
    private readonly options: IgdbOptions,
  ) {
    this.now = options.now ?? Date.now;
  }

  async trailersForSteamApp(appid: number): Promise<YoutubeCandidate[]> {
    const body = await this.query(
      "external_games",
      `fields url,game.name,game.videos.name,game.videos.video_id; where uid = "${appid}" & external_game_source = ${STEAM}; limit 5;`,
    );
    const page = new RegExp(`^https?://store\\.steampowered\\.com/app/${appid}(?:/|$)`);
    const match = parseList(body, externalGameSchema).find(({ url }) => url === undefined || page.test(url));
    return match ? trailersOf(match.game) : [];
  }

  /** Only for an exact and unique match of the (normalised) name: a wrong trailer is worse than none. */
  async trailersForName(name: string): Promise<YoutubeCandidate[]> {
    const wanted = normalizeName(name);
    if (!wanted) return [];
    // The name ends up inside a quoted string of the query.
    const search = name
      .replace(/["\\;\p{Cc}]/gu, " ")
      .trim()
      .slice(0, 100);
    if (!search) return [];
    const body = await this.query(
      "games",
      `search "${search}"; fields name,videos.name,videos.video_id; where version_parent = null; limit 10;`,
    );
    const matches = parseList(body, gameSchema).filter((game) => normalizeName(game.name) === wanted);
    return matches.length === 1 && matches[0] ? trailersOf(matches[0]) : [];
  }

  private async query(endpoint: "external_games" | "games", body: string): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      const token = await this.appToken();
      try {
        return await this.http.request(`${API}/${endpoint}`, {
          method: "POST",
          headers: {
            "Client-ID": this.options.clientId,
            Authorization: `Bearer ${token}`,
            "Content-Type": "text/plain",
          },
          body,
        });
      } catch (e) {
        if (!(e instanceof CredentialsRejectedError)) throw e;
        // The token can be revoked before it expires: try once with a new one.
        this.token = null;
        if (attempt === 0) continue;
        this.http.rejectCredentials();
        throw e;
      }
    }
  }

  private async appToken(): Promise<string> {
    if (this.token && this.now() < this.token.expiresAt) return this.token.value;
    const secret = this.options.clientId ? await this.options.clientSecret() : null;
    if (!secret) throw new ServiceUnavailableError("no IGDB credentials");
    let body: unknown;
    try {
      body = await this.http.request(TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        // In the body, not in the URL: URLs end up in logs.
        body: new URLSearchParams({
          client_id: this.options.clientId,
          client_secret: secret,
          grant_type: "client_credentials",
        }).toString(),
      });
    } catch (e) {
      if (e instanceof CredentialsRejectedError) this.http.rejectCredentials();
      throw e;
    }
    const token = tokenSchema.safeParse(body).data;
    if (!token) {
      this.http.rejectCredentials();
      throw new ServiceUnavailableError("no IGDB token");
    }
    this.token = {
      value: token.access_token,
      expiresAt: this.now() + Math.max(token.expires_in * 1000 - TOKEN_MARGIN_MS, 60_000),
    };
    return this.token.value;
  }
}

function parseList<T extends z.ZodType>(body: unknown, schema: T): z.output<T>[] {
  return Array.isArray(body) ? body.flatMap((entry) => schema.safeParse(entry).data ?? []) : [];
}

function normalizeName(name: string): string {
  return (
    name
      // Before normalising: that would turn ™ into the letters "TM".
      .replace(/[™®©]/g, "")
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim()
  );
}

function trailersOf(game: Game): YoutubeCandidate[] {
  const order = (name: string): number => {
    const index = NAME_ORDER.findIndex((pattern) => pattern.test(name));
    return index === -1 ? NAME_ORDER.length : index;
  };
  return game.videos
    .flatMap((video) =>
      video && isYoutubeId(video.video_id) && TRAILER_NAME.test(video.name) && looksLikeTrailer(video.name)
        ? [video]
        : [],
    )
    .sort((a, b) => order(a.name) - order(b.name))
    .map((video) => ({
      source: "igdb",
      video_id: video.video_id,
      name: video.name,
      language: null,
      official: false,
      type: /teaser/i.test(video.name) ? "Teaser" : "Trailer",
      size: 0,
      published_at: "",
    }));
}
