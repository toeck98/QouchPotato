import { type ReactNode, useEffect, useRef, useState } from "react";
import { FocusContext, setFocus, useFocusable } from "@noriginmedia/norigin-spatial-navigation";
import { Check, ChevronLeft, ChevronRight, SkipForward, X } from "lucide-react";
import {
  type DaemonClient,
  daemonErrorMessage,
  type MpvStatus,
  SETUP_STEPS,
  type SetupStep,
  type SystemState,
  type UseSettings,
} from "@qouchpotato/ui-core";
import { AppInstallRow } from "./AppInstallRow";
import { DownloadList } from "./DownloadProgress";
import { Focusable } from "./Focusable";
import { JellyfinSettings } from "./JellyfinSettings";
import { MusicSettings } from "./MusicSettings";
import { PhotoSettings } from "./PhotoSettings";
import { SettingRow } from "./settings-ui";
import { TwitchSettings } from "./TwitchSettings";

export const MPV_POLL_MS = 2000;

const STEPS: Record<SetupStep, { title: string; intro: string }> = {
  media_tools: {
    title: "Medien-Werkzeuge",
    intro: "Für Jellyfin und Trailer braucht es ein paar freie Programme. QouchPotato lädt und prüft sie selbst.",
  },
  jellyfin: {
    title: "Jellyfin",
    intro: "Deine Filme und Serien vom eigenen Server. Ohne Server einfach überspringen.",
  },
  steam: { title: "Steam", intro: "Deine Spiele auf dem Fernseher." },
  music: {
    title: "Musik",
    intro: "YouTube Music im Hintergrund. Dafür muss Pear Desktop mit dem Plugin „API Server“ installiert sein.",
  },
  photos: { title: "Fotos", intro: "Eigene Bilder aus Immich für den Bildschirmschoner und den Fotobereich." },
  twitch: { title: "Twitch", intro: "Livestreams der Kanäle, denen du folgst." },
  ambilight: { title: "Ambilight", intro: "Licht hinter dem Fernseher über Hyperion." },
};

const BUTTON = "flex items-center gap-[0.7rem] rounded-[1rem] px-[1.6rem] py-[0.8rem] text-[1.4rem] font-semibold";

function MpvRow({ client }: { client: DaemonClient }) {
  const [status, setStatus] = useState<MpvStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [round, setRound] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    const load = (): void => {
      client.http.get<MpvStatus>("/api/v1/player/mpv").then(
        (next) => {
          if (cancelled) return;
          setStatus(next);
          setError(null);
          if (next.installing) timer = window.setTimeout(load, MPV_POLL_MS);
        },
        (e: unknown) => !cancelled && setError(daemonErrorMessage(e)),
      );
    };
    load();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [client, round]);

  const install = (): void => {
    client.http.post("/api/v1/player/mpv/install", {}).then(
      () => setRound((n) => n + 1),
      (e: unknown) => setError(daemonErrorMessage(e)),
    );
  };

  let text = "Wird geprüft …";
  if (status?.available) text = "Installiert und einsatzbereit.";
  else if (status?.installing) text = "Wird geladen (ca. 65 MB). Du kannst schon weitermachen.";
  else if (status?.error) text = `Download fehlgeschlagen: ${status.error}`;
  else if (status?.installable) text = "Fehlt noch (ca. 65 MB).";
  else if (status) text = "Fehlt. Bitte mpv selbst installieren; der Pfad steht unter player.mpv.executable.";

  return (
    <SettingRow title="mpv – Player für Jellyfin" description={error ?? text}>
      {status && !status.available && status.installable && (
        <Focusable
          focusKey="SETUP_MPV_INSTALL"
          onPress={() => !status.installing && install()}
          className={`${BUTTON} bg-indigo-600/60`}
        >
          {status.installing ? "Lädt …" : "Jetzt laden"}
        </Focusable>
      )}
      {status?.available && <Check className="h-[2rem] w-[2rem] text-emerald-300" aria-label="Vorhanden" />}
    </SettingRow>
  );
}

function trailerToolsText(state: SystemState | null): string {
  const trailers = state?.trailers;
  if (trailers?.tools === "ready") return "Installiert und einsatzbereit.";
  if (trailers?.tools === "installing") return "Werden gerade geladen.";
  if (trailers?.tools === "failed") return `Download fehlgeschlagen: ${trailers.tool_error ?? "unbekannter Fehler"}`;
  return "Werden automatisch geladen, sobald Trailer gebraucht werden.";
}

function StepContent({
  step,
  client,
  store,
  state,
}: {
  step: SetupStep;
  client: DaemonClient;
  store: UseSettings;
  state: SystemState | null;
}): ReactNode {
  switch (step) {
    case "media_tools":
      return (
        <>
          <MpvRow client={client} />
          <SettingRow title="Trailer-Werkzeuge (yt-dlp, ffmpeg, Deno)" description={trailerToolsText(state)}>
            {null}
          </SettingRow>
          <DownloadList client={client} kinds={["tool"]} name="SETUP_TOOLS" />
        </>
      );
    case "jellyfin":
      return <JellyfinSettings client={client} store={store} />;
    case "steam":
      return (
        <>
          <AppInstallRow key="steam" client={client} app="steam" />
          <SettingRow
            title="Nichts einzutragen"
            description="Nach der Installation Steam einmal öffnen und anmelden. Die Spiele erscheinen dann unter „Spiele“."
          >
            {null}
          </SettingRow>
        </>
      );
    case "music":
      return (
        <>
          <AppInstallRow key="pear" client={client} app="pear" />
          <MusicSettings store={store} />
        </>
      );
    case "photos":
      return <PhotoSettings client={client} store={store} />;
    case "twitch":
      return <TwitchSettings client={client} />;
    case "ambilight":
      return (
        <>
          <AppInstallRow key="hyperion" client={client} app="hyperion" />
          <SettingRow
            title="Verbindung zu Hyperion"
            description={
              state?.ambilight?.reachable
                ? "Verbunden. Du steuerst das Licht in den Schnelleinstellungen."
                : "Nicht erreichbar. Ohne Hyperion bleibt das Licht aus; die Adresse steht in der Konfiguration unter hyperion. Läuft Hyperion auf einem anderen Gerät, muss hier nichts installiert werden."
            }
          >
            {null}
          </SettingRow>
        </>
      );
  }
}

export interface SetupGuideProps {
  client: DaemonClient;
  store: UseSettings;
  state: SystemState | null;
  onClose: () => void;
}

/** Full-screen guide through the optional apps and accounts. */
export function SetupGuide({ client, store, state, onClose }: SetupGuideProps) {
  const setup = store.settings?.setup;
  const completed = setup?.completed ?? [];
  const skipped = setup?.skipped ?? [];
  // Where one left off; `SETUP_STEPS.length` is the summary.
  const [index, setIndex] = useState(() => {
    const open = SETUP_STEPS.findIndex((s) => !completed.includes(s) && !skipped.includes(s));
    return Math.max(0, open);
  });
  const step = SETUP_STEPS[index];
  const { ref, focusKey } = useFocusable<object, HTMLDivElement>({
    focusKey: "SETUP",
    isFocusBoundary: true,
    focusBoundaryDirections: ["up", "down", "left", "right"],
    preferredChildFocusKey: "SETUP_NEXT",
    saveLastFocusedChild: false,
  });
  useEffect(() => {
    setFocus(index < SETUP_STEPS.length ? "SETUP_NEXT" : "SETUP_DONE");
  }, [index]);

  const close = (): void => {
    if (!setup?.finished) void store.save({ setup: { finished: true } });
    onClose();
  };

  const advance = (result: "completed" | "skipped"): void => {
    if (!step) return;
    const without = (list: readonly SetupStep[]): SetupStep[] => list.filter((s) => s !== step);
    void store.save({
      setup: {
        completed: result === "completed" ? [...without(completed), step] : without(completed),
        skipped: result === "skipped" ? [...without(skipped), step] : without(skipped),
        ...(index === SETUP_STEPS.length - 1 ? { finished: true } : {}),
      },
    });
    setIndex(index + 1);
  };

  const back = useRef(() => {});
  back.current = () => (index > 0 ? setIndex(index - 1) : close());
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!["Escape", "Backspace", "BrowserBack", "GoBack"].includes(e.key)) return;
      if (e.target instanceof HTMLInputElement) return;
      e.preventDefault();
      back.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const mark = (s: SetupStep): string => (completed.includes(s) ? "✓" : skipped.includes(s) ? "–" : "");

  return (
    <FocusContext.Provider value={focusKey}>
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label="Einrichtungs-Assistent"
        className="qp-page-x qp-page-y fixed inset-0 z-[45] flex flex-col gap-[1.6rem] bg-[#05060a]"
      >
        <header className="flex flex-col gap-[0.8rem]">
          <p className="text-[1.2rem] font-semibold uppercase tracking-wider text-indigo-300">
            {step ? `Erste Schritte · ${index + 1} von ${SETUP_STEPS.length}` : "Erste Schritte"}
          </p>
          <h1 className="text-[2.8rem] font-black leading-tight">{step ? STEPS[step].title : "Fertig"}</h1>
          <p className="text-[1.4rem] text-slate-300">
            {step ? STEPS[step].intro : "Alles lässt sich später in den Einstellungen ändern, auch dieser Assistent."}
          </p>
          <ol aria-label="Fortschritt" className="flex flex-wrap gap-[0.6rem]">
            {SETUP_STEPS.map((s, i) => (
              <li
                key={s}
                aria-current={i === index ? "step" : undefined}
                className={`rounded-full px-[1rem] py-[0.3rem] text-[1.1rem] ${i === index ? "bg-indigo-600/60" : "bg-white/5 text-slate-400"}`}
              >
                {STEPS[s].title} {mark(s)}
              </li>
            ))}
          </ol>
        </header>

        <div key={index} className="flex min-h-0 flex-1 flex-col gap-[1rem] overflow-y-auto">
          {store.error && (
            <div role="alert" className="rounded-[1.2rem] bg-red-800/80 px-[1.6rem] py-[0.9rem] text-[1.4rem]">
              Einstellungen: {store.error}
            </div>
          )}
          {step && <StepContent step={step} client={client} store={store} state={state} />}
        </div>

        <footer className="flex items-center justify-between gap-[1rem]">
          {step ? (
            <>
              <Focusable
                key="close"
                focusKey="SETUP_CLOSE"
                onPress={close}
                className={`${BUTTON} bg-white/5 text-slate-300`}
              >
                <X className="h-[1.5rem] w-[1.5rem]" aria-hidden="true" /> Assistent schließen
              </Focusable>
              <div className="flex gap-[1rem]">
                {index > 0 && (
                  <Focusable focusKey="SETUP_BACK" onPress={() => back.current()} className={`${BUTTON} bg-white/10`}>
                    <ChevronLeft className="h-[1.5rem] w-[1.5rem]" aria-hidden="true" /> Zurück
                  </Focusable>
                )}
                <Focusable focusKey="SETUP_SKIP" onPress={() => advance("skipped")} className={`${BUTTON} bg-white/10`}>
                  <SkipForward className="h-[1.5rem] w-[1.5rem]" aria-hidden="true" /> Überspringen
                </Focusable>
                <Focusable
                  focusKey="SETUP_NEXT"
                  onPress={() => advance("completed")}
                  className={`${BUTTON} bg-indigo-600/70`}
                >
                  Erledigt, weiter <ChevronRight className="h-[1.5rem] w-[1.5rem]" aria-hidden="true" />
                </Focusable>
              </div>
            </>
          ) : (
            <Focusable
              key="done"
              focusKey="SETUP_DONE"
              onPress={close}
              className={`${BUTTON} ml-auto bg-indigo-600/70`}
            >
              Zum Launcher
            </Focusable>
          )}
        </footer>
      </div>
    </FocusContext.Provider>
  );
}
