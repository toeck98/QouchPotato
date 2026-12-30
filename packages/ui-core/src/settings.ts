import type { BackgroundsResponse, YoutubeUserAgentResponse } from "@qouchpotato/protocol";
import type { Settings, SettingsPatch } from "@qouchpotato/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import type { DaemonClient } from "./client.js";
import { DaemonAbortError, type DaemonHttp, daemonErrorMessage } from "./http.js";
import { useDaemonSelector } from "./react.js";
import { SETTINGS_PATH } from "./updates.js";

/** Runtime settings (`GET/PATCH /api/v1/settings`) for the launcher's settings page (PR 19). */

export interface SettingsApi {
  readonly http: Pick<DaemonHttp, "get" | "patch">;
}

export type UiSettings = Settings["ui"];

/** `settings.ui` until the daemon has answered (built-in defaults of the protocol schema, checked by a test). */
export const DEFAULT_UI_SETTINGS: Readonly<UiSettings> = Object.freeze({
  language: "de",
  animations: "full",
  safe_area_pct: 0,
  pixel_shift_enabled: true,
  pixel_shift_px: 4,
  pixel_shift_interval_min: 3,
  max_ui_luminance_pct: 80,
  default_section: "home",
  idle_background: "default",
  idle_background_image: "",
});

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** `settings` of a `{ ok, settings }` body; `null` when the daemon answered something else (older daemon). */
function settingsOf(body: unknown): Settings | null {
  return isObject(body) && isObject(body["settings"]) ? (body["settings"] as unknown as Settings) : null;
}

export async function fetchSettings(api: SettingsApi, signal?: AbortSignal): Promise<Settings | null> {
  return settingsOf(await api.http.get(SETTINGS_PATH, signal ? { signal } : {}));
}

/** Persists a partial change and returns the resulting settings. */
export async function patchSettings(api: SettingsApi, patch: SettingsPatch): Promise<Settings | null> {
  return settingsOf(await api.http.patch(SETTINGS_PATH, patch));
}

/** Applies a patch locally: sections are merged, their values (including arrays) replaced. */
export function mergeSettings(settings: Settings, patch: SettingsPatch): Settings {
  const out: Record<string, unknown> = { ...settings };
  for (const [section, value] of Object.entries(patch)) {
    const current = out[section];
    out[section] = isObject(current) && isObject(value) ? { ...current, ...value } : value;
  }
  return out as unknown as Settings;
}

/** Launcher UI settings with defaults for everything the daemon did not send (older daemon, not loaded yet). */
export function uiSettingsOf(settings: Settings | null): UiSettings {
  return { ...DEFAULT_UI_SETTINGS, ...settings?.ui };
}

export function fetchBackgrounds(client: Pick<DaemonClient, "http">): Promise<BackgroundsResponse> {
  return client.http.get<BackgroundsResponse>("/api/v1/backgrounds");
}

export function fetchYoutubeUserAgent(client: Pick<DaemonClient, "http">): Promise<YoutubeUserAgentResponse> {
  return client.http.get<YoutubeUserAgentResponse>("/api/v1/apps/youtube/user-agent");
}

export interface UseSettings {
  /** Confirmed settings plus unconfirmed local changes; `null` until loaded. */
  settings: Settings | null;
  loading: boolean;
  /** A change has not been confirmed by the daemon yet. */
  saving: boolean;
  error: string | null;
  refresh: () => void;
  /** Applies the patch immediately and persists it; undone (with `error` set) if the daemon rejects it. */
  save: (patch: SettingsPatch) => Promise<boolean>;
}

interface PendingPatch {
  id: number;
  patch: SettingsPatch;
}

export function useSettings(client: DaemonClient): UseSettings {
  const [confirmed, setConfirmed] = useState<Settings | null>(null);
  const [pending, setPending] = useState<readonly PendingPatch[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);
  const nextId = useRef(1);
  /** Tail of the PATCH queue: one request at a time, so answers arrive in the order of the changes. */
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const running = useRef<AbortController | null>(null);

  const refresh = useCallback((): void => {
    running.current?.abort();
    const controller = new AbortController();
    running.current = controller;
    fetchSettings(client, controller.signal).then(
      (next) => {
        if (controller.signal.aborted) return;
        if (next) setConfirmed(next);
        setError(null);
        setLoading(false);
      },
      (e: unknown) => {
        if (controller.signal.aborted || e instanceof DaemonAbortError) return;
        setError(daemonErrorMessage(e));
        setLoading(false);
      },
    );
  }, [client]);

  useEffect(() => {
    mounted.current = true;
    refresh();
    return () => {
      mounted.current = false;
      running.current?.abort();
    };
  }, [refresh]);

  // The daemon was not reachable when the UI started: try again once it is.
  const connected = useDaemonSelector(client, (s) => s.connected);
  const missing = !loading && confirmed === null;
  useEffect(() => {
    if (connected && missing) refresh();
  }, [connected, missing, refresh]);

  const save = useCallback(
    (patch: SettingsPatch): Promise<boolean> => {
      const id = nextId.current++;
      setPending((list) => [...list, { id, patch }]);
      const run = async (): Promise<boolean> => {
        try {
          const next = await patchSettings(client, patch);
          if (!mounted.current) return true;
          // A slower GET that started earlier must not bring the old values back.
          running.current?.abort();
          setLoading(false);
          setConfirmed((prev) => next ?? (prev ? mergeSettings(prev, patch) : prev));
          setError(null);
          return true;
        } catch (e) {
          if (mounted.current) setError(daemonErrorMessage(e));
          return false;
        } finally {
          if (mounted.current) setPending((list) => list.filter((p) => p.id !== id));
        }
      };
      const result = queue.current.then(run);
      queue.current = result;
      return result;
    },
    [client],
  );

  const settings = confirmed && pending.reduce((acc, { patch }) => mergeSettings(acc, patch), confirmed);
  return { settings, loading, saving: pending.length > 0, error, refresh, save };
}
