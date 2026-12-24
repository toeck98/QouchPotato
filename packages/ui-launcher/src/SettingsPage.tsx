import { type ReactNode, useState } from "react";
import { FocusContext, useFocusable } from "@noriginmedia/norigin-spatial-navigation";
import { Clapperboard, Film, Gamepad2, Minus, MonitorCog, Plus, Settings2 } from "lucide-react";
import {
  type DaemonClient,
  type Settings,
  type UiSettings,
  type UseSettings,
  uiSettingsOf,
} from "@qouchpotato/ui-core";
import { NAV_ITEMS } from "./catalog-ui";
import { Focusable } from "./Focusable";
import { JellyfinSettings } from "./JellyfinSettings";
import { SystemContent } from "./SystemPage";

export type SettingsTab = "display" | "system" | "jellyfin" | "steam" | "trailers";

const TABS: readonly { id: SettingsTab; label: string; icon: typeof Settings2 }[] = [
  { id: "display", label: "Anzeige & OLED-Schutz", icon: MonitorCog },
  { id: "system", label: "System & Funktionen", icon: Settings2 },
  { id: "jellyfin", label: "Jellyfin", icon: Clapperboard },
  { id: "steam", label: "Steam", icon: Gamepad2 },
  { id: "trailers", label: "Trailer", icon: Film },
];

function SettingRow({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  return (
    <section
      aria-label={title}
      className="flex items-center justify-between gap-[2rem] rounded-[1.4rem] bg-white/5 px-[1.8rem] py-[1.1rem] ring-1 ring-white/10"
    >
      <div className="min-w-0">
        <h3 className="text-[1.5rem] font-bold">{title}</h3>
        {description && <p className="text-[1.15rem] leading-snug text-slate-400">{description}</p>}
      </div>
      <div className="flex shrink-0 items-center gap-[0.8rem]">{children}</div>
    </section>
  );
}

function Choice<T extends string>({
  name,
  value,
  options,
  onChange,
}: {
  /** Prefix of the focus keys. */
  name: string;
  value: T;
  options: readonly { id: T; label: string }[];
  onChange: (value: T) => void;
}) {
  return options.map(({ id, label }) => (
    <Focusable
      key={id}
      focusKey={`${name}_${id}`}
      onPress={() => {
        if (id !== value) onChange(id);
      }}
      pressed={id === value}
      className={`rounded-[1rem] px-[1.2rem] py-[0.7rem] text-[1.3rem] font-semibold ${id === value ? "bg-indigo-600/60" : "bg-white/10"}`}
    >
      {label}
    </Focusable>
  ));
}

function Stepper({
  name,
  label,
  value,
  unit,
  min,
  max,
  step = 1,
  onChange,
}: {
  name: string;
  label: string;
  value: number;
  unit: string;
  min: number;
  max: number;
  step?: number;
  onChange: (value: number) => void;
}) {
  const change = (delta: number): void => {
    const next = Math.min(max, Math.max(min, value + delta));
    if (next !== value) onChange(next);
  };
  const button = "rounded-[1rem] bg-white/10 p-[0.7rem]";
  return (
    <>
      <Focusable
        focusKey={`${name}_DOWN`}
        onPress={() => change(-step)}
        label={`${label} verringern`}
        className={button}
      >
        <Minus className="h-[1.6rem] w-[1.6rem]" />
      </Focusable>
      <output aria-label={label} className="w-[7rem] text-center text-[1.5rem] font-bold tabular-nums">
        {value} {unit}
      </output>
      <Focusable focusKey={`${name}_UP`} onPress={() => change(step)} label={`${label} erhöhen`} className={button}>
        <Plus className="h-[1.6rem] w-[1.6rem]" />
      </Focusable>
    </>
  );
}

const SECTIONS = NAV_ITEMS.filter(
  (item): item is { id: UiSettings["default_section"]; label: string } => item.id !== "settings",
);

function DisplaySettings({ store }: { store: UseSettings }) {
  const ui = uiSettingsOf(store.settings);
  const save = (patch: Partial<UiSettings>): void => void store.save({ ui: patch });
  if (!store.settings) {
    return (
      <p className="text-[1.5rem] text-slate-400">
        {store.loading ? "Einstellungen werden geladen …" : "Einstellungen konnten nicht geladen werden."}
      </p>
    );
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

const ON_OFF = [
  { id: "on", label: "An" },
  { id: "off", label: "Aus" },
] as const;

function TrailerSettings({ store }: { store: UseSettings }) {
  const trailers = store.settings?.trailers;
  const save = (patch: Partial<Settings["trailers"]>): void => void store.save({ trailers: patch });
  if (!trailers) {
    return (
      <p className="text-[1.5rem] text-slate-400">
        {store.loading ? "Einstellungen werden geladen …" : "Einstellungen konnten nicht geladen werden."}
      </p>
    );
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
          <SettingRow title="Ton" description="Im laufenden Trailer schaltest du ihn mit Y oder M um.">
            <Choice
              name="SET_TRAILER_SOUND"
              value={trailers.start_muted ? "muted" : "sound"}
              options={[
                { id: "muted", label: "Stumm starten" },
                { id: "sound", label: "Mit Ton starten" },
              ]}
              onChange={(value) => save({ start_muted: value === "muted" })}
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
    </>
  );
}

/** Notices the providers of the trailer search ask for; the TMDB sentence has to be shown word for word. */
function DataSources() {
  return (
    <section aria-label="Datenquellen" className="px-[1.8rem] py-[0.6rem] text-[1.2rem] text-slate-400">
      <p>Trailer-Suche, wenn eingeschaltet: TMDB, KinoCheck und IGDB.</p>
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
}

/** „Einstellungen“ section: tabs on the left, the selected group on the right. */
export function SettingsPage({ client, store, initialTab = "display" }: SettingsPageProps) {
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
            {tab === "display" && <DisplaySettings store={store} />}
            {tab === "system" && (
              <>
                <SystemContent client={client} />
                <DataSources />
              </>
            )}
            {tab === "trailers" && <TrailerSettings store={store} />}
            {tab === "jellyfin" && <JellyfinSettings client={client} store={store} />}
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
      <nav ref={ref} aria-label="Einstellungsbereiche" className="flex w-[26rem] shrink-0 flex-col gap-[0.8rem]">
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
