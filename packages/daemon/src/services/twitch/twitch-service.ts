import type { TwitchLoginRequest, TwitchStatus } from "@qouchpotato/protocol";
import { type SecretStore, SECRET_ENV_VARS } from "../../core/secret-store.js";
import type { SettingsStore } from "../../core/settings-store.js";
import {
  type TwitchAccess,
  TwitchClient,
  type TwitchDeviceLogin,
  TwitchError,
  type TwitchGame,
  type TwitchStream,
  type TwitchStreamQuery,
  type TwitchTokens,
} from "./twitch-client.js";

/**
 * The Twitch account of the TV: device code login, tokens and the live channels it follows.
 *
 * A refresh token of a public client works once and expires after 30 days without use. The new one is therefore
 * stored before the access token is used; the access token only lives in memory.
 */

/** How often it looks whether a followed channel went live. */
export const TWITCH_WATCH_MS = 90_000;
/** Answers for the dashboard may be this old. */
const FOLLOWED_MAX_AGE_MS = 45_000;

export interface TwitchServiceOptions {
  settings: Pick<SettingsStore, "get" | "patch">;
  secrets: SecretStore;
  /** `null`: no Twitch (simulate mode). */
  fetch: typeof globalThis.fetch | null;
  /** The launcher is on the screen: only then the live channels are looked up regularly. */
  watching?: () => boolean;
  env?: NodeJS.ProcessEnv;
  /** Keeps tokens out of the logs. */
  onKey?: (key: string) => void;
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => NodeJS.Timeout;
  clearTimeout?: (timer: NodeJS.Timeout) => void;
  log?: { warn(message: string): void };
}

interface Session {
  clientId: string;
  refreshToken: string;
  accessToken: string | null;
}

interface PendingLogin extends TwitchDeviceLogin {
  clientId: string;
  expiresAt: number;
}

const asTwitchError = (e: unknown): TwitchError => (e instanceof TwitchError ? e : new TwitchError("upstream_error"));

export class TwitchService {
  private readonly client: TwitchClient;
  private readonly now: () => number;
  private session: Session | null = null;
  private login: PendingLogin | null = null;
  private starting: Promise<void> | null = null;
  private error: TwitchError | null = null;
  private renewing: { session: Session; token: Promise<string> } | null = null;
  private live: { at: number; streams: TwitchStream[] } | null = null;
  private loginTimer: NodeJS.Timeout | null = null;
  private watchTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  /** The account was connected or disconnected. */
  onConnection: (connected: boolean) => void = () => {};
  /** Other channels are live than before. */
  onLiveChanged: () => void = () => {};

  constructor(private readonly options: TwitchServiceOptions) {
    this.client = new TwitchClient(options.fetch ?? (() => Promise.reject(new Error("offline"))));
    this.now = options.now ?? Date.now;
  }

  get connected(): boolean {
    return this.session !== null;
  }

  /** After the settings were loaded. */
  async start(): Promise<void> {
    const { twitch } = this.options.settings.get();
    if (!this.options.fetch || !twitch.enabled) return;
    const { secrets, env = process.env, log } = this.options;
    const stored = await secrets.get("twitch.refresh_token").catch(() => {
      log?.warn("[twitch] the stored login cannot be read");
      return null;
    });
    // The variable only helps with the first start: its token is replaced by a new one.
    const [clientId, refreshToken] = stored?.split(" ") ?? [
      twitch.client_id,
      env[SECRET_ENV_VARS["twitch.refresh_token"]]?.trim(),
    ];
    if (!refreshToken || clientId !== twitch.client_id) {
      this.error = new TwitchError("login_expired");
      return;
    }
    this.options.onKey?.(refreshToken);
    this.open({ clientId, refreshToken, accessToken: null });
  }

  stop(): void {
    this.stopped = true;
    this.login = null;
    this.loginTimer = this.clear(this.loginTimer);
    this.watchTimer = this.clear(this.watchTimer);
  }

  status(): TwitchStatus {
    const { client_id, user_name, chat } = this.options.settings.get().twitch;
    const { login, error } = this;
    return {
      state: login ? "pending" : error ? "error" : this.session ? "ready" : "off",
      client_id,
      user_name: (this.session && user_name) || null,
      chat,
      login: login && {
        user_code: login.user_code,
        verification_uri: login.verification_uri,
        expires_at: new Date(login.expiresAt).toISOString(),
      },
      error: !login && error ? { code: error.code, message: error.message } : null,
    };
  }

  /** Asks Twitch for a code. A login that is already waiting goes on, so TV and phone show the same code. */
  async beginLogin(request: TwitchLoginRequest): Promise<TwitchStatus> {
    if (!this.options.fetch) throw new TwitchError("not_connected");
    if (this.session) throw new TwitchError("already_connected");
    const clientId = request.client_id ?? this.options.settings.get().twitch.client_id;
    if (!clientId) throw new TwitchError("no_client_id");
    while (this.starting) await this.starting.catch(() => {});
    if (this.login?.clientId === clientId) return this.status();
    this.cancelLogin();
    this.starting = this.requestCode(clientId).finally(() => {
      this.starting = null;
    });
    await this.starting;
    return this.status();
  }

  cancelLogin(): TwitchStatus {
    this.login = null;
    this.loginTimer = this.clear(this.loginTimer);
    return this.status();
  }

  async disconnect(): Promise<TwitchStatus> {
    this.cancelLogin();
    const { session } = this;
    this.close(null);
    await this.options.secrets.delete("twitch.refresh_token");
    const patch = { enabled: false, user_id: "", user_login: "", user_name: "" };
    await this.options.settings.patch({ twitch: patch }, { flush: true });
    if (session?.accessToken) {
      const { clientId, accessToken } = session;
      await this.client.revoke({ clientId, accessToken }).catch(() => {});
    }
    return this.status();
  }

  // ---- streams -------------------------------------------------------------------

  /** Followed channels that are live, most viewers first. */
  async followed(maxAgeMs = FOLLOWED_MAX_AGE_MS): Promise<TwitchStream[]> {
    if (this.live && this.now() - this.live.at < maxAgeMs) return this.live.streams;
    const { session } = this;
    const { user_id } = this.options.settings.get().twitch;
    const streams = await this.request((access) => this.client.followed(access, user_id));
    if (session === this.session) this.live = { at: this.now(), streams };
    return streams;
  }

  /** The stream of a channel, `null` if it is not live. */
  async find(login: string): Promise<TwitchStream | null> {
    const known = (await this.followed()).find((s) => s.login === login);
    return known ?? (await this.streams({ login, first: 1 }))[0] ?? null;
  }

  streams(query: TwitchStreamQuery): Promise<TwitchStream[]> {
    return this.request((access) => this.client.streams(access, query));
  }

  topGames(first: number): Promise<TwitchGame[]> {
    return this.request((access) => this.client.topGames(access, first));
  }

  // ---- login ---------------------------------------------------------------------

  private async requestCode(clientId: string): Promise<void> {
    const device = await this.client.startLogin(clientId);
    if (this.stopped) return;
    this.options.onKey?.(device.device_code);
    this.error = null;
    this.login = { ...device, clientId, expiresAt: this.now() + device.expires_in * 1000 };
    this.poll(this.login);
  }

  private poll(login: PendingLogin): void {
    this.loginTimer = this.later(() => void this.checkLogin(login), login.interval * 1000);
  }

  private async checkLogin(login: PendingLogin): Promise<void> {
    if (this.login !== login) return;
    try {
      if (this.now() >= login.expiresAt) throw new TwitchError("code_expired");
      const answer = await this.client.pollLogin(login.clientId, login.device_code);
      if (answer !== null && answer !== "slow_down") return await this.finishLogin(login, answer);
      if (answer === "slow_down") login.interval += 5;
    } catch (e) {
      const error = asTwitchError(e);
      // A short network problem does not end the login.
      if (!["unreachable", "rate_limited", "upstream_error"].includes(error.code)) {
        if (this.login === login) {
          this.login = null;
          this.error = error;
        }
        return;
      }
    }
    if (this.login === login) this.poll(login);
  }

  /** The code works only once: whatever fails from here on ends the login. */
  private async finishLogin(login: PendingLogin, tokens: TwitchTokens): Promise<void> {
    const { clientId } = login;
    this.keepSecret(tokens);
    try {
      const user = await this.client.self({ clientId, accessToken: tokens.access_token });
      if (this.login !== login) return;
      await this.options.secrets.set("twitch.refresh_token", `${clientId} ${tokens.refresh_token}`);
      await this.options.settings.patch(
        {
          twitch: {
            enabled: true,
            client_id: clientId,
            user_id: user.id,
            user_login: user.login,
            user_name: user.display_name || user.login,
          },
        },
        { flush: true },
      );
    } catch (e) {
      if (this.login === login) {
        this.login = null;
        this.error = asTwitchError(e);
      }
      return;
    }
    this.login = null;
    this.open({ clientId, refreshToken: tokens.refresh_token, accessToken: tokens.access_token });
  }

  private open(session: Session): void {
    if (this.stopped) return;
    this.session = session;
    this.error = null;
    this.live = null;
    this.onConnection(true);
    this.watch();
  }

  private close(error: TwitchError | null): void {
    const { session } = this;
    this.session = null;
    this.error = error;
    this.live = null;
    this.watchTimer = this.clear(this.watchTimer);
    if (session) this.onConnection(false);
  }

  // ---- tokens --------------------------------------------------------------------

  private async request<T>(send: (access: TwitchAccess) => Promise<T>): Promise<T> {
    const { session } = this;
    if (!session) throw new TwitchError("not_connected");
    const { clientId } = session;
    const accessToken = session.accessToken ?? (await this.renew(session));
    try {
      return await send({ clientId, accessToken });
    } catch (e) {
      if (!(e instanceof TwitchError && e.code === "token_rejected")) throw e;
      // Another request may have renewed it in the meantime.
      const next =
        session.accessToken && session.accessToken !== accessToken ? session.accessToken : await this.renew(session);
      return send({ clientId, accessToken: next });
    }
  }

  /** All requests share one renewal: the refresh token works only once. */
  private renew(session: Session): Promise<string> {
    if (this.renewing?.session === session) return this.renewing.token;
    const renewing = {
      session,
      token: this.exchange(session).finally(() => {
        if (this.renewing === renewing) this.renewing = null;
      }),
    };
    this.renewing = renewing;
    return renewing.token;
  }

  private async exchange(session: Session): Promise<string> {
    const { clientId } = session;
    let tokens: TwitchTokens;
    try {
      tokens = await this.client.refresh(clientId, session.refreshToken);
    } catch (e) {
      const error = asTwitchError(e);
      if (this.session === session && (error.code === "login_expired" || error.code === "client_confidential")) {
        this.options.log?.warn(`[twitch] the login does not work any more: ${error.code}`);
        this.close(error);
        await this.options.secrets.delete("twitch.refresh_token").catch(() => {});
      }
      throw error;
    }
    this.keepSecret(tokens);
    // Disconnected in the meantime: nothing of it may be stored again.
    if (this.session !== session) throw new TwitchError("not_connected");
    session.refreshToken = tokens.refresh_token;
    session.accessToken = tokens.access_token;
    await this.options.secrets
      .set("twitch.refresh_token", `${clientId} ${tokens.refresh_token}`)
      .catch(() => this.options.log?.warn("[twitch] the login could not be stored and ends with this process"));
    if (this.session !== session) {
      if (!this.session) await this.options.secrets.delete("twitch.refresh_token").catch(() => {});
      throw new TwitchError("not_connected");
    }
    return tokens.access_token;
  }

  private keepSecret(tokens: TwitchTokens): void {
    this.options.onKey?.(tokens.access_token);
    this.options.onKey?.(tokens.refresh_token);
  }

  // ---- watching ------------------------------------------------------------------

  private watch(): void {
    this.clear(this.watchTimer);
    this.watchTimer = this.later(() => {
      void this.lookForChanges().finally(() => {
        if (this.session && !this.stopped) this.watch();
      });
    }, TWITCH_WATCH_MS);
  }

  private async lookForChanges(): Promise<void> {
    if (!(this.options.watching?.() ?? true)) return;
    const key = (): string | undefined =>
      this.live?.streams
        .map((s) => s.login)
        .sort()
        .join();
    const before = key();
    // Errors show up when the rows are loaded.
    await this.followed(0).catch(() => {});
    if (before !== key()) this.onLiveChanged();
  }

  private later(fn: () => void, ms: number): NodeJS.Timeout {
    const timer = (this.options.setTimeout ?? setTimeout)(fn, ms);
    timer.unref?.();
    return timer;
  }

  private clear(timer: NodeJS.Timeout | null): null {
    if (timer) (this.options.clearTimeout ?? clearTimeout)(timer);
    return null;
  }
}
