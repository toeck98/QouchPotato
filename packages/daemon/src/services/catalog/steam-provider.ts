import type {
  CatalogAccountBadge,
  CatalogImage,
  CatalogItem,
  CatalogItemDetail,
  CatalogPlayResult,
  CatalogRowLayout,
  CatalogSection,
  DashboardRow,
  SteamAccountSummary,
} from "@qouchpotato/protocol";
import type { MediaUrlSigner } from "../../security/media-signer.js";
import type { ImageProxy, LocalImageProvider } from "../image-proxy.js";
import { CatalogError, type CatalogProvider, type CatalogProviderContext } from "./catalog-service.js";
import { type ArtworkKind, type SteamGame, SteamLibrary, type SteamSnapshot, type SteamUser } from "./steam-local.js";
import { shortcutGameId } from "./vdf.js";

/**
 * Catalog rows of the local Steam library, merged over all accounts of this PC. Steam has no recommendation API:
 * rows that are a guess from the play history are marked `heuristic`.
 */

export const STEAM_IMAGE_PROVIDER = "steam";
const ITEM_ID = /^steam:(\d{1,10})$/;
const ROW_LIMIT = 20;
const INSTALLED_LIMIT = 200;
/** "Not played yet" includes a quick look at the game. */
const UNPLAYED_MAX_MIN = 15;
const CATALOG_URL_BUCKET_S = 3600;
/** Avatar URLs live in the state document, which is refreshed far less often than the catalog. */
const AVATAR_URL_BUCKET_S = 24 * 3600;
const COLORS = ["#38bdf8", "#a78bfa", "#f472b6", "#fbbf24", "#34d399", "#fb7185"] as const;

type RowId = "recent" | "continue" | "installed" | "unplayed" | "updated";

const ROWS: readonly { id: RowId; layout: CatalogRowLayout; heuristic: boolean }[] = [
  { id: "recent", layout: "landscape", heuristic: false },
  { id: "continue", layout: "landscape", heuristic: true },
  { id: "installed", layout: "poster", heuristic: false },
  { id: "unplayed", layout: "poster", heuristic: true },
  { id: "updated", layout: "landscape", heuristic: false },
];

const TEXT = {
  de: {
    rows: {
      recent: "Zuletzt gespielt",
      continue: "Weiterspielen",
      installed: "Installiert",
      unplayed: "Noch nicht gespielt",
      updated: "Kürzlich aktualisiert",
    },
    played: (time: string) => `${time} gespielt`,
    shortcut: "Nicht-Steam-Spiel",
  },
  en: {
    rows: {
      recent: "Recently played",
      continue: "Continue playing",
      installed: "Installed",
      unplayed: "Not played yet",
      updated: "Recently updated",
    },
    played: (time: string) => `${time} played`,
    shortcut: "Non-Steam game",
  },
};

export interface SteamProviderOptions {
  library: SteamLibrary;
  signer: MediaUrlSigner;
  imageProxy: ImageProxy;
  language: () => "de" | "en";
  /** Hands a `steam://` URI to Steam. */
  launch: (uri: string) => Promise<unknown>;
}

const lastPlayed = (game: SteamGame, only: string | null): number =>
  Math.max(0, ...[...game.players].filter(([id]) => !only || id === only).map(([, s]) => s.lastPlayed));
const playtime = (game: SteamGame, only: string | null): number =>
  [...game.players].filter(([id]) => !only || id === only).reduce((sum, [, s]) => sum + s.playtimeMin, 0);
const belongsTo = (game: SteamGame, steamId: string): boolean =>
  game.lastOwner === steamId || game.players.has(steamId);
const iso = (unixSeconds: number): string => new Date(unixSeconds * 1000).toISOString();
const byName = (a: SteamGame, b: SteamGame): number => a.name.localeCompare(b.name) || a.appid - b.appid;

export class SteamProvider implements CatalogProvider {
  readonly id = "steam";
  readonly sections: readonly CatalogSection[] = ["home", "games"];
  private registeredRoot: string | null = null;

  constructor(private readonly options: SteamProviderOptions) {}

  /** (Re-)registers the local artwork provider for the installation at `root`. */
  registerImages(root: string): void {
    if (this.registeredRoot === root) return;
    this.registeredRoot = root;
    this.options.imageProxy.registerProvider(STEAM_IMAGE_PROVIDER, this.imageProvider(root));
  }

  imageProvider(root: string): LocalImageProvider {
    return {
      allowedLocalDirs: SteamLibrary.imageDirs(root),
      resolveLocalPath: (ref) => this.options.library.imageFile(ref),
    };
  }

  async rows({ profileId }: CatalogProviderContext): Promise<DashboardRow[]> {
    const snapshot = await this.options.library.snapshot();
    // The `profile` filter of the launcher names Jellyfin accounts; only a Steam id narrows these rows.
    const only = snapshot.users.some((u) => u.steamId === profileId) ? (profileId as string) : null;
    const text = TEXT[this.options.language()];
    const games = [...snapshot.games.values()].filter((g) => !only || belongsTo(g, only));
    const installed = games.filter((g) => g.installed);
    const playedSince = (list: SteamGame[]): SteamGame[] =>
      list.sort((a, b) => lastPlayed(b, only) - lastPlayed(a, only) || byName(a, b)).slice(0, ROW_LIMIT);
    const recentPlayers = (game: SteamGame): string[] =>
      [...game.players].filter(([, s]) => s.playtime2WeeksMin > 0).map(([id]) => id);

    const content: Record<RowId, SteamGame[]> = {
      recent: playedSince(games.filter((g) => lastPlayed(g, only) > 0)),
      continue: playedSince(games.filter((g) => recentPlayers(g).some((id) => !only || id === only))),
      installed: [...installed].sort(byName).slice(0, INSTALLED_LIMIT),
      unplayed: installed
        .filter((g) => playtime(g, only) <= UNPLAYED_MAX_MIN && (!g.shortcut || lastPlayed(g, only) === 0))
        .sort(byName)
        .slice(0, ROW_LIMIT),
      updated: installed
        .filter((g) => g.lastUpdated > 0)
        .sort((a, b) => b.lastUpdated - a.lastUpdated || byName(a, b))
        .slice(0, ROW_LIMIT),
    };

    return ROWS.filter((row) => content[row.id].length > 0).map((row) => ({
      id: `steam_${row.id}`,
      title: text.rows[row.id],
      layout: row.layout,
      provider: "steam",
      items: content[row.id].map((game) => {
        const players = row.id === "continue" ? recentPlayers(game) : [...game.players.keys()];
        const owners = row.id === "recent" || row.id === "continue" ? players : [...players, game.lastOwner];
        return this.toItem(snapshot, game, owners, only, row.heuristic);
      }),
      ...(row.heuristic ? { heuristic: true } : {}),
    }));
  }

  async detail(itemId: string): Promise<CatalogItemDetail | null> {
    const snapshot = await this.options.library.snapshot();
    const game = this.find(snapshot, itemId);
    return game ? this.toItem(snapshot, game, [...game.players.keys(), game.lastOwner], null, false) : null;
  }

  /** Account switching follows later: the game starts in whatever account Steam is signed in with. */
  async play(itemId: string): Promise<CatalogPlayResult> {
    const game = this.find(await this.options.library.snapshot(), itemId);
    if (!game) throw new CatalogError("not_found", "Unknown catalog item");
    if (!game.installed && !game.updatePending) throw new CatalogError("conflict", "The game is not installed");
    const gameId = game.shortcut ? shortcutGameId(game.appid) : String(game.appid);
    try {
      await this.options.launch(`steam://rungameid/${gameId}`);
    } catch {
      throw new CatalogError("provider_unavailable", "Steam could not be started");
    }
    return { ok: true, started: true, app_id: "steam" };
  }

  /** The public view of the accounts (no login names). */
  async getAccountSummaries(): Promise<SteamAccountSummary[]> {
    const { users, activeUser } = await this.options.library.snapshot();
    return users.slice(0, 20).map((user) => {
      const avatar = this.avatarUrl(user);
      return {
        steam_id: user.steamId,
        persona: user.personaName,
        ...(avatar ? { avatar_url: avatar } : {}),
        is_active: user.steamId === activeUser,
        allow_auto_login: user.allowAutoLogin,
      };
    });
  }

  /** Title and signed-in account of a running game. */
  async describeRunningGame(appid: number): Promise<{ title: string | null; accountId: string | null }> {
    // A sign-in may have happened just now.
    this.options.library.invalidate();
    const { games, activeUser } = await this.options.library.snapshot();
    return { title: games.get(appid)?.name.slice(0, 512) ?? null, accountId: activeUser };
  }

  // ---- internals -------------------------------------------------------------

  private find(snapshot: SteamSnapshot, itemId: string): SteamGame | undefined {
    const match = ITEM_ID.exec(itemId);
    return match ? snapshot.games.get(Number(match[1])) : undefined;
  }

  /** Expiry aligned to a bucket: unchanged content keeps its URL (and the catalog its ETag). */
  private url(ref: string, bucket: number): string {
    const { signer } = this.options;
    const now = signer.nowSec();
    const ttl = (Math.floor(now / bucket) + 2) * bucket - now;
    return signer.buildSignedPath("img", STEAM_IMAGE_PROVIDER, ref, ttl);
  }

  private avatarUrl(user: SteamUser, bucket = AVATAR_URL_BUCKET_S): string | undefined {
    return user.avatar ? this.url(user.avatar.ref, bucket) : undefined;
  }

  private badge(user: SteamUser): CatalogAccountBadge {
    const avatar = this.avatarUrl(user, CATALOG_URL_BUCKET_S);
    return {
      id: user.steamId,
      name: user.personaName,
      color: COLORS[Number(BigInt(user.steamId) % BigInt(COLORS.length))] as string,
      ...(avatar ? { avatar_url: avatar } : {}),
    };
  }

  private toItem(
    snapshot: SteamSnapshot,
    game: SteamGame,
    owners: readonly (string | null)[],
    only: string | null,
    heuristic: boolean,
  ): CatalogItem {
    const text = TEXT[this.options.language()];
    const image = (kind: ArtworkKind): CatalogImage | undefined => {
      const art = game.artwork[kind];
      return art ? { url: this.url(art.ref, CATALOG_URL_BUCKET_S) } : undefined;
    };
    const images: CatalogItem["images"] = {};
    for (const [key, kind] of [
      ["poster", "poster"],
      ["backdrop", "hero"],
      ["logo", "logo"],
      ["thumb", "header"],
    ] as const) {
      const value = image(kind);
      if (value) images[key] = value;
    }
    const minutes = playtime(game, only);
    const played = lastPlayed(game, only);
    const accounts = snapshot.users
      .filter((u) => owners.includes(u.steamId) && (!only || u.steamId === only))
      .sort((a, b) => (game.players.get(b.steamId)?.lastPlayed ?? 0) - (game.players.get(a.steamId)?.lastPlayed ?? 0));
    const subtitle = game.shortcut
      ? text.shortcut
      : minutes > 0
        ? text.played(minutes < 60 ? `${minutes} min` : `${Math.round(minutes / 60)} h`)
        : undefined;
    return {
      id: `steam:${game.appid}`,
      provider: "steam",
      kind: "game",
      title: game.name.slice(0, 512),
      ...(subtitle ? { subtitle } : {}),
      badges: [
        ...(game.installed ? ["INSTALLED"] : []),
        ...(game.updatePending ? ["UPDATE_PENDING"] : []),
        ...(heuristic ? ["HEURISTIC"] : []),
      ],
      images,
      actions: ["play", "details"],
      ...(accounts.length > 0 ? { accounts: accounts.map((u) => this.badge(u)) } : {}),
      meta: {
        appid: game.appid,
        playtime_min: minutes,
        ...(played > 0 ? { last_played: iso(played) } : {}),
        ...(game.sizeOnDisk > 0 ? { size_bytes: game.sizeOnDisk } : {}),
        ...(game.lastUpdated > 0 ? { last_updated: iso(game.lastUpdated) } : {}),
      },
    };
  }
}
