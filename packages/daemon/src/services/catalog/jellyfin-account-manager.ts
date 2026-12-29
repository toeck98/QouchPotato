import { randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  JELLYFIN_DEFAULT_ACCOUNT_COLOR,
  JELLYFIN_MAX_ACCOUNTS,
  type CatalogInvalidatedPayload,
  type JellyfinAccountSummary,
  type ProfilesState,
  type Settings,
} from "@qouchpotato/protocol";
import { WebSocket } from "ws";
import type { JellyfinTokenKey, SecretStore } from "../../core/secret-store.js";
import type { SettingsStore } from "../../core/settings-store.js";
import type { MediaUrlSigner } from "../../security/media-signer.js";
import type { StateStore } from "../../state/state-store.js";
import type { DeepReadonly } from "../../state/types.js";
import { type JellyfinAuthResult, type JellyfinClient, JellyfinError, serverOrigin } from "./jellyfin-client.js";
import { signedUserImageUrl } from "./jellyfin-images.js";

/**
 * The connected Jellyfin accounts: metadata (and scrypt PIN hash) in the settings, access tokens in the
 * SecretStore. Handles Quick Connect / password sign-in, the active profile and one Jellyfin WebSocket per
 * account that invalidates the catalog. Nothing this class returns or emits contains a token or a PIN hash.
 */

export type JellyfinAccount = DeepReadonly<Settings["jellyfin"]["accounts"][number]>;

export interface JellyfinCredentials {
  account: JellyfinAccount;
  token: string;
  deviceId: string;
}

export const QUICK_CONNECT_POLL_MS = 2000;
export const QUICK_CONNECT_TTL_MS = 5 * 60_000;
const QUICK_CONNECT_MAX_SESSIONS = 5;
export const SOCKET_BACKOFF_MIN_MS = 1000;
export const SOCKET_BACKOFF_MAX_MS = 60_000;
/** How often profile pictures are re-read and their signed URLs renewed (far below the URL lifetime). */
export const AVATAR_REFRESH_MS = 3600_000;
export const PIN_PATTERN = /^\d{4,8}$/;
const PIN_MAX_ATTEMPTS = 5;
const PIN_LOCK_MS = 60_000;
const SCRYPT_KEY_BYTES = 32;

export const jellyfinTokenKey = (accountId: string): JellyfinTokenKey => `jellyfin.account.${accountId}.token`;

const derive = (pin: string, salt: Buffer, length: number): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    scrypt(pin, salt, length, (error, key) => (error ? reject(error) : resolve(key)));
  });

/** `scrypt$<saltHex>$<hashHex>` */
export async function hashPin(pin: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(pin, salt, SCRYPT_KEY_BYTES);
  return `scrypt$${salt.toString("hex")}$${key.toString("hex")}`;
}

export async function verifyPin(pin: string, stored: string): Promise<boolean> {
  const [scheme, salt, hash] = stored.split("$");
  if (scheme !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "hex");
  if (expected.length === 0) return false;
  const actual = await derive(pin, Buffer.from(salt, "hex"), expected.length);
  return timingSafeEqual(actual, expected);
}

export interface JellyfinSocket {
  on(event: "open" | "message" | "close" | "error", listener: (data?: unknown) => void): unknown;
  send(data: string): void;
  close(): void;
}

export type JellyfinSocketConstructor = new (
  url: string,
  options: { headers: Record<string, string> },
) => JellyfinSocket;

export interface JellyfinTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const realTimers: JellyfinTimers = {
  setTimeout: (callback, ms) => {
    const timer = setTimeout(callback, ms);
    timer.unref?.();
    return timer;
  },
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export interface NewAccountOptions {
  name?: string | undefined;
  color?: string | undefined;
  trailers_enabled?: boolean | undefined;
}

export interface AccountPatch extends NewAccountOptions {
  /** A new PIN, or `null` to remove it. */
  pin?: string | null | undefined;
  /** Make this the default account (`false` clears it if it is the default). */
  default?: boolean | undefined;
}

export interface QuickConnectStatus {
  session_id: string;
  status: "pending" | "approved" | "expired" | "error";
  code: string;
  expires_at: string;
  account?: JellyfinAccountSummary;
  message?: string;
}

interface QuickConnectSession {
  id: string;
  status: QuickConnectStatus["status"];
  code: string;
  secret: string;
  serverUrl: string;
  accountId: string;
  expiresAt: number;
  options: NewAccountOptions;
  message?: string;
  timer?: unknown;
}

interface Connection {
  accountId: string;
  serverUrl: string;
  closed: boolean;
  backoff: number;
  socket?: JellyfinSocket;
  reconnect?: unknown;
  keepAlive?: unknown;
}

export interface JellyfinAccountManagerEvents {
  profiles_updated: [profiles: ProfilesState];
  /** Watch state or library of an account changed (`undefined`: of all accounts). */
  content_changed: [accountId: string | undefined, kind: "user_data" | "library" | "accounts"];
}

export interface JellyfinAccountManagerOptions {
  settings: Pick<SettingsStore, "get" | "patch" | "subscribe">;
  secrets: SecretStore;
  state: Pick<StateStore, "getState" | "setProfiles">;
  client: JellyfinClient;
  serverUrl: () => string;
  /** Signs the profile picture URLs; without it accounts have no `avatar_url`. */
  signer?: MediaUrlSigner;
  catalog?: { invalidate(payload?: CatalogInvalidatedPayload): void };
  /** `null` disables the WebSockets (simulate mode). */
  webSocket?: JellyfinSocketConstructor | null;
  /** `Sessions` pushes of an account (e.g. to refresh the media bridge). */
  onSessions?: () => void;
  /** Fallback default account (id or name) from the YAML config. */
  defaultAccount?: string;
  /** Called for every token that is loaded or stored (log redaction). */
  onToken?: (token: string) => void;
  timers?: JellyfinTimers;
  now?: () => number;
  log?: { warn(message: string): void };
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class JellyfinAccountManager extends EventEmitter<JellyfinAccountManagerEvents> {
  private readonly options: JellyfinAccountManagerOptions;
  private readonly timers: JellyfinTimers;
  private readonly now: () => number;
  private readonly sessions = new Map<string, QuickConnectSession>();
  private readonly connections = new Map<string, Connection>();
  private readonly pinAttempts = new Map<string, { count: number; lockedUntil: number }>();
  /** Loaded tokens → the only origin they may be sent to (checked again by the client for every request). */
  private readonly tokenOrigins = new Map<string, string>();
  /** Origin of accounts stored before `server_origin` existed, while the settings write is pending. */
  private readonly legacyOrigins = new Map<string, string>();
  private readonly refused = new Set<string>();
  /** Account id → `PrimaryImageTag` of its Jellyfin user (in memory, re-read on start). */
  private readonly avatarTags = new Map<string, string>();
  private avatarTimer: unknown = null;
  private unsubscribe: (() => void) | null = null;
  private lastSettings = "";
  private running = false;

  constructor(options: JellyfinAccountManagerOptions) {
    super();
    this.options = options;
    this.timers = options.timers ?? realTimers;
    this.now = options.now ?? Date.now;
    options.client.restrictTokens((token, origin) => {
      const own = this.tokenOrigins.get(token);
      return own === undefined || own === origin;
    });
  }

  /** Publishes the profiles and opens the sockets; call after the settings were loaded. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.bindLegacyAccounts();
    this.lastSettings = this.settingsFingerprint();
    this.unsubscribe = this.options.settings.subscribe(() => this.onSettingsChanged());
    this.publish();
    this.reconcileSockets();
    void this.refreshAvatars();
    this.scheduleAvatarRefresh();
  }

  stop(): void {
    this.running = false;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.timers.clearTimeout(this.avatarTimer);
    this.avatarTimer = null;
    for (const session of this.sessions.values()) this.timers.clearTimeout(session.timer);
    this.sessions.clear();
    for (const id of [...this.connections.keys()]) this.disconnect(id);
  }

  // ---- queries ---------------------------------------------------------------

  accounts(): readonly JellyfinAccount[] {
    return this.options.settings.get().jellyfin.accounts;
  }

  summaries(): JellyfinAccountSummary[] {
    return this.accounts().map((a) => this.summary(a));
  }

  /** Signed URL of the account's profile picture, `undefined` without one. */
  avatarUrl(account: JellyfinAccount): string | undefined {
    const { signer } = this.options;
    const tag = this.avatarTags.get(account.id);
    return signer && tag ? signedUserImageUrl(signer, account.user_id, tag) : undefined;
  }

  activeAccountId(): string | null {
    const id = this.options.settings.get().jellyfin.active_profile_id;
    return this.accounts().some((a) => a.id === id) ? id : null;
  }

  /** The default chosen in the UI, else the configured one, else `null`. */
  defaultAccountId(): string | null {
    const chosen = this.options.settings.get().jellyfin.default_account_id;
    const configured = this.options.defaultAccount;
    const accounts = this.accounts();
    return (
      accounts.find((a) => a.id === chosen)?.id ??
      accounts.find((a) => configured && (a.id === configured || a.name === configured))?.id ??
      null
    );
  }

  profiles(): ProfilesState {
    return { jellyfin_active: this.activeAccountId(), jellyfin_accounts: this.summaries() };
  }

  /** Origin that issued the account's token, `null` if unknown (the token is then never sent). */
  accountOrigin(accountId: string): string | null {
    const account = this.accounts().find((a) => a.id === accountId);
    return account?.server_origin ?? this.legacyOrigins.get(accountId) ?? null;
  }

  /** Accounts that have a token for the configured server, default account first. */
  async credentials(): Promise<JellyfinCredentials[]> {
    const preferred = this.defaultAccountId();
    const ordered = [...this.accounts()].sort((a, b) => Number(b.id === preferred) - Number(a.id === preferred));
    const found = await Promise.all(
      ordered.map(async (account) => {
        const token = await this.token(account.id);
        return token ? { account, token, deviceId: this.options.client.deviceId(account.id) } : null;
      }),
    );
    return found.filter((c) => c !== null);
  }

  // ---- sign-in ---------------------------------------------------------------

  async startQuickConnect(options: NewAccountOptions = {}): Promise<{
    session_id: string;
    code: string;
    expires_at: string;
  }> {
    const { client } = this.options;
    const serverUrl = client.baseUrl();
    const accountId = randomUUID();
    const { code, secret } = await client.initiateQuickConnect(client.deviceId(accountId)).catch((e) => {
      if (e instanceof JellyfinError && e.code === "auth_failed") {
        throw new JellyfinError("auth_failed", "Quick Connect is disabled on the Jellyfin server");
      }
      throw e;
    });
    for (const [id, old] of this.sessions) {
      if (this.sessions.size < QUICK_CONNECT_MAX_SESSIONS && this.now() < old.expiresAt) continue;
      this.timers.clearTimeout(old.timer);
      this.sessions.delete(id);
    }
    const session: QuickConnectSession = {
      id: randomUUID(),
      status: "pending",
      code,
      secret,
      serverUrl,
      accountId,
      expiresAt: this.now() + QUICK_CONNECT_TTL_MS,
      options,
    };
    this.sessions.set(session.id, session);
    this.schedulePoll(session);
    return { session_id: session.id, code, expires_at: new Date(session.expiresAt).toISOString() };
  }

  quickConnectStatus(sessionId: string): QuickConnectStatus {
    const session = this.sessions.get(sessionId);
    if (!session) throw new JellyfinError("not_found", "Unknown Quick Connect session");
    if (session.status === "pending" && this.now() >= session.expiresAt) session.status = "expired";
    const account = session.status === "approved" ? this.accounts().find((a) => a.id === session.accountId) : undefined;
    return {
      session_id: session.id,
      status: session.status,
      code: session.code,
      expires_at: new Date(session.expiresAt).toISOString(),
      ...(account ? { account: this.summary(account) } : {}),
      ...(session.message ? { message: session.message } : {}),
    };
  }

  /** The password is passed through to Jellyfin and not kept. */
  async loginWithPassword(
    input: { username: string; password: string } & NewAccountOptions,
  ): Promise<JellyfinAccountSummary> {
    const { client } = this.options;
    const accountId = randomUUID();
    // Read in the same tick as the request is built: this is where the password goes and the token comes from.
    const serverUrl = client.baseUrl();
    const auth = await client.authenticateByName(input.username, input.password, client.deviceId(accountId));
    return this.saveAccount(
      accountId,
      auth,
      { name: input.name, color: input.color, trailers_enabled: input.trailers_enabled },
      serverUrl,
    );
  }

  // ---- management ------------------------------------------------------------

  async updateAccount(id: string, patch: AccountPatch): Promise<JellyfinAccountSummary> {
    this.requireAccount(id);
    if (typeof patch.pin === "string" && !PIN_PATTERN.test(patch.pin)) {
      throw new JellyfinError("invalid_request", "The PIN must have 4 to 8 digits");
    }
    const pinHash = typeof patch.pin === "string" ? await hashPin(patch.pin) : patch.pin;
    // Re-read after the await: every read-modify-write of the account list happens without a gap.
    this.requireAccount(id);
    const accounts = this.accounts().map((a) =>
      a.id !== id
        ? a
        : {
            ...a,
            ...(patch.name !== undefined ? { name: patch.name } : {}),
            ...(patch.color !== undefined ? { color: patch.color } : {}),
            ...(patch.trailers_enabled !== undefined ? { trailers_enabled: patch.trailers_enabled } : {}),
            ...(pinHash !== undefined ? { pin_hash: pinHash } : {}),
          },
    );
    const isDefault = this.options.settings.get().jellyfin.default_account_id === id;
    await this.patchSettings({
      accounts,
      ...(patch.default === true ? { default_account_id: id } : {}),
      ...(patch.default === false && isDefault ? { default_account_id: null } : {}),
    });
    if (pinHash !== undefined) this.pinAttempts.delete(id);
    return this.summary(this.requireAccount(id));
  }

  async deleteAccount(id: string): Promise<void> {
    this.requireAccount(id);
    this.disconnect(id);
    this.avatarTags.delete(id);
    await this.options.secrets.delete(jellyfinTokenKey(id));
    const current = this.options.settings.get().jellyfin;
    this.pinAttempts.delete(id);
    await this.patchSettings({
      accounts: current.accounts.filter((a) => a.id !== id),
      ...(current.active_profile_id === id ? { active_profile_id: null } : {}),
      ...(current.default_account_id === id ? { default_account_id: null } : {}),
    });
  }

  async setActiveProfile(id: string, pin?: string): Promise<ProfilesState> {
    const account = this.requireAccount(id);
    if (account.pin_hash) await this.checkPin(id, account.pin_hash, pin);
    this.requireAccount(id);
    await this.patchSettings({ active_profile_id: id });
    return this.profiles();
  }

  // ---- internals -------------------------------------------------------------

  private summary(a: JellyfinAccount): JellyfinAccountSummary {
    const avatar = this.avatarUrl(a);
    return {
      ...(avatar ? { avatar_url: avatar } : {}),
      id: a.id,
      user_id: a.user_id,
      name: a.name,
      color: a.color,
      trailers_enabled: a.trailers_enabled,
      has_pin: a.pin_hash !== null,
    };
  }

  private requireAccount(id: string): JellyfinAccount {
    const account = this.accounts().find((a) => a.id === id);
    if (!account) throw new JellyfinError("not_found", "Unknown Jellyfin account");
    return account;
  }

  private async checkPin(id: string, hash: string, pin: string | undefined): Promise<void> {
    if (!pin) throw new JellyfinError("pin_required", "This profile is protected by a PIN");
    const attempt = this.pinAttempts.get(id) ?? { count: 0, lockedUntil: 0 };
    if (this.now() < attempt.lockedUntil) {
      throw new JellyfinError("pin_locked", "Too many wrong PINs, try again in a minute");
    }
    // Counted before the (slow) comparison, so parallel guesses cannot slip past the limit.
    attempt.count++;
    if (attempt.count >= PIN_MAX_ATTEMPTS) {
      attempt.count = 0;
      attempt.lockedUntil = this.now() + PIN_LOCK_MS;
    }
    this.pinAttempts.set(id, attempt);
    if (!(await verifyPin(pin, hash))) throw new JellyfinError("invalid_pin", "Wrong PIN");
    this.pinAttempts.delete(id);
  }

  /**
   * Accounts saved before `server_origin` existed are bound to the server that is configured when the daemon
   * starts (before the API accepts requests, so no client can redirect them first).
   */
  private bindLegacyAccounts(): void {
    const origin = serverOrigin(this.options.serverUrl());
    const legacy = this.accounts().filter((a) => !a.server_origin);
    if (!origin || legacy.length === 0) return;
    for (const account of legacy) this.legacyOrigins.set(account.id, origin);
    const accounts = this.accounts().map((a) => (a.server_origin ? a : { ...a, server_origin: origin }));
    void this.patchSettings({ accounts }).catch((e) =>
      this.options.log?.warn(`[jellyfin] binding accounts to ${origin} could not be saved: ${errMsg(e)}`),
    );
  }

  /** The account's origin if it is the configured server, else `null` (warned once per account and server). */
  private originAllowed(accountId: string): string | null {
    const current = serverOrigin(this.options.serverUrl());
    if (!current) return null;
    const own = this.accountOrigin(accountId);
    if (own === current) return own;
    const key = `${accountId} ${current}`;
    if (!this.refused.has(key)) {
      this.refused.add(key);
      this.options.log?.warn(
        `[jellyfin] not using account ${accountId}: its token was issued by ${own ?? "an unknown server"}, ` +
          `but the configured server is ${current}. Sign in again to use it there.`,
      );
    }
    return null;
  }

  /** The token of an account – only while the configured server is the one that issued it. */
  private async token(accountId: string): Promise<string | null> {
    if (!this.originAllowed(accountId)) return null;
    try {
      const token = await this.options.secrets.get(jellyfinTokenKey(accountId));
      // Checked again: the server URL may have changed while the secret was read.
      const origin = token ? this.originAllowed(accountId) : null;
      if (!token || !origin) return null;
      this.tokenOrigins.set(token, origin);
      this.options.onToken?.(token);
      return token;
    } catch (e) {
      this.options.log?.warn(`[jellyfin] reading the token of account ${accountId} failed: ${errMsg(e)}`);
      return null;
    }
  }

  private async patchSettings(jellyfin: Record<string, unknown>): Promise<void> {
    await this.options.settings.patch({ jellyfin }, { flush: true });
  }

  /** Adds the account, or renews the token of the one that already belongs to this Jellyfin user. */
  private async saveAccount(
    newId: string,
    auth: JellyfinAuthResult,
    options: NewAccountOptions,
    serverUrl: string,
  ): Promise<JellyfinAccountSummary> {
    const origin = serverOrigin(serverUrl);
    if (!origin) throw new JellyfinError("not_configured", "No Jellyfin server URL is configured");
    const existing = this.accounts().find((a) => a.user_id === auth.userId);
    const id = existing?.id ?? newId;
    const assertCapacity = (): void => {
      if (!this.accounts().some((a) => a.id === id) && this.accounts().length >= JELLYFIN_MAX_ACCOUNTS) {
        throw new JellyfinError("account_limit", `At most ${JELLYFIN_MAX_ACCOUNTS} accounts can be connected`);
      }
    };
    assertCapacity();
    this.options.onToken?.(auth.accessToken);
    await this.options.secrets.set(jellyfinTokenKey(id), auth.accessToken);
    try {
      assertCapacity();
      const current = this.accounts().find((a) => a.id === id);
      const account = {
        id,
        user_id: auth.userId,
        name: options.name?.trim() || current?.name || auth.userName,
        color: options.color ?? current?.color ?? JELLYFIN_DEFAULT_ACCOUNT_COLOR,
        trailers_enabled: options.trailers_enabled ?? current?.trailers_enabled ?? true,
        pin_hash: current?.pin_hash ?? null,
        server_origin: origin,
      };
      this.tokenOrigins.set(auth.accessToken, origin);
      const accounts = current
        ? this.accounts().map((a) => (a.id === id ? account : a))
        : [...this.accounts(), account];
      // A renewed token needs a new socket: dropped before the settings listener reconnects.
      this.disconnect(id);
      // Signing in is the explicit wish to use the server.
      await this.patchSettings({ accounts, enabled: true });
    } catch (e) {
      if (!existing) await this.options.secrets.delete(jellyfinTokenKey(id));
      throw e;
    }
    this.setAvatarTag(id, auth.imageTag ?? null);
    this.scheduleAvatarRefresh();
    // Fresh content and a socket even if no metadata changed.
    this.reconcileSockets();
    this.publish();
    this.changed(undefined, "accounts");
    return this.summary(this.requireAccount(id));
  }

  private schedulePoll(session: QuickConnectSession): void {
    session.timer = this.timers.setTimeout(() => void this.poll(session), QUICK_CONNECT_POLL_MS);
  }

  private async poll(session: QuickConnectSession): Promise<void> {
    if (session.status !== "pending" || this.sessions.get(session.id) !== session) return;
    const { client } = this.options;
    const deviceId = client.deviceId(session.accountId);
    let auth: JellyfinAuthResult | null = null;
    try {
      // The secret belongs to the server it came from.
      if (this.now() >= session.expiresAt || client.baseUrl() !== session.serverUrl) {
        session.status = "expired";
        return;
      }
      if (await client.getQuickConnectState(session.secret, deviceId)) {
        if (client.baseUrl() !== session.serverUrl) {
          session.status = "expired";
          return;
        }
        auth = await client.authenticateWithQuickConnect(session.secret, deviceId);
      }
    } catch (e) {
      if (e instanceof JellyfinError && (e.code === "not_found" || e.code === "not_configured")) {
        session.status = "expired";
        return;
      }
      // Anything else may be a hiccup: keep polling until the session expires.
    }
    if (this.sessions.get(session.id) !== session) return;
    if (!auth) {
      this.schedulePoll(session);
      return;
    }
    try {
      const account = await this.saveAccount(session.accountId, auth, session.options, session.serverUrl);
      session.accountId = account.id;
      session.status = "approved";
    } catch (e) {
      session.status = "error";
      session.message = errMsg(e);
      this.options.log?.warn(`[jellyfin] Quick Connect could not save the account: ${errMsg(e)}`);
    }
  }

  private settingsFingerprint(): string {
    const { jellyfin } = this.options.settings.get();
    return JSON.stringify([this.options.serverUrl(), jellyfin]);
  }

  private onSettingsChanged(): void {
    const fingerprint = this.settingsFingerprint();
    if (fingerprint === this.lastSettings) return;
    this.lastSettings = fingerprint;
    this.publish();
    this.reconcileSockets();
    this.scheduleAvatarRefresh();
    this.changed(undefined, "accounts");
  }

  /** Mirrors the profiles into the state document; emits only if something changed. */
  private publish(): void {
    const profiles = this.profiles();
    // No block at all until there was an account: the state stays as without Jellyfin.
    if (profiles.jellyfin_accounts.length === 0 && this.options.state.getState().profiles === undefined) return;
    if (this.options.state.setProfiles(profiles)) this.emit("profiles_updated", profiles);
  }

  private changed(accountId: string | undefined, kind: "user_data" | "library" | "accounts"): void {
    this.emit("content_changed", accountId, kind);
    this.options.catalog?.invalidate({
      provider: "jellyfin",
      ...(accountId !== undefined ? { profile: accountId } : {}),
    });
  }

  // ---- profile pictures ------------------------------------------------------

  /** Returns true if the tag changed. */
  private setAvatarTag(accountId: string, tag: string | null): boolean {
    if ((this.avatarTags.get(accountId) ?? null) === tag) return false;
    if (tag) this.avatarTags.set(accountId, tag);
    else this.avatarTags.delete(accountId);
    return true;
  }

  /**
   * Re-reads the picture tags (of one account or all) and publishes, which also re-signs the URLs. A failed
   * request keeps the known tag.
   */
  private async refreshAvatars(only?: string): Promise<void> {
    if (!this.options.signer) return;
    const accounts = this.accounts().filter((a) => only === undefined || a.id === only);
    const changed = await Promise.all(
      accounts.map(async (account) => {
        const token = await this.token(account.id);
        if (!token) return false;
        const { client } = this.options;
        try {
          const tag = await client.getUserImageTag(account.user_id, token, client.deviceId(account.id));
          // Deleted while the request was running.
          return this.accounts().some((a) => a.id === account.id) && this.setAvatarTag(account.id, tag);
        } catch (e) {
          this.options.log?.warn(`[jellyfin] reading the picture of account ${account.id} failed: ${errMsg(e)}`);
          return false;
        }
      }),
    );
    if (!this.running) return;
    this.publish();
    // The cards carry the pictures too.
    if (changed.includes(true)) this.options.catalog?.invalidate({ provider: "jellyfin" });
  }

  /** One timer while there are accounts. */
  private scheduleAvatarRefresh(): void {
    if (!this.running || !this.options.signer) return;
    if (this.accounts().length === 0) {
      this.timers.clearTimeout(this.avatarTimer);
      this.avatarTimer = null;
      return;
    }
    if (this.avatarTimer !== null) return;
    this.avatarTimer = this.timers.setTimeout(() => {
      this.avatarTimer = null;
      void this.refreshAvatars();
      this.scheduleAvatarRefresh();
    }, AVATAR_REFRESH_MS);
  }

  // ---- WebSockets ------------------------------------------------------------

  private reconcileSockets(): void {
    if (!this.running || this.options.webSocket === null) return;
    let serverUrl = "";
    try {
      serverUrl = this.options.client.baseUrl();
    } catch {
      /* not configured: close everything */
    }
    const wanted = new Set(serverUrl ? this.accounts().map((a) => a.id) : []);
    for (const [id, connection] of this.connections) {
      if (!wanted.has(id) || connection.serverUrl !== serverUrl) this.disconnect(id);
    }
    for (const id of wanted) {
      if (this.connections.has(id)) continue;
      const connection: Connection = { accountId: id, serverUrl, closed: false, backoff: SOCKET_BACKOFF_MIN_MS };
      this.connections.set(id, connection);
      void this.connect(connection);
    }
  }

  private async connect(connection: Connection): Promise<void> {
    const token = await this.token(connection.accountId);
    if (!token || connection.closed) return;
    if (serverOrigin(connection.serverUrl) !== this.accountOrigin(connection.accountId)) return;
    const Socket = this.options.webSocket ?? (WebSocket as unknown as JellyfinSocketConstructor);
    const { client } = this.options;
    const deviceId = client.deviceId(connection.accountId);
    const url = new URL(`${connection.serverUrl}/socket`);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("deviceId", deviceId);
    let socket: JellyfinSocket;
    try {
      socket = new Socket(url.toString(), { headers: { Authorization: client.authorization(deviceId, token) } });
    } catch (e) {
      this.options.log?.warn(`[jellyfin] WebSocket failed: ${errMsg(e)}`);
      this.scheduleReconnect(connection);
      return;
    }
    connection.socket = socket;
    socket.on("open", () => {
      connection.backoff = SOCKET_BACKOFF_MIN_MS;
      // The server is (back) up: a picture that could not be read at start is caught up on.
      void this.refreshAvatars(connection.accountId);
      if (this.options.onSessions) socket.send(JSON.stringify({ MessageType: "SessionsStart", Data: "0,2000" }));
    });
    socket.on("message", (data) => this.onSocketMessage(connection, String(data)));
    socket.on("error", () => {
      /* `close` follows and reconnects */
    });
    socket.on("close", () => {
      this.timers.clearTimeout(connection.keepAlive);
      this.scheduleReconnect(connection);
    });
  }

  private scheduleReconnect(connection: Connection): void {
    if (connection.closed) return;
    connection.reconnect = this.timers.setTimeout(() => void this.connect(connection), connection.backoff);
    connection.backoff = Math.min(connection.backoff * 2, SOCKET_BACKOFF_MAX_MS);
  }

  private onSocketMessage(connection: Connection, text: string): void {
    if (connection.closed) return;
    let message: { MessageType?: unknown; Data?: unknown };
    try {
      message = JSON.parse(text) as typeof message;
    } catch {
      return;
    }
    switch (message?.MessageType) {
      case "UserDataChanged":
        this.changed(connection.accountId, "user_data");
        break;
      case "LibraryChanged":
        this.changed(connection.accountId, "library");
        break;
      case "Sessions":
        this.options.onSessions?.();
        break;
      case "ForceKeepAlive":
        this.keepAlive(connection, Number(message.Data) || 60);
        break;
    }
  }

  /** Jellyfin drops a socket without a `KeepAlive` within `timeoutSec`. */
  private keepAlive(connection: Connection, timeoutSec: number): void {
    this.timers.clearTimeout(connection.keepAlive);
    const tick = (): void => {
      if (connection.closed) return;
      try {
        connection.socket?.send(JSON.stringify({ MessageType: "KeepAlive" }));
      } catch {
        return; // closing
      }
      connection.keepAlive = this.timers.setTimeout(tick, Math.max(1, timeoutSec / 2) * 1000);
    };
    tick();
  }

  private disconnect(accountId: string): void {
    const connection = this.connections.get(accountId);
    if (!connection) return;
    this.connections.delete(accountId);
    connection.closed = true;
    this.timers.clearTimeout(connection.reconnect);
    this.timers.clearTimeout(connection.keepAlive);
    try {
      connection.socket?.close();
    } catch {
      /* already closed */
    }
  }
}
