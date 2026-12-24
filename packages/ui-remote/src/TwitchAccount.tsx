import { type FormEvent, useState } from "react";
import { ChevronDown, ChevronUp, ExternalLink, MessageSquare, Radio } from "lucide-react";
import { type DaemonClient, daemonErrorMessage, TWITCH_CONSOLE_URL, useTwitch } from "@qouchpotato/ui-core";
import { Btn, INPUT, Section, SELECTED } from "./ui";

const LINK = "flex items-center justify-center gap-2 rounded-2xl px-3 py-3 text-base font-semibold";

/** Signs the TV in to Twitch. Signing out is only possible on the TV. Older daemons do not have it. */
export function TwitchAccount({ client }: { client: DaemonClient }) {
  const { status, busy, error, login, cancel } = useTwitch(client);
  const [draft, setDraft] = useState<string | null>(null);
  if (!status) return null;
  const id = draft ?? status.client_id;
  const submit = (e: FormEvent): void => {
    e.preventDefault();
    if (id.trim() !== "" && !busy) login(id);
  };
  const code = status.login;
  return (
    <Section title="Twitch" icon={<Radio className="h-4 w-4" aria-hidden="true" />}>
      {code ? (
        <div className="flex flex-col gap-3 text-sm">
          <p>Öffne Twitch und bestätige diesen Code:</p>
          <output aria-label="Twitch-Code" className="text-center text-4xl font-black tracking-widest">
            {code.user_code}
          </output>
          <a href={code.verification_uri} target="_blank" rel="noopener noreferrer" className={`${LINK} bg-indigo-600`}>
            <ExternalLink className="h-5 w-5" aria-hidden="true" /> Twitch öffnen
          </a>
          <Btn onPress={cancel}>Abbrechen</Btn>
        </div>
      ) : status.state === "ready" ? (
        <p className="text-sm">
          Angemeldet als <b>{status.user_name}</b>. Abmelden geht am TV unter „Einstellungen → Twitch“.
        </p>
      ) : (
        <form aria-label="Twitch-Anmeldung" className="flex flex-col gap-2 text-sm" onSubmit={submit}>
          <p className="text-slate-300">
            Lege einmalig eine Twitch-App an (Client-Typ „Öffentlich“, Weiterleitungs-URL http://localhost) und füge
            ihre Client-ID ein.
          </p>
          <a href={TWITCH_CONSOLE_URL} target="_blank" rel="noopener noreferrer" className={`${LINK} bg-white/10`}>
            <ExternalLink className="h-5 w-5" aria-hidden="true" /> Twitch-Entwicklerseite
          </a>
          <input
            aria-label="Client-ID"
            placeholder="Client-ID"
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="off"
            spellCheck={false}
            value={id}
            onChange={(e) => setDraft(e.target.value)}
            className={INPUT}
          />
          <button
            type="submit"
            disabled={id.trim() === "" || busy}
            className="rounded-2xl bg-indigo-600 px-3 py-3 text-base font-semibold disabled:opacity-40"
          >
            Anmelden
          </button>
        </form>
      )}
      {error && (
        <p role="alert" className="mt-2 text-sm text-red-300">
          {error}
        </p>
      )}
    </Section>
  );
}

/** While Twitch is on the screen: other channels and the chat. */
export function TwitchControls({ client }: { client: DaemonClient }) {
  const { status, busy, error, setChat } = useTwitch(client);
  const [refused, setRefused] = useState<string | null>(null);
  const change = (action: "next" | "previous"): void => {
    setRefused(null);
    client.http.post("/api/v1/media/transport", { action }).catch((e: unknown) => setRefused(daemonErrorMessage(e)));
  };
  const message = refused ?? error;
  return (
    <Section title="Twitch" icon={<Radio className="h-4 w-4" aria-hidden="true" />}>
      <div className="grid grid-cols-3 gap-2">
        <Btn onPress={() => change("previous")} label="Vorheriger Kanal">
          <ChevronDown className="h-5 w-5" /> Kanal
        </Btn>
        <Btn onPress={() => change("next")} label="Nächster Kanal">
          <ChevronUp className="h-5 w-5" /> Kanal
        </Btn>
        <Btn
          onPress={() => setChat(!status?.chat)}
          disabled={busy || status?.chat === undefined}
          pressed={status?.chat === true}
          className={status?.chat ? SELECTED : ""}
        >
          <MessageSquare className="h-5 w-5" /> Chat
        </Btn>
      </div>
      {message && (
        <p role="alert" className="mt-2 text-sm text-red-300">
          {message}
        </p>
      )}
    </Section>
  );
}
