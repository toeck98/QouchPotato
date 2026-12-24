import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Star, Trash2 } from "lucide-react";
import QRCode from "qrcode";
import {
  type DaemonClient,
  daemonErrorMessage,
  type JellyfinAccountSummary,
  useDaemonSelector,
  type UseSettings,
} from "@qouchpotato/ui-core";
import { Focusable } from "./Focusable";

const BASE = "/api/v1/jellyfin/profiles";
const POLL_MS = 2000;
const PIN_PATTERN = /^\d{4,8}$/;

const BUTTON = "flex items-center gap-[0.6rem] rounded-[1rem] px-[1.2rem] py-[0.7rem] text-[1.3rem] font-semibold";
const CARD = "rounded-[1.4rem] bg-white/5 px-[1.8rem] py-[1.1rem] ring-1 ring-white/10";

interface ProfilesResponse {
  default_account_id?: string | null;
  accounts?: JellyfinAccountSummary[];
}

interface QuickConnect {
  session_id: string;
  code: string;
}

/**
 * A text input reachable with the D-pad: OK moves the cursor into it. Keys typed there must not steer the launcher;
 * up / down leave the field.
 */
function TextField({
  focusKey,
  label,
  value,
  onChange,
  onSubmit,
  secret = false,
  placeholder,
}: {
  focusKey: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  secret?: boolean;
  placeholder?: string;
}) {
  const ref = useRef<HTMLInputElement>(null);
  return (
    <Focusable focusKey={focusKey} onPress={() => ref.current?.focus()} label={`${label} bearbeiten`}>
      <input
        ref={ref}
        aria-label={label}
        type={secret ? "password" : "text"}
        inputMode={secret ? "numeric" : "url"}
        autoComplete="off"
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "ArrowUp" || e.key === "ArrowDown") {
            e.currentTarget.blur();
            return;
          }
          e.stopPropagation();
          if (e.key === "Enter") onSubmit();
          if (e.key === "Enter" || e.key === "Escape") e.currentTarget.blur();
        }}
        className="w-[30rem] rounded-[1rem] bg-black/40 px-[1.2rem] py-[0.7rem] text-[1.3rem]"
      />
    </Focusable>
  );
}

function ServerAddress({ store }: { store: UseSettings }) {
  const saved = store.settings?.jellyfin?.server_url ?? "";
  const [draft, setDraft] = useState<string | null>(null);
  const save = (): void => {
    if (draft === null) return;
    const url = draft.trim();
    void store.save({ jellyfin: { server_url: url, enabled: url !== "" } });
    setDraft(null);
  };
  return (
    <section aria-label="Server" className={`flex items-center justify-between gap-[2rem] ${CARD}`}>
      <div>
        <h3 className="text-[1.5rem] font-bold">Server</h3>
        <p className="text-[1.15rem] text-slate-400">Adresse deines Jellyfin-Servers.</p>
      </div>
      <div className="flex items-center gap-[0.8rem]">
        <TextField
          focusKey="SET_JF_URL"
          label="Server-Adresse"
          value={draft ?? saved}
          onChange={setDraft}
          onSubmit={save}
          placeholder="http://192.168.1.10:8096"
        />
        <Focusable focusKey="SET_JF_URL_SAVE" onPress={save} className={`${BUTTON} bg-white/10`}>
          Speichern
        </Focusable>
      </div>
    </section>
  );
}

function AccountRow({
  account,
  isDefault,
  onPatch,
  onDelete,
}: {
  account: JellyfinAccountSummary;
  isDefault: boolean;
  onPatch: (patch: Record<string, unknown>) => void;
  onDelete: () => void;
}) {
  const { id, name } = account;
  const [pin, setPin] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const savePin = (): void => {
    if (pin === null || !PIN_PATTERN.test(pin)) return;
    onPatch({ pin });
    setPin(null);
  };
  return (
    <section aria-label={`Konto ${name}`} className={`flex flex-wrap items-center gap-[0.8rem] ${CARD}`}>
      <span
        className="h-[1.4rem] w-[1.4rem] rounded-full"
        style={{ backgroundColor: account.color }}
        aria-hidden="true"
      />
      <h3 className="mr-auto text-[1.5rem] font-bold">{name}</h3>
      <Focusable
        focusKey={`JF_DEFAULT_${id}`}
        onPress={() => onPatch({ default: !isDefault })}
        label={`Standardkonto: ${name}`}
        pressed={isDefault}
        className={`${BUTTON} bg-white/10`}
      >
        <Star className={`h-[1.5rem] w-[1.5rem] ${isDefault ? "fill-amber-300 text-amber-300" : ""}`} />
        Standard
      </Focusable>
      <Focusable
        focusKey={`JF_TRAILERS_${id}`}
        onPress={() => onPatch({ trailers_enabled: !account.trailers_enabled })}
        label={`Trailer für ${name}`}
        pressed={account.trailers_enabled}
        className={`${BUTTON} ${account.trailers_enabled ? "bg-indigo-600/60" : "bg-white/10"}`}
      >
        Trailer {account.trailers_enabled ? "an" : "aus"}
      </Focusable>
      {account.has_pin ? (
        <Focusable focusKey={`JF_PIN_${id}`} onPress={() => onPatch({ pin: null })} className={`${BUTTON} bg-white/10`}>
          PIN entfernen
        </Focusable>
      ) : pin === null ? (
        <Focusable focusKey={`JF_PIN_${id}`} onPress={() => setPin("")} className={`${BUTTON} bg-white/10`}>
          PIN setzen
        </Focusable>
      ) : (
        <>
          <TextField
            focusKey={`JF_PIN_INPUT_${id}`}
            label={`Neue PIN für ${name}`}
            value={pin}
            onChange={setPin}
            onSubmit={savePin}
            placeholder="4–8 Ziffern"
            secret
          />
          <Focusable
            focusKey={`JF_PIN_SAVE_${id}`}
            onPress={savePin}
            disabled={!PIN_PATTERN.test(pin)}
            className={`${BUTTON} bg-white/10`}
          >
            PIN speichern
          </Focusable>
        </>
      )}
      <Focusable
        focusKey={`JF_DELETE_${id}`}
        onPress={() => (confirmDelete ? onDelete() : setConfirmDelete(true))}
        label={confirmDelete ? `${name} wirklich entfernen` : `${name} entfernen`}
        className={`${BUTTON} ${confirmDelete ? "bg-red-800/80" : "bg-white/10"}`}
      >
        <Trash2 className="h-[1.5rem] w-[1.5rem]" aria-hidden="true" /> {confirmDelete ? "Wirklich?" : "Entfernen"}
      </Focusable>
    </section>
  );
}

/** QR code to Jellyfin's „Quick Connect“ page, where the phone's user types the code. */
function ServerQr({ serverUrl }: { serverUrl: string }) {
  const [src, setSrc] = useState("");
  useEffect(() => {
    let cancelled = false;
    QRCode.toDataURL(`${serverUrl.replace(/\/+$/, "")}/web/index.html#/quickconnect`, { margin: 1, width: 360 })
      .then((url) => !cancelled && setSrc(url))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [serverUrl]);
  return src ? (
    <img src={src} alt="QR-Code Quick Connect" className="h-[14rem] w-[14rem] rounded-[1rem] bg-white" />
  ) : null;
}

function QuickConnectCard({
  client,
  serverUrl,
  onConnected,
}: {
  client: DaemonClient;
  serverUrl: string;
  onConnected: () => void;
}) {
  const [session, setSession] = useState<QuickConnect | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const connected = useRef(onConnected);
  connected.current = onConnected;

  const start = (): void => {
    setMessage(null);
    client.http
      .post<QuickConnect>(`${BASE}/quickconnect`, {})
      .then(setSession, (e: unknown) => setMessage(daemonErrorMessage(e)));
  };

  useEffect(() => {
    if (!session) return;
    let timer: number | undefined;
    let cancelled = false;
    const finish = (text: string): void => {
      setSession(null);
      setMessage(text);
    };
    const poll = async (): Promise<void> => {
      try {
        const { status } = await client.http.get<{ status: string }>(
          `${BASE}/quickconnect/${encodeURIComponent(session.session_id)}`,
        );
        if (cancelled) return;
        if (status === "approved") {
          finish("Konto verbunden.");
          connected.current();
          return;
        }
        if (status === "expired") return finish("Der Code ist abgelaufen.");
        if (status === "error") return finish("Das Konto konnte nicht verbunden werden.");
      } catch (e) {
        if (cancelled) return;
        setMessage(daemonErrorMessage(e));
      }
      timer = window.setTimeout(() => void poll(), POLL_MS);
    };
    timer = window.setTimeout(() => void poll(), POLL_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [client, session]);

  return (
    <section aria-label="Quick Connect" className={`flex flex-col items-start gap-[1rem] ${CARD}`}>
      <h3 className="text-[1.5rem] font-bold">Konto hinzufügen</h3>
      {session ? (
        <div className="flex items-center gap-[2rem]">
          {serverUrl && <ServerQr serverUrl={serverUrl} />}
          <div className="flex flex-col items-start gap-[0.8rem]">
            <p className="text-[1.3rem] text-slate-300">
              Gib diesen Code in Jellyfin unter „Quick Connect“ ein (angemeldet mit dem gewünschten Konto):
            </p>
            <output aria-label="Quick-Connect-Code" className="text-[3.6rem] font-black tracking-[0.4rem]">
              {session.code}
            </output>
            <Focusable focusKey="JF_QC_CANCEL" onPress={() => setSession(null)} className={`${BUTTON} bg-white/10`}>
              Abbrechen
            </Focusable>
          </div>
        </div>
      ) : (
        <Focusable focusKey="JF_QC_START" onPress={start} className={`${BUTTON} bg-indigo-600/60`}>
          Mit Quick Connect verbinden
        </Focusable>
      )}
      {message && (
        <div role="status" className="text-[1.3rem] text-amber-200">
          {message}
        </div>
      )}
      <p className="text-[1.15rem] text-slate-400">
        Ohne Quick Connect: Die Anmeldung mit Passwort ist für die Handy-App (PWA) vorgesehen und folgt mit einem
        Update.
      </p>
    </section>
  );
}

export function JellyfinSettings({ client, store }: { client: DaemonClient; store: UseSettings }) {
  const [profiles, setProfiles] = useState<ProfilesResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Changes made elsewhere (phone, Home Assistant) arrive with the state.
  const pushed = useDaemonSelector(client, (s) => s.state?.profiles);

  const reload = useCallback((): void => {
    client.http.get<ProfilesResponse>(BASE).then(setProfiles, (e: unknown) => setError(daemonErrorMessage(e)));
  }, [client]);
  useEffect(reload, [reload, pushed]);

  const change = (request: Promise<unknown>): void => {
    setError(null);
    request.then(reload, (e: unknown) => setError(daemonErrorMessage(e)));
  };
  const path = (id: string): string => `${BASE}/${encodeURIComponent(id)}`;
  const accounts = profiles?.accounts ?? [];
  let list: ReactNode = accounts.map((account) => (
    <AccountRow
      key={account.id}
      account={account}
      isDefault={account.id === profiles?.default_account_id}
      onPatch={(patch) => change(client.http.patch(path(account.id), patch))}
      onDelete={() => change(client.http.delete(path(account.id)))}
    />
  ));
  if (accounts.length === 0) {
    list = <p className="text-[1.4rem] text-slate-400">Noch kein Jellyfin-Konto verbunden.</p>;
  }

  return (
    <>
      <ServerAddress store={store} />
      {error && (
        <div role="alert" className="rounded-[1.2rem] bg-red-800/80 px-[1.6rem] py-[0.9rem] text-[1.4rem]">
          Jellyfin: {error}
        </div>
      )}
      {list}
      <QuickConnectCard client={client} serverUrl={store.settings?.jellyfin?.server_url ?? ""} onConnected={reload} />
    </>
  );
}
