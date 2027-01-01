import { useEffect, useState } from "react";
import {
  type DaemonClient,
  daemonErrorMessage,
  fetchYoutubeUserAgent,
  resolveYoutubeUserAgent,
  type Settings,
  type UseSettings,
  YOUTUBE_UA_MAX_LENGTH,
  YOUTUBE_UA_PRESET_IDS,
  YOUTUBE_UA_PRESETS,
  youtubeUserAgentCustomSchema,
} from "@qouchpotato/ui-core";
import { Focusable } from "./Focusable";
import { Choice, ON_OFF, SettingRow, SettingsMissing, TextField } from "./settings-ui";

const PRESET_OPTIONS = YOUTUBE_UA_PRESET_IDS.map((id) => ({ id, label: YOUTUBE_UA_PRESETS[id].label }));

function CustomUserAgent({ stored, onSave }: { stored: string; onSave: (value: string) => void }) {
  const [draft, setDraft] = useState(stored);
  const [invalid, setInvalid] = useState(false);
  const submit = (): void => {
    const value = draft.trim();
    const ok = youtubeUserAgentCustomSchema.safeParse(value).success;
    setInvalid(!ok);
    if (ok) onSave(value);
  };
  return (
    <SettingRow
      title="Eigener User-Agent"
      description={
        invalid
          ? `Nicht gespeichert: höchstens ${YOUTUBE_UA_MAX_LENGTH} Zeichen, ohne Anführungszeichen und Umlaute, nicht mit „-“ beginnend.`
          : "OK zum Bearbeiten, Enter speichert. Leer gilt der Standard."
      }
    >
      <TextField
        focusKey="SET_YT_UA_TEXT"
        label="Eigener User-Agent"
        value={draft}
        onChange={setDraft}
        onSubmit={submit}
        placeholder="Mozilla/5.0 (…)"
      />
    </SettingRow>
  );
}

/** „Experimentell“ tab of the settings. */
export function ExperimentalSettings({
  client,
  store,
  youtubeRunning,
}: {
  client: DaemonClient;
  store: UseSettings;
  youtubeRunning: boolean;
}) {
  const [configured, setConfigured] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    fetchYoutubeUserAgent(client).then(
      (body) => active && setConfigured(body.configured),
      (e: unknown) => active && setError(daemonErrorMessage(e)),
    );
    return () => {
      active = false;
    };
  }, [client]);

  const experimental = store.settings?.experimental;
  if (!experimental) return <SettingsMissing store={store} />;
  const save = (patch: Partial<Settings["experimental"]>): void => void store.save({ experimental: patch });
  const preset = experimental.youtube_user_agent_preset;
  const effective = resolveYoutubeUserAgent(experimental, configured ?? "");
  return (
    <>
      <p className="rounded-[1.4rem] bg-amber-500/15 px-[1.8rem] py-[1.1rem] text-[1.3rem] ring-1 ring-amber-400/30">
        Diese Optionen werden noch erprobt. Funktioniert etwas nicht, setze sie auf Standard zurück.
      </p>
      <section
        aria-label="YouTube User-Agent"
        className="flex flex-col gap-[0.9rem] rounded-[1.4rem] bg-white/5 px-[1.8rem] py-[1.1rem] ring-1 ring-white/10"
      >
        <div>
          <h3 className="text-[1.5rem] font-bold">YouTube User-Agent</h3>
          <p className="text-[1.15rem] leading-snug text-slate-400">
            Als welcher Fernseher sich QouchPotato bei YouTube ausgibt.{" "}
            {youtubeRunning
              ? "YouTube läuft gerade – die Änderung gilt beim nächsten Start von YouTube."
              : "Gilt beim nächsten Start von YouTube."}
          </p>
        </div>
        <div className="flex flex-wrap gap-[0.8rem]">
          <Choice
            name="SET_YT_UA"
            value={preset}
            options={PRESET_OPTIONS}
            onChange={(youtube_user_agent_preset) => save({ youtube_user_agent_preset })}
          />
        </div>
        <output aria-label="Aktiver User-Agent" className="break-all font-mono text-[1.1rem] text-slate-300">
          {effective || (error ? `Unbekannt: ${error}` : "Wird geladen …")}
        </output>
      </section>
      {preset === "custom" && (
        <CustomUserAgent
          key={experimental.youtube_user_agent_custom}
          stored={experimental.youtube_user_agent_custom}
          onSave={(youtube_user_agent_custom) => save({ youtube_user_agent_custom })}
        />
      )}
      <SettingRow title="Zurücksetzen" description="Stellt den User-Agent aus der Konfiguration wieder her.">
        <Focusable
          focusKey="SET_YT_UA_RESET"
          onPress={() => save({ youtube_user_agent_preset: "default", youtube_user_agent_custom: "" })}
          className="rounded-[1rem] bg-white/10 px-[1.6rem] py-[0.7rem] text-[1.3rem] font-semibold"
        >
          Auf Standard zurücksetzen
        </Focusable>
      </SettingRow>
      <section
        aria-label="YouTube-Erweiterung"
        className="flex flex-col gap-[0.9rem] rounded-[1.4rem] bg-white/5 px-[1.8rem] py-[1.1rem] ring-1 ring-white/10"
      >
        <div>
          <h3 className="text-[1.5rem] font-bold">YouTube-Erweiterung (Opt-in)</h3>
          <p className="text-[1.15rem] leading-snug text-slate-400">
            Lädt die Edge-Erweiterung (youtube-bridge) im YouTube-Kiosk (Kiosk-CSS, Pausieren per Home-Taste und Beenden
            per Zurück). Standardmäßig aus, da der neue Standard-User-Agent die Darstellung bereits löst.{" "}
            {youtubeRunning
              ? "YouTube läuft gerade – die Änderung gilt beim nächsten Start von YouTube."
              : "Gilt beim nächsten Start von YouTube."}
          </p>
        </div>
        <div className="flex flex-wrap gap-[0.8rem]">
          <Choice
            name="SET_YT_EXT"
            value={experimental.youtube_extension_enabled ? "on" : "off"}
            options={[
              { id: "off", label: "Aus (Standard)" },
              { id: "on", label: "Ein" },
            ]}
            onChange={(value) => save({ youtube_extension_enabled: value === "on" })}
          />
        </div>
        {experimental.youtube_extension_enabled && (
          <div className="mt-[0.4rem] flex flex-col gap-[0.7rem] border-t border-white/10 pt-[0.9rem]">
            <SettingRow
              title="Zurück beendet YouTube"
              description="Zurück/Escape auf der Startseite von YouTube beendet die App."
            >
              <Choice
                name="SET_YT_EXT_BACK"
                value={experimental.youtube_extension_back_exit ? "on" : "off"}
                options={[
                  { id: "on", label: "Ein" },
                  { id: "off", label: "Aus" },
                ]}
                onChange={(value) => save({ youtube_extension_back_exit: value === "on" })}
              />
            </SettingRow>
            <SettingRow
              title="Home pausiert YouTube"
              description="Home lässt YouTube pausiert im Hintergrund statt es zu schließen."
            >
              <Choice
                name="SET_YT_EXT_HOME"
                value={experimental.youtube_extension_pause_on_home ? "on" : "off"}
                options={[
                  { id: "on", label: "Ein" },
                  { id: "off", label: "Aus" },
                ]}
                onChange={(value) => save({ youtube_extension_pause_on_home: value === "on" })}
              />
            </SettingRow>
            <SettingRow
              title="Kiosk-CSS"
              description="Blendet Scrollbars, Mauszeiger und Browser-Fokusrahmen im YouTube-Kiosk aus."
            >
              <Choice
                name="SET_YT_EXT_CSS"
                value={experimental.youtube_extension_kiosk_css ? "on" : "off"}
                options={[
                  { id: "on", label: "Ein" },
                  { id: "off", label: "Aus" },
                ]}
                onChange={(value) => save({ youtube_extension_kiosk_css: value === "on" })}
              />
            </SettingRow>
          </div>
        )}
      </section>
      <section
        aria-label="HTML-Player-Overlay"
        className="flex flex-col gap-[0.9rem] rounded-[1.4rem] bg-white/5 px-[1.8rem] py-[1.1rem] ring-1 ring-white/10"
      >
        <div>
          <h3 className="text-[1.5rem] font-bold">HTML-Player-Overlay (Vorschau)</h3>
          <p className="text-[1.15rem] leading-snug text-slate-400">
            Merkt vor, dass die Bedienoberfläche des Players als Webseite über dem Film liegen soll. Eingeblendet wird
            sie noch nicht: Am Fernseher bleibt es vorerst bei der eingebauten Oberfläche. Ansehen lässt sie sich im
            Browser unter der Adresse unten.
          </p>
        </div>
        <div className="flex flex-wrap gap-[0.8rem]">
          <Choice
            name="SET_PLAYER_HTML_OVERLAY"
            value={experimental.player_html_overlay ? "on" : "off"}
            options={[
              { id: "off", label: "Aus (eingebaut)" },
              { id: "on", label: "Ein (HTML-Overlay)" },
            ]}
            onChange={(value) => save({ player_html_overlay: value === "on" })}
          />
        </div>
        <output aria-label="Overlay-Vorschau-URL" className="break-all font-mono text-[1.05rem] text-slate-400">
          /api/v1/player/overlay
        </output>
      </section>
      <SettingRow
        title="Leisten auf der Startseite"
        description="Zeigt unten auf „Start“ die Statusleiste und die Belegung der Farbtasten. Ohne sie findest du alles in den Schnelleinstellungen und unter „System & Funktionen“."
      >
        <Choice
          name="SET_DASHBOARD_BARS"
          value={experimental.dashboard_bars ? "on" : "off"}
          options={ON_OFF}
          onChange={(value) => save({ dashboard_bars: value === "on" })}
        />
      </SettingRow>
    </>
  );
}
