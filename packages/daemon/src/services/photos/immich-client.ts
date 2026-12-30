import { readLimited } from "../metadata/json-client.js";

/**
 * Read-only client for the Immich REST API, versions 1.1xx to 4. The API key is only sent as a header to the
 * configured server and never appears in errors or logs. Messages are German: the settings page shows them.
 */

export type ImmichErrorCode =
  | "not_configured"
  | "invalid_url"
  | "auth_failed"
  | "missing_permission"
  | "not_found"
  | "not_immich"
  | "upstream_error"
  | "unreachable";

/** `auth_failed` is deliberately not 401: API clients would take that for a rejected QouchPotato token. */
const ERRORS: Readonly<Record<ImmichErrorCode, readonly [status: number, message: string]>> = Object.freeze({
  not_configured: [503, "Immich ist noch nicht verbunden."],
  invalid_url: [400, "Die Adresse muss mit http:// oder https:// beginnen und darf keine Zugangsdaten enthalten."],
  auth_failed: [403, "Immich lehnt den API-Schlüssel ab."],
  missing_permission: [
    403,
    "Dem API-Schlüssel fehlen Rechte. Nötig sind album.read, asset.read, asset.view und memory.read.",
  ],
  not_found: [404, "Immich kennt diesen Eintrag nicht."],
  not_immich: [502, "Unter dieser Adresse antwortet kein Immich-Server."],
  upstream_error: [502, "Immich meldet einen Fehler."],
  unreachable: [502, "Der Immich-Server ist nicht erreichbar."],
});

export class ImmichError extends Error {
  readonly status: number;

  constructor(readonly code: ImmichErrorCode) {
    const [status, message] = ERRORS[code];
    super(message);
    this.name = "ImmichError";
    this.status = status;
  }
}

export interface ImmichConnection {
  /** `scheme://host[:port][/path]` without a trailing slash. */
  baseUrl: string;
  apiKey: string;
}

export interface ImmichAlbum {
  id: string;
  name: string;
  count: number;
  coverId: string | null;
}

export interface ImmichPhoto {
  id: string;
  width: number | null;
  height: number | null;
  thumbhash: string | null;
  takenAt: string | null;
  city: string | null;
  country: string | null;
  latitude: number | null;
  longitude: number | null;
}

export interface ImmichMemory {
  year: number | null;
  photos: ImmichPhoto[];
}

export interface ImmichVersion {
  major: number;
  text: string;
}

const TIMEOUT_MS = 30_000;
const MAX_JSON_BYTES = 64 * 1024 * 1024;
const PAGE_SIZE = 1000;
const ASSET_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const records = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isRecord) : []);
const text = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim().slice(0, 200) : null);
const pixels = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= 1 ? Math.round(v) : null;
const assetId = (v: unknown): string | null => (typeof v === "string" && ASSET_ID.test(v) ? v : null);

/** Both `null` for photos without GPS. Exactly 0/0 is what some devices write instead of nothing. */
function position(latitude: unknown, longitude: unknown): Pick<ImmichPhoto, "latitude" | "longitude"> {
  const within = (v: unknown, max: number): v is number => typeof v === "number" && Math.abs(v) <= max;
  const known = within(latitude, 90) && within(longitude, 180) && (latitude !== 0 || longitude !== 0);
  return known ? { latitude, longitude } : { latitude: null, longitude: null };
}

/** Base URL from what people paste: a trailing `/`, `/api` or `/photos` is dropped. */
export function parseImmichUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new ImmichError("invalid_url");
  }
  if (!/^https?:$/.test(url.protocol) || url.username !== "" || url.password !== "") {
    throw new ImmichError("invalid_url");
  }
  return url.origin + url.pathname.replace(/\/+$/, "").replace(/\/(?:api|photos)$/, "");
}

/** `null` for everything a slideshow must not show: videos, trash, the locked folder, broken entries. */
function toPhoto(asset: Json): ImmichPhoto | null {
  const id = assetId(asset["id"]);
  const { visibility } = asset;
  if (!id || asset["type"] !== "IMAGE" || asset["isTrashed"] === true || asset["isOffline"] === true) return null;
  if (visibility === "locked" || visibility === "hidden") return null;
  const exif = isRecord(asset["exifInfo"]) ? asset["exifInfo"] : {};
  let width = pixels(asset["width"]);
  let height = pixels(asset["height"]);
  if (!width || !height) {
    width = pixels(exif["exifImageWidth"]);
    height = pixels(exif["exifImageHeight"]);
    // The camera was held upright: the stored pixels lie on their side.
    if (/^[5-8]$/.test(String(exif["orientation"]))) [width, height] = [height, width];
  }
  const known = width !== null && height !== null;
  const hash = asset["thumbhash"];
  const taken = asset["localDateTime"];
  return {
    id,
    width: known ? width : null,
    height: known ? height : null,
    thumbhash: typeof hash === "string" && /^[A-Za-z0-9+/]{8,64}={0,2}$/.test(hash) ? hash : null,
    takenAt: typeof taken === "string" && !Number.isNaN(Date.parse(taken)) ? new Date(taken).toISOString() : null,
    city: text(exif["city"]),
    country: text(exif["country"]),
    ...position(exif["latitude"], exif["longitude"]),
  };
}

const toPhotos = (assets: unknown): ImmichPhoto[] => records(assets).flatMap((a) => toPhoto(a) ?? []);

export class ImmichClient {
  constructor(private readonly fetchImpl: typeof fetch) {}

  /** Asked without the key: whether this is an Immich server at all. */
  async version(baseUrl: string): Promise<ImmichVersion> {
    let body: unknown;
    try {
      body = await this.request({ baseUrl, apiKey: "" }, "/server/version");
    } catch (e) {
      throw e instanceof ImmichError && e.code !== "unreachable" ? new ImmichError("not_immich") : e;
    }
    const parts = isRecord(body) ? [body["major"], body["minor"], body["patch"]] : [];
    if (parts.length !== 3 || !parts.every((n) => Number.isInteger(n))) throw new ImmichError("not_immich");
    return { major: parts[0] as number, text: parts.join(".") };
  }

  async albums(connection: ImmichConnection, major: number): Promise<ImmichAlbum[]> {
    const lists = [await this.request(connection, "/albums")];
    // Before version 3 the plain list leaves out the albums other people shared.
    if (major < 3) lists.push(await this.request(connection, "/albums?shared=true"));
    const albums = new Map<string, ImmichAlbum>();
    for (const album of lists.flatMap(records)) {
      const id = assetId(album["id"]);
      if (!id) continue;
      albums.set(id, {
        id,
        name: text(album["albumName"]) ?? "Ohne Namen",
        count: pixels(album["assetCount"]) ?? 0,
        coverId: assetId(album["albumThumbnailAssetId"]),
      });
    }
    return [...albums.values()].sort((a, b) => a.name.localeCompare(b.name, "de", { numeric: true }));
  }

  /** At most `limit` photos of one album. An album that is gone counts as `not_found`. */
  async albumPhotos(connection: ImmichConnection, major: number, id: string, limit: number): Promise<ImmichPhoto[]> {
    // The search of older versions leaves out what other members added to a shared album.
    if (major < 3) {
      const album = await this.request(connection, `/albums/${encodeURIComponent(id)}`);
      return toPhotos(isRecord(album) ? album["assets"] : null).slice(0, limit);
    }
    const photos: ImmichPhoto[] = [];
    let next: Json = {};
    while (photos.length < limit) {
      const body = { albumIds: [id], type: "IMAGE", withExif: true, size: PAGE_SIZE, ...next };
      const answer = await this.request(connection, "/search/metadata", body);
      const page = isRecord(answer) ? answer["assets"] : null;
      if (!isRecord(page)) throw new ImmichError("upstream_error");
      const items = records(page["items"]);
      photos.push(...toPhotos(items));
      const following = Number(page["nextPage"]);
      // An empty page or one that points to itself must not keep this running.
      if (items.length === 0 || !Number.isInteger(following) || following <= Number(next["page"] ?? 1)) break;
      next = { page: following };
    }
    return photos.slice(0, limit);
  }

  /** "On this day" of `now`. */
  async memories(connection: ImmichConnection, major: number, now: Date): Promise<ImmichMemory[]> {
    const pad = (n: number): string => String(n).padStart(2, "0");
    const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const query = new URLSearchParams({ for: major < 4 ? now.toISOString() : day });
    return records(await this.request(connection, `/memories?${query}`)).map((memory) => ({
      year: isRecord(memory["data"]) ? pixels(memory["data"]["year"]) : null,
      photos: toPhotos(memory["assets"]),
    }));
  }

  /** Rejects if the key may not load images. */
  async checkImage(connection: ImmichConnection, id: string): Promise<void> {
    const response = await this.send(connection, `/assets/${id}/thumbnail?size=thumbnail`);
    await response.body?.cancel().catch(() => {});
  }

  /** Immich converts HEIC and RAW, so the original is never needed. */
  imageUrl(baseUrl: string, id: string, size: "preview" | "thumbnail"): string {
    return `${baseUrl}/api/assets/${id}/thumbnail?size=${size}`;
  }

  private async request(connection: ImmichConnection, path: string, body?: Json): Promise<unknown> {
    const response = await this.send(connection, path, body);
    try {
      return JSON.parse(await readLimited(response, MAX_JSON_BYTES));
    } catch {
      throw new ImmichError("upstream_error");
    }
  }

  private async send({ baseUrl, apiKey }: ImmichConnection, path: string, body?: Json): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${baseUrl}/api${path}`, {
        method: body ? "POST" : "GET",
        headers: {
          Accept: "application/json",
          ...(apiKey ? { "x-api-key": apiKey } : {}),
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        // A redirect must not carry the key to another host.
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      // The message of a network error can contain the URL.
      throw new ImmichError("unreachable");
    }
    if (response.ok) return response;
    await response.body?.cancel().catch(() => {});
    if (response.status === 401) throw new ImmichError("auth_failed");
    if (response.status === 403) throw new ImmichError("missing_permission");
    // Immich answers 400 for ids it does not know or does not show to this user.
    throw new ImmichError(response.status === 404 || response.status === 400 ? "not_found" : "upstream_error");
  }
}
