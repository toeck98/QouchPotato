import { type Ref, useEffect, useImperativeHandle, useRef, useState } from "react";
import { Film, Image, Lock, Wrench } from "lucide-react";
import {
  CACHE_ACTION_LABELS,
  CACHE_STATUS_LABELS,
  type CacheAction,
  type CacheCategory,
  cacheErrorLabel,
  type CacheFilter,
  type CacheItem,
  type CacheItemsResponse,
  type CacheSort,
  clearCache,
  type DaemonClient,
  daemonErrorMessage,
  fetchCacheItems,
  formatBytes,
  type JellyfinAccountSummary,
  runCacheAction,
} from "@qouchpotato/ui-core";
import { Focusable } from "./Focusable";
import { Choice, TextField } from "./settings-ui";
import { focusLater } from "./useRouter";

const SEARCH_DELAY_MS = 400;
const SEARCH_MAX = 200;

const SORTS: readonly { id: CacheSort; label: string }[] = [
  { id: "date", label: "Neueste" },
  { id: "size", label: "Größte" },
  { id: "last_accessed", label: "Zuletzt genutzt" },
];

const FILTERS: readonly { id: CacheFilter; label: string }[] = [
  { id: "all", label: "Alle" },
  { id: "failed", label: "Fehlgeschlagen" },
];

const SOURCE_LABELS: Readonly<Record<string, string>> = {
  jf: "Jellyfin",
  jellyfin: "Jellyfin",
  steam: "Steam",
  youtube: "YouTube",
};

const BUTTON = "rounded-[1rem] bg-white/10 px-[1.2rem] py-[0.6rem] text-[1.3rem] font-semibold";
const DANGER = "rounded-[1rem] bg-rose-600/40 px-[1.2rem] py-[0.6rem] text-[1.3rem] font-semibold";
const ALERT = "rounded-[1.2rem] bg-red-800/80 px-[1.6rem] py-[0.9rem] text-[1.3rem]";

const itemKey = (key: string): string => `CACHE_ITEM_${key}`;

const when = (iso: string | null): string =>
  iso ? new Date(iso).toLocaleString("de-DE", { dateStyle: "short", timeStyle: "short" }) : "–";

/** Tools have their name as title, `source` is their version. */
const sourceOf = (item: CacheItem): string | null => {
  if (!item.source) return null;
  return item.category === "tools" ? `Version ${item.source}` : (SOURCE_LABELS[item.source] ?? item.source);
};

const sizeOf = (item: CacheItem): string =>
  item.category === "tools" && item.bytes === 0 ? "nicht installiert" : formatBytes(item.bytes);

/** The picture of an entry, or a placeholder if there is none (or it cannot be loaded). */
function Preview({
  src,
  category,
  alt,
  className,
}: {
  src: string | null;
  category: CacheCategory;
  alt: string;
  className: string;
}) {
  const [broken, setBroken] = useState<string | null>(null);
  if (!src || broken === src) {
    const Icon = category === "tools" ? Wrench : category === "trailers" ? Film : Image;
    return (
      <span
        role="img"
        aria-label="Keine Vorschau"
        className={`flex shrink-0 items-center justify-center rounded-[0.8rem] bg-white/5 ${className}`}
      >
        <Icon className="h-[40%] w-[40%] text-slate-500" aria-hidden="true" />
      </span>
    );
  }
  return (
    <img
      src={src}
      alt={alt}
      loading="lazy"
      decoding="async"
      onError={() => setBroken(src)}
      className={`shrink-0 rounded-[0.8rem] bg-white/5 object-contain ${className}`}
    />
  );
}

function ItemRow({ item, src, onPress }: { item: CacheItem; src: string | null; onPress: () => void }) {
  const meta = [
    sourceOf(item),
    sizeOf(item),
    item.created_at ? when(item.created_at) : null,
    item.error ? `Fehlgeschlagen: ${cacheErrorLabel(item.error)}` : null,
  ]
    .filter((part) => part !== null)
    .join(" · ");
  return (
    <Focusable
      focusKey={itemKey(item.key)}
      onPress={onPress}
      className="flex items-center gap-[1.4rem] rounded-[1.2rem] bg-white/5 px-[1.2rem] py-[0.6rem]"
    >
      <Preview src={src} category={item.category} alt="" className="h-[4rem] w-[7rem]" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[1.35rem] font-bold">{item.title ?? "Ohne Titel"}</span>
        <span className="block truncate text-[1.1rem] text-slate-400">{meta}</span>
      </span>
      {item.protected && <Lock role="img" aria-label="PIN-geschützt" className="h-[1.6rem] w-[1.6rem] shrink-0" />}
    </Focusable>
  );
}

function Detail({
  item,
  src,
  accounts,
  busy,
  onAction,
  onBack,
}: {
  item: CacheItem;
  src: string | null;
  accounts: readonly JellyfinAccountSummary[];
  busy: boolean;
  onAction: (action: CacheAction) => void;
  onBack: () => void;
}) {
  const names = item.profile_ids.map((id) => accounts.find((a) => a.id === id)?.name ?? id);
  const facts: [string, string | null][] = [
    ["Quelle", sourceOf(item)],
    ["Adresse", item.source_url],
    ["Größe", sizeOf(item)],
    ["Gespeichert", when(item.created_at)],
    ["Zuletzt genutzt", when(item.last_accessed_at)],
    ["Format", item.mime_type],
    ["Konten", names.join(", ") || null],
    ["Schutz", item.protected ? "Nur Konten mit PIN" : null],
    ["Fehler", item.error ? cacheErrorLabel(item.error) : null],
  ];
  return (
    <section aria-label="Details" className="flex min-h-0 flex-1 flex-col gap-[1.2rem] overflow-y-auto p-[0.8rem]">
      <div className="flex gap-[2.4rem]">
        <Preview
          src={src}
          category={item.category}
          alt={`Vorschau ${item.title ?? "ohne Titel"}`}
          className="h-[24rem] w-[40rem]"
        />
        <div className="min-w-0 flex-1">
          <h2 className="text-[2rem] font-bold">{item.title ?? "Ohne Titel"}</h2>
          <dl className="mt-[0.8rem] grid grid-cols-[auto_1fr] gap-x-[1.6rem] gap-y-[0.4rem] text-[1.3rem]">
            {facts.map(
              ([label, value]) =>
                value !== null && (
                  <div key={label} className="contents">
                    <dt className="text-slate-400">{label}</dt>
                    <dd className="min-w-0 break-words">{value}</dd>
                  </div>
                ),
            )}
          </dl>
        </div>
      </div>
      <div className="flex flex-wrap gap-[0.8rem]">
        <Focusable focusKey="CACHE_DETAIL_BACK" onPress={onBack} className={BUTTON}>
          Zur Liste
        </Focusable>
        {item.actions.map((action) => (
          <Focusable
            key={action}
            focusKey={`CACHE_ACTION_${action}`}
            onPress={() => onAction(action)}
            disabled={busy}
            className={action === "refresh" ? BUTTON : DANGER}
          >
            {CACHE_ACTION_LABELS[action]}
          </Focusable>
        ))}
      </div>
    </section>
  );
}

export interface CacheControls {
  /** BACK inside the browser; `false` if there is nothing left to close but the submenu itself. */
  back: () => boolean;
}

export interface CacheBrowserProps {
  client: DaemonClient;
  category: CacheCategory;
  accounts?: readonly JellyfinAccountSummary[] | undefined;
  ref?: Ref<CacheControls> | undefined;
}

/** The entries of one category: search, sort and filter them, look at one and delete or reload it. */
export function CacheBrowser({ client, category, accounts = [], ref }: CacheBrowserProps) {
  const [text, setText] = useState("");
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<CacheSort>("date");
  const [filter, setFilter] = useState<CacheFilter>("all");
  const [offset, setOffset] = useState(0);
  /** Counted up to read the same page again. */
  const [reload, setReload] = useState(0);
  const [data, setData] = useState<CacheItemsResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selected, setSelected] = useState<CacheItem | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  /** A picture that was loaded again must not come from the browser's cache. */
  const [revision, setRevision] = useState(0);
  const running = useRef(false);
  /** Focused once the list has been read again, because the entry that had the focus is gone. */
  const pendingFocus = useRef<string | null>(null);

  useEffect(() => {
    let stale = false;
    fetchCacheItems(client, category, { offset, search, sort, filter }).then(
      (page) => {
        if (stale) return;
        // The last entry of the last page was deleted: show the one before.
        if (page.items.length === 0 && page.offset > 0) {
          setOffset(Math.max(0, Math.ceil(page.total / page.limit) - 1) * page.limit);
          return;
        }
        setData(page);
        setLoadError(null);
        setSelected((known) => known && (page.items.find((item) => item.key === known.key) ?? known));
      },
      (e: unknown) => {
        if (!stale) setLoadError(daemonErrorMessage(e));
      },
    );
    return () => {
      stale = true;
    };
  }, [client, category, offset, search, sort, filter, reload]);

  useEffect(() => {
    const key = pendingFocus.current;
    if (!data || key === null) return;
    pendingFocus.current = null;
    focusLater(key, "CACHE_CLOSE");
  }, [data]);

  const applySearch = (value: string): void => {
    const next = value.trim().slice(0, SEARCH_MAX);
    if (next === search) return;
    setSearch(next);
    setOffset(0);
  };
  const apply = useRef(applySearch);
  apply.current = applySearch;
  useEffect(() => {
    const timer = window.setTimeout(() => apply.current(text), SEARCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [text]);

  const openDetail = (item: CacheItem): void => {
    setNotice(null);
    setActionError(null);
    setConfirming(false);
    setSelected(item);
    focusLater("CACHE_DETAIL_BACK");
  };
  const closeDetail = (): void => {
    if (!selected) return;
    setSelected(null);
    focusLater(itemKey(selected.key), "CACHE_CLOSE");
  };
  const askClear = (): void => {
    setNotice(null);
    setActionError(null);
    setConfirming(true);
    // Not on the button that deletes.
    focusLater("CACHE_CLEAR_CANCEL");
  };
  const cancelClear = (): void => {
    setConfirming(false);
    focusLater("CACHE_CLEAR", "CACHE_CLOSE");
  };

  useImperativeHandle(ref, () => ({
    back: () => {
      if (selected) closeDetail();
      else if (confirming) cancelClear();
      else return false;
      return true;
    },
  }));

  /** One change at a time; the list is read again afterwards, also if it failed. */
  const change = (work: () => Promise<void>): void => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setNotice(null);
    setActionError(null);
    work()
      .catch((e: unknown) => setActionError(daemonErrorMessage(e)))
      .finally(() => {
        running.current = false;
        setBusy(false);
        setReload((n) => n + 1);
      });
  };

  const act = (item: CacheItem, action: CacheAction): void =>
    change(async () => {
      const { status } = await runCacheAction(client, category, item.key, action);
      setNotice(CACHE_STATUS_LABELS[status]);
      // A trailer that is loaded again has no file for the moment either.
      if (status === "deleted" || status === "blocked" || (status === "refreshing" && category === "trailers")) {
        const items = data?.items ?? [];
        const at = items.findIndex((other) => other.key === item.key);
        const neighbour = items[at + 1] ?? items[at - 1];
        pendingFocus.current = neighbour ? itemKey(neighbour.key) : "CACHE_CLOSE";
        setSelected(null);
      } else {
        setRevision((n) => n + 1);
      }
    });

  const clear = (): void =>
    change(async () => {
      cancelClear();
      const { removed } = await clearCache(client, category);
      setNotice(`${removed.toLocaleString("de-DE")} ${removed === 1 ? "Datei" : "Dateien"} gelöscht.`);
      setOffset(0);
    });

  const srcOf = (item: CacheItem): string | null =>
    item.preview_url ? client.http.url(`${item.preview_url}${revision ? `&r=${revision}` : ""}`) : null;

  const items = data?.items ?? [];
  const pages = data ? Math.max(1, Math.ceil(data.total / data.limit)) : 1;
  const page = data ? Math.floor(data.offset / data.limit) + 1 : 1;

  return (
    <>
      {loadError && (
        <p role="alert" className={ALERT}>
          {loadError}
        </p>
      )}
      {actionError && (
        <p role="alert" className={ALERT}>
          {actionError}
        </p>
      )}
      {notice && (
        <p role="status" className="rounded-[1.2rem] bg-white/10 px-[1.6rem] py-[0.9rem] text-[1.3rem]">
          {notice}
        </p>
      )}
      {selected ? (
        <Detail
          item={selected}
          src={srcOf(selected)}
          accounts={accounts}
          busy={busy}
          onAction={(action) => act(selected, action)}
          onBack={closeDetail}
        />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-[0.8rem] px-[0.8rem]">
            <TextField
              focusKey="CACHE_SEARCH"
              label="Suche"
              placeholder="Suchen …"
              value={text}
              onChange={setText}
              onSubmit={() => applySearch(text)}
            />
            <Choice
              name="CACHE_SORT"
              value={sort}
              options={SORTS}
              onChange={(next) => {
                setSort(next);
                setOffset(0);
              }}
            />
            <span className="w-[1.2rem]" />
            <Choice
              name="CACHE_FILTER"
              value={filter}
              options={FILTERS}
              onChange={(next) => {
                setFilter(next);
                setOffset(0);
              }}
            />
            <span className="ml-auto" />
            <Focusable focusKey="CACHE_REFRESH" onPress={() => setReload((n) => n + 1)} className={BUTTON}>
              Aktualisieren
            </Focusable>
            {category !== "tools" && (
              <Focusable focusKey="CACHE_CLEAR" onPress={askClear} disabled={busy} className={DANGER}>
                Kategorie leeren
              </Focusable>
            )}
          </div>
          {confirming && (
            <section
              aria-label="Kategorie leeren"
              className="flex items-center justify-between gap-[2rem] rounded-[1.4rem] bg-rose-950/80 px-[1.8rem] py-[1.1rem]"
            >
              <p className="text-[1.4rem]">
                Wirklich alles in dieser Kategorie löschen? Das gilt unabhängig von Suche und Filter, auch für
                ausgeblendete Einträge.
              </p>
              <div className="flex shrink-0 gap-[0.8rem]">
                <Focusable focusKey="CACHE_CLEAR_CANCEL" onPress={cancelClear} className={BUTTON}>
                  Abbrechen
                </Focusable>
                <Focusable focusKey="CACHE_CLEAR_CONFIRM" onPress={clear} className={DANGER}>
                  Ja, alles löschen
                </Focusable>
              </div>
            </section>
          )}
          <p className="px-[0.8rem] text-[1.2rem] text-slate-400">
            {!data
              ? !loadError && "Wird geladen …"
              : [
                  `${data.total.toLocaleString("de-DE")} ${data.total === 1 ? "Eintrag" : "Einträge"}`,
                  data.hidden > 0 ? `${data.hidden} ausgeblendet (PIN-geschützt)` : null,
                ]
                  .filter((part) => part !== null)
                  .join(" · ")}
          </p>
          <ul className="flex min-h-0 flex-1 flex-col gap-[0.5rem] overflow-y-auto p-[0.8rem]">
            {items.map((item) => (
              <li key={item.key}>
                <ItemRow item={item} src={srcOf(item)} onPress={() => openDetail(item)} />
              </li>
            ))}
          </ul>
          {pages > 1 && data && (
            <nav aria-label="Seiten" className="flex items-center justify-center gap-[1.2rem]">
              <Focusable
                focusKey="CACHE_PREV"
                onPress={() => setOffset(Math.max(0, data.offset - data.limit))}
                disabled={page <= 1}
                className={BUTTON}
              >
                Vorherige Seite
              </Focusable>
              <span className="text-[1.3rem] tabular-nums">
                Seite {page} von {pages}
              </span>
              <Focusable
                focusKey="CACHE_NEXT"
                onPress={() => setOffset(data.offset + data.limit)}
                disabled={page >= pages}
                className={BUTTON}
              >
                Nächste Seite
              </Focusable>
            </nav>
          )}
        </>
      )}
    </>
  );
}
