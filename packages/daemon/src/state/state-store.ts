import type {
  ActivityState,
  GamingState,
  MusicState,
  AmbientState,
  PreviewState,
  ProfilesState,
  SteamAccountSummary,
  SteamSwitchState,
  TrailerSyncState,
  UpdateStatusDto,
} from "@qouchpotato/protocol";
import type {
  AmbilightState,
  AppId,
  BluetoothState,
  DeepPartial,
  MediaState,
  StateChangeEvent,
  StateDiff,
  StateListener,
  StateSnapshot,
  SystemState,
  VpnState,
} from "./types.js";

export function createInitialState(): SystemState {
  return {
    active_app: "launcher",
    tv_cec_connected: false,
    media: {
      state: "idle",
      title: null,
      artist_or_series: null,
      position_sec: 0,
      duration_sec: 0,
      position_at: null,
      playback_rate: 0,
      source: "none",
    },
    vpn: {
      connected: false,
      provider: "nordvpn",
      mode: "wireguard_service",
      country: null,
      city: null,
      ip: null,
      isp: null,
      countries: [],
    },
    ambilight: {
      reachable: false,
      enabled: false,
      grabber_active: false,
      brightness: 100,
      mode: "off",
      active_effect: null,
      effects: [],
      color_rgb: null,
    },
    bluetooth: {
      available: false,
      powered: false,
      scanning: false,
      devices: [],
    },
  };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => valuesEqual(v, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && valuesEqual(a[k], b[k]));
  }
  return false;
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

function clone<T>(value: T): T {
  if (Array.isArray(value)) return value.map(clone) as T;
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clone(v)])) as T;
  }
  return value;
}

/** Fields that only appear once something sets them, so the initial state stays as older clients know it. */
const OPTIONAL_FIELDS: ReadonlySet<string> = new Set([
  "media.item_id",
  "media.artwork_url",
  "media.account_id",
  "media.tracks",
]);

/**
 * Applies `patch` to `current`. Returns the next value and the diff of leaves
 * that effectively changed (`undefined` if nothing changed). `undefined` in a
 * patch means "leave untouched"; use `null` to clear nullable fields.
 */
function applyPatch(
  current: Record<string, unknown>,
  patch: Record<string, unknown>,
  path: string,
): { next: Record<string, unknown>; diff: Record<string, unknown> | undefined } {
  const next: Record<string, unknown> = { ...current };
  let diff: Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    // Own keys only: `in` would also accept inherited keys such as "constructor" or "__proto__".
    if (!Object.hasOwn(current, key) && !OPTIONAL_FIELDS.has(`${path}${key}`)) {
      throw new Error(`Unknown state field "${path}${key}"`);
    }
    const old = current[key];
    if (isPlainObject(old)) {
      if (!isPlainObject(value)) {
        throw new Error(`State field "${path}${key}" expects an object`);
      }
      const sub = applyPatch(old, value, `${path}${key}.`);
      if (sub.diff) {
        next[key] = sub.next;
        diff ??= {};
        diff[key] = sub.diff;
      }
    } else if (!valuesEqual(old, value)) {
      next[key] = clone(value);
      diff ??= {};
      diff[key] = clone(value);
    }
  }
  return { next, diff };
}

/** Reactive, immutable state container with diff-based change broadcasting. */
export class StateStore {
  private state: StateSnapshot;
  private readonly listeners = new Set<StateListener>();

  constructor(initial: DeepPartial<SystemState> = {}) {
    const base = createInitialState();
    const { next } = applyPatch(base as unknown as Record<string, unknown>, initial as Record<string, unknown>, "");
    this.state = deepFreeze(next as unknown as SystemState);
  }

  /** Immutable snapshot; the same reference is returned until the state changes. */
  getState(): StateSnapshot {
    return this.state;
  }

  /**
   * Subscribes to effective state changes. Returns an unsubscribe function.
   */
  subscribe(listener: StateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Applies a deep partial update. Returns the diff, or `null` if nothing
   * effectively changed (in which case no event is emitted).
   */
  update(patch: DeepPartial<SystemState>): StateDiff | null {
    const { next, diff } = applyPatch(
      this.state as unknown as Record<string, unknown>,
      patch as Record<string, unknown>,
      "",
    );
    if (!diff) return null;
    const previous = this.state;
    this.state = deepFreeze(next as unknown as SystemState);
    this.emit({ previous, state: this.state, diff: diff as StateDiff });
    return diff as StateDiff;
  }

  setActiveApp(app: AppId): StateDiff | null {
    return this.update({ active_app: app });
  }

  setTvCecConnected(connected: boolean): StateDiff | null {
    return this.update({ tv_cec_connected: connected });
  }

  updateMedia(patch: Partial<MediaState>): StateDiff | null {
    return this.update({ media: patch });
  }

  /** Replaces the whole media block (media bridge: new snapshot or reset to idle). */
  setMedia(media: MediaState): StateDiff | null {
    // Optional fields of the previous item must not stick to the new one.
    const stale = ["item_id", "artwork_url", "account_id", "tracks"].filter((k) => Object.hasOwn(this.state.media, k));
    return this.update({ media: { ...Object.fromEntries(stale.map((k) => [k, null])), ...media } });
  }

  updateVpn(patch: Partial<VpnState>): StateDiff | null {
    return this.update({ vpn: patch });
  }

  updateAmbilight(patch: Partial<AmbilightState>): StateDiff | null {
    return this.update({ ambilight: patch });
  }

  updateBluetooth(patch: Partial<BluetoothState>): StateDiff | null {
    return this.update({ bluetooth: patch });
  }

  /**
   * Replaces the self-update block (`state.updates`, PR 15). The block is optional – it only exists once the
   * update service published a status – so it bypasses the strict known-fields check of {@link update}.
   */
  setUpdates(updates: UpdateStatusDto): StateDiff | null {
    return this.setOptionalBlock("updates", updates);
  }

  /** Replaces the optional activity block (`state.activity`: manual inhibitor). */
  setActivity(activity: ActivityState): StateDiff | null {
    return this.setOptionalBlock("activity", activity);
  }

  /**
   * Replaces the optional viewer profiles block (`state.profiles`). The Steam accounts in it have their own writer
   * ({@link setSteamAccounts}) and are kept when `profiles` does not carry any.
   */
  setProfiles(profiles: ProfilesState): StateDiff | null {
    const steam = this.state.profiles?.steam_accounts as SteamAccountSummary[] | undefined;
    return this.setOptionalBlock("profiles", { ...(steam ? { steam_accounts: steam } : {}), ...profiles });
  }

  /** Replaces `state.profiles.steam_accounts`; the Jellyfin part of the block stays as it is. */
  setSteamAccounts(accounts: SteamAccountSummary[]): StateDiff | null {
    const current = this.state.profiles as ProfilesState | undefined;
    // No block at all until there is an account: the state stays as without Steam.
    if (accounts.length === 0 && current?.steam_accounts === undefined) return null;
    return this.setOptionalBlock("profiles", {
      jellyfin_active: current?.jellyfin_active ?? null,
      jellyfin_accounts: current?.jellyfin_accounts ?? [],
      steam_accounts: accounts,
    });
  }

  /** Replaces the running game (`state.gaming`, `null` once it ended). */
  setGaming(gaming: GamingState | null): StateDiff | null {
    return this.setOptionalBlock("gaming", gaming);
  }

  /** Replaces the running Steam account switch (`state.steam_switch`, `null` once it ended). */
  setSteamSwitch(value: SteamSwitchState | null): StateDiff | null {
    return this.setOptionalBlock("steam_switch", value);
  }

  /** Replaces the status of the trailer downloads (`state.trailers`). */
  setTrailers(value: TrailerSyncState): StateDiff | null {
    return this.setOptionalBlock("trailers", value);
  }

  /** Replaces the trailer preview of the launcher (`state.preview`). */
  setPreview(value: PreviewState): StateDiff | null {
    return this.setOptionalBlock("preview", value);
  }

  /** Replaces the state of the screensaver (`state.ambient`). */
  setAmbient(value: AmbientState): StateDiff | null {
    return this.setOptionalBlock("ambient", value);
  }

  /** Replaces the state of the background music (`state.music`). */
  setMusic(value: MusicState): StateDiff | null {
    return this.setOptionalBlock("music", value);
  }

  private setOptionalBlock<
    K extends
      | "updates"
      | "activity"
      | "profiles"
      | "gaming"
      | "steam_switch"
      | "trailers"
      | "preview"
      | "ambient"
      | "music",
  >(key: K, value: Exclude<SystemState[K], undefined>): StateDiff | null {
    if (valuesEqual(this.state[key], value)) return null;
    const previous = this.state;
    this.state = deepFreeze({ ...previous, [key]: clone(value) } as SystemState);
    const diff = { [key]: clone(value) } as StateDiff;
    this.emit({ previous, state: this.state, diff });
    return diff;
  }

  private emit(event: StateChangeEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (err) {
        // A failing subscriber must never break the store or other subscribers.
        console.error("[StateStore] listener threw:", err);
      }
    }
  }
}
