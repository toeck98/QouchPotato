import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import {
  CACHE_CATEGORY_LABELS,
  type CacheCategory,
  type CacheCategorySummary,
  type DaemonClient,
  daemonErrorMessage,
  DOWNLOAD_KINDS,
  fetchCacheItems,
  fetchCacheOverview,
  formatBytes,
  openDownloads,
  reloadImages,
  type Settings,
  useDownloads,
  type UseSettings,
} from "@qouchpotato/ui-core";
import type { CacheView } from "./CachePage";
import { Focusable } from "./Focusable";
import { backdropLoader } from "./imageLoader";
import { Choice, ON_OFF, SettingRow, SettingsMissing, Stepper } from "./settings-ui";

/** Categories whose entries may belong to PIN protected accounts. */
const PROTECTABLE: readonly CacheCategory[] = ["trailers", "jellyfin_images", "other_images"];

const JELLYFIN_CACHE_DEFAULT_GB = 2;
/** Sizes to choose from; the daemon accepts 0.5 to 50. */
const JELLYFIN_CACHE_SIZES_GB = [0.5, 1, 2, 5, 10, 20, 50];

/** The opt-in cache of the Jellyfin images. */
function JellyfinImageCacheRows({ store }: { store: UseSettings }) {
  const cache = store.settings?.cache;
  const enabled = cache?.jellyfin_image_cache_enabled === true;
  const size = cache?.jellyfin_image_cache_max_gb ?? JELLYFIN_CACHE_DEFAULT_GB;
  const save = (patch: Partial<Settings["cache"]>): void => void store.save({ cache: patch });
  // A size set elsewhere is shown as well.
  const sizes = [...new Set([...JELLYFIN_CACHE_SIZES_GB, size])].sort((a, b) => a - b);
  return (
    <>
      <SettingRow
        title="Jellyfin-Bilder cachen (Opt-In)"
        description="Poster und Hintergründe werden auf diesem PC gespeichert und im Leerlauf vorab geladen. Das zeigt sie schneller an, ersetzt aber nicht den Jellyfin-Server."
      >
        <Choice
          name="SET_CACHE_JELLYFIN"
          value={enabled ? "on" : "off"}
          options={ON_OFF}
          onChange={(value) => save({ jellyfin_image_cache_enabled: value === "on" })}
        />
      </SettingRow>
      {enabled && (
        <>
          <SettingRow
            title="Größe für Jellyfin-Bilder"
            description="Höchstens so viele GB, zusätzlich zu den anderen Bildern. Standard: 2 GB."
          >
            <Choice
              name="SET_CACHE_JELLYFIN_SIZE"
              value={String(size)}
              options={sizes.map((gb) => ({ id: String(gb), label: gb.toLocaleString("de-DE") }))}
              onChange={(value) => save({ jellyfin_image_cache_max_gb: Number(value) })}
            />
          </SettingRow>
          <SettingRow
            title="Smarter Vorab-Download"
            description="Lädt auch die Bilder der nächsten Folge und des nächsten Films einer Reihe."
          >
            <Choice
              name="SET_CACHE_JELLYFIN_NEXT"
              value={cache?.jellyfin_image_cache_smart_next === true ? "on" : "off"}
              options={ON_OFF}
              onChange={(value) => save({ jellyfin_image_cache_smart_next: value === "on" })}
            />
          </SettingRow>
        </>
      )}
    </>
  );
}

/** For artwork that does not show up, mostly backdrops of shows. */
function ImageReload({ client, onDone }: { client: DaemonClient; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const reload = (): void => {
    setBusy(true);
    setResult("Wird nachgeladen …");
    reloadImages(client)
      .then(
        ({ removed }) => {
          backdropLoader.reset();
          setResult(`Erledigt: ${removed} Bilder aus dem Zwischenspeicher entfernt, sie werden neu geladen.`);
          onDone();
        },
        (e: unknown) => setResult(`Fehlgeschlagen: ${daemonErrorMessage(e)}`),
      )
      .finally(() => setBusy(false));
  };
  return (
    <SettingRow title="Bilder" description={result ?? "Falls Hintergrundbilder von Serien oder Filmen fehlen."}>
      <Focusable
        focusKey="SET_IMAGES_RELOAD"
        onPress={reload}
        disabled={busy}
        className="rounded-[1rem] bg-white/10 px-[1.2rem] py-[0.7rem] text-[1.3rem] font-semibold"
      >
        Hintergrundbilder nachladen
      </Focusable>
    </SettingRow>
  );
}

/** A row that leads into a submenu. */
function MenuEntry({
  focusKey,
  title,
  description,
  onPress,
}: {
  focusKey: string;
  title: string;
  description: string;
  onPress: () => void;
}) {
  return (
    <Focusable
      focusKey={focusKey}
      onPress={onPress}
      className="flex items-center justify-between gap-[2rem] rounded-[1.4rem] bg-white/5 px-[1.8rem] py-[1.1rem] ring-1 ring-white/10"
    >
      <span className="min-w-0">
        <span className="block text-[1.5rem] font-bold">{title}</span>
        <span className="block text-[1.15rem] leading-snug text-slate-400">{description}</span>
      </span>
      <ChevronRight className="h-[2rem] w-[2rem] shrink-0 text-slate-400" aria-hidden="true" />
    </Focusable>
  );
}

function categoryDescription(summary: CacheCategorySummary | undefined, hidden: number): string {
  if (!summary) return "–";
  const { count, bytes, failed, limit_bytes, shared_limit, retention_days } = summary;
  return [
    `${count.toLocaleString("de-DE")} ${count === 1 ? "Eintrag" : "Einträge"}`,
    formatBytes(bytes),
    failed > 0 ? `${failed} fehlgeschlagen` : null,
    hidden > 0 ? `${hidden} ausgeblendet (PIN-geschützt)` : null,
    limit_bytes === null
      ? null
      : shared_limit
        ? `gemeinsames Limit für Bilder: ${formatBytes(limit_bytes)}`
        : `höchstens ${formatBytes(limit_bytes)}`,
    retention_days === null ? null : `${retention_days} Tage Aufbewahrung`,
  ]
    .filter((part) => part !== null)
    .join(" · ");
}

interface Overview {
  categories: readonly CacheCategorySummary[];
  /** Entries left out because of a PIN, per category. */
  hidden: Partial<Record<CacheCategory, number>>;
}

async function readOverview(client: DaemonClient, showProtected: boolean): Promise<Overview> {
  const { categories } = await fetchCacheOverview(client);
  const hidden: Overview["hidden"] = {};
  // Only the item lists say how much they leave out.
  const ask = showProtected ? [] : categories.filter((c) => PROTECTABLE.includes(c.category) && c.count + c.failed > 0);
  await Promise.all(
    ask.map(async ({ category }) => {
      const page = await fetchCacheItems(client, category, { limit: 1 }).catch(() => null);
      if (page) hidden[category] = page.hidden;
    }),
  );
  return { categories, hidden };
}

export interface CacheSettingsProps {
  client: DaemonClient;
  store: UseSettings;
  onOpen: (view: CacheView) => void;
  /** A submenu lies on top: what it changes is read once it is closed. */
  covered: boolean;
}

/** „Einstellungen → Cache“: limits of the cache, the downloads and what is stored in which category. */
export function CacheSettings({ client, store, onOpen, covered }: CacheSettingsProps) {
  const trailers = store.settings?.trailers;
  const showProtected = store.settings?.cache?.show_protected_in_cache === true;
  const save = (patch: Partial<Settings["trailers"]>): void => void store.save({ trailers: patch });
  const [overview, setOverview] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { jobs } = useDownloads(client);
  const open = openDownloads(jobs, DOWNLOAD_KINDS);
  const failed = open.filter((job) => job.status === "failed").length;

  /** Only the answer of the latest request counts. */
  const latest = useRef(0);
  const load = useCallback((): void => {
    const request = ++latest.current;
    readOverview(client, showProtected).then(
      (next) => {
        if (request !== latest.current) return;
        setOverview(next);
        setError(null);
      },
      (e: unknown) => {
        if (request === latest.current) setError(daemonErrorMessage(e));
      },
    );
  }, [client, showProtected]);

  // Again after every saved change: limits, retention and what is hidden come from the settings.
  const settled = !store.saving && !store.loading;
  useEffect(() => {
    if (settled && !covered) load();
  }, [settled, covered, load]);

  return (
    <>
      {trailers ? (
        <>
          <SettingRow title="Speicherplatz für Trailer" description="So viel belegen geladene Trailer höchstens.">
            <Stepper
              name="SET_TRAILER_CACHE"
              label="Speicherplatz"
              value={trailers.max_cache_gb}
              unit="GB"
              min={10}
              max={500}
              step={10}
              onChange={(max_cache_gb) => save({ max_cache_gb })}
            />
          </SettingRow>
          <SettingRow
            title="Frei lassen"
            description="Ist auf dem Laufwerk weniger frei, werden keine Trailer geladen."
          >
            <Stepper
              name="SET_TRAILER_MIN_FREE"
              label="Frei lassen"
              value={trailers.min_free_gb}
              unit="GB"
              min={10}
              max={500}
              step={10}
              onChange={(min_free_gb) => save({ min_free_gb })}
            />
          </SettingRow>
          <SettingRow
            title="Aufbewahrung"
            description="So lange bleibt ein Trailer, nachdem sein Titel von der Startseite verschwunden ist."
          >
            <Stepper
              name="SET_TRAILER_RETENTION"
              label="Aufbewahrung"
              value={trailers.retention_days}
              unit="Tage"
              min={1}
              max={365}
              onChange={(retention_days) => save({ retention_days })}
            />
          </SettingRow>
          <SettingRow
            title="PIN-geschützte Konten"
            description="Ob Titel und Vorschauen von Konten mit PIN in den Listen erscheinen."
          >
            <Choice
              name="SET_CACHE_PROTECTED"
              value={showProtected ? "show" : "hide"}
              options={[
                { id: "hide", label: "Ausblenden" },
                { id: "show", label: "Anzeigen" },
              ]}
              onChange={(value) => void store.save({ cache: { show_protected_in_cache: value === "show" } })}
            />
          </SettingRow>
          <JellyfinImageCacheRows store={store} />
        </>
      ) : (
        <SettingsMissing store={store} />
      )}
      <ImageReload client={client} onDone={load} />
      <MenuEntry
        focusKey="CACHE_DOWNLOADS"
        title="Downloads / Warteschlange"
        description={
          open.length > 0
            ? `${open.length - failed} laufend oder wartend · ${failed} fehlgeschlagen`
            : "Was noch geladen wird und was nicht geklappt hat."
        }
        onPress={() => onOpen({ kind: "downloads" })}
      />
      <h3 className="px-[0.4rem] pt-[0.8rem] text-[1.6rem] font-bold">Gespeichert</h3>
      {error && (
        <p role="alert" className="rounded-[1.2rem] bg-red-800/80 px-[1.6rem] py-[0.9rem] text-[1.3rem]">
          Cache: {error}
        </p>
      )}
      {!overview && !error && <p className="text-[1.3rem] text-slate-400">Wird geladen …</p>}
      {overview?.categories.map((summary) => (
        <MenuEntry
          key={summary.category}
          focusKey={`CACHE_CATEGORY_${summary.category}`}
          title={CACHE_CATEGORY_LABELS[summary.category]}
          description={categoryDescription(summary, overview.hidden[summary.category] ?? 0)}
          onPress={() => onOpen({ kind: "category", category: summary.category })}
        />
      ))}
    </>
  );
}
