import { type ReactNode, useState } from "react";
import { FocusContext, useFocusable } from "@noriginmedia/norigin-spatial-navigation";
import {
  Clapperboard,
  Film,
  FlaskConical,
  Gamepad2,
  Image,
  Images,
  MonitorCog,
  Music,
  Radio,
  Settings2,
} from "lucide-react";
import {
  controlTrailers,
  type DaemonClient,
  daemonErrorMessage,
  reloadImages,
  type Settings,
  type TrailerSyncState,
  trailerProblem,
  trailerSyncLabel,
  trailerYoutubeNotice,
  trailerYoutubeStats,
  type UiSettings,
  type UseSettings,
  uiSettingsOf,
} from "@qouchpotato/ui-core";
import { NAV_ITEMS } from "./catalog-ui";
import { Focusable } from "./Focusable";
import { AmbientSettingsPanel } from "./AmbientSettingsPanel";
import { BackgroundSettings } from "./BackgroundSettings";
import { ExperimentalSettings } from "./ExperimentalSettings";
import { backdropLoader } from "./imageLoader";
import { JellyfinSettings } from "./JellyfinSettings";
import { MusicSettings } from "./MusicSettings";
import { PhotoSettings } from "./PhotoSettings";
import { Choice, ON_OFF, SettingRow, SettingsMissing, Stepper } from "./settings-ui";
import { DownloadList } from "./DownloadProgress";
import { TrailerQueue } from "./TrailerQueue";
import { TwitchSettings } from "./TwitchSettings";
import { SystemContent } from "./SystemPage";

export type SettingsTab =
  "display" | "system" | "jellyfin" | "steam" | "trailers" | "photos" | "music" | "twitch" | "ambient" | "experimental";

const TABS: readonly { id: SettingsTab; label: string; icon: typeof Settings2 }[] = [
  { id: "display", label: "Anzeige & OLED-Schutz", icon: MonitorCog },
  { id: "system", label: "System & Funktionen", icon: Settings2 },
  { id: "jellyfin", label: "Jellyfin", icon: Clapperboard },
  { id: "steam", label: "Steam", icon: Gamepad2 },
  { id: "trailers", label: "Trailer", icon: Film },
  { id: "photos", label: "Fotos", icon: Image },
  { id: "music", label: "Musik", icon: Music },
  { id: "twitch", label: "Twitch", icon: Radio },
  { id: "ambient", label: "Bildschirmschoner", icon: Images },
  { id: "experimental", label: "Experimentell", icon: FlaskConical },
];

const SECTIONS = NAV_ITEMS.filter(
  (item): item is { id: UiSettings["default_section"]; label: string } => item.id !== "settings",
);

function DisplaySettings({ client, store }: { client: DaemonClient; store: UseSettings }) {
  const ui = uiSettingsOf(store.settings);
  const save = (patch: Partial<UiSettings>): void => void store.save({ ui: patch });
  if (!store.settings) {
    return <SettingsMissing store={store} />;
  }
  return (
    <>
      <SettingRow title="Sprache" description="Die Oberfläche gibt es derzeit nur auf Deutsch.">
        <Choice
          name="SET_LANG"
          value={ui.language}
          options={[
            { id: "de", label: "Deutsch" },
            { id: "en", label: "English" },
          ]}
          onChange={(language) => save({ language })}
        />
      </SettingRow>
      <SettingRow title="Startbereich" description="Damit öffnet sich der Launcher.">
        <Choice
          name="SET_SECTION"
          value={ui.default_section}
          options={SECTIONS}
          onChange={(default_section) => save({ default_section })}
        />
      </SettingRow>
      <BackgroundSettings client={client} store={store} />
      <SettingRow title="Animationen" description="„Reduziert“ schaltet Überblendungen und Bewegungen ab.">
        <Choice
          name="SET_ANIM"
          value={ui.animations}
          options={[
            { id: "full", label: "Voll" },
            { id: "reduced", label: "Reduziert" },
          ]}
          onChange={(animations) => save({ animations })}
        />
      </SettingRow>
      <SettingRow title="Bildschirmrand" description="Abstand zum Rand, falls der Fernseher das Bild beschneidet.">
        <Stepper
          name="SET_SAFE"
          label="Bildschirmrand"
          value={ui.safe_area_pct}
          unit="%"
          min={0}
          max={15}
          onChange={(safe_area_pct) => save({ safe_area_pct })}
        />
      </SettingRow>
      <SettingRow title="Pixel-Shift" description="Verschiebt feststehende Elemente regelmäßig um wenige Pixel.">
        <Choice
          name="SET_SHIFT"
          value={ui.pixel_shift_enabled ? "on" : "off"}
          options={[
            { id: "on", label: "An" },
            { id: "off", label: "Aus" },
          ]}
          onChange={(value) => save({ pixel_shift_enabled: value === "on" })}
        />
      </SettingRow>
      {ui.pixel_shift_enabled && (
        <>
          <SettingRow title="Verschiebung" description="Größter Abstand von der normalen Position.">
            <Stepper
              name="SET_SHIFT_PX"
              label="Verschiebung"
              value={ui.pixel_shift_px}
              unit="px"
              min={0}
              max={16}
              onChange={(pixel_shift_px) => save({ pixel_shift_px })}
            />
          </SettingRow>
          <SettingRow title="Intervall" description="Zeit bis zur nächsten Position.">
            <Stepper
              name="SET_SHIFT_MIN"
              label="Intervall"
              value={ui.pixel_shift_interval_min}
              unit="min"
              min={1}
              max={30}
              onChange={(pixel_shift_interval_min) => save({ pixel_shift_interval_min })}
            />
          </SettingRow>
        </>
      )}
      <SettingRow title="Maximale Helligkeit" description="Begrenzt helle Texte und Flächen der Oberfläche.">
        <Stepper
          name="SET_LUMINANCE"
          label="Maximale Helligkeit"
          value={ui.max_ui_luminance_pct}
          unit="%"
          min={50}
          max={100}
          step={5}
          onChange={(max_ui_luminance_pct) => save({ max_ui_luminance_pct })}
        />
      </SettingRow>
    </>
  );
}

/** Why there is (still) no trailer: the pages show nothing but the backdrop then. */
function TrailerDownloads({ client, state }: { client: DaemonClient; state: TrailerSyncState }) {
  const [error, setError] = useState<string | null>(null);
  const summary = `${trailerSyncLabel(state)} · ${state.ready} geladen, ${state.queued} ausstehend`;
  const notes = [trailerProblem(state), trailerYoutubeNotice(state), trailerYoutubeStats(state), error].filter(
    (note) => note !== null,
  );
  return (
    <SettingRow title="Downloads" description={[summary, ...notes].join(" · ")}>
      <Focusable
        focusKey="SET_TRAILER_REFRESH"
        onPress={() => {
          setError(null);
          controlTrailers(client, "refresh").catch((e: unknown) => setError(daemonErrorMessage(e)));
        }}
        className="rounded-[1rem] bg-white/10 px-[1.2rem] py-[0.7rem] text-[1.3rem] font-semibold"
      >
        Jetzt prüfen
      </Focusable>
    </SettingRow>
  );
}

/** For artwork that does not show up, mostly backdrops of shows. */
function ImageReload({ client }: { client: DaemonClient }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const reload = (): void => {
    setBusy(true);
    setResult("Wird nachgeladen …");
    reloadImages(client)
      .then(
        ({ removed }) => {
          backdropLoader.reset();
          setResult(`Erledigt: ${removed} Bilder aus dem Zwischenspeicher entfernt, sie werden neu geladen.`);
        },
        (e: unknown) => setResult(`Fehlgeschlagen: ${daemonErrorMessage(e)}`),
      )
      .finally(() => setBusy(false));
  };
  return (
    <SettingRow title="Bilder" description={result ?? "Falls Hintergrundbilder von Serien oder Filmen fehlen."}>
      <Focusable
        focusKey="SET_IMAGES_RELOAD"
        onPress={reload}
        disabled={busy}
        className="rounded-[1rem] bg-white/10 px-[1.2rem] py-[0.7rem] text-[1.3rem] font-semibold"
      >
        Hintergrundbilder nachladen
      </Focusable>
    </SettingRow>
  );
}

function TrailerSettings({
  client,
  store,
  state,
}: {
  client: DaemonClient;
  store: UseSettings;
  state: TrailerSyncState | undefined;
}) {
  const trailers = store.settings?.trailers;
  const save = (patch: Partial<Settings["trailers"]>): void => void store.save({ trailers: patch });
  if (!trailers) {
    return <SettingsMissing store={store} />;
  }
  const cinema = trailers.cinema_idle_s > 0;
  return (
    <>
      <SettingRow title="Trailer" description="Spielt hinter der ausgewählten Karte einen Trailer ab.">
        <Choice
          name="SET_TRAILERS"
          value={trailers.enabled ? "on" : "off"}
          options={ON_OFF}
          onChange={(value) => save({ enabled: value === "on" })}
        />
      </SettingRow>
      {trailers.enabled && (
        <>
          {state && <TrailerDownloads client={client} state={state} />}
          <DownloadList client={client} kinds={["tool"]} name="SET_TOOLS" />
          <SettingRow
            title="Tempo"
            description="YouTube-Downloads pro Stunde/Tag: Schonend 60/300, Normal 120/600, Schnell 200/1000. Lehnt YouTube ab, gilt wieder „Schonend“."
          >
            <Choice
              name="SET_TRAILER_PACE"
              value={trailers.pace}
              options={[
                { id: "gentle", label: "Schonend" },
                { id: "normal", label: "Normal" },
                { id: "fast", label: "Schnell" },
              ]}
              onChange={(pace) => save({ pace })}
            />
          </SettingRow>
          <SettingRow title="Auflösung" description="Gilt für neu geladene Trailer. 4K braucht deutlich mehr Platz.">
            <Choice
              name="SET_TRAILER_HEIGHT"
              value={trailers.max_height >= 2160 ? "2160" : "1080"}
              options={[
                { id: "1080", label: "1080p" },
                { id: "2160", label: "4K" },
              ]}
              onChange={(height) => save({ max_height: Number(height) })}
            />
          </SettingRow>
          <SettingRow
            title="Vorab laden"
            description="„Alles“ lädt auch ganze Spielebibliotheken und ausgeblendete Konten."
          >
            <Choice
              name="SET_TRAILER_SCOPE"
              value={trailers.load_scope}
              options={[
                { id: "visible", label: "Sichtbare Titel" },
                { id: "all", label: "Alles" },
              ]}
              onChange={(load_scope) => save({ load_scope })}
            />
          </SettingRow>
          <SettingRow
            title="KinoCheck"
            description="Sucht deutsche Trailer und überträgt dafür die TMDB-ID des Titels. Ist es in der Konfigurationsdatei abgeschaltet, bleibt es aus."
          >
            <Choice
              name="SET_TRAILER_KINOCHECK"
              value={trailers.kinocheck ? "on" : "off"}
              options={ON_OFF}
              onChange={(value) => save({ kinocheck: value === "on" })}
            />
          </SettingRow>
          <SettingRow
            title="Frei lassen"
            description="Ist auf dem Laufwerk weniger frei, werden keine Trailer geladen."
          >
            <Stepper
              name="SET_TRAILER_MIN_FREE"
              label="Frei lassen"
              value={trailers.min_free_gb}
              unit="GB"
              min={10}
              max={500}
              step={10}
              onChange={(min_free_gb) => save({ min_free_gb })}
            />
          </SettingRow>
          <SettingRow
            title="Startverzögerung"
            description="So lange bleibt eine Karte ausgewählt, bevor ihr Trailer startet."
          >
            <Stepper
              name="SET_TRAILER_DELAY"
              label="Startverzögerung"
              value={(trailers.debounce_ms ?? 3000) / 1000}
              unit="s"
              min={0}
              max={10}
              onChange={(seconds) => save({ debounce_ms: Math.round(seconds * 1000) })}
            />
          </SettingRow>
          <SettingRow title="Ton" description="Im laufenden Trailer schaltest du ihn mit Y oder M um.">
            <Choice
              name="SET_TRAILER_SOUND"
              value={!trailers.start_muted ? "sound" : trailers.cinema_sound ? "cinema" : "muted"}
              options={[
                { id: "muted", label: "Stumm starten" },
                { id: "cinema", label: "Ton automatisch im Kino-Modus" },
                { id: "sound", label: "Mit Ton starten" },
              ]}
              onChange={(value) =>
                save({
                  start_muted: value !== "sound",
                  cinema_sound: value === "cinema",
                  // Without cinema mode the option would never be heard.
                  ...(value === "cinema" && !cinema ? { cinema_idle_s: 6 } : {}),
                })
              }
            />
          </SettingRow>
          <SettingRow title="Kinomodus" description="Blendet das Menü aus, wenn du eine Weile nichts drückst.">
            <Choice
              name="SET_CINEMA"
              value={cinema ? "on" : "off"}
              options={ON_OFF}
              onChange={(value) => save({ cinema_idle_s: value === "on" ? 6 : 0 })}
            />
          </SettingRow>
          {cinema && (
            <SettingRow title="Wartezeit" description="Zeit ohne Eingabe bis zum Kinomodus.">
              <Stepper
                name="SET_CINEMA_IDLE"
                label="Wartezeit"
                value={trailers.cinema_idle_s}
                unit="s"
                min={2}
                max={60}
                onChange={(cinema_idle_s) => save({ cinema_idle_s })}
              />
            </SettingRow>
          )}
          <SettingRow title="Speicherplatz" description="So viel belegen geladene Trailer höchstens.">
            <Stepper
              name="SET_TRAILER_CACHE"
              label="Speicherplatz"
              value={trailers.max_cache_gb}
              unit="GB"
              min={10}
              max={500}
              step={10}
              onChange={(max_cache_gb) => save({ max_cache_gb })}
            />
          </SettingRow>
          <SettingRow title="Bei aktivem VPN" description="YouTube sperrt VPN-Adressen häufig.">
            <Choice
              name="SET_TRAILER_VPN"
              value={trailers.pause_on_vpn ? "pause" : "load"}
              options={[
                { id: "pause", label: "YouTube pausieren" },
                { id: "load", label: "Weiter laden" },
              ]}
              onChange={(value) => save({ pause_on_vpn: value === "pause" })}
            />
          </SettingRow>
        </>
      )}
      <ImageReload client={client} />
      {trailers.enabled && <TrailerQueue client={client} />}
    </>
  );
}

/** Notices the providers of the trailer search ask for; the TMDB sentence has to be shown word for word. */
function DataSources() {
  return (
    <section aria-label="Datenquellen" className="px-[1.8rem] py-[0.6rem] text-[1.2rem] text-slate-400">
      <p>Trailer-Suche: KinoCheck; TMDB und IGDB, wenn eingeschaltet.</p>
      <p lang="en">This product uses the TMDB API but is not endorsed or certified by TMDB.</p>
    </section>
  );
}

function Hint({ name, text }: { name: string; text: string }) {
  return (
    <div className="flex flex-col gap-[1rem] rounded-[1.8rem] bg-white/5 p-[2.4rem] ring-1 ring-white/10">
      <h3 className="text-[2rem] font-bold">{name}</h3>
      <p className="max-w-[64rem] text-[1.5rem] leading-relaxed text-slate-300">{text}</p>
    </div>
  );
}

export interface SettingsPageProps {
  client: DaemonClient;
  store: UseSettings;
  initialTab?: SettingsTab;
  /** Trailer downloads as the daemon reports them. */
  trailerState?: TrailerSyncState | undefined;
  /** Opens the getting-started guide again. */
  onOpenSetup?: () => void;
  youtubeRunning?: boolean;
}

/** „Einstellungen“ section: tabs on the left, the selected group on the right. */
export function SettingsPage({
  client,
  store,
  initialTab = "display",
  trailerState,
  onOpenSetup,
  youtubeRunning,
}: SettingsPageProps) {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const { ref, focusKey } = useFocusable<object, HTMLElement>({ focusKey: "SETTINGS_PAGE" });
  return (
    <FocusContext.Provider value={focusKey}>
      <main ref={ref} className="qp-page-x relative z-10 flex min-h-0 flex-1 gap-[2.4rem]">
        <TabList tab={tab} onSelect={setTab} />
        <div className="flex min-w-0 flex-1 flex-col gap-[1rem]">
          {store.error && (
            <div role="alert" className="rounded-[1.2rem] bg-red-800/80 px-[1.6rem] py-[0.9rem] text-[1.4rem]">
              Einstellungen: {store.error}
            </div>
          )}
          <Panel key={tab}>
            {tab === "display" && <DisplaySettings client={client} store={store} />}
            {tab === "system" && (
              <>
                {onOpenSetup && (
                  <SettingRow
                    title="Einrichtungs-Assistent"
                    description="Apps und Konten noch einmal Schritt für Schritt einrichten."
                  >
                    <Focusable
                      focusKey="SET_SETUP_OPEN"
                      onPress={onOpenSetup}
                      className="rounded-[1rem] bg-white/10 px-[1.6rem] py-[0.7rem] text-[1.3rem] font-semibold"
                    >
                      Öffnen
                    </Focusable>
                  </SettingRow>
                )}
                <SystemContent client={client} />
                <DataSources />
              </>
            )}
            {tab === "trailers" && <TrailerSettings client={client} store={store} state={trailerState} />}
            {tab === "twitch" && <TwitchSettings client={client} />}
            {tab === "photos" && <PhotoSettings client={client} store={store} />}
            {tab === "music" && <MusicSettings store={store} />}
            {tab === "ambient" && <AmbientSettingsPanel client={client} store={store} />}
            {tab === "jellyfin" && <JellyfinSettings client={client} store={store} />}
            {tab === "experimental" && (
              <ExperimentalSettings client={client} store={store} youtubeRunning={youtubeRunning === true} />
            )}
            {tab === "steam" && (
              <Hint
                name="Steam"
                text="Hier gibt es nichts einzurichten: QouchPotato findet Steam und die installierten Spiele selbst. Sie stehen unter „Spiele“."
              />
            )}
          </Panel>
        </div>
      </main>
    </FocusContext.Provider>
  );
}

function TabList({ tab, onSelect }: { tab: SettingsTab; onSelect: (tab: SettingsTab) => void }) {
  const { ref, focusKey } = useFocusable<object, HTMLElement>({
    focusKey: "SETTINGS_TABS",
    preferredChildFocusKey: `SETTINGS_TAB_${tab}`,
    saveLastFocusedChild: false,
  });
  return (
    <FocusContext.Provider value={focusKey}>
      <nav
        ref={ref}
        aria-label="Einstellungsbereiche"
        className="-mx-[1rem] flex min-h-0 w-[28rem] shrink-0 flex-col gap-[0.8rem] overflow-y-auto px-[1rem] py-[0.8rem]"
      >
        {TABS.map(({ id, label, icon: Icon }) => (
          <Focusable
            key={id}
            focusKey={`SETTINGS_TAB_${id}`}
            onPress={() => onSelect(id)}
            current={id === tab}
            className={`flex items-center gap-[1rem] rounded-[1.2rem] px-[1.4rem] py-[1.1rem] text-[1.4rem] font-semibold ${id === tab ? "bg-white/15" : "text-slate-400"}`}
          >
            <Icon className="h-[1.7rem] w-[1.7rem] shrink-0" aria-hidden="true" /> {label}
          </Focusable>
        ))}
      </nav>
    </FocusContext.Provider>
  );
}

function Panel({ children }: { children: ReactNode }) {
  const { ref, focusKey } = useFocusable<object, HTMLDivElement>({ focusKey: "SETTINGS_PANEL" });
  return (
    <FocusContext.Provider value={focusKey}>
      <div
        ref={ref}
        className="-mx-[1rem] flex min-h-0 flex-1 flex-col gap-[0.9rem] overflow-y-auto px-[1rem] py-[0.8rem]"
      >
        {children}
      </div>
    </FocusContext.Provider>
  );
}
