import type { Settings, UseSettings } from "@qouchpotato/ui-core";
import { Choice, ON_OFF, SettingRow, SettingsMissing } from "./settings-ui";

/** „Musik“ tab of the settings. */
export function MusicSettings({ store }: { store: UseSettings }) {
  const music = store.settings?.music;
  if (!music) return <SettingsMissing store={store} />;
  const save = (patch: Partial<Settings["music"]>): void => void store.save({ music: patch });
  return (
    <>
      <SettingRow title="Musik" description="Spielt YouTube Music im Hintergrund, solange du im Launcher bist.">
        <Choice
          name="SET_MUSIC"
          value={music.enabled ? "on" : "off"}
          options={ON_OFF}
          onChange={(value) => save({ enabled: value === "on" })}
        />
      </SettingRow>
      <SettingRow title="Nach einer App" description="Apps halten die Musik an. So geht es danach weiter.">
        <Choice
          name="SET_MUSIC_RETURN"
          value={music.resume_on_return}
          options={[
            { id: "ask", label: "Nachfragen" },
            { id: "auto", label: "Fortsetzen" },
            { id: "never", label: "Angehalten lassen" },
          ]}
          onChange={(resume_on_return) => save({ resume_on_return })}
        />
      </SettingRow>
      <SettingRow title="In Spielen">
        <Choice
          name="SET_MUSIC_GAME"
          value={music.on_game}
          options={[
            { id: "pause", label: "Anhalten" },
            { id: "keep", label: "Weiterspielen" },
          ]}
          onChange={(on_game) => save({ on_game })}
        />
      </SettingRow>
    </>
  );
}
