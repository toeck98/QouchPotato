import { useEffect, useState } from "react";
import { Check } from "lucide-react";
import {
  type AppInstallStatus,
  type DaemonClient,
  daemonErrorMessage,
  type InstallableApp,
} from "@qouchpotato/ui-core";
import { ProgressBar } from "./DownloadProgress";
import { Focusable } from "./Focusable";
import { QrCode } from "./QrCode";
import { SettingRow } from "./settings-ui";

export const APP_POLL_MS = 2000;

const TITLES: Record<InstallableApp, string> = {
  steam: "Steam",
  hyperion: "Hyperion",
  pear: "Pear Desktop (YouTube Music)",
};

const UAC_HINT =
  "Windows fragt eventuell nach (UAC): mit Maus oder Tastatur bestätigen, die Fernbedienung reicht dafür nicht. Erscheint nichts, mit Alt+Tab nach der Abfrage suchen.";

/** One optional app: whether it is there, a button to install it and, if winget is no help, the download page. */
export function AppInstallRow({ client, app }: { client: DaemonClient; app: InstallableApp }) {
  const [status, setStatus] = useState<AppInstallStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [round, setRound] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    const load = (): void => {
      client.http.get<{ apps: AppInstallStatus[] }>("/api/v1/setup/apps").then(
        ({ apps }) => {
          if (cancelled) return;
          const next = apps.find((a) => a.id === app) ?? null;
          setStatus(next);
          if (next?.state === "installing") timer = window.setTimeout(load, APP_POLL_MS);
        },
        (e: unknown) => !cancelled && setError(daemonErrorMessage(e)),
      );
    };
    load();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [client, app, round]);

  const install = (): void => {
    setError(null);
    client.http.post(`/api/v1/setup/apps/${app}/install`, {}).then(
      () => setRound((n) => n + 1),
      (e: unknown) => {
        setError(daemonErrorMessage(e));
        setRound((n) => n + 1);
      },
    );
  };

  const installed = status?.state === "installed";
  const installing = status?.state === "installing";
  const failed = status?.state === "failed";

  let text = "Wird geprüft …";
  if (installed) text = "Bereits installiert.";
  else if (installing) text = `Wird installiert … Du kannst schon weitermachen. ${UAC_HINT}`;
  else if (failed) text = `Installation fehlgeschlagen: ${status.error} Oder den QR-Code scannen: ${status.url}`;
  else if (status?.winget) text = `Noch nicht installiert. ${UAC_HINT}`;
  else if (status) text = `winget fehlt auf diesem PC. Bitte selbst installieren: ${status.url}`;

  return (
    <SettingRow title={TITLES[app]} description={error ? `${error} ${status ? text : ""}`.trim() : text}>
      {installing && (
        // winget does not say how far it is.
        <span className="w-[10rem] shrink-0">
          <ProgressBar pct={null} label={`Installation von ${TITLES[app]}`} />
        </span>
      )}
      {status && !installed && (!status.winget || failed) && (
        <QrCode value={status.url} label={`QR-Code zum Download von ${TITLES[app]}`} />
      )}
      {status?.winget && !installed && (
        <Focusable
          key={`install-${app}`}
          focusKey={`SETUP_APP_INSTALL_${app}`}
          label={`${TITLES[app]} installieren`}
          onPress={() => !installing && install()}
          className="rounded-[1rem] bg-indigo-600/60 px-[1.6rem] py-[0.8rem] text-[1.4rem] font-semibold"
        >
          {installing ? "Wird installiert …" : failed ? "Wiederholen" : "Installieren"}
        </Focusable>
      )}
      {installed && <Check className="h-[2rem] w-[2rem] text-emerald-300" aria-label="Vorhanden" />}
    </SettingRow>
  );
}
