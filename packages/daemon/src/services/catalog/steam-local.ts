import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";
import type { SteamLibraryConfig } from "../../config/schema.js";
import {
  parseShortcuts,
  parseTextVdf,
  type SteamShortcut,
  type VdfObject,
  vdfGet,
  vdfObject,
  vdfString,
} from "./vdf.js";

/**
 * Reader of the local Steam installation: the accounts of this PC, their play history and non-Steam games, the
 * installed games of all library folders and the artwork Steam already has on disk. Read only, no network.
 * `appinfo.vdf` is deliberately not parsed.
 *
 * {@link SteamUser.accountName} is the login name. It stays inside the daemon: never copy it into a DTO, a state
 * block, an event or a log line.
 */

/** SteamID64 of the account with the 32-bit account id 0. */
const STEAM_ID64_BASE = 76561197960265728n;
const MAX_TEXT_BYTES = 16 * 1024 * 1024;
const SNAPSHOT_TTL_MS = 5_000;
const IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "webp"] as const;

export const ARTWORK_KINDS = ["hero", "logo", "poster", "header"] as const;
export type ArtworkKind = (typeof ARTWORK_KINDS)[number];

/** `userdata/<id32>/config/grid/<appid><suffix>.<ext>` – artwork the user chose. */
const GRID_SUFFIX: Readonly<Record<ArtworkKind, string>> = { hero: "_hero", logo: "_logo", poster: "p", header: "" };
/** File names in `appcache/librarycache`: `<appid>_<name>` (old layout) or `<appid>/<name>` (new layout). */
const CACHE_NAMES: Readonly<Record<ArtworkKind, string>> = {
  hero: "library_hero.jpg",
  logo: "logo.png",
  poster: "library_600x900.jpg",
  header: "header.jpg",
};

/** The 32-bit account id (`userdata` folder name) of a SteamID64. */
export function accountId32(steamId64: string): string {
  return (BigInt(steamId64) - STEAM_ID64_BASE).toString();
}

// ---------------------------------------------------------------------------
// Windows registry
// ---------------------------------------------------------------------------

export interface SteamRegistry {
  /** `HKCU\Software\Valve\Steam\SteamPath`. */
  steamPath(): Promise<string | null>;
  /** `HKCU\Software\Valve\Steam\ActiveProcess\ActiveUser`: account id 32 of the signed-in user. */
  activeUser(): Promise<number | null>;
}

export type RegQuery = (key: string, value: string) => Promise<string | null>;

const regExeQuery: RegQuery = (key, value) =>
  new Promise((resolve) => {
    const reg = path.win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "reg.exe");
    execFile(reg, ["query", key, "/v", value], { timeout: 3000, windowsHide: true }, (error, stdout) => {
      resolve(error ? null : stdout);
    });
  });

export function createWindowsSteamRegistry(query: RegQuery = regExeQuery): SteamRegistry {
  const read = async (key: string, name: string): Promise<string | null> => {
    const output = await query(key, name);
    const match = output?.match(new RegExp(`^\\s*${name}\\s+REG_\\w+\\s+(.*?)\\s*$`, "m"));
    return match?.[1] ? match[1] : null;
  };
  const root = "HKCU\\Software\\Valve\\Steam";
  return {
    steamPath: () => read(root, "SteamPath"),
    activeUser: async () => {
      const value = Number(await read(`${root}\\ActiveProcess`, "ActiveUser"));
      return Number.isInteger(value) && value > 0 ? value : null;
    },
  };
}

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

/** Daemon-internal view of an account. */
export interface SteamUser {
  steamId: string;
  accountId32: string;
  /** Login name: internal only, see the module comment. */
  accountName: string;
  personaName: string;
  mostRecent: boolean;
  allowAutoLogin: boolean;
  avatar?: SteamImage;
}

/** A file behind an opaque image reference. */
export interface SteamImage {
  ref: string;
  file: string;
}

export interface SteamPlayStats {
  /** Unix seconds, 0 = never. */
  lastPlayed: number;
  playtimeMin: number;
  playtime2WeeksMin: number;
}

export interface SteamGame {
  appid: number;
  name: string;
  /** A non-Steam game from `shortcuts.vdf`. */
  shortcut: boolean;
  installed: boolean;
  updatePending: boolean;
  sizeOnDisk: number;
  /** Unix seconds, 0 = unknown. */
  lastUpdated: number;
  /** SteamID64 of the account that last owned the installation. */
  lastOwner: string | null;
  /** SteamID64 → history of the accounts that know the game. */
  players: Map<string, SteamPlayStats>;
  artwork: Partial<Record<ArtworkKind, SteamImage>>;
}

export interface SteamSnapshot {
  root: string | null;
  users: SteamUser[];
  games: Map<number, SteamGame>;
  /** SteamID64 of the signed-in (else most recent) account. */
  activeUser: string | null;
}

export interface SteamLibraryOptions {
  config: SteamLibraryConfig;
  /** `null`: no registry on this platform (Linux, simulate mode). */
  registry?: SteamRegistry | null;
  now?: () => number;
  log?: { warn(message: string): void };
}

/** Directory listing with lower-cased names → real names (Windows file names ignore the case). */
type Listing = Map<string, string>;

const errCode = (e: unknown): unknown => (e as { code?: unknown } | null)?.code;
const toNumber = (value: string | undefined): number => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

export class SteamLibrary {
  private readonly now: () => number;
  private cached: { at: number; snapshot: Promise<SteamSnapshot> } | null = null;
  private images = new Map<string, string>();

  constructor(private readonly options: SteamLibraryOptions) {
    this.now = options.now ?? Date.now;
  }

  /** The configured installation, else the one from the registry; `null` if there is none. */
  async root(): Promise<string | null> {
    const configured = this.options.config.steam_path.trim();
    const candidate = configured || (await this.options.registry?.steamPath()) || null;
    if (!candidate) return null;
    const root = path.resolve(candidate);
    try {
      return (await fs.stat(root)).isDirectory() ? root : null;
    } catch {
      return null;
    }
  }

  /** The directories artwork may be served from. */
  static imageDirs(root: string): string[] {
    return [
      path.join(root, "userdata"),
      path.join(root, "appcache", "librarycache"),
      path.join(root, "config", "avatarcache"),
    ];
  }

  snapshot(): Promise<SteamSnapshot> {
    if (!this.cached || this.now() - this.cached.at >= SNAPSHOT_TTL_MS) {
      const snapshot = this.scan();
      this.cached = { at: this.now(), snapshot };
      snapshot.catch(() => this.invalidate());
    }
    return this.cached.snapshot;
  }

  invalidate(): void {
    this.cached = null;
  }

  isHidden(appid: number): boolean {
    return this.options.config.hide_appids.includes(appid);
  }

  /** File of an image reference handed out by a snapshot. */
  async imageFile(ref: string): Promise<string | null> {
    // After a restart (or a rescan) the reference may not be known yet.
    if (!this.images.has(ref)) await this.snapshot();
    return this.images.get(ref) ?? null;
  }

  // ---- scanning ------------------------------------------------------------

  private async scan(): Promise<SteamSnapshot> {
    const root = await this.root();
    if (!root) return { root: null, users: [], games: new Map(), activeUser: null };
    const images = new Map<string, string>();
    const users = await this.readUsers(root, images);
    const games = new Map<number, SteamGame>();
    const hidden = new Set(this.options.config.hide_appids);
    for (const game of await this.readInstalled(root)) {
      if (!hidden.has(game.appid)) games.set(game.appid, game);
    }
    const grids = new Map<string, { dir: string; files: Listing }>();
    for (const user of users) {
      const config = path.join(root, "userdata", user.accountId32, "config");
      await this.readHistory(path.join(config, "localconfig.vdf"), user.steamId, games);
      for (const shortcut of await this.readShortcuts(path.join(config, "shortcuts.vdf"))) {
        if (!hidden.has(shortcut.appid)) addShortcut(games, shortcut, user.steamId);
      }
      const dir = path.join(config, "grid");
      grids.set(user.steamId, { dir, files: await listDir(dir) });
    }
    await this.addArtwork(root, games, grids, images);
    this.images = images;

    const activeId = await this.options.registry?.activeUser();
    const active = users.find((u) => activeId && u.accountId32 === String(activeId)) ?? users.find((u) => u.mostRecent);
    return { root, users, games, activeUser: active?.steamId ?? null };
  }

  private async image(file: string, images: Map<string, string>): Promise<SteamImage | undefined> {
    try {
      const stat = await fs.stat(file);
      if (!stat.isFile()) return undefined;
      // Changed files get a new reference, so browser caches never show stale artwork.
      const ref = createHash("sha256").update(`${file}\0${stat.mtimeMs}`).digest("base64url").slice(0, 32);
      images.set(ref, file);
      return { ref, file };
    } catch {
      return undefined;
    }
  }

  private async readText(file: string): Promise<VdfObject | null> {
    try {
      if ((await fs.stat(file)).size > MAX_TEXT_BYTES) throw new Error("file is too large");
      return parseTextVdf(await fs.readFile(file, "utf8"));
    } catch (e) {
      this.warn(file, e);
      return null;
    }
  }

  private warn(file: string, e: unknown): void {
    if (errCode(e) === "ENOENT") return;
    const reason = e instanceof Error ? e.message : String(e);
    this.options.log?.warn(`[steam] cannot read ${path.basename(file)}: ${reason}`);
  }

  private async readUsers(root: string, images: Map<string, string>): Promise<SteamUser[]> {
    const document = await this.readText(path.join(root, "config", "loginusers.vdf"));
    const only = this.options.config.accounts;
    const users: SteamUser[] = [];
    for (const [steamId, entry] of Object.entries(vdfObject(document ?? undefined, "users") ?? {})) {
      if (!/^7656119\d{10}$/.test(steamId) || typeof entry !== "object") continue;
      if (only !== "auto" && only !== steamId) continue;
      const avatar = await this.image(path.join(root, "config", "avatarcache", `${steamId}.png`), images);
      users.push({
        steamId,
        accountId32: accountId32(steamId),
        accountName: vdfString(entry, "AccountName") ?? "",
        // Never fall back to the login name.
        personaName: vdfString(entry, "PersonaName")?.trim().slice(0, 128) || `Steam ${steamId.slice(-4)}`,
        mostRecent: vdfString(entry, "MostRecent") === "1",
        allowAutoLogin: vdfString(entry, "AllowAutoLogin") === "1",
        ...(avatar ? { avatar } : {}),
      });
    }
    return users;
  }

  private async libraryFolders(root: string): Promise<string[]> {
    const document = await this.readText(path.join(root, "steamapps", "libraryfolders.vdf"));
    const folders = new Set([root]);
    for (const [key, entry] of Object.entries(vdfObject(document ?? undefined, "libraryfolders") ?? {})) {
      if (!/^\d+$/.test(key)) continue;
      // Old layout: `"1" "D:\\Games"`; current layout: `"1" { "path" "D:\\Games" }`.
      const folder = typeof entry === "string" ? entry : vdfString(entry, "path");
      if (folder) folders.add(path.resolve(root, folder));
    }
    return [...folders];
  }

  private async readInstalled(root: string): Promise<SteamGame[]> {
    const games: SteamGame[] = [];
    for (const folder of await this.libraryFolders(root)) {
      const steamapps = path.join(folder, "steamapps");
      for (const name of (await listDir(steamapps)).values()) {
        if (!/^appmanifest_\d+\.acf$/i.test(name)) continue;
        const app = vdfObject((await this.readText(path.join(steamapps, name))) ?? undefined, "AppState");
        const appid = toNumber(vdfString(app, "appid"));
        const title = vdfString(app, "name");
        if (!app || !Number.isInteger(appid) || appid === 0 || appid > 0xffffffff || !title) continue;
        const flags = toNumber(vdfString(app, "StateFlags"));
        const owner = vdfString(app, "LastOwner");
        games.push({
          appid,
          name: title,
          shortcut: false,
          installed: (flags & 4) !== 0,
          // UpdateRequired | UpdateRunning | UpdatePaused | UpdateStarted
          updatePending: (flags & (2 | 256 | 512 | 1024)) !== 0,
          sizeOnDisk: toNumber(vdfString(app, "SizeOnDisk")),
          lastUpdated: toNumber(vdfString(app, "LastUpdated")),
          lastOwner: owner && owner !== "0" ? owner : null,
          players: new Map(),
          artwork: {},
        });
      }
    }
    return games;
  }

  /** Play history of one account; it only annotates known games (there are no names for the others). */
  private async readHistory(file: string, steamId: string, games: Map<number, SteamGame>): Promise<void> {
    const document = await this.readText(file);
    const apps = vdfObject(document ?? undefined, "UserLocalConfigStore", "Software", "Valve", "Steam", "apps");
    for (const [key, entry] of Object.entries(apps ?? {})) {
      const game = games.get(Number(key));
      if (!game || typeof vdfGet(entry) !== "object") continue;
      const stats = {
        lastPlayed: toNumber(vdfString(entry, "LastPlayed")),
        playtimeMin: toNumber(vdfString(entry, "Playtime")),
        playtime2WeeksMin: toNumber(vdfString(entry, "Playtime2wks")),
      };
      if (stats.lastPlayed > 0 || stats.playtimeMin > 0 || stats.playtime2WeeksMin > 0) {
        game.players.set(steamId, stats);
      }
    }
  }

  private async readShortcuts(file: string): Promise<SteamShortcut[]> {
    try {
      if ((await fs.stat(file)).size > MAX_TEXT_BYTES) throw new Error("file is too large");
      return parseShortcuts(await fs.readFile(file));
    } catch (e) {
      this.warn(file, e);
      return [];
    }
  }

  /** Precedence: the user's `grid/` images (most recent player first), then `librarycache/` in both layouts. */
  private async addArtwork(
    root: string,
    games: Map<number, SteamGame>,
    grids: ReadonlyMap<string, { dir: string; files: Listing }>,
    images: Map<string, string>,
  ): Promise<void> {
    const cacheDir = path.join(root, "appcache", "librarycache");
    const cache = await listDir(cacheDir);
    for (const game of games.values()) {
      const folder = cache.get(String(game.appid));
      const subfolder = folder ? await listDir(path.join(cacheDir, folder)) : null;
      const owners = [...grids.keys()].sort(
        (a, b) => (game.players.get(b)?.lastPlayed ?? -1) - (game.players.get(a)?.lastPlayed ?? -1),
      );
      for (const kind of ARTWORK_KINDS) {
        const candidates: string[] = [];
        for (const owner of owners) {
          const grid = grids.get(owner) as { dir: string; files: Listing };
          for (const ext of IMAGE_EXTENSIONS) {
            const name = grid.files.get(`${game.appid}${GRID_SUFFIX[kind]}.${ext}`);
            if (name) candidates.push(path.join(grid.dir, name));
          }
        }
        const flat = cache.get(`${game.appid}_${CACHE_NAMES[kind]}`);
        if (flat) candidates.push(path.join(cacheDir, flat));
        const nested = subfolder?.get(CACHE_NAMES[kind]);
        if (folder && nested) candidates.push(path.join(cacheDir, folder, nested));
        for (const candidate of candidates) {
          const image = await this.image(candidate, images);
          if (image) {
            game.artwork[kind] = image;
            break;
          }
        }
      }
    }
  }
}

async function listDir(dir: string): Promise<Listing> {
  try {
    const names = await fs.readdir(dir);
    return new Map(names.sort().map((name) => [name.toLowerCase(), name]));
  } catch {
    return new Map();
  }
}

/** Non-Steam games are per account; the same id in several accounts is one game. */
function addShortcut(games: Map<number, SteamGame>, shortcut: SteamShortcut, steamId: string): void {
  let game = games.get(shortcut.appid);
  if (game && !game.shortcut) return;
  if (!game) {
    game = {
      appid: shortcut.appid,
      name: shortcut.appName,
      shortcut: true,
      installed: true,
      updatePending: false,
      sizeOnDisk: 0,
      lastUpdated: 0,
      lastOwner: null,
      players: new Map(),
      artwork: {},
    };
    games.set(shortcut.appid, game);
  }
  game.players.set(steamId, { lastPlayed: shortcut.lastPlayTime, playtimeMin: 0, playtime2WeeksMin: 0 });
}
