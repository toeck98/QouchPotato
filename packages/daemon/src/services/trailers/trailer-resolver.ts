import type { CatalogItem } from "@qouchpotato/protocol";
import type { JellyfinAccountManager, JellyfinCredentials } from "../catalog/jellyfin-account-manager.js";
import type { JellyfinClient, JellyfinItem } from "../catalog/jellyfin-client.js";
import { type JsonClient, ServiceUnavailableError } from "../metadata/json-client.js";
import type { MetadataService, TrailerSearch } from "../metadata/metadata-service.js";
import { findSteamTrailers } from "./steam-trailers.js";
import type { StoredCandidate } from "./trailer-index.js";
import { type TrailerCandidate, TrailerError } from "./trailer-types.js";
import type { TrailerQuery } from "./youtube-search.js";

/** Finds the trailers of a card: files next to the film or on the store page first, then YouTube. */

/** What cards share a trailer: all episodes of a season, a film on the cards of several accounts. */
export interface TrailerTitle {
  id: string;
  provider: "jellyfin" | "steam";
  name: string;
  kind: "movie" | "tv" | "game";
  /** Jellyfin id of the film or show, app id of the game. */
  ref: string;
  season?: number;
  /** Jellyfin accounts that can see it. */
  accounts: string[];
}

/** App ids of non-Steam shortcuts are generated and have the top bit set. */
const FIRST_SHORTCUT = 2 ** 31;

export function titleOf(item: CatalogItem): TrailerTitle | null {
  const ref = item.id.slice(item.id.indexOf(":") + 1);
  const accounts = (item.accounts ?? []).map((a) => a.id);
  if (item.provider === "steam") {
    return { id: `steam:${ref}`, provider: "steam", name: item.title, kind: "game", ref, accounts };
  }
  if (item.provider !== "jellyfin") return null;
  if (item.kind === "movie") {
    return { id: `jf:${ref}`, provider: "jellyfin", name: item.title, kind: "movie", ref, accounts };
  }
  const series = item.kind === "episode" ? item.meta?.["series_id"] : ref;
  if (typeof series !== "string" || (item.kind !== "episode" && item.kind !== "series")) return null;
  // The first season is covered by the trailer of the show.
  const season = item.episode && item.episode.season > 1 ? item.episode.season : undefined;
  return {
    id: `jf:${series}${season ? `:s${season}` : ""}`,
    provider: "jellyfin",
    name: item.title,
    kind: "tv",
    ref: series,
    ...(season ? { season } : {}),
    accounts,
  };
}

export interface ResolvedTrailers {
  candidates: StoredCandidate[];
  /** `false`: somebody could not be asked, so the result is not final. */
  complete: boolean;
}

export interface TrailerResolverOptions {
  jellyfin: {
    client: Pick<JellyfinClient, "getTrailerInfo" | "getLocalTrailers" | "videoDownload">;
    accounts: Pick<JellyfinAccountManager, "credentials">;
  };
  metadata: Pick<MetadataService, "videoTrailers" | "gameTrailers">;
  steam: JsonClient;
  youtube: boolean;
  language: () => "de" | "en";
  maxHeight: () => number;
}

export class TrailerResolver {
  constructor(private readonly options: TrailerResolverOptions) {}

  resolve(title: TrailerTitle): Promise<ResolvedTrailers> {
    return title.provider === "steam" ? this.game(title) : this.video(title);
  }

  /** Adds what must not be saved: the access token of a Jellyfin account. */
  prepare(candidate: StoredCandidate, title: TrailerTitle): TrailerCandidate {
    const { lane, ref, url } = candidate;
    if (lane === "youtube") return { lane, ref };
    if (lane === "steam") return { lane, ref, url: url ?? "" };
    const open = async (converted: boolean) => {
      const { client } = this.options.jellyfin;
      const [owner] = await this.owners(title);
      if (!owner) throw new TrailerError("NETWORK", "no Jellyfin account is signed in");
      return client.videoDownload(
        ref,
        owner.token,
        owner.deviceId,
        converted ? { maxHeight: this.options.maxHeight() } : undefined,
      );
    };
    return { lane, ref, open };
  }

  /** What to search YouTube for; `null`: nothing that could be told from other titles. Only films and shows. */
  async query(title: TrailerTitle): Promise<TrailerQuery | null> {
    if (title.kind === "game") return null;
    const { client } = this.options.jellyfin;
    let answered = false;
    for (const { account, token, deviceId } of await this.owners(title)) {
      const item = await client.getTrailerInfo(title.ref, account.user_id, token, deviceId).catch(() => undefined);
      answered ||= item !== undefined;
      if (!item) continue;
      const names = [item.Name ?? title.name, item.OriginalTitle ?? ""].filter((name) => name !== "");
      return {
        kind: title.kind,
        names: [...new Set(names)],
        year: item.ProductionYear ?? null,
        ...(title.season ? { season: title.season } : {}),
      };
    }
    if (answered) return null;
    throw new TrailerError("NETWORK", "Jellyfin cannot be asked about the title");
  }

  /** Accounts that see the title and want trailers. */
  private async owners(title: TrailerTitle): Promise<JellyfinCredentials[]> {
    const all = await this.options.jellyfin.accounts.credentials();
    return all.filter((c) => c.account.trailers_enabled && title.accounts.includes(c.account.id));
  }

  private async video(title: TrailerTitle): Promise<ResolvedTrailers> {
    const { client } = this.options.jellyfin;
    for (const { account, token, deviceId } of await this.owners(title)) {
      try {
        const item = await client.getTrailerInfo(title.ref, account.user_id, token, deviceId);
        if (!item) continue;
        // Without the local files there are still the online services.
        const local = await this.local(item, () =>
          client.getLocalTrailers(title.ref, account.user_id, token, deviceId),
        );
        const ids = new Map(Object.entries(item.ProviderIds ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
        const tmdb = Number(ids.get("tmdb"));
        const imdb = ids.get("imdb");
        const tvdb = ids.get("tvdb");
        const online = await this.online(() =>
          this.options.metadata.videoTrailers({
            kind: title.kind === "movie" ? "movie" : "tv",
            ...(Number.isSafeInteger(tmdb) && tmdb > 0 ? { tmdb } : {}),
            ...(imdb ? { imdb } : {}),
            ...(tvdb ? { tvdb } : {}),
            ...(title.season ? { season: title.season } : {}),
            remote_trailers: (item.RemoteTrailers ?? []).flatMap(({ Url, Name }) =>
              Url ? [{ url: Url, ...(Name ? { name: Name } : {}) }] : [],
            ),
          }),
        );
        return {
          candidates: [...local.candidates, ...online.candidates],
          complete: local.complete && online.complete,
        };
      } catch {
        // Another account may still be able to answer.
      }
    }
    return { candidates: [], complete: false };
  }

  private async local(
    { LocalTrailerCount: count = 0 }: JellyfinItem,
    list: () => Promise<{ Id: string }[]>,
  ): Promise<ResolvedTrailers> {
    if (count <= 0) return { candidates: [], complete: true };
    try {
      return { candidates: (await list()).map(({ Id }) => ({ lane: "jellyfin", ref: Id })), complete: true };
    } catch {
      return { candidates: [], complete: false };
    }
  }

  private async game(title: TrailerTitle): Promise<ResolvedTrailers> {
    const appid = Number(title.ref);
    const shortcut = appid >= FIRST_SHORTCUT;
    const candidates: StoredCandidate[] = [];
    let complete = true;
    if (!shortcut) {
      try {
        for (const c of await findSteamTrailers(this.options.steam, appid, this.options.language())) {
          if (c.lane === "steam") candidates.push({ lane: "steam", ref: c.ref, url: c.url });
        }
      } catch (e) {
        if (!(e instanceof ServiceUnavailableError)) throw e;
        complete = false;
      }
    }
    // The store has nearly everything: only ask further if it has nothing.
    if (candidates.length > 0) return { candidates, complete };
    const online = await this.online(() =>
      this.options.metadata.gameTrailers(shortcut ? { name: title.name } : { steam_appid: appid }),
    );
    return { candidates: online.candidates, complete: complete && online.complete };
  }

  private async online(search: () => Promise<TrailerSearch>): Promise<ResolvedTrailers> {
    if (!this.options.youtube) return { candidates: [], complete: true };
    const { candidates, complete } = await search();
    return { candidates: candidates.map((c) => ({ lane: "youtube", ref: c.video_id })), complete };
  }
}
