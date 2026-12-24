import { type FormEvent, useState } from "react";
import { Clapperboard, ExternalLink, Gamepad2, Lock, UserPlus } from "lucide-react";
import {
  type DaemonClient,
  daemonErrorMessage,
  JELLYFIN_PROFILES_PATH,
  type JellyfinAccountSummary,
  jellyfinErrorText,
  quickConnectUrl,
  type SteamAccountSummary,
  type SteamSwitchState,
  useQuickConnect,
  useSettings,
} from "@qouchpotato/ui-core";
import { STEAM_SWITCH_PATH } from "./SteamSwitch";
import { TwitchAccount } from "./TwitchAccount";
import type { SystemState } from "./types";
import { Btn, INPUT, Section, SELECTED } from "./ui";

function Avatar({ url, color, name }: { url: string | undefined; color?: string; name: string }) {
  return (
    <span
      aria-hidden="true"
      className="flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-full bg-slate-700 text-sm font-bold"
      style={color ? { backgroundColor: color } : {}}
    >
      {url ? <img src={url} alt="" className="h-full w-full object-cover" /> : name.slice(0, 1).toUpperCase()}
    </span>
  );
}

function JellyfinAccounts({
  client,
  accounts,
  activeId,
}: {
  client: DaemonClient;
  accounts: readonly JellyfinAccountSummary[];
  activeId: string | null;
}) {
  const [asking, setAsking] = useState<JellyfinAccountSummary | null>(null);
  const [pin, setPin] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const activate = (account: JellyfinAccountSummary, code?: string): void => {
    setBusy(true);
    setError(null);
    client.http
      .post(`${JELLYFIN_PROFILES_PATH}/active`, { id: account.id, ...(code ? { pin: code } : {}) })
      .then(
        () => setAsking(null),
        (e: unknown) => setError(jellyfinErrorText(e)),
      )
      .finally(() => {
        setPin("");
        setBusy(false);
      });
  };
  const choose = (account: JellyfinAccountSummary): void => {
    setPin("");
    setError(null);
    if (account.has_pin) setAsking(account);
    else {
      setAsking(null);
      activate(account);
    }
  };

  return (
    <>
      {accounts.length === 0 && <p className="text-sm text-slate-400">Noch kein Jellyfin-Konto verbunden.</p>}
      <div className="flex flex-col gap-2">
        {accounts.map((account) => (
          <Btn
            key={account.id}
            onPress={() => choose(account)}
            disabled={busy}
            pressed={account.id === activeId}
            label={`${account.name} schaut`}
            className={`!justify-start ${account.id === activeId ? SELECTED : ""}`}
          >
            <Avatar url={account.avatar_url} color={account.color} name={account.name} />
            <span className="min-w-0 flex-1 truncate text-left">{account.name}</span>
            {account.has_pin && <Lock className="h-4 w-4 text-slate-300" aria-label="mit PIN" />}
            {account.id === activeId && <span className="text-xs">Aktiv</span>}
          </Btn>
        ))}
      </div>
      {asking && (
        <form
          aria-label={`PIN für ${asking.name}`}
          className="mt-3 flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (pin && !busy) activate(asking, pin);
          }}
        >
          <input
            aria-label={`PIN für ${asking.name}`}
            type="password"
            inputMode="numeric"
            autoComplete="off"
            maxLength={8}
            placeholder={`PIN für ${asking.name}`}
            value={pin}
            onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))}
            className={INPUT}
          />
          <button type="submit" disabled={!pin || busy} className="rounded-2xl bg-indigo-600 px-4 font-semibold">
            OK
          </button>
        </form>
      )}
      {error && (
        <p role="alert" className="mt-2 text-sm text-red-300">
          {error}
        </p>
      )}
    </>
  );
}

function AddJellyfinAccount({ client }: { client: DaemonClient }) {
  const { settings } = useSettings(client);
  const server = settings?.jellyfin?.server_url ?? "";
  const quick = useQuickConnect(client, () => {});
  const [open, setOpen] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  const login = (e: FormEvent): void => {
    e.preventDefault();
    if (!username.trim() || busy) return;
    setBusy(true);
    setResult(null);
    client.http
      .post(`${JELLYFIN_PROFILES_PATH}/login`, { username: username.trim(), password })
      .then(
        () => {
          setOpen(false);
          setUsername("");
          setResult({ ok: true, text: "Konto verbunden." });
        },
        (err: unknown) => setResult({ ok: false, text: jellyfinErrorText(err) }),
      )
      .finally(() => {
        setPassword("");
        setBusy(false);
      });
  };

  return (
    <Section title="Jellyfin-Konto hinzufügen" icon={<UserPlus className="h-4 w-4" />}>
      {quick.session ? (
        <div className="flex flex-col gap-3 text-sm">
          <p>Gib diesen Code in Jellyfin unter „Quick Connect“ ein, angemeldet mit dem gewünschten Konto:</p>
          <output aria-label="Quick-Connect-Code" className="text-center text-4xl font-black tracking-widest">
            {quick.session.code}
          </output>
          {/^https?:\/\//i.test(server) && (
            <a
              href={quickConnectUrl(server)}
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center justify-center gap-2 rounded-2xl bg-indigo-600 px-3 py-3 text-base font-semibold"
            >
              <ExternalLink className="h-5 w-5" aria-hidden="true" /> Jellyfin öffnen
            </a>
          )}
          <Btn onPress={quick.cancel}>Abbrechen</Btn>
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-2">
          <Btn
            onPress={() => {
              setResult(null);
              quick.start();
            }}
          >
            Quick Connect
          </Btn>
          <Btn onPress={() => setOpen((o) => !o)} pressed={open} className={open ? SELECTED : ""}>
            Mit Passwort
          </Btn>
        </div>
      )}
      {quick.message && (
        <p role="status" className="mt-2 text-sm text-amber-200">
          {quick.message}
        </p>
      )}
      {open && !quick.session && (
        <form aria-label="Jellyfin-Anmeldung" className="mt-3 flex flex-col gap-2" onSubmit={login}>
          <input
            aria-label="Benutzername"
            placeholder="Benutzername"
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="off"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            className={INPUT}
          />
          <input
            aria-label="Passwort"
            placeholder="Passwort"
            type="password"
            autoComplete="off"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className={INPUT}
          />
          <p className="text-xs text-slate-400">
            Das Passwort wird nur einmal zur Anmeldung verwendet und nicht gespeichert.
            {window.location.protocol === "http:" &&
              " Diese Verbindung ist unverschlüsselt – Quick Connect kommt ohne Passwort aus."}
          </p>
          <button
            type="submit"
            disabled={!username.trim() || busy}
            className="rounded-2xl bg-indigo-600 px-3 py-3 text-base font-semibold disabled:opacity-40"
          >
            Anmelden
          </button>
        </form>
      )}
      {result && (
        <p
          role={result.ok ? "status" : "alert"}
          className={`mt-2 text-sm ${result.ok ? "text-emerald-300" : "text-red-300"}`}
        >
          {result.text}
        </p>
      )}
    </Section>
  );
}

function SteamAccounts({
  client,
  accounts,
  switching,
}: {
  client: DaemonClient;
  accounts: readonly SteamAccountSummary[];
  switching: boolean;
}) {
  const [error, setError] = useState<string | null>(null);
  const switchTo = (account: SteamAccountSummary): void => {
    if (!window.confirm(`Steam für „${account.persona}“ neu starten?`)) return;
    setError(null);
    client.http
      .post(STEAM_SWITCH_PATH, { steam_id: account.steam_id })
      .catch((e: unknown) => setError(daemonErrorMessage(e)));
  };
  return (
    <Section title="Steam-Konten" icon={<Gamepad2 className="h-4 w-4" />}>
      <div className="flex flex-col gap-2">
        {accounts.map((account) => (
          <Btn
            key={account.steam_id}
            onPress={() => switchTo(account)}
            disabled={account.is_active || switching}
            pressed={account.is_active}
            label={`Steam-Konto ${account.persona}`}
            className={`!justify-start ${account.is_active ? `${SELECTED} !opacity-100` : ""}`}
          >
            <Avatar url={account.avatar_url} name={account.persona} />
            <span className="min-w-0 flex-1 truncate text-left">{account.persona}</span>
            {account.is_active && <span className="text-xs">Angemeldet</span>}
          </Btn>
        ))}
      </div>
      {error && (
        <p role="alert" className="mt-2 text-sm text-red-300">
          {error}
        </p>
      )}
    </Section>
  );
}

/** „Konten“: who is watching, new Jellyfin accounts, and which account Steam is signed in with. */
export function AccountsView({ client, state }: { client: DaemonClient; state: SystemState | null }) {
  const profiles = state?.profiles;
  const steam = profiles?.steam_accounts ?? [];
  const progress: SteamSwitchState | null = state?.steam_switch ?? null;
  return (
    <>
      <Section title="Wer schaut?" icon={<Clapperboard className="h-4 w-4" />}>
        <JellyfinAccounts
          client={client}
          accounts={profiles?.jellyfin_accounts ?? []}
          activeId={profiles?.jellyfin_active ?? null}
        />
      </Section>
      <AddJellyfinAccount client={client} />
      <TwitchAccount client={client} />
      {steam.length > 0 && (
        <SteamAccounts client={client} accounts={steam} switching={progress !== null && progress.phase !== "failed"} />
      )}
    </>
  );
}
