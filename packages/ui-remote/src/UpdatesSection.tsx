import { useEffect, useState } from "react";
import { Download, RefreshCw } from "lucide-react";
import {
  canInstallNow,
  type DaemonClient,
  IDLE_MINUTES_ERROR,
  IDLE_MINUTES_MAX,
  IDLE_MINUTES_MIN,
  isCancellable,
  isValidIdleMinutes,
  UPDATE_RESULT_LABELS,
  updateInstallModeLabel,
  updateStateLabel,
  type UseUpdates,
  useUpdates,
  useUpdateSettings,
} from "@qouchpotato/ui-core";
import { DownloadList } from "./DownloadProgress";

const STATE_TONE: Record<string, string> = {
  available: "bg-indigo-500/20 text-indigo-200 ring-indigo-400/40",
  up_to_date: "bg-emerald-500/20 text-emerald-200 ring-emerald-400/40",
  failed: "bg-rose-500/20 text-rose-200 ring-rose-400/40",
  rolled_back: "bg-rose-500/20 text-rose-200 ring-rose-400/40",
  deferred: "bg-amber-500/20 text-amber-200 ring-amber-400/40",
  waiting_idle: "bg-amber-500/20 text-amber-200 ring-amber-400/40",
};

const BTN =
  "flex items-center justify-center gap-1.5 rounded-xl bg-white/10 px-3 py-2 text-sm font-semibold active:bg-white/25 disabled:opacity-40";

function formatDate(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleString("de-DE");
}

/** Used by the system tab when the app did not hand down its shared `useUpdates` state. */
export function StandaloneUpdatesSection({ client }: { client: DaemonClient }) {
  const updates = useUpdates(client);
  return <UpdatesSection client={client} updates={updates} />;
}

/** „Updates“ card of the system tab: status, check / install / cancel and the auto-update settings. */
export function UpdatesSection({ client, updates }: { client: DaemonClient; updates: UseUpdates }) {
  const { status } = updates;
  const { settings, save, saving, error: settingsError } = useUpdateSettings(client);
  const [idleDraft, setIdleDraft] = useState("");
  const [idleError, setIdleError] = useState<string | null>(null);
  useEffect(() => {
    if (settings) setIdleDraft(String(settings.idle_minutes));
  }, [settings]);

  const saveIdle = (): void => {
    const value = Number(idleDraft);
    if (idleDraft.trim() === "" || !isValidIdleMinutes(value)) {
      setIdleError(IDLE_MINUTES_ERROR);
      return;
    }
    setIdleError(null);
    void save({ idle_minutes: value });
  };
  const lastCheck = formatDate(status?.last_check_at ?? null);
  const result = status?.last_result ?? null;
  const finished = formatDate(result?.finished_at ?? null);
  const flag = (key: "auto_check" | "auto_install", label: string) => (
    <label className="flex items-center justify-between gap-3 py-2 text-sm">
      <span className="font-semibold">{label}</span>
      <input
        type="checkbox"
        aria-label={label}
        checked={settings?.[key] ?? false}
        disabled={!settings || saving}
        onChange={(e) => void save({ [key]: e.target.checked })}
        className="h-5 w-5 accent-indigo-400"
      />
    </label>
  );

  return (
    <section aria-labelledby="remote-updates" className="rounded-3xl bg-white/5 p-4 ring-1 ring-white/10">
      <h2
        id="remote-updates"
        className="mb-3 flex items-center gap-2 text-sm font-bold uppercase tracking-wider text-slate-300"
      >
        <Download className="h-4 w-4" /> Updates
      </h2>
      <div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-slate-400">
        <span data-testid="update-current-version" className="font-bold text-slate-200">
          Version {status ? `v${status.current_version}` : "–"}
        </span>
        <span data-testid="update-install-mode">{updateInstallModeLabel(status?.install_mode)}</span>
        {status && (
          <span
            data-testid="update-state"
            data-state={status.state}
            className={`rounded-full px-2 py-0.5 font-semibold ring-1 ${STATE_TONE[status.state] ?? "bg-white/10 text-slate-300 ring-white/15"}`}
          >
            {updateStateLabel(status.state)}
          </span>
        )}
        {status?.progress_pct != null && <span className="tabular-nums">{Math.round(status.progress_pct)} %</span>}
      </div>
      {status?.reason && <p className="mb-2 text-xs text-slate-400">{status.reason}</p>}
      <DownloadList client={client} kinds={["app_update"]} />
      {lastCheck && <p className="mb-2 text-xs text-slate-500">Zuletzt geprüft: {lastCheck}</p>}
      {updates.error && (
        <p role="alert" className="mb-2 text-sm font-semibold text-amber-200">
          {updates.error}
        </p>
      )}

      <div className="grid grid-cols-2 gap-2">
        <button type="button" disabled={updates.checking} onClick={() => void updates.check()} className={BTN}>
          <RefreshCw className={`h-4 w-4 ${updates.checking ? "animate-spin" : ""}`} aria-hidden="true" /> Jetzt prüfen
        </button>
        <button
          type="button"
          disabled={!canInstallNow(status) || updates.installing}
          onClick={() => void updates.install()}
          className={`${BTN} !bg-indigo-600`}
        >
          Jetzt installieren
        </button>
        {isCancellable(status) && (
          <button
            type="button"
            disabled={updates.cancelling}
            onClick={() => void updates.cancel()}
            className={`${BTN} col-span-2 !bg-amber-600/40`}
          >
            Abbrechen
          </button>
        )}
      </div>

      <div className="mt-3 divide-y divide-white/5">
        {flag("auto_check", "Automatisch prüfen")}
        {flag("auto_install", "Automatisch installieren")}
        <div className="py-2 text-sm">
          <label className="flex items-center justify-between gap-3">
            <span className="font-semibold">Leerlauf (Minuten)</span>
            <input
              type="number"
              inputMode="numeric"
              min={IDLE_MINUTES_MIN}
              max={IDLE_MINUTES_MAX}
              aria-label="Leerlauf in Minuten"
              value={idleDraft}
              disabled={!settings}
              onChange={(e) => setIdleDraft(e.target.value)}
              onBlur={() => settings && idleDraft !== String(settings.idle_minutes) && saveIdle()}
              onKeyDown={(e) => {
                if (e.key === "Enter") saveIdle();
              }}
              className="w-24 rounded-xl bg-black/40 px-3 py-2 text-right outline-none ring-1 ring-white/15 focus:ring-indigo-400"
            />
          </label>
          {(idleError ?? settingsError) && (
            <p role="alert" className="mt-1 text-xs font-semibold text-amber-200">
              {idleError ?? settingsError}
            </p>
          )}
        </div>
      </div>

      {result && (
        <p data-testid="update-last-result" className="mt-2 text-xs text-slate-300">
          Letztes Update: <b>{UPDATE_RESULT_LABELS[result.result] ?? result.result}</b>
          {result.to_version ? ` (v${result.from_version ?? "?"} → v${result.to_version})` : ""}
          {finished ? ` · ${finished}` : ""}
          {result.message ? ` – ${result.message}` : ""}
        </p>
      )}
      {status && status.blocked_versions.length > 0 && (
        <p data-testid="update-blocked" className="mt-2 text-xs text-amber-200">
          Gesperrte Versionen (werden nicht automatisch installiert):{" "}
          {status.blocked_versions.map((v) => `v${v}`).join(", ")}
        </p>
      )}
    </section>
  );
}
