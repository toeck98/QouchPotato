import { useEffect, useRef, useState } from "react";
import { Play, RotateCcw, Tv, UsersRound, X } from "lucide-react";
import {
  type CatalogItem,
  type CatalogPlayConfirmation,
  type CatalogRowLayout,
  type CatalogSection,
  type DaemonClient,
  type DashboardRow,
  badgeLabel,
  cardImage,
  daemonErrorMessage,
  itemLabel,
  metaParts,
  playCatalogItem,
  primaryAction,
  primaryTitle,
  progressOf,
  secondaryTitle,
  useCatalogDetail,
  useCatalogSection,
} from "@qouchpotato/ui-core";
import { AccountsView } from "./AccountsView";
import type { SystemState } from "./types";
import { TrailerChoice } from "./Trailers";
import { Btn, SELECTED } from "./ui";

const TABS: readonly { id: CatalogSection | "accounts"; label: string }[] = [
  { id: "home", label: "Start" },
  { id: "movies", label: "Filme" },
  { id: "series", label: "Serien" },
  { id: "games", label: "Spiele" },
  { id: "live", label: "Live" },
  { id: "accounts", label: "Konten" },
];

/** Card sizes on the phone. */
const CARD: Readonly<Record<CatalogRowLayout, string>> = {
  poster: "w-28 aspect-[2/3]",
  landscape: "w-52 aspect-video",
  hero: "w-64 aspect-video",
  square: "w-32 aspect-square",
};

const NOTICE_MS = 6000;

function Progress({ item }: { item: CatalogItem }) {
  const pct = progressOf(item);
  if (pct === null) return null;
  return (
    <span className="absolute inset-x-0 bottom-0 h-1 bg-white/25" aria-hidden="true">
      <span className="block h-full bg-indigo-400" style={{ width: `${pct}%` }} />
    </span>
  );
}

function Card({ item, layout, onPress }: { item: CatalogItem; layout: CatalogRowLayout; onPress: () => void }) {
  const [failed, setFailed] = useState<string | null>(null);
  const image = cardImage(item, layout);
  const src = image && image.url !== failed ? image.url : null;
  const secondary = secondaryTitle(item);
  // A card of one account belongs to that viewer's progress; shared cards need no name.
  const owner = item.accounts?.length === 1 ? item.accounts[0] : undefined;
  return (
    <button type="button" aria-label={itemLabel(item)} onClick={onPress} className="shrink-0 snap-start text-left">
      <span className={`relative block overflow-hidden rounded-xl bg-slate-800 ${CARD[layout]}`}>
        {src ? (
          <img
            src={src}
            alt=""
            loading="lazy"
            decoding="async"
            onError={() => setFailed(src)}
            className="h-full w-full object-cover"
          />
        ) : (
          <span className="flex h-full items-center justify-center p-2 text-center text-sm font-bold">
            {primaryTitle(item)}
          </span>
        )}
        {owner && (
          <span
            className="absolute right-1.5 top-1.5 max-w-[80%] truncate rounded-full px-2 py-0.5 text-xs font-bold ring-1 ring-black/40"
            style={{ backgroundColor: owner.color ?? "#334155" }}
          >
            {owner.name}
          </span>
        )}
        <Progress item={item} />
      </span>
      {layout !== "poster" && (
        <span className="mt-1 block w-0 min-w-full">
          <span className="block truncate text-sm font-semibold">{primaryTitle(item)}</span>
          {secondary && <span className="block truncate text-xs text-slate-400">{secondary}</span>}
        </span>
      )}
    </button>
  );
}

function Row({ row, onSelect }: { row: DashboardRow; onSelect: (item: CatalogItem) => void }) {
  return (
    <section aria-label={row.title}>
      <h2 className="mb-2 text-base font-bold">{row.title}</h2>
      <div className="-mx-4 flex snap-x items-start scroll-px-4 gap-3 overflow-x-auto px-4 pb-1">
        {row.items.map((item) => (
          <Card
            // „Weiterschauen“ has a card per account for the same item.
            key={`${item.id}:${item.accounts?.map((a) => a.id).join() ?? ""}`}
            item={item}
            layout={row.layout}
            onPress={() => onSelect(item)}
          />
        ))}
      </div>
    </section>
  );
}

interface PlayOptions {
  resume?: boolean;
  profile?: string;
  confirm?: boolean;
}

function DetailSheet({
  client,
  item,
  filter,
  busy,
  onPlay,
  onClose,
}: {
  client: DaemonClient;
  item: CatalogItem;
  filter: string | null;
  busy: boolean;
  onPlay: (options: PlayOptions) => void;
  onClose: () => void;
}) {
  const only = item.accounts?.length === 1 ? item.accounts[0]?.id : undefined;
  const [picked, setPicked] = useState<string | null>(null);
  const wanted = picked ?? only ?? filter ?? undefined;
  const { detail } = useCatalogDetail(item.id, { client, ...(wanted ? { profile: wanted } : {}) });
  const shown = detail ?? item;
  const accounts = shown.accounts ?? item.accounts ?? [];
  // Without a choice the daemon decides; for Jellyfin its answer lists that account first.
  const as = wanted ?? (shown.provider === "jellyfin" ? accounts[0]?.id : undefined);
  const action = primaryAction(shown);
  const image = shown.images.backdrop ?? shown.images.thumb;
  const secondary = secondaryTitle(shown);
  const profile = wanted ? { profile: wanted } : {};

  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);

  return (
    <dialog
      ref={ref}
      aria-label={itemLabel(item)}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      className="m-0 mt-auto max-h-[88dvh] w-full max-w-none overflow-y-auto rounded-t-3xl bg-[#0b0d16] text-white ring-1 ring-white/10 backdrop:bg-black/70 sm:mx-auto sm:max-w-md"
    >
      {image && <img src={image.url} alt="" className="aspect-video w-full object-cover" />}
      <div className="flex flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-xl font-extrabold">{primaryTitle(shown)}</h2>
            {secondary && <p className="text-sm text-slate-300">{secondary}</p>}
          </div>
          <button
            type="button"
            aria-label="Schließen"
            onClick={onClose}
            className="rounded-full bg-white/10 p-2 active:bg-white/25"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>
        <p className="text-sm text-slate-400">{[...metaParts(shown), ...shown.badges.map(badgeLabel)].join(" · ")}</p>
        {action ? (
          <div className="flex flex-col gap-2">
            <Btn
              onPress={() => onPlay({ ...profile, ...(action.resume ? { resume: true } : {}) })}
              disabled={busy}
              className="!bg-indigo-600"
            >
              <Play className="h-5 w-5" aria-hidden="true" /> {action.label} auf dem TV
            </Btn>
            {shown.actions.includes("restart") && (
              <Btn onPress={() => onPlay({ ...profile, resume: false })} disabled={busy}>
                <RotateCcw className="h-5 w-5" aria-hidden="true" /> Von vorn
              </Btn>
            )}
          </div>
        ) : (
          <p className="text-sm text-slate-400">Dieser Eintrag lässt sich nicht direkt abspielen.</p>
        )}
        {accounts.length > 1 && (
          <fieldset aria-label="Abspielen als" className="min-w-0 flex flex-wrap gap-2">
            {accounts.map((account) => (
              <Btn
                key={account.id}
                onPress={() => setPicked(account.id)}
                pressed={account.id === as}
                className={`!py-2 text-sm ${account.id === as ? SELECTED : ""}`}
              >
                {account.name}
              </Btn>
            ))}
          </fieldset>
        )}
        <TrailerChoice client={client} item={item} />
        {shown.overview && <p className="whitespace-pre-line text-sm text-slate-300">{shown.overview}</p>}
      </div>
    </dialog>
  );
}

function CatalogPage({
  client,
  section,
  filter,
  onSelect,
}: {
  client: DaemonClient;
  section: CatalogSection;
  filter: string | null;
  onSelect: (item: CatalogItem) => void;
}) {
  const { rows, loading, error, refresh } = useCatalogSection(section, {
    client,
    ...(filter ? { profile: filter } : {}),
  });
  return (
    <>
      {error && (
        <div role="alert" className="flex items-center justify-between gap-3 rounded-2xl bg-red-800/70 p-3 text-sm">
          {error}
          <Btn onPress={refresh} className="!py-2 text-sm">
            Erneut versuchen
          </Btn>
        </div>
      )}
      {loading && (
        <p role="status" className="text-sm text-slate-400">
          Mediathek wird geladen …
        </p>
      )}
      {!loading && !error && rows.length === 0 && (
        <p className="text-sm text-slate-400">
          Hier gibt es noch nichts.
          {section === "live"
            ? " Melde dich unter „Konten“ bei Twitch an."
            : section !== "games" && " Verbinde unter „Konten“ ein Jellyfin-Konto."}
        </p>
      )}
      {rows.map((row) => (
        <Row key={`${row.provider}:${row.id}`} row={row} onSelect={onSelect} />
      ))}
    </>
  );
}

/** „Mediathek“: browse the rows of the TV's dashboard, start items on the TV, switch and add accounts. */
export function LibraryView({ client, state }: { client: DaemonClient; state: SystemState | null }) {
  const [tab, setTab] = useState<CatalogSection | "accounts">("home");
  const [filter, setFilter] = useState<string | null>(null);
  const [selected, setSelected] = useState<CatalogItem | null>(null);
  const [asking, setAsking] = useState<{ item: CatalogItem; confirmation: CatalogPlayConfirmation } | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ error: boolean; text: string } | null>(null);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // Steam rows ignore the filter for Jellyfin accounts and vice versa, so each page offers its own accounts.
  const profiles = state?.profiles;
  const people =
    tab === "games"
      ? (profiles?.steam_accounts ?? []).map((a) => ({ id: a.steam_id, name: a.persona }))
      : tab === "live"
        ? []
        : (profiles?.jellyfin_accounts ?? []).map((a) => ({ id: a.id, name: a.name }));
  const profile = people.some((p) => p.id === filter) ? filter : null;

  const play = (item: CatalogItem, options: PlayOptions): void => {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    playCatalogItem({ client, id: item.id, ...options })
      .then(
        (result) => {
          setSelected(null);
          if (result.confirmation?.kind === "steam_account") {
            setAsking({ item, confirmation: result.confirmation });
          } else {
            const started = `„${primaryTitle(item)}“ startet auf dem TV.`;
            setNotice({ error: false, text: result.message ?? started });
          }
        },
        (e: unknown) => {
          setSelected(null);
          setNotice({ error: true, text: `${primaryTitle(item)}: ${daemonErrorMessage(e)}` });
        },
      )
      .finally(() => setBusy(false));
  };

  return (
    <>
      <fieldset aria-label="Bereich" className="min-w-0 -mx-4 flex gap-2 overflow-x-auto px-4 py-0.5">
        {TABS.map(({ id, label }) => (
          <Btn
            key={id}
            onPress={() => setTab(id)}
            pressed={tab === id}
            className={`shrink-0 !py-2 text-sm ${tab === id ? SELECTED : ""}`}
          >
            {id === "accounts" && <UsersRound className="h-4 w-4" aria-hidden="true" />}
            {label}
          </Btn>
        ))}
      </fieldset>

      {notice && (
        <div
          role={notice.error ? "alert" : "status"}
          className={`flex items-center gap-3 rounded-2xl px-4 py-3 text-sm font-semibold ${notice.error ? "bg-red-700/80" : "bg-emerald-800/70"}`}
        >
          <Tv className="h-5 w-5 shrink-0" aria-hidden="true" /> {notice.text}
        </div>
      )}
      {asking && (
        <section aria-label="Steam-Konto wechseln?" className="rounded-2xl bg-white/10 p-4 text-sm">
          <p className="mb-3">
            „{primaryTitle(asking.item)}“ gehört zu <b>{asking.confirmation.persona}</b>. Steam wird dafür neu
            gestartet, das dauert etwa {asking.confirmation.eta_s} Sekunden.
          </p>
          <div className="grid grid-cols-2 gap-2">
            <Btn
              onPress={() => {
                setAsking(null);
                play(asking.item, { profile: asking.confirmation.steam_id, confirm: true });
              }}
              className="!bg-indigo-600"
            >
              Wechseln
            </Btn>
            <Btn onPress={() => setAsking(null)}>Abbrechen</Btn>
          </div>
        </section>
      )}

      {tab === "accounts" ? (
        <AccountsView client={client} state={state} />
      ) : (
        <>
          {people.length > 1 && (
            <fieldset aria-label="Konto filtern" className="min-w-0 flex flex-wrap gap-2">
              {[{ id: null, name: "Alle" }, ...people].map((person) => (
                <Btn
                  key={person.id ?? "all"}
                  onPress={() => setFilter(person.id)}
                  pressed={profile === person.id}
                  className={`!rounded-full !py-1.5 text-sm ${profile === person.id ? SELECTED : ""}`}
                >
                  {person.name}
                </Btn>
              ))}
            </fieldset>
          )}
          <CatalogPage client={client} section={tab} filter={profile} onSelect={setSelected} />
        </>
      )}
      {selected && (
        <DetailSheet
          client={client}
          item={selected}
          filter={selected.provider === "jellyfin" || tab === "games" ? profile : null}
          busy={busy}
          onPlay={(options) => play(selected, options)}
          onClose={() => setSelected(null)}
        />
      )}
    </>
  );
}
