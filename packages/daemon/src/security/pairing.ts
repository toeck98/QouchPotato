import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import * as nodeFs from "node:fs/promises";
import path from "node:path";
import {
  DEVICE_ROLES,
  type DeviceRole,
  PAIRABLE_ROLES,
  type PairableRole,
  type PairedDevice,
  pairingSettingsSchema,
} from "@qouchpotato/protocol";
import { z } from "zod";
import { type AtomicWriteFs, atomicWriteFile } from "../core/atomic-write.js";

/**
 * Device pairing and role-based access (PR 10).
 *
 * - The master API token (`api.master_token` / `QOUCHPOTATO_API_TOKEN` / legacy token file) always authenticates
 *   with role `master`. Paired devices get their own random 256-bit token with role `device` (phone remote) or
 *   `ha` (Home Assistant); each one can be revoked individually.
 * - Device tokens are never stored: `<dataDir>/state/devices.json` (atomic writes, `0600` on POSIX) only keeps a
 *   random per-device salt and `SHA-256(salt ‖ token)`. A 256-bit CSPRNG token makes offline brute force of the
 *   hash infeasible, so a slow KDF is unnecessary; comparisons use `timingSafeEqual`.
 * - Pairing sessions: exactly ONE active 6-digit code at a time. `start()` replaces (invalidates) any previous
 *   code. A code is single-use, expires after `settings.pairing.pin_ttl_s` and is invalidated after
 *   `settings.pairing.max_attempts` wrong guesses (each guess is also rate limited per IP by the API).
 */

export { DEVICE_ROLES, PAIRABLE_ROLES, type DeviceRole, type PairableRole, type PairedDevice };

// ---------------------------------------------------------------------------
// Access policy
// ---------------------------------------------------------------------------

/** Coarse permissions of the REST/WebSocket API. */
export const API_PERMISSIONS = [
  /** state, capabilities */
  "state.read",
  /** browse the media catalog (starting an item needs `apps`) */
  "catalog.read",
  "settings.read",
  "settings.write",
  "diagnostics.read",
  "input",
  "apps",
  /** connect a further Jellyfin account with its own login (changing and removing accounts is `settings.write`) */
  "accounts.add",
  "vpn",
  "ambilight",
  /** TV on/standby and host suspend/reboot/poweroff */
  "power",
  "bluetooth",
  /** self-update status / check / install / cancel (remote + HA installs are deferred until the box is quiet) */
  "updates",
  /** block / release ambient mode and automatic updates (manual inhibitor) */
  "activity",
  /** choose another trailer, pause the downloads, empty the cache */
  "trailers",
  /** see the Immich albums and choose those of the slideshow (connecting the server is master-only) */
  "photos",
  /** control the background music, change its favourites (connecting the app is master-only) */
  "music",
  /** see downloads and repeat failed ones; what may be repeated also depends on the kind of download */
  "downloads",
  /** start pairing, list and revoke devices */
  "pairing.manage",
] as const;
export type ApiPermission = (typeof API_PERMISSIONS)[number];

/**
 * Policy table: what each role may do.
 *
 * | permission        | master | device | ha |
 * |-------------------|:------:|:------:|:--:|
 * | state.read        |   ✓    |   ✓    | ✓  |
 * | catalog.read      |   ✓    |   ✓    | ✓  |
 * | settings.read     |   ✓    |   ✓    | ✓  |
 * | settings.write    |   ✓    |        |    |
 * | diagnostics.read  |   ✓    |        | ✓  |
 * | input / apps      |   ✓    |   ✓    | ✓  |
 * | accounts.add      |   ✓    |   ✓    |    |
 * | vpn / ambilight   |   ✓    |   ✓    | ✓  |
 * | power             |   ✓    |   ✓    | ✓  |
 * | bluetooth         |   ✓    |   ✓    |    |
 * | updates           |   ✓    |   ✓    | ✓  |
 * | activity          |   ✓    |   ✓    | ✓  |
 * | trailers          |   ✓    |   ✓    | ✓  |
 * | photos            |   ✓    |   ✓    |    |
 * | music             |   ✓    |   ✓    | ✓  |
 * | downloads         |   ✓    |   ✓    | ✓  |
 * | pairing.manage    |   ✓    |        |    |
 *
 * `device` keeps `power` because the phone remote's TV on/standby and PC power buttons are core remote functions
 * (the power route stays separately rate limited), and `accounts.add` because the Jellyfin sign-in form is on the
 * phone: whoever uses it needs that account's own login. Settings writes, diagnostics (paths, service details) and
 * pairing management stay with the TV/master; `ha` additionally reads diagnostics for its sensors.
 */
export const ROLE_PERMISSIONS: Readonly<Record<DeviceRole, ReadonlySet<ApiPermission>>> = Object.freeze({
  master: new Set<ApiPermission>(API_PERMISSIONS),
  device: new Set<ApiPermission>([
    "state.read",
    "catalog.read",
    "settings.read",
    "input",
    "apps",
    "accounts.add",
    "vpn",
    "ambilight",
    "power",
    "bluetooth",
    "updates",
    "activity",
    "trailers",
    "photos",
    "music",
    "downloads",
  ]),
  ha: new Set<ApiPermission>([
    "state.read",
    "catalog.read",
    "settings.read",
    "diagnostics.read",
    "input",
    "apps",
    "vpn",
    "ambilight",
    "power",
    "updates",
    "activity",
    "trailers",
    "music",
    "downloads",
  ]),
});

/** Permission of every protected REST route (`"<METHOD> <route url>"`). Unlisted routes are master-only. */
export const ROUTE_PERMISSIONS: Readonly<Record<string, ApiPermission>> = Object.freeze({
  "GET /api/v1/state": "state.read",
  "GET /api/v1/capabilities": "state.read",
  "POST /api/v1/apps/launch": "apps",
  "GET /api/v1/catalog/:section": "catalog.read",
  "GET /api/v1/catalog/item/:id": "catalog.read",
  "POST /api/v1/catalog/play": "apps",
  "POST /api/v1/input/key": "input",
  "POST /api/v1/input/text": "input",
  "POST /api/v1/media/transport": "input",
  "GET /api/v1/player/tracks": "state.read",
  "POST /api/v1/player/tracks": "input",
  "GET /api/v1/player/overlay/state": "state.read",
  "POST /api/v1/player/overlay/action": "input",
  "POST /api/v1/activity/manual-inhibitor": "activity",
  "POST /api/v1/ambient": "activity",
  "POST /api/v1/vpn/connect": "vpn",
  "POST /api/v1/vpn/disconnect": "vpn",
  "POST /api/v1/ambilight/state": "ambilight",
  "POST /api/v1/system/power": "power",
  // `quit` additionally demands the launcher on this PC.
  "POST /api/v1/system/app": "apps",
  "GET /api/v1/settings": "settings.read",
  "PATCH /api/v1/settings": "settings.write",
  "GET /api/v1/diagnostics": "diagnostics.read",
  "GET /api/v1/bluetooth/devices": "bluetooth",
  "POST /api/v1/bluetooth/observe": "bluetooth",
  "POST /api/v1/bluetooth/scan": "bluetooth",
  "POST /api/v1/bluetooth/pair": "bluetooth",
  "POST /api/v1/bluetooth/connect": "bluetooth",
  "POST /api/v1/bluetooth/disconnect": "bluetooth",
  "POST /api/v1/bluetooth/remove": "bluetooth",
  "POST /api/v1/pairing/start": "pairing.manage",
  "GET /api/v1/pairing/devices": "pairing.manage",
  "DELETE /api/v1/pairing/devices/:id": "pairing.manage",
  "GET /api/v1/pairing/firewall": "pairing.manage",
  "POST /api/v1/pairing/firewall": "pairing.manage",
  "GET /api/v1/updates/status": "updates",
  "POST /api/v1/updates/check": "updates",
  "POST /api/v1/updates/install": "updates",
  "POST /api/v1/updates/cancel": "updates",
  "GET /api/v1/jellyfin/profiles": "catalog.read",
  "POST /api/v1/jellyfin/profiles/quickconnect": "accounts.add",
  "GET /api/v1/jellyfin/profiles/quickconnect/:sessionId": "accounts.add",
  "POST /api/v1/jellyfin/profiles/login": "accounts.add",
  "PATCH /api/v1/jellyfin/profiles/:id": "settings.write",
  "DELETE /api/v1/jellyfin/profiles/:id": "settings.write",
  // Switching who is watching is a remote-control action (PIN protected per account).
  "POST /api/v1/jellyfin/profiles/active": "apps",
  "POST /api/v1/jellyfin/app-launch": "apps",
  "GET /api/v1/trailers/item/:id": "trailers",
  "POST /api/v1/trailers/override": "trailers",
  "POST /api/v1/trailers/sync": "trailers",
  "GET /api/v1/trailers/queue": "trailers",
  "POST /api/v1/images/reload": "settings.write",
  // The overview has sizes only; the entries name what was watched, so they stay with the TV.
  "GET /api/v1/cache": "settings.read",
  "GET /api/v1/cache/:category/items": "settings.write",
  "POST /api/v1/cache/:category/items/:key": "settings.write",
  "POST /api/v1/cache/:category/clear": "settings.write",
  "GET /api/v1/immich/status": "photos",
  "GET /api/v1/immich/albums": "photos",
  "POST /api/v1/immich/selection": "photos",
  "GET /api/v1/music/library": "music",
  "PUT /api/v1/music/favorites": "music",
  "GET /api/v1/music/search": "music",
  "GET /api/v1/music/playlists": "music",
  "POST /api/v1/music/transport": "music",
  "POST /api/v1/music/volume": "music",
  "POST /api/v1/music/mode": "music",
  "POST /api/v1/music/play": "music",
  // Whoever enters the code signs in with an account of their own; an existing one cannot be replaced this way.
  "GET /api/v1/twitch/auth": "accounts.add",
  "POST /api/v1/twitch/auth/device": "accounts.add",
  "DELETE /api/v1/twitch/auth/device": "accounts.add",
  "POST /api/v1/twitch/chat": "input",
  "POST /api/v1/twitch/player": "input",
  "POST /api/v1/steam/switch-account": "apps",
  "POST /api/v1/steam/switch-account/cancel": "apps",
  "GET /api/v1/downloads": "downloads",
  // Each kind of download has further rules of its own, see the route.
  "POST /api/v1/downloads/:id/retry": "downloads",
});

/** Permission of a matched route, `null` for routes missing from {@link ROUTE_PERMISSIONS} (→ master only). */
export function routePermission(method: string, routeUrl: string): ApiPermission | null {
  const m = method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase();
  return ROUTE_PERMISSIONS[`${m} ${routeUrl}`] ?? null;
}

/** True if `role` may use `permission` (`null` = unlisted → master only: fail closed). */
export function roleAllows(role: DeviceRole, permission: ApiPermission | null): boolean {
  if (permission === null) return role === "master";
  return ROLE_PERMISSIONS[role]?.has(permission) ?? false;
}

/** Who sent a request / owns a WebSocket. `deviceId` is `null` for the master token (and the insecure mode). */
export interface AuthContext {
  readonly role: DeviceRole;
  readonly deviceId: string | null;
}

export const MASTER_AUTH: AuthContext = Object.freeze({ role: "master", deviceId: null });

// ---------------------------------------------------------------------------
// Device store (`<dataDir>/state/devices.json`)
// ---------------------------------------------------------------------------

export const DEVICES_FILE_NAME = "devices.json";
export const DEVICES_FILE_MODE = 0o600;
const DEVICES_FILE_VERSION = 1;
/** 32 random bytes (256 bit), base64url. */
export const DEVICE_TOKEN_BYTES = 32;
const SALT_BYTES = 16;
/** Upper bound of paired devices (each authentication hashes once per device). */
export const MAX_PAIRED_DEVICES = 100;
/** `last_used_at` is persisted at most this often per device (no disk write per request). */
export const LAST_USED_RESOLUTION_MS = 60_000;
/** Debounce of `last_used_at` writes. */
export const TOUCH_SAVE_DELAY_MS = 5_000;
/** Longer bearer tokens are rejected before hashing. */
const MAX_TOKEN_LENGTH = 512;

const isoTimestamp = z.iso.datetime({ offset: true });
const hex = (bytes: number) => z.string().regex(new RegExp(`^[0-9a-f]{${bytes * 2}}$`));

const storedDeviceSchema = z
  .object({
    id: z.string().min(1).max(64),
    name: z.string().min(1).max(64),
    role: z.enum(PAIRABLE_ROLES),
    salt: hex(SALT_BYTES),
    token_hash: hex(32),
    created_at: isoTimestamp,
    last_used_at: isoTimestamp.nullable(),
  })
  .strict();
export type StoredDevice = z.output<typeof storedDeviceSchema>;

const devicesFileSchema = z.object({
  version: z.literal(DEVICES_FILE_VERSION),
  devices: z.array(storedDeviceSchema).max(MAX_PAIRED_DEVICES),
});

export type DeviceStoreFs = AtomicWriteFs & Pick<typeof nodeFs, "readFile" | "mkdir" | "copyFile">;

export interface DeviceStoreOptions {
  /** `<dataDir>/state/devices.json`; `null` = memory only (explicit `--simulate` runs, tests). */
  file: string | null;
  fs?: DeviceStoreFs;
  platform?: NodeJS.Platform;
  now?: () => Date;
}

/** Hash of a device token: `SHA-256(salt ‖ token)` (hex). */
export function hashDeviceToken(token: string, saltHex: string): string {
  return createHash("sha256").update(Buffer.from(saltHex, "hex")).update(token, "utf8").digest("hex");
}

/** Persistent list of paired devices (salted token hashes only). Writes are serialized and atomic. */
export class DeviceStore {
  readonly file: string | null;
  private readonly fs: DeviceStoreFs;
  private readonly platform: NodeJS.Platform | undefined;
  private readonly now: () => Date;
  private devices: StoredDevice[] = [];
  private loading: Promise<string[]> | null = null;
  private queue: Promise<void> = Promise.resolve();
  /** Successful writes (tests / diagnostics). */
  writeCount = 0;

  constructor(options: DeviceStoreOptions) {
    this.file = options.file;
    this.fs = options.fs ?? nodeFs;
    this.platform = options.platform;
    this.now = options.now ?? (() => new Date());
  }

  get memoryOnly(): boolean {
    return this.file === null;
  }

  /** Current devices (copies). */
  all(): StoredDevice[] {
    return this.devices.map((d) => ({ ...d }));
  }

  get size(): number {
    return this.devices.length;
  }

  get(id: string): StoredDevice | undefined {
    const d = this.devices.find((x) => x.id === id);
    return d ? { ...d } : undefined;
  }

  /**
   * Reads the file once (later calls share the result). Missing file → no devices. A corrupt file never fails
   * the start: it is copied to `devices.json.corrupt-<time>.bak` and pairing starts empty (all devices must pair
   * again – the safe direction). Returns warnings.
   */
  load(): Promise<string[]> {
    this.loading ??= this.doLoad();
    return this.loading;
  }

  private async doLoad(): Promise<string[]> {
    const warnings: string[] = [];
    if (!this.file) return warnings;
    let text: string;
    try {
      text = String(await this.fs.readFile(this.file, "utf8"));
    } catch (e) {
      if ((e as NodeJS.ErrnoException | null)?.code === "ENOENT") return warnings;
      warnings.push(`cannot read ${this.file}: ${(e as Error).message}; no paired devices`);
      return warnings;
    }
    let parsed: z.ZodSafeParseResult<z.output<typeof devicesFileSchema>>;
    try {
      parsed = devicesFileSchema.safeParse(JSON.parse(text));
    } catch {
      parsed = { success: false } as z.ZodSafeParseResult<z.output<typeof devicesFileSchema>>;
    }
    if (!parsed.success) {
      const stamp = this.now().toISOString().replace(/[:.]/g, "-");
      const backup = `${this.file}.corrupt-${stamp}.bak`;
      try {
        await this.fs.copyFile(this.file, backup);
        warnings.push(`${this.file} is invalid; kept a copy at ${backup} – devices must pair again`);
      } catch (e) {
        warnings.push(`${this.file} is invalid (backup failed: ${(e as Error).message}) – devices must pair again`);
      }
      return warnings;
    }
    // Merge: devices paired before load() finished (should not happen, the API starts later) are kept.
    const ids = new Set(this.devices.map((d) => d.id));
    this.devices = [...parsed.data.devices.filter((d) => !ids.has(d.id)), ...this.devices];
    return warnings;
  }

  /** Adds a device and persists it; on a failed write the device is dropped again (its token was never issued). */
  async add(device: StoredDevice): Promise<void> {
    this.devices.push({ ...device });
    try {
      await this.save();
    } catch (e) {
      this.devices = this.devices.filter((d) => d.id !== device.id);
      throw e;
    }
  }

  /** Removes a device; `false` if unknown. Persisted before resolving. */
  async remove(id: string): Promise<boolean> {
    const before = this.devices.length;
    this.devices = this.devices.filter((d) => d.id !== id);
    if (this.devices.length === before) return false;
    await this.save();
    return true;
  }

  /** Updates `last_used_at` in memory; returns `true` if the change should be persisted. */
  touch(id: string, at: Date): boolean {
    const d = this.devices.find((x) => x.id === id);
    if (!d) return false;
    const last = d.last_used_at ? Date.parse(d.last_used_at) : Number.NEGATIVE_INFINITY;
    if (at.getTime() - last < LAST_USED_RESOLUTION_MS) return false;
    d.last_used_at = at.toISOString();
    return true;
  }

  /** Writes the current list (serialized; memory-only stores never touch the disk). */
  save(): Promise<void> {
    const file = this.file;
    if (!file) return Promise.resolve();
    const run = async (): Promise<void> => {
      const doc = { version: DEVICES_FILE_VERSION, devices: this.devices };
      await this.fs.mkdir(path.dirname(file), { recursive: true });
      await atomicWriteFile(file, `${JSON.stringify(doc, null, 2)}\n`, {
        mode: DEVICES_FILE_MODE,
        fs: this.fs,
        ...(this.platform ? { platform: this.platform } : {}),
      });
      this.writeCount++;
    };
    const write = this.queue.then(run);
    this.queue = write.catch(() => {});
    return write;
  }
}

// ---------------------------------------------------------------------------
// Pairing service
// ---------------------------------------------------------------------------

export type PairingErrorCode = "invalid_code" | "pairing_locked" | "too_many_devices" | "not_found";

/** Pairing failure; never contains the code or a token. */
export class PairingError extends Error {
  constructor(
    readonly code: PairingErrorCode,
    message: string,
    readonly details?: { remaining_attempts?: number },
  ) {
    super(message);
    this.name = "PairingError";
  }
}

export interface PairingLimits {
  /** Lifetime of a pairing code in seconds. */
  pinTtlS: number;
  /** Wrong guesses before the code is invalidated. */
  maxAttempts: number;
}

const PAIRING_DEFAULTS = pairingSettingsSchema.parse({});
export const DEFAULT_PAIRING_LIMITS: Readonly<PairingLimits> = Object.freeze({
  pinTtlS: PAIRING_DEFAULTS.pin_ttl_s,
  maxAttempts: PAIRING_DEFAULTS.max_attempts,
});

/** Reads `pairing.pin_ttl_s` / `pairing.max_attempts` from a settings document (defaults for anything invalid). */
export function pairingLimitsFromSettings(settings: unknown): PairingLimits {
  const p = (settings as { pairing?: unknown } | null | undefined)?.pairing;
  const r = pairingSettingsSchema.safeParse(p ?? {});
  return r.success ? { pinTtlS: r.data.pin_ttl_s, maxAttempts: r.data.max_attempts } : { ...DEFAULT_PAIRING_LIMITS };
}

export interface PairingSession {
  code: string;
  expires_at: string;
  ttl_s: number;
  max_attempts: number;
}

export interface CompletedPairing {
  device_id: string;
  /** Plaintext device token – returned exactly once, never stored. */
  token: string;
  role: PairableRole;
  name: string;
  created_at: string;
}

export interface PairingServiceOptions {
  store: DeviceStore;
  /** Current TTL / attempt limit (read on every `start()`, e.g. from the SettingsStore). */
  limits?: () => PairingLimits;
  now?: () => number;
  /** Errors of debounced `last_used_at` writes. */
  onError?: (error: unknown) => void;
}

interface ActiveSession {
  code: string;
  expiresAt: number;
  maxAttempts: number;
  failures: number;
}

const sha256 = (v: string): Buffer => createHash("sha256").update(v, "utf8").digest();

export class PairingService {
  readonly store: DeviceStore;
  private readonly limits: () => PairingLimits;
  private readonly now: () => number;
  private readonly onError: (error: unknown) => void;
  private session: ActiveSession | null = null;
  private touchTimer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(options: PairingServiceOptions) {
    this.store = options.store;
    this.limits = options.limits ?? (() => ({ ...DEFAULT_PAIRING_LIMITS }));
    this.now = options.now ?? (() => Date.now());
    this.onError = options.onError ?? (() => {});
  }

  /** Loads the persisted devices (warnings are returned, never thrown). */
  load(): Promise<string[]> {
    return this.store.load();
  }

  /**
   * Starts a pairing session with a fresh 6-digit code. Any previous code is invalidated (single active code).
   */
  start(): PairingSession {
    const { pinTtlS, maxAttempts } = this.limits();
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    const expiresAt = this.now() + pinTtlS * 1000;
    this.session = { code, expiresAt, maxAttempts, failures: 0 };
    return { code, expires_at: new Date(expiresAt).toISOString(), ttl_s: pinTtlS, max_attempts: maxAttempts };
  }

  /** True while a code is waiting to be used. */
  get hasActiveSession(): boolean {
    return this.activeSession() !== null;
  }

  /** Invalidates the active code (e.g. the TV closed its pairing dialog). */
  cancel(): void {
    this.session = null;
  }

  private activeSession(): ActiveSession | null {
    const s = this.session;
    if (s && this.now() >= s.expiresAt) this.session = null;
    return this.session;
  }

  /**
   * Exchanges the active code for a new device token. Wrong codes count against `max_attempts`; the last allowed
   * failure invalidates the code (`pairing_locked`). Success consumes the code (one-time use).
   */
  async complete(input: { code: string; device_name: string; role?: PairableRole }): Promise<CompletedPairing> {
    const s = this.activeSession();
    if (!s) throw new PairingError("invalid_code", "Pairing code is invalid or expired");
    // Constant time: both sides are hashed to equal length first.
    if (!timingSafeEqual(sha256(input.code), sha256(s.code))) {
      s.failures++;
      const remaining = Math.max(0, s.maxAttempts - s.failures);
      if (remaining === 0) {
        this.session = null;
        throw new PairingError("pairing_locked", "Too many wrong pairing codes – start pairing again on the TV", {
          remaining_attempts: 0,
        });
      }
      throw new PairingError("invalid_code", "Pairing code is invalid or expired", { remaining_attempts: remaining });
    }
    if (this.store.size >= MAX_PAIRED_DEVICES) {
      throw new PairingError("too_many_devices", `At most ${MAX_PAIRED_DEVICES} devices can be paired`);
    }
    // Consume before the (async) write: a second request with the same code can never succeed.
    this.session = null;
    const token = randomBytes(DEVICE_TOKEN_BYTES).toString("base64url");
    const salt = randomBytes(SALT_BYTES).toString("hex");
    const created = new Date(this.now()).toISOString();
    const device: StoredDevice = {
      id: randomUUID(),
      name: input.device_name,
      role: input.role ?? "device",
      salt,
      token_hash: hashDeviceToken(token, salt),
      created_at: created,
      last_used_at: null,
    };
    await this.store.add(device);
    return { device_id: device.id, token, role: device.role, name: device.name, created_at: created };
  }

  /**
   * Device for a bearer token, or `null`. Every stored device is checked (no early exit) with
   * `timingSafeEqual`; a match refreshes `last_used_at` (persisted debounced, at most once a minute).
   */
  authenticate(token: string | undefined | null): AuthContext | null {
    if (typeof token !== "string" || token === "" || token.length > MAX_TOKEN_LENGTH) return null;
    let match: StoredDevice | null = null;
    for (const d of this.store.all()) {
      const a = Buffer.from(hashDeviceToken(token, d.salt), "hex");
      const b = Buffer.from(d.token_hash, "hex");
      if (a.length === b.length && timingSafeEqual(a, b) && match === null) match = d;
    }
    if (!match) return null;
    if (this.store.touch(match.id, new Date(this.now()))) this.scheduleTouchSave();
    return { role: match.role, deviceId: match.id };
  }

  /** True if the device is (still) paired. */
  has(id: string): boolean {
    return this.store.get(id) !== undefined;
  }

  /** Paired devices without salt / hash. */
  list(): PairedDevice[] {
    return this.store.all().map(({ id, name, role, created_at, last_used_at }) => ({
      id,
      name,
      role,
      created_at,
      last_used_at,
    }));
  }

  /** Revokes a device token (persisted before resolving); `false` for unknown ids. */
  revoke(id: string): Promise<boolean> {
    return this.store.remove(id);
  }

  private scheduleTouchSave(): void {
    if (this.closed || this.store.memoryOnly || this.touchTimer) return;
    this.touchTimer = setTimeout(() => {
      this.touchTimer = null;
      this.store.save().catch((e) => this.onError(e));
    }, TOUCH_SAVE_DELAY_MS);
    this.touchTimer.unref?.();
  }

  /** Writes a pending `last_used_at` update and stops the debounce timer. */
  async close(): Promise<void> {
    this.closed = true;
    this.session = null;
    if (this.touchTimer) {
      clearTimeout(this.touchTimer);
      this.touchTimer = null;
      await this.store.save();
    }
  }
}

/** In-memory pairing service (no disk), used when the API server is created without one. */
export function createMemoryPairingService(limits?: () => PairingLimits): PairingService {
  return new PairingService({ store: new DeviceStore({ file: null }), ...(limits ? { limits } : {}) });
}
