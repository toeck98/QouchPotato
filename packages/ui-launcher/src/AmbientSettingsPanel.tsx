import type { AmbientSettings, DaemonClient, UseSettings } from "@qouchpotato/ui-core";
import { Choice, ON_OFF, SettingRow, SettingsMissing, Stepper } from "./settings-ui";
import { StartAmbientButton } from "./StartAmbientButton";

const OVERLAYS: readonly { id: "clock" | "date" | "location" | "taken_at" | "album" | "now_playing"; label: string }[] =
  [
    { id: "clock", label: "Uhrzeit" },
    { id: "date", label: "Datum" },
    { id: "location", label: "Ort" },
    { id: "taken_at", label: "Aufnahmedatum" },
    { id: "album", label: "Album" },
    { id: "now_playing", label: "Musik" },
  ];

/** „Bildschirmschoner“ tab of the settings. */
export function AmbientSettingsPanel({ client, store }: { client: DaemonClient; store: UseSettings }) {
  const ambient = store.settings?.ambient;
  if (!ambient) return <SettingsMissing store={store} />;
  const save = (patch: Partial<AmbientSettings>): void => void store.save({ ambient: patch });
  const standby = ambient.tv_standby_after_min;
  return (
    <>
      <SettingRow title="Bildschirmschoner" description="Zeigt Fotos und Uhrzeit, wenn niemand etwas drückt.">
        <Choice
          name="SET_AMBIENT"
          value={ambient.enabled ? "on" : "off"}
          options={ON_OFF}
          onChange={(value) => save({ enabled: value === "on" })}
        />
        <StartAmbientButton client={client} focusKey="SET_AMBIENT_START" label="Jetzt starten" />
      </SettingRow>
      {ambient.enabled && (
        <>
          <SettingRow title="Startet nach" description="Zeit ohne Eingabe.">
            <Stepper
              name="SET_AMBIENT_IDLE"
              label="Startet nach"
              value={ambient.idle_start_minutes}
              unit="min"
              min={1}
              max={240}
              step={ambient.idle_start_minutes >= 20 ? 5 : 1}
              onChange={(idle_start_minutes) => save({ idle_start_minutes })}
            />
          </SettingRow>
          <SettingRow
            title="Startet"
            description="Nie während eines Spiels oder einer Wiedergabe. Manche Apps melden ihre Wiedergabe nicht."
          >
            <Choice
              name="SET_AMBIENT_WHERE"
              value={ambient.only_in_launcher ? "launcher" : "all"}
              options={[
                { id: "launcher", label: "Nur im Launcher" },
                { id: "all", label: "Auch in Apps" },
              ]}
              onChange={(value) => save({ only_in_launcher: value === "launcher" })}
            />
          </SettingRow>
        </>
      )}
      <SettingRow title="Fernseher ausschalten" description="Schaltet ihn nach langer Zeit im Bildschirmschoner aus.">
        <Choice
          name="SET_AMBIENT_TV"
          value={standby > 0 ? "on" : "off"}
          options={ON_OFF}
          onChange={(value) => save({ tv_standby_after_min: value === "on" ? 120 : 0 })}
        />
        {standby > 0 && (
          <Stepper
            name="SET_AMBIENT_TV_MIN"
            label="Fernseher ausschalten nach"
            value={standby}
            unit="min"
            min={15}
            max={1440}
            step={15}
            onChange={(tv_standby_after_min) => save({ tv_standby_after_min })}
          />
        )}
      </SettingRow>
      <SettingRow title="Fotowechsel">
        <Stepper
          name="SET_AMBIENT_SLIDE"
          label="Fotowechsel"
          value={ambient.slide_duration_s}
          unit="s"
          min={3}
          max={300}
          step={ambient.slide_duration_s >= 30 ? 10 : 1}
          onChange={(slide_duration_s) => save({ slide_duration_s })}
        />
        <Choice
          name="SET_AMBIENT_MOVE"
          value={ambient.transition}
          options={[
            { id: "kenburns", label: "Mit Bewegung" },
            { id: "crossfade", label: "Nur überblenden" },
          ]}
          onChange={(transition) => save({ transition })}
        />
      </SettingRow>
      <SettingRow title="Reihenfolge">
        <Choice
          name="SET_AMBIENT_ORDER"
          value={ambient.order}
          options={[
            { id: "shuffle", label: "Zufällig" },
            { id: "memories_first", label: "Erinnerungen zuerst" },
            { id: "chronological", label: "Nach Datum" },
          ]}
          onChange={(order) => save({ order })}
        />
      </SettingRow>
      <SettingRow title="Hochformat">
        <Choice
          name="SET_AMBIENT_PORTRAIT"
          value={ambient.portrait_mode}
          options={[
            { id: "blur", label: "Weicher Hintergrund" },
            { id: "pair", label: "Zwei nebeneinander" },
            { id: "contain", label: "Schwarzer Rand" },
          ]}
          onChange={(portrait_mode) => save({ portrait_mode })}
        />
      </SettingRow>
      <SettingRow title="Einblenden">
        <Choice
          name="SET_AMBIENT_TEXT"
          selected={OVERLAYS.filter(({ id }) => ambient.overlays[id]).map(({ id }) => id)}
          options={OVERLAYS}
          onChange={(id) => save({ overlays: { ...ambient.overlays, [id]: !ambient.overlays[id] } })}
        />
      </SettingRow>
      <SettingRow title="Ambilight" description="Ausgeschaltetes Licht bleibt aus.">
        <Choice
          name="SET_AMBIENT_LIGHT"
          value={ambient.ambilight}
          options={[
            { id: "grabber", label: "Folgt dem Bild" },
            { id: "palette", label: "Farbe des Fotos" },
            { id: "bias_light", label: "Warmweiß" },
            { id: "keep", label: "Unverändert" },
            { id: "off", label: "Aus" },
          ]}
          onChange={(ambilight) => save({ ambilight })}
        />
      </SettingRow>
    </>
  );
}
