import type {
  InstallMode,
  Settings,
  UpdateCancelResponse,
  UpdateInstallResponse,
  UpdateState,
  UpdateStatusDto,
  UpdateStatusResponse,
} from "@qouchpotato/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import type { DaemonClient } from "./client.js";
import { DAEMON_UNREACHABLE, DaemonHttpError, type DaemonHttp } from "./http.js";
import { useDaemonSelector } from "./react.js";

/**
 * Self-update helpers (PR 18): typed REST calls for the PR 15 update API, the `useUpdates` hook, the settings
 * helpers behind the „Updates“ sections and the restart watcher (`BYE { reason: "update" }`).
 */

/** Anything with a daemon HTTP client (`DaemonClient`, `DaemonApi.client`). */
export interface UpdatesApi {
  readonly http: Pick<DaemonHttp, "get" | "post" | "patch">;
}

export const UPDATE_STATUS_PATH = "/api/v1/updates/status";
export const UPDATE_CHECK_PATH = "/api/v1/updates/check";
export const UPDATE_INSTALL_PATH = "/api/v1/updates/install";
export const UPDATE_CANCEL_PATH = "/api/v1/updates/cancel";
export const SETTINGS_PATH = "/api/v1/settings";

/** Bounds of `settings.updates.idle_minutes` (protocol `updateSettingsSchema`). */
export const IDLE_MINUTES_MIN = 1;
export const IDLE_MINUTES_MAX = 1440;

export const UPDATE_STATE_LABELS: Readonly<Record<UpdateState, string>> = Object.freeze({
  idle: "Bereit",
  checking: "Prüfe …",
  available: "Update verfügbar",
  up_to_date: "Aktuell",
  waiting_idle: "Wartet auf Leerlauf",
  deferred: "Wartet auf Wiedergabeende",
  downloading: "Lädt herunter",
  verifying: "Prüft Download",
  installing: "Installiert",
  failed: "Fehlgeschlagen",
  rolled_back: "Zurückgesetzt",
  unsupported: "Nicht unterstützt",
});

export const UPDATE_INSTALL_MODE_LABELS: Readonly<Record<InstallMode, string>> = Object.freeze({
  system: "System",
  user: "Benutzer",
  dev: "Entwicklung",
});

export const UPDATE_RESULT_LABELS: Readonly<Record<string, string>> = Object.freeze({
  success: "Erfolgreich installiert",
  failed: "Fehlgeschlagen",
  rolled_back: "Zurückgesetzt",
  installed_unverified: "Installiert (nicht bestätigt)",
});

export function updateStateLabel(state: UpdateState | string): string {
  return (UPDATE_STATE_LABELS as Record<string, string>)[state] ?? state;
}

export function updateInstallModeLabel(mode: string | null | undefined): string {
  if (!mode) return "–";
  return (UPDATE_INSTALL_MODE_LABELS as Record<string, string>)[mode] ?? mode;
}

/** A pending install (`deferred` / `waiting_idle`) can be cancelled. */
export function isCancellable(status: UpdateStatusDto | null): boolean {
  return status?.state === "deferred" || status?.state === "waiting_idle";
}

/** „Jetzt installieren“ is offered: the daemon says so and the status is not `up_to_date`. */
export function canInstallNow(status: UpdateStatusDto | null): boolean {
  return status !== null && status.can_install && status.state !== "up_to_date";
}

/** Banner condition: a newer release is known and can be offered. */
export function hasAvailableUpdate(
  status: UpdateStatusDto | null,
): status is UpdateStatusDto & { latest_version: string } {
  return status !== null && status.state === "available" && status.latest_version !== null;
}

export function isValidIdleMinutes(value: number): boolean {
  return Number.isInteger(value) && value >= IDLE_MINUTES_MIN && value <= IDLE_MINUTES_MAX;
}

export function clampIdleMinutes(value: number): number {
  if (!Number.isFinite(value)) return IDLE_MINUTES_MIN;
  return Math.min(IDLE_MINUTES_MAX, Math.max(IDLE_MINUTES_MIN, Math.round(value)));
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** `updates` of a `{ ok, updates }` body; `null` when the daemon answered something else (older daemon). */
function statusOf(body: unknown): UpdateStatusDto | null {
  if (!isObject(body) || !isObject(body["updates"]) || typeof body["updates"]["state"] !== "string") return null;
  return body["updates"] as unknown as UpdateStatusDto;
}

// ---------------------------------------------------------------------------
// REST helpers (the POSTs are parameterless – no request body is passed)
// ---------------------------------------------------------------------------

export async function getUpdateStatus(api: UpdatesApi): Promise<UpdateStatusDto | null> {
  return statusOf(await api.http.get<UpdateStatusResponse>(UPDATE_STATUS_PATH));
}

export async function checkForUpdates(api: UpdatesApi): Promise<UpdateStatusDto | null> {
  return statusOf(await api.http.post<UpdateStatusResponse>(UPDATE_CHECK_PATH));
}

export async function installUpdate(api: UpdatesApi): Promise<UpdateStatusDto | null> {
  return statusOf(await api.http.post<UpdateInstallResponse>(UPDATE_INSTALL_PATH));
}

export async function cancelUpdate(api: UpdatesApi): Promise<UpdateStatusDto | null> {
  return statusOf(await api.http.post<UpdateCancelResponse>(UPDATE_CANCEL_PATH));
}

/** Message for a failed update call: the daemon's own (German) text, else the generic „unreachable“ text. */
export function updateErrorMessage(e: unknown): string {
  if (e instanceof DaemonHttpError) return e.message;
  return DAEMON_UNREACHABLE;
}

// ---------------------------------------------------------------------------
// useUpdates
// ---------------------------------------------------------------------------

export interface UseUpdatesOptions {
  /** Re-read the status every `pollMs` ms (default: off – the WS v2 `updates` slice keeps it current). */
  pollMs?: number;
}

export interface UseUpdates {
  status: UpdateStatusDto | null;
  loading: boolean;
  error: string | null;
  checking: boolean;
  installing: boolean;
  cancelling: boolean;
  refresh: () => Promise<void>;
  check: () => Promise<void>;
  install: () => Promise<void>;
  cancel: () => Promise<void>;
}

const selectUpdates = (s: { state: { updates?: UpdateStatusDto } | null }): UpdateStatusDto | null =>
  s.state?.updates ?? null;

/**
 * Update status + actions. The status comes from `GET /api/v1/updates/status` and every action's response, and is
 * replaced as soon as the WS v2 `updates` state slice changes (so progress and `deferred` → `installing` show up
 * live). Errors (e.g. `409 up_to_date`) are surfaced in `error` with the daemon's message.
 */
export function useUpdates(client: DaemonClient, options: UseUpdatesOptions = {}): UseUpdates {
  const live = useDaemonSelector(client, selectUpdates);
  const [fetched, setFetched] = useState<UpdateStatusDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // A pushed slice wins over what was fetched before.
  useEffect(() => {
    if (live) setFetched(live);
  }, [live]);

  const run = useCallback(
    async (call: () => Promise<UpdateStatusDto | null>, busy?: (v: boolean) => void, quiet = false): Promise<void> => {
      busy?.(true);
      try {
        const next = await call();
        if (!mounted.current) return;
        if (next) setFetched(next);
        setError(null);
      } catch (e) {
        if (mounted.current && !quiet) setError(updateErrorMessage(e));
      } finally {
        if (mounted.current) {
          busy?.(false);
          setLoading(false);
        }
      }
    },
    [],
  );

  const refresh = useCallback(() => run(() => getUpdateStatus(client)), [client, run]);
  const check = useCallback(() => run(() => checkForUpdates(client), setChecking), [client, run]);
  const install = useCallback(() => run(() => installUpdate(client), setInstalling), [client, run]);
  const cancel = useCallback(() => run(() => cancelUpdate(client), setCancelling), [client, run]);

  const pollMs = options.pollMs ?? 0;
  useEffect(() => {
    void refresh();
    if (pollMs <= 0) return;
    const timer = setInterval(() => void run(() => getUpdateStatus(client), undefined, true), pollMs);
    return () => clearInterval(timer);
  }, [client, refresh, run, pollMs]);

  return {
    status: live ?? fetched,
    loading,
    error,
    checking,
    installing,
    cancelling,
    refresh,
    check,
    install,
    cancel,
  };
}

// ---------------------------------------------------------------------------
// Update settings (`PATCH /api/v1/settings`)
// ---------------------------------------------------------------------------

export type UpdateSettings = Settings["updates"];
export type UpdateSettingsPatch = Partial<Pick<UpdateSettings, "auto_check" | "auto_install" | "idle_minutes">>;

export async function getUpdateSettings(api: UpdatesApi): Promise<UpdateSettings | null> {
  const body = await api.http.get<{ settings?: Settings }>(SETTINGS_PATH);
  const u = isObject(body) && isObject(body["settings"]) ? body["settings"]["updates"] : undefined;
  return isObject(u) ? (u as unknown as UpdateSettings) : null;
}

export async function patchUpdateSettings(api: UpdatesApi, patch: UpdateSettingsPatch): Promise<UpdateSettings | null> {
  if (patch.idle_minutes !== undefined && !isValidIdleMinutes(patch.idle_minutes)) {
    throw new RangeError(`idle_minutes must be ${IDLE_MINUTES_MIN}–${IDLE_MINUTES_MAX}`);
  }
  const body = await api.http.patch<{ settings?: Settings }>(SETTINGS_PATH, { updates: patch });
  const u = isObject(body) && isObject(body["settings"]) ? body["settings"]["updates"] : undefined;
  return isObject(u) ? (u as unknown as UpdateSettings) : null;
}

export interface UseUpdateSettings {
  settings: UpdateSettings | null;
  saving: boolean;
  error: string | null;
  /** Persists the patch; resolves `true` on success. Out-of-range `idle_minutes` is rejected locally. */
  save: (patch: UpdateSettingsPatch) => Promise<boolean>;
}

export const IDLE_MINUTES_ERROR = `Bitte ${IDLE_MINUTES_MIN} bis ${IDLE_MINUTES_MAX} Minuten angeben`;

export function useUpdateSettings(client: DaemonClient): UseUpdateSettings {
  const [settings, setSettings] = useState<UpdateSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    getUpdateSettings(client).then(
      (s) => {
        if (mounted.current && s) setSettings(s);
      },
      () => {
        /* defaults stay hidden until the next save; the status view works without settings */
      },
    );
    return () => {
      mounted.current = false;
    };
  }, [client]);

  const save = useCallback(
    async (patch: UpdateSettingsPatch): Promise<boolean> => {
      if (patch.idle_minutes !== undefined && !isValidIdleMinutes(patch.idle_minutes)) {
        setError(IDLE_MINUTES_ERROR);
        return false;
      }
      setSaving(true);
      try {
        const next = await patchUpdateSettings(client, patch);
        if (!mounted.current) return true;
        setSettings((prev) => next ?? (prev ? { ...prev, ...patch } : prev));
        setError(null);
        return true;
      } catch (e) {
        if (mounted.current) setError(updateErrorMessage(e));
        return false;
      } finally {
        if (mounted.current) setSaving(false);
      }
    },
    [client],
  );

  return { settings, saving, error, save };
}

// ---------------------------------------------------------------------------
// Restart watcher (`BYE { reason: "update" }`)
// ---------------------------------------------------------------------------

export interface UseUpdateRestartOptions {
  /** Called once the daemon is back with a different version (reload the page / activate the new service worker). */
  onReady: () => void | Promise<void>;
  /** Reconnect probe interval (default 2 s). */
  pollMs?: number;
}

export interface UpdateRestartState {
  /** The daemon announced `BYE update` and has not come back with a new version yet. */
  restarting: boolean;
  /** Version being installed (`latest_version` at the time of the BYE), if known. */
  targetVersion: string | null;
}

/**
 * After `BYE { reason: "update" }` the daemon is replaced: probe `/health` until it answers, read its version from
 * `/api/v1/capabilities` (the v2 socket's `HELLO_ACK` delivers it too) and call `onReady` once it differs from the
 * version that was running before. Without a known previous version the first answer after an outage counts.
 */
export function useUpdateRestart(client: DaemonClient, options: UseUpdateRestartOptions): UpdateRestartState {
  const [restart, setRestart] = useState<{ previous: string | null; target: string | null } | null>(null);
  const onReadyRef = useRef(options.onReady);
  onReadyRef.current = options.onReady;
  const pollMs = options.pollMs ?? 2000;

  useEffect(
    () =>
      client.onEvent((event) => {
        if (event.type !== "bye" || event.reason !== "update") return;
        const snap = client.getSnapshot();
        setRestart({
          previous: snap.capabilities?.version ?? snap.state?.updates?.current_version ?? null,
          target: snap.state?.updates?.latest_version ?? null,
        });
      }),
    [client],
  );

  useEffect(() => {
    if (!restart) return;
    let stopped = false;
    let busy = false;
    let sawOutage = false;
    const fire = (): void => {
      if (stopped) return;
      stopped = true;
      void Promise.resolve(onReadyRef.current()).catch(() => undefined);
    };
    const isNew = (version: string | null | undefined): boolean =>
      typeof version === "string" && version !== "" && version !== restart.previous;
    const unsubscribe = client.subscribe(() => {
      // The reconnected socket's HELLO_ACK carries the new daemon version.
      if (isNew(client.getSnapshot().capabilities?.version)) fire();
    });
    const probe = async (): Promise<void> => {
      if (busy || stopped) return;
      busy = true;
      try {
        await client.http.get("/health", { timeoutMs: Math.max(pollMs, 1000) });
        const caps = await client.refreshCapabilities();
        if (isNew(caps?.version) || (restart.previous === null && sawOutage)) fire();
      } catch {
        sawOutage = true;
      } finally {
        busy = false;
      }
    };
    const timer = setInterval(() => void probe(), pollMs);
    void probe();
    return () => {
      stopped = true;
      clearInterval(timer);
      unsubscribe();
    };
  }, [client, restart, pollMs]);

  return { restarting: restart !== null, targetVersion: restart?.target ?? null };
}
