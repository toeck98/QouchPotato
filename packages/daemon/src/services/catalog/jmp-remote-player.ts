import { CatalogError } from "./catalog-service.js";
import type { JellyfinAccountManager, JellyfinCredentials } from "./jellyfin-account-manager.js";
import { type JellyfinClient, JellyfinError, serverOrigin } from "./jellyfin-client.js";
import type { JellyfinPlayRequest } from "./jellyfin-provider.js";
import { resolvePlayableItem, resumePositionTicks, trackChoiceFor } from "./qp-jellyfin-player.js";

/**
 * Remote play on Jellyfin Media Player (JMP) through the `/Sessions` API. An item is only ever sent to a JMP session
 * that is signed in as exactly the Jellyfin user of the chosen account, so the watch state cannot land on somebody
 * else. The account's token travels in the `Authorization` header to the server that issued it, nowhere else.
 */

export const JMP_POLL_INTERVAL_MS = 500;
export const JMP_SESSION_TIMEOUT_MS = 10_000;
const SESSION_ID = /^[A-Za-z0-9-]{1,64}$/;

export type JmpSessionMatch = "match" | "mismatch" | "absent";
export type JmpFailureReason = "session_not_found" | "user_mismatch" | "superseded";
export type JmpPlayResult = { ok: true; sessionId: string } | { ok: false; reason: JmpFailureReason };

export interface JmpSession {
  id: string;
  playing: boolean;
}

export interface JmpRemotePlayerOptions {
  accounts: Pick<JellyfinAccountManager, "credentials" | "accountOrigin">;
  client: JellyfinClient;
  /** `jellyfin.jmp_device_name`: matched case-insensitively against `DeviceName` or `Client`. */
  deviceName: string;
  onLeave?: "stop" | "pause" | "keep";
  /** Ensures JMP is running (for this account) and in front. */
  launch: (accountId: string) => Promise<unknown>;
  /** `false`: the user has left JMP meanwhile, nothing may be started any more. */
  onScreen?: () => boolean;
  setTimeout?: (callback: () => void, ms: number) => unknown;
  now?: () => number;
  log?: { warn(message: string): void };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The JMP sessions among `sessions`, and those of them that belong to `userId` (most recently active first). */
export function findJmpSessions(
  sessions: readonly unknown[],
  deviceName: string,
  userId: string,
): { match: JmpSessionMatch; own: JmpSession[] } {
  const wanted = deviceName.toLowerCase();
  const named = sessions
    .filter(isRecord)
    .filter((s) => [s["DeviceName"], s["Client"]].some((n) => typeof n === "string" && n.toLowerCase() === wanted));
  const activity = (s: Record<string, unknown>): number => Date.parse(String(s["LastActivityDate"] ?? "")) || 0;
  const own = named
    .filter((s) => s["UserId"] === userId && typeof s["Id"] === "string" && SESSION_ID.test(s["Id"]))
    .sort((a, b) => activity(b) - activity(a))
    .map((s) => ({ id: s["Id"] as string, playing: isRecord(s["NowPlayingItem"]) }));
  return { match: own.length > 0 ? "match" : named.length > 0 ? "mismatch" : "absent", own };
}

export class JmpRemotePlayer {
  /** Account JMP was last used for, and the session an item was sent to. */
  private target: { accountId: string; sessionId?: string } | null = null;
  /** Bumped by every newer playback and by leaving JMP: an older, still polling playback gives up. */
  private turn = 0;

  constructor(private readonly options: JmpRemotePlayerOptions) {}

  /** JMP was started for this account (without an item). */
  track(accountId: string): void {
    this.target = { accountId };
  }

  /** One look at the server: is JMP signed in as this account right now? */
  async probe(accountId: string): Promise<JmpSessionMatch> {
    try {
      const owner = await this.owner(accountId);
      const sessions = await this.options.client.getSessions(owner.token, owner.deviceId);
      return findJmpSessions(sessions, this.options.deviceName, owner.account.user_id).match;
    } catch (e) {
      this.options.log?.warn(`[jmp] sessions unavailable: ${errMsg(e)}`);
      return "absent";
    }
  }

  async play(request: JellyfinPlayRequest): Promise<JmpPlayResult> {
    const { client, deviceName, onLeave = "stop", launch, onScreen, now = Date.now } = this.options;
    const owner = await this.owner(request.accountId);
    const item = await resolvePlayableItem(client, request.itemId, owner);
    await launch(request.accountId);
    const turn = ++this.turn;
    const superseded = (): boolean => turn !== this.turn || (onLeave !== "keep" && onScreen?.() === false);

    const deadline = now() + JMP_SESSION_TIMEOUT_MS;
    let last: JmpSessionMatch = "absent";
    let answered = false;
    let failure: unknown;
    let session: JmpSession | undefined;
    for (;;) {
      if (superseded()) return { ok: false, reason: "superseded" };
      try {
        const sessions = await client.getSessions(owner.token, owner.deviceId);
        const found = findJmpSessions(sessions, deviceName, owner.account.user_id);
        answered = true;
        last = found.match;
        session = found.own[0];
      } catch (e) {
        if (e instanceof JellyfinError && e.code === "auth_failed") throw e;
        failure = e;
      }
      if (session || now() >= deadline) break;
      await this.sleep(JMP_POLL_INTERVAL_MS);
    }
    if (!session) {
      if (!answered) throw failure;
      return { ok: false, reason: last === "mismatch" ? "user_mismatch" : "session_not_found" };
    }
    if (superseded()) return { ok: false, reason: "superseded" };
    // The configured server may have changed while waiting.
    this.assertOrigin(request.accountId);
    const position = resumePositionTicks(request, item);
    // JMP applies the account's defaults itself; only an explicit choice is sent.
    const tracks = trackChoiceFor(request, item);
    await client.playOnSession(session.id, item.Id, position, owner.token, owner.deviceId, tracks);
    this.target = { accountId: request.accountId, sessionId: session.id };
    return { ok: true, sessionId: session.id };
  }

  /** `jellyfin.on_leave`: stops or pauses what JMP plays; without a known account, that of any connected one. */
  async onLeave(): Promise<void> {
    const { accounts, client, deviceName, onLeave = "stop" } = this.options;
    if (onLeave === "keep") return;
    this.turn++;
    const target = this.target;
    const all = await accounts.credentials();
    const owners = target ? all.filter((c) => c.account.id === target.accountId) : all;
    const command = onLeave === "stop" ? "Stop" : "Pause";
    const results = await Promise.allSettled(
      owners.map(async ({ account, token, deviceId }) => {
        const sessions = await client.getSessions(token, deviceId);
        for (const session of findJmpSessions(sessions, deviceName, account.user_id).own) {
          // A just started item may not be reported as playing yet.
          if (session.playing || session.id === target?.sessionId) {
            await client.sendPlaystate(session.id, command, token, deviceId);
          }
        }
      }),
    );
    for (const result of results) {
      if (result.status === "rejected") {
        this.options.log?.warn(`[jmp] ${command.toLowerCase()} on leave failed: ${errMsg(result.reason)}`);
      }
    }
    // A stopped item is done; a paused one may be resumed in JMP and has to be paused again.
    if (onLeave === "stop" && target && this.target === target) this.target = { accountId: target.accountId };
  }

  private async owner(accountId: string): Promise<JellyfinCredentials> {
    const owner = (await this.options.accounts.credentials()).find((c) => c.account.id === accountId);
    if (!owner) throw new CatalogError("provider_unavailable", "Sign in to this Jellyfin account again");
    this.assertOrigin(accountId);
    return owner;
  }

  private assertOrigin(accountId: string): void {
    const current = serverOrigin(this.options.client.baseUrl());
    if (!current || current !== this.options.accounts.accountOrigin(accountId)) {
      throw new CatalogError("provider_unavailable", "Sign in to this Jellyfin account again");
    }
  }

  private sleep(ms: number): Promise<void> {
    const set = this.options.setTimeout ?? ((callback: () => void, delay: number) => setTimeout(callback, delay));
    return new Promise((resolve) => void set(resolve, ms));
  }
}
