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
import {
  ARTWORK_KINDS,
  type ArtworkKind,
  type SteamGame,
  SteamLibrary,
  type SteamSnapshot,
  type SteamUser,
} from "./steam-local.js";
import { type SteamAccountSwitcher, STEAM_SWITCH_ETA_S } from "./steam-account-switcher.js";
import type { SteamOnline, SteamOnlineTarget } from "./steam-online.js";
import { shortcutGameId } from "./vdf.js";

/**
 * Catalog rows of the local Steam library, merged over all accounts of this PC. Steam has no recommendation API:
 * rows that are a guess from the play history are marked `heuristic`.
 */

export const STEAM_IMAGE_PROVIDER = "steam";
/** Artwork of the store and SteamGridDB. */
export const STEAM_ONLINE_IMAGE_PROVIDER = "steam-online";
const ITEM_ID = /^steam:(\d{1,10})$/;
const ROW_LIMIT = 20;
const INSTALLED_LIMIT = 200;
const LIBRARY_LIMIT = 200;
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
    library: (persona: string) => `Bibliothek ${persona}`,
    install: (title: string) => `Bitte die Installation von „${title}“ in Steam bestätigen.`,
    switch: (persona: string) =>
      `Dafür muss Steam zu „${persona}“ wechseln. Das dauert etwa ${STEAM_SWITCH_ETA_S} Sekunden.`,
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
    library: (persona: string) => `Library of ${persona}`,
    install: (title: string) => `Please confirm the installation of “${title}” in Steam.`,
    switch: (persona: string) =>
      `Steam has to switch to “${persona}” for this. That takes about ${STEAM_SWITCH_ETA_S} seconds.`,
  },
};

export interface SteamProviderOptions {
  library: SteamLibrary;
  /** Owned games, store metadata and artwork; the local library works without it. */
  online?: SteamOnline;
  /** Signs in the owner of a game; without it games start in the signed-in account. */
  switcher?: Pick<SteamAccountSwitcher, "mode" | "switchTo">;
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
const isPlayable = (game: SteamGame): boolean => game.installed || game.updatePending;
const iso = (unixSeconds: number): string => new Date(unixSeconds * 1000).toISOString();
const byName = (a: SteamGame, b: SteamGame): number => a.name.localeCompare(b.name) || a.appid - b.appid;

export class SteamProvider implements CatalogProvider {
  readonly id = "steam";
  readonly sections: readonly CatalogSection[] = ["home", "games"];
  private registeredRoot: string | null = null;

  constructor(private readonly options: SteamProviderOptions) {
    const { online, imageProxy } = options;
    if (online) imageProxy.registerProvider(STEAM_ONLINE_IMAGE_PROVIDER, online.imageProvider());
  }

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

  /** Local games plus, with the Web API, the other games the accounts own. */
  private async snapshot(): Promise<SteamSnapshot> {
    const snapshot = await this.options.library.snapshot();
    const { online } = this.options;
    if (!online) return snapshot;
    const games = new Map(snapshot.games);
    for (const { steamId } of snapshot.users) {
      for (const owned of online.ownedGames(steamId)) {
        if (this.options.library.isHidden(owned.appid)) continue;
        const known = games.get(owned.appid);
        if (known?.shortcut) continue;
        const local = known?.players.get(steamId);
        const players = new Map(known?.players).set(steamId, {
          lastPlayed: Math.max(local?.lastPlayed ?? 0, owned.rtime_last_played),
          // The Web API counts all devices, the local file may be ahead while Steam is offline.
          playtimeMin: Math.max(local?.playtimeMin ?? 0, owned.playtime_forever),
          playtime2WeeksMin: Math.max(local?.playtime2WeeksMin ?? 0, owned.playtime_2weeks),
        });
        games.set(owned.appid, {
          ...(known ?? {
            appid: owned.appid,
            name: owned.name,
            shortcut: false,
            installed: false,
            updatePending: false,
            sizeOnDisk: 0,
            lastUpdated: 0,
            lastOwner: null,
            artwork: {},
          }),
          players,
        });
      }
    }
    return { ...snapshot, games };
  }

  /** Not installed games of one account, the most played ones first. */
  private libraryOf(snapshot: SteamSnapshot, steamId: string): SteamGame[] {
    const owned = this.options.online?.ownedGames(steamId) ?? [];
    return owned
      .flatMap(({ appid }) => snapshot.games.get(appid) ?? [])
      .filter((g) => !g.shortcut && !isPlayable(g))
      .sort((a, b) => playtime(b, steamId) - playtime(a, steamId) || byName(a, b))
      .slice(0, LIBRARY_LIMIT);
  }

  /** The games that appear in rows, for the online metadata. */
  async onlineTargets(): Promise<SteamOnlineTarget[]> {
    const snapshot = await this.snapshot();
    const shown = new Set([...snapshot.games.values()].filter(isPlayable));
    for (const { steamId } of snapshot.users) for (const game of this.libraryOf(snapshot, steamId)) shown.add(game);
    return [...shown].map((game) => ({
      appid: game.appid,
      name: game.name,
      shortcut: game.shortcut,
      missing: ARTWORK_KINDS.filter((kind) => !game.artwork[kind]),
    }));
  }

  async rows({ profileId, section }: CatalogProviderContext): Promise<DashboardRow[]> {
    const snapshot = await this.snapshot();
    // The `profile` filter of the launcher names Jellyfin accounts; only a Steam id narrows these rows.
    const only = snapshot.users.some((u) => u.steamId === profileId) ? (profileId as string) : null;
    const text = TEXT[this.options.language()];
    const games = [...snapshot.games.values()].filter((g) => isPlayable(g) && (!only || belongsTo(g, only)));
    const installed = games.filter((g) => g.installed);
    const playedSince = (list: SteamGame[]): SteamGame[] =>
      list.sort((a, b) => lastPlayed(b, only) - lastPlayed(a, only) || byName(a, b)).slice(0, ROW_LIMIT);
    const recentPlayers = (game: SteamGame): string[] =>
      [...game.players].filter(([, s]) => s.playtime2WeeksMin > 0).map(([id]) => id);
    const everPlayed = (game: SteamGame): string[] =>
      [...game.players].filter(([, s]) => s.lastPlayed > 0 || s.playtimeMin > 0).map(([id]) => id);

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

    const rows: DashboardRow[] = ROWS.filter((row) => content[row.id].length > 0).map((row) => ({
      id: `steam_${row.id}`,
      title: text.rows[row.id],
      layout: row.layout,
      provider: "steam",
      items: content[row.id].map((game) => {
        const owners =
          row.id === "continue"
            ? recentPlayers(game)
            : row.id === "recent"
              ? everPlayed(game)
              : [...game.players.keys(), game.lastOwner];
        return this.toItem(snapshot, game, owners, only, row.heuristic);
      }),
      ...(row.heuristic ? { heuristic: true } : {}),
    }));
    if (section !== "games") return rows;
    for (const user of snapshot.users) {
      const library = !only || user.steamId === only ? this.libraryOf(snapshot, user.steamId) : [];
      if (library.length === 0) continue;
      rows.push({
        id: `steam_library_${user.steamId}`,
        title: text.library(user.personaName),
        layout: "poster",
        provider: "steam",
        items: library.map((game) => this.toItem(snapshot, game, [user.steamId], user.steamId, false)),
      });
    }
    return rows;
  }

  async detail(itemId: string): Promise<CatalogItemDetail | null> {
    const snapshot = await this.snapshot();
    const game = this.find(snapshot, itemId);
    if (!game) return null;
    const genres = game.shortcut ? [] : ((await this.options.online?.genres(game.appid)) ?? []);
    return {
      ...this.toItem(snapshot, game, [...game.players.keys(), game.lastOwner], null, false),
      ...(genres.length > 0 ? { genres } : {}),
    };
  }

  /** `profileId`: the Steam account to play with; otherwise an account that has the game. */
  async play(
    itemId: string,
    { profileId, confirm }: { profileId?: string; confirm?: boolean } = {},
  ): Promise<CatalogPlayResult> {
    const snapshot = await this.snapshot();
    const game = this.find(snapshot, itemId);
    if (!game) throw new CatalogError("not_found", "Unknown catalog item");
    const install = !isPlayable(game);
    if (install && !snapshot.users.some((user) => this.libraryOwns(user.steamId, game.appid))) {
      throw new CatalogError("conflict", "The game is not installed");
    }
    const gameId = game.shortcut ? shortcutGameId(game.appid) : String(game.appid);
    // Before an installation Steam asks for the drive, nothing is downloaded before that.
    const uri = install ? `steam://install/${game.appid}` : `steam://rungameid/${gameId}`;

    const { switcher } = this.options;
    const account = this.accountFor(snapshot, game, profileId);
    if (switcher && switcher.mode !== "off" && account) {
      if (switcher.mode === "guided" && !confirm) {
        return {
          ok: true,
          started: false,
          app_id: "steam",
          confirmation_required: true,
          confirmation: {
            kind: "steam_account",
            steam_id: account.steamId,
            persona: account.personaName,
            eta_s: STEAM_SWITCH_ETA_S,
          },
          message: TEXT[this.options.language()].switch(account.personaName),
        };
      }
      await switcher.switchTo(account.steamId, () => this.open(uri));
      return { ok: true, started: true, app_id: "steam" };
    }

    await this.open(uri);
    if (install) {
      return {
        ok: true,
        started: false,
        app_id: "steam",
        message: TEXT[this.options.language()].install(game.name.slice(0, 200)),
      };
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

  /** The account that has to be signed in for the game, `null` if the current one will do. */
  private accountFor(snapshot: SteamSnapshot, game: SteamGame, wanted: string | undefined): SteamUser | null {
    const { users, activeUser } = snapshot;
    const chosen = users.find((u) => u.steamId === wanted);
    if (chosen) return chosen.steamId === activeUser ? null : chosen;
    const owners = users.filter((u) => belongsTo(game, u.steamId));
    if (owners.some((u) => u.steamId === activeUser)) return null;
    // Whoever played it last; without any history the owner of the installation.
    const rank = (u: SteamUser): number =>
      game.players.get(u.steamId)?.lastPlayed || (u.steamId === game.lastOwner ? 0.5 : 0);
    return owners.sort((a, b) => rank(b) - rank(a))[0] ?? null;
  }

  private async open(uri: string): Promise<void> {
    try {
      await this.options.launch(uri);
    } catch {
      throw new CatalogError("provider_unavailable", "Steam could not be started");
    }
  }

  private libraryOwns(steamId: string, appid: number): boolean {
    return this.options.online?.ownedGames(steamId).some((g) => g.appid === appid) ?? false;
  }

  private find(snapshot: SteamSnapshot, itemId: string): SteamGame | undefined {
    const match = ITEM_ID.exec(itemId);
    return match ? snapshot.games.get(Number(match[1])) : undefined;
  }

  /** Expiry aligned to a bucket: unchanged content keeps its URL (and the catalog its ETag). */
  private url(ref: string, bucket: number, provider = STEAM_IMAGE_PROVIDER): string {
    const { signer } = this.options;
    const now = signer.nowSec();
    const ttl = (Math.floor(now / bucket) + 2) * bucket - now;
    return signer.buildSignedPath("img", provider, ref, ttl);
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
      if (art) return { url: this.url(art.ref, CATALOG_URL_BUCKET_S) };
      const ref = this.options.online?.artwork(game.appid, kind);
      return ref ? { url: this.url(ref, CATALOG_URL_BUCKET_S, STEAM_ONLINE_IMAGE_PROVIDER) } : undefined;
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
    const info = game.shortcut ? undefined : this.options.online?.storeInfo(game.appid);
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
      ...(info?.year ? { year: info.year } : {}),
      ...(info?.description ? { overview: info.description } : {}),
      badges: [
        ...(game.installed ? ["INSTALLED"] : isPlayable(game) ? [] : ["NOT_INSTALLED"]),
        ...(game.updatePending ? ["UPDATE_PENDING"] : []),
        ...(info?.controller ? [info.controller === "full" ? "CONTROLLER_FULL" : "CONTROLLER_PARTIAL"] : []),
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
