import { useState } from "react";
import { setFocus } from "@noriginmedia/norigin-spatial-navigation";
import { Download, Minus, Plus, RefreshCw } from "lucide-react";
import {
  canInstallNow,
  clampIdleMinutes,
  type DaemonClient,
  isCancellable,
  UPDATE_RESULT_LABELS,
  updateInstallModeLabel,
  updateStateLabel,
  useDaemonSelector,
  useUpdates,
  useUpdateSettings,
} from "@qouchpotato/ui-core";
import { DownloadList } from "./DownloadProgress";
import { Focusable } from "./Focusable";
import { ConfirmInstallDialog } from "./UpdateBanner";

const IDLE_STEP = 5;

const STATE_TONE: Record<string, string> = {
  available: "bg-indigo-500/20 text-indigo-200 ring-indigo-400/40",
  up_to_date: "bg-emerald-500/20 text-emerald-200 ring-emerald-400/40",
  failed: "bg-rose-500/20 text-rose-200 ring-rose-400/40",
  rolled_back: "bg-rose-500/20 text-rose-200 ring-rose-400/40",
  deferred: "bg-amber-500/20 text-amber-200 ring-amber-400/40",
  waiting_idle: "bg-amber-500/20 text-amber-200 ring-amber-400/40",
};
const NEUTRAL_TONE = "bg-white/10 text-slate-300 ring-white/15";

const BTN =
  "flex items-center gap-[0.7rem] rounded-full bg-white/10 px-[1.5rem] py-[0.9rem] text-[1.4rem] font-semibold";

function formatDate(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleString("de-DE");
}

/** „System → Updates“: version, status, check / install / cancel and the persisted auto-update settings. */
export function UpdatesSection({ client }: { client: DaemonClient }) {
  const updates = useUpdates(client);
  const { settings, save, error: settingsError } = useUpdateSettings(client);
  const playing = useDaemonSelector(client, (s) => s.state?.media?.state === "playing");
  const [confirming, setConfirming] = useState(false);
  const { status } = updates;

  const install = (): void => {
    if (playing) setConfirming(true);
    else void updates.install();
  };
  const closeConfirm = (): void => {
    setConfirming(false);
    window.setTimeout(() => setFocus("SYSTEM_UPD_INSTALL"), 0);
  };
  const lastCheck = formatDate(status?.last_check_at ?? null);
  const result = status?.last_result ?? null;
  const finished = formatDate(result?.finished_at ?? null);
  const toggle = (key: "auto_check" | "auto_install", label: string, focusKey: string) => (
    <Focusable
      focusKey={focusKey}
      onPress={() => settings && void save({ [key]: !settings[key] })}
      disabled={!settings}
      label={`${label}: ${settings ? (settings[key] ? "An" : "Aus") : "–"}`}
      className={`flex items-center justify-between gap-[1.2rem] rounded-[1.4rem] px-[1.6rem] py-[1rem] text-[1.5rem] font-semibold ring-1 ring-white/10 ${settings?.[key] ? "bg-emerald-600/30" : "bg-white/5"}`}
    >
      <span>{label}</span>
      <span className="font-bold">{settings ? (settings[key] ? "An" : "Aus") : "–"}</span>
    </Focusable>
  );

  return (
    <section aria-labelledby="system-updates" className="flex flex-col gap-[1.2rem]">
      <h2 id="system-updates" className="text-[1.9rem] font-bold">
        Updates
      </h2>
      <div className="flex flex-col gap-[1.2rem] rounded-[1.6rem] bg-white/5 p-[1.6rem] ring-1 ring-white/10">
        <div className="flex flex-wrap items-center gap-[1.2rem] text-[1.5rem]">
          <span data-testid="update-current-version" className="font-bold">
            Version {status ? `v${status.current_version}` : "–"}
          </span>
          <span
            data-testid="update-install-mode"
            className="rounded-full bg-white/10 px-[1.1rem] py-[0.4rem] text-[1.2rem]"
          >
            {updateInstallModeLabel(status?.install_mode)}
          </span>
          {status && (
            <span
              data-testid="update-state"
              data-state={status.state}
              className={`rounded-full px-[1.1rem] py-[0.4rem] text-[1.2rem] font-semibold ring-2 ${STATE_TONE[status.state] ?? NEUTRAL_TONE}`}
            >
              {updateStateLabel(status.state)}
            </span>
          )}
          {status?.latest_version && status.latest_version !== status.current_version && (
            <span className="text-slate-300">Neu: v{status.latest_version}</span>
          )}
          {status?.progress_pct != null && <span className="tabular-nums">{Math.round(status.progress_pct)} %</span>}
        </div>
        {status?.reason && <p className="text-[1.3rem] text-slate-400">{status.reason}</p>}
        <DownloadList client={client} kinds={["app_update"]} name="SYSTEM_UPD" />
        {lastCheck && <p className="text-[1.2rem] text-slate-500">Zuletzt geprüft: {lastCheck}</p>}
        {updates.error && (
          <p role="alert" className="text-[1.4rem] font-semibold text-amber-200">
            {updates.error}
          </p>
        )}

        <div className="flex flex-wrap gap-[1rem]">
          <Focusable
            focusKey="SYSTEM_UPD_CHECK"
            onPress={() => void updates.check()}
            disabled={updates.checking}
            label="Jetzt prüfen"
            className={BTN}
          >
            <RefreshCw
              className={`h-[1.6rem] w-[1.6rem] ${updates.checking ? "animate-spin" : ""}`}
              aria-hidden="true"
            />{" "}
            Jetzt prüfen
          </Focusable>
          <Focusable
            focusKey="SYSTEM_UPD_INSTALL"
            onPress={install}
            disabled={!canInstallNow(status) || updates.installing}
            label="Jetzt installieren"
            className={`${BTN} !bg-indigo-600/60`}
          >
            <Download className="h-[1.6rem] w-[1.6rem]" aria-hidden="true" /> Jetzt installieren
          </Focusable>
          {isCancellable(status) && (
            <Focusable
              focusKey="SYSTEM_UPD_CANCEL"
              onPress={() => void updates.cancel()}
              disabled={updates.cancelling}
              label="Abbrechen"
              className={BTN}
            >
              Abbrechen
            </Focusable>
          )}
        </div>

        <div className="grid grid-cols-2 gap-[1rem]">
          {toggle("auto_check", "Automatisch prüfen", "SYSTEM_UPD_AUTO_CHECK")}
          {toggle("auto_install", "Automatisch installieren", "SYSTEM_UPD_AUTO_INSTALL")}
          <div className="col-span-2 flex items-center justify-between gap-[1.2rem] rounded-[1.4rem] bg-white/5 px-[1.6rem] py-[1rem] ring-1 ring-white/10">
            <span className="text-[1.5rem] font-semibold">Leerlauf vor Installation</span>
            <div className="flex items-center gap-[0.8rem]">
              <Focusable
                focusKey="SYSTEM_UPD_IDLE_DOWN"
                onPress={() =>
                  settings && void save({ idle_minutes: clampIdleMinutes(settings.idle_minutes - IDLE_STEP) })
                }
                disabled={!settings}
                label="Leerlaufzeit verringern"
                className="rounded-[1rem] bg-white/10 p-[0.9rem]"
              >
                <Minus className="h-[1.7rem] w-[1.7rem]" aria-hidden="true" />
              </Focusable>
              <div
                data-testid="update-idle-minutes"
                className="w-[9rem] text-center text-[1.6rem] font-bold tabular-nums"
              >
                {settings ? `${settings.idle_minutes} Min.` : "–"}
              </div>
              <Focusable
                focusKey="SYSTEM_UPD_IDLE_UP"
                onPress={() =>
                  settings && void save({ idle_minutes: clampIdleMinutes(settings.idle_minutes + IDLE_STEP) })
                }
                disabled={!settings}
                label="Leerlaufzeit erhöhen"
                className="rounded-[1rem] bg-white/10 p-[0.9rem]"
              >
                <Plus className="h-[1.7rem] w-[1.7rem]" aria-hidden="true" />
              </Focusable>
            </div>
          </div>
        </div>
        {settingsError && (
          <p role="alert" className="text-[1.4rem] font-semibold text-amber-200">
            {settingsError}
          </p>
        )}

        {result && (
          <p data-testid="update-last-result" className="text-[1.3rem] text-slate-300">
            Letztes Update: <b>{UPDATE_RESULT_LABELS[result.result] ?? result.result}</b>
            {result.to_version ? ` (v${result.from_version ?? "?"} → v${result.to_version})` : ""}
            {finished ? ` · ${finished}` : ""}
            {result.message ? ` – ${result.message}` : ""}
          </p>
        )}
        {status && status.blocked_versions.length > 0 && (
          <p data-testid="update-blocked" className="text-[1.3rem] text-amber-200">
            Gesperrte Versionen (werden nicht automatisch installiert):{" "}
            {status.blocked_versions.map((v) => `v${v}`).join(", ")}
          </p>
        )}
      </div>
      {confirming && (
        <ConfirmInstallDialog
          onCancel={closeConfirm}
          onConfirm={() => {
            closeConfirm();
            void updates.install();
          }}
        />
      )}
    </section>
  );
}
