import { useState } from "react";
import { type DaemonClient, TWITCH_CONSOLE_URL, useTwitch } from "@qouchpotato/ui-core";
import { Focusable } from "./Focusable";
import { QrCode } from "./QrCode";
import { Choice, ON_OFF, SettingRow, TextField } from "./settings-ui";

const PLAYERS = [
  { id: "embed", label: "Embed" },
  { id: "mpv", label: "mpv (ohne Maus)" },
] as const;

const BUTTON = "rounded-[1rem] px-[1.2rem] py-[0.7rem] text-[1.3rem] font-semibold";

/** „Twitch“ tab of the settings: the account whose followed channels appear in the launcher. */
export function TwitchSettings({ client }: { client: DaemonClient }) {
  const { status, busy, error, login, cancel, disconnect, setChat, setPlayer } = useTwitch(client);
  const [draft, setDraft] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  if (!status) return <p className="text-[1.5rem] text-slate-400">Twitch ist gerade nicht verfügbar.</p>;

  const id = draft ?? status.client_id;
  const start = (): void => {
    if (id.trim() !== "" && !busy) login(id);
  };
  const code = status.login;
  return (
    <>
      {code ? (
        <section
          aria-label="Bei Twitch anmelden"
          className="flex items-center gap-[2rem] rounded-[1.4rem] bg-white/5 px-[1.8rem] py-[1.4rem] ring-1 ring-white/10"
        >
          <QrCode value={code.verification_uri} label="QR-Code Twitch-Anmeldung" />
          <div className="flex flex-col items-start gap-[0.8rem]">
            <p className="text-[1.3rem] text-slate-300">
              Scanne den Code mit dem Handy oder öffne <b>twitch.tv/activate</b> und gib ein:
            </p>
            <output aria-label="Twitch-Code" className="text-[3.6rem] font-black tracking-[0.4rem]">
              {code.user_code}
            </output>
            <Focusable focusKey="SET_TWITCH_CANCEL" onPress={cancel} className={`${BUTTON} bg-white/10`}>
              Abbrechen
            </Focusable>
          </div>
        </section>
      ) : status.state === "ready" ? (
        <>
          <SettingRow title="Twitch-Konto" description={`Angemeldet als ${status.user_name ?? "unbekannt"}`}>
            <Focusable
              focusKey="SET_TWITCH_DISCONNECT"
              onPress={() => {
                setAsking(!asking);
                if (asking) disconnect();
              }}
              className={`${BUTTON} ${asking ? "bg-red-800/80" : "bg-white/10"}`}
            >
              {asking ? "Wirklich abmelden?" : "Abmelden"}
            </Focusable>
          </SettingRow>
          <SettingRow title="Player" description="„Embed“ ist der offizielle Player von Twitch.">
            <Choice name="SET_TWITCH_PLAYER" value={status.player ?? "embed"} options={PLAYERS} onChange={setPlayer} />
          </SettingRow>
          <SettingRow
            title="Chat neben dem Stream"
            description={
              status.player === "mpv"
                ? "Den Chat gibt es nur im Embed-Modus."
                : "Beim Zuschauen schalten ◀ und ▶ ihn um."
            }
          >
            <Choice
              name="SET_TWITCH_CHAT"
              value={status.chat ? "on" : "off"}
              options={ON_OFF}
              onChange={(value) => setChat(value === "on")}
            />
          </SettingRow>
        </>
      ) : (
        <>
          <SettingRow
            title="Client-ID"
            description="Einmalig nötig: Lege unter dev.twitch.tv/console/apps eine App an (Client-Typ „Öffentlich“, Weiterleitungs-URL http://localhost)."
          >
            <TextField
              focusKey="SET_TWITCH_CLIENT"
              label="Client-ID"
              value={id}
              onChange={setDraft}
              onSubmit={start}
              placeholder="Client-ID der Twitch-App"
            />
            <Focusable
              focusKey="SET_TWITCH_LOGIN"
              onPress={start}
              disabled={id.trim() === "" || busy}
              className={`${BUTTON} bg-indigo-600/60`}
            >
              Anmelden
            </Focusable>
          </SettingRow>
          {id.trim() === "" && (
            <div className="flex items-center gap-[2rem] px-[1.8rem]">
              <QrCode value={TWITCH_CONSOLE_URL} label="QR-Code Twitch-Entwicklerseite" />
              <p className="max-w-[40rem] text-[1.3rem] text-slate-300">
                Bequemer geht es am Handy: In der Handy-App unter „Mediathek“ → „Konten“ lässt sich die Client-ID
                einfügen.
              </p>
            </div>
          )}
        </>
      )}
      {error && (
        <p role="alert" className="px-[1.8rem] text-[1.4rem] text-rose-300">
          {error}
        </p>
      )}
    </>
  );
}
