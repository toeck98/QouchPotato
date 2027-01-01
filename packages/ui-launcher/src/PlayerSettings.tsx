import { AUDIO_PASSTHROUGH_FORMATS, type AudioPassthroughFormat, type UseSettings } from "@qouchpotato/ui-core";
import { Choice, ON_OFF, SettingRow, SettingsMissing } from "./settings-ui";

const FORMATS: Readonly<Record<AudioPassthroughFormat, { title: string; description: string }>> = {
  ac3: { title: "Dolby Digital", description: "AC-3, bis 5.1. Versteht fast jeder Fernseher und jede Soundbar." },
  eac3: { title: "Dolby Digital Plus", description: "E-AC-3, auch mit Dolby Atmos von Streaming-Quellen." },
  dts: { title: "DTS", description: "Viele Fernseher geben DTS nicht wieder: Bleibt der Ton stumm, hier ausschalten." },
  dts_hd: {
    title: "DTS-HD & DTS:X",
    description: "Braucht DTS. Ausgeschaltet wird nur der enthaltene DTS-Kern durchgeleitet.",
  },
  truehd: { title: "Dolby TrueHD", description: "Auch mit Dolby Atmos von Blu-ray. Braucht eARC oder einen Receiver." },
};

/** „Wiedergabe“ tab of the settings: the built-in player. */
export function PlayerSettings({ store }: { store: UseSettings }) {
  const passthrough = store.settings?.player?.audio_passthrough;
  if (!passthrough) return <SettingsMissing store={store} />;
  return (
    <>
      <section
        aria-label="Audio-Durchleitung"
        className="rounded-[1.4rem] bg-white/5 px-[1.8rem] py-[1.1rem] ring-1 ring-white/10"
      >
        <h3 className="text-[1.5rem] font-bold">Audio-Durchleitung (Bitstreaming)</h3>
        <p className="text-[1.15rem] leading-snug text-slate-400">
          Eingeschaltete Formate gehen unverändert an Fernseher, Soundbar oder Receiver. Ausgeschaltete dekodiert
          QouchPotato selbst und gibt sie als PCM aus. Gilt ab der nächsten Wiedergabe im eingebauten Player.
        </p>
      </section>
      {AUDIO_PASSTHROUGH_FORMATS.map((format) => {
        const { title, description } = FORMATS[format];
        // mpv cannot pass DTS-HD through without DTS.
        const on = passthrough[format] && (format !== "dts_hd" || passthrough.dts);
        return (
          <SettingRow key={format} title={title} description={description}>
            <Choice
              name={`SET_PASSTHROUGH_${format}`}
              value={on ? "on" : "off"}
              options={ON_OFF}
              onChange={(value) => {
                const enable = value === "on";
                // All of them: until the daemon has answered, the page replaces the whole group.
                const next = { ...passthrough, [format]: enable };
                if (format === "dts_hd" && enable) next.dts = true;
                void store.save({ player: { audio_passthrough: next } });
              }}
            />
          </SettingRow>
        );
      })}
    </>
  );
}
