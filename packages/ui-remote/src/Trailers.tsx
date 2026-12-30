import { useCallback, useEffect, useState } from "react";
import { Clapperboard, Pause, Play, RefreshCw, Trash2 } from "lucide-react";
import {
  type CatalogItem,
  controlTrailers,
  type DaemonClient,
  daemonErrorMessage,
  fetchTrailerItem,
  overrideTrailer,
  TRAILER_DOWNLOAD_KINDS,
  type TrailerItemResponse,
  type TrailerSyncAction,
  trailerSyncLabel,
  trailerYoutubeNotice,
} from "@qouchpotato/ui-core";
import { DownloadList } from "./DownloadProgress";
import type { SystemState } from "./types";
import { Btn, INPUT, Section } from "./ui";

/** While a trailer is being loaded. */
const POLL_MS = 5000;

const SOURCES = { jellyfin: "Jellyfin", steam: "Steam", youtube: "YouTube" } as const;

function describe({ choice, status, source }: TrailerItemResponse): string {
  if (choice === "none") return "Kein Trailer (von dir festgelegt)";
  const from = source ? ` von ${SOURCES[source]}` : "";
  switch (status) {
    case "ready":
      return `Trailer${from}${choice === "video" ? " (von dir gewählt)" : ""}`;
    case "pending":
      return `Trailer${from} wird geladen`;
    case "unavailable":
      return choice === "video" ? "Dein Video lässt sich nicht laden" : "Kein Trailer gefunden";
    default:
      return "Trailer sind ausgeschaltet";
  }
}

/** Trailer of an item and „Falscher Trailer?“. Shows nothing with a daemon that has no trailers. */
export function TrailerChoice({ client, item }: { client: DaemonClient; item: CatalogItem }) {
  const itemId = item.id;
  const [info, setInfo] = useState<TrailerItemResponse | null>(null);
  const [open, setOpen] = useState(false);
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const pending = info?.status === "pending";
  useEffect(() => {
    const abort = new AbortController();
    const load = (): void =>
      void fetchTrailerItem(client, itemId, abort.signal).then(
        (next) => {
          if (!abort.signal.aborted) setInfo(next);
        },
        () => {},
      );
    if (!pending) load();
    const timer = pending ? window.setInterval(load, POLL_MS) : undefined;
    return () => {
      window.clearInterval(timer);
      abort.abort();
    };
  }, [client, itemId, pending]);

  const choose = (video: string | null | undefined): void => {
    setBusy(true);
    setError(null);
    overrideTrailer(client, itemId, video)
      .then(
        (next) => {
          setInfo(next);
          setOpen(false);
          setLink("");
        },
        (e: unknown) => setError(daemonErrorMessage(e)),
      )
      .finally(() => setBusy(false));
  };

  // The daemon answers `disabled` for everything that cannot have a trailer.
  if (!info?.status || (info.status === "disabled" && info.choice === "auto")) return null;
  return (
    <section aria-label="Trailer" className="rounded-2xl bg-white/5 p-3 text-sm">
      <div className="flex items-center justify-between gap-3">
        <span className="flex min-w-0 items-center gap-2 text-slate-300">
          <Clapperboard className="h-4 w-4 shrink-0" aria-hidden="true" /> {describe(info)}
        </span>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="shrink-0 rounded-full px-2 py-1 font-semibold text-indigo-300 active:bg-white/15"
        >
          Falscher Trailer?
        </button>
      </div>
      {open && (
        <form
          className="mt-3 flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (link.trim()) choose(link.trim());
          }}
        >
          <input
            type="text"
            inputMode="url"
            autoComplete="off"
            aria-label="YouTube-Link"
            placeholder="YouTube-Link einfügen"
            value={link}
            onChange={(e) => setLink(e.target.value)}
            className={INPUT}
          />
          <button
            type="submit"
            disabled={busy || !link.trim()}
            className="rounded-2xl bg-indigo-600 px-3 py-3 font-semibold disabled:opacity-40"
          >
            Diesen Trailer verwenden
          </button>
          <div className="flex gap-2">
            {info.choice !== "none" && (
              <Btn onPress={() => choose(null)} disabled={busy} className="flex-1 !py-2 text-sm">
                Kein Trailer
              </Btn>
            )}
            {info.choice !== "auto" && (
              <Btn onPress={() => choose(undefined)} disabled={busy} className="flex-1 !py-2 text-sm">
                Automatisch wählen
              </Btn>
            )}
          </div>
          {item.kind === "episode" && <p className="text-xs text-slate-400">Gilt für alle Folgen derselben Staffel.</p>}
        </form>
      )}
      {error && (
        <p role="alert" className="mt-2 text-rose-300">
          {error}
        </p>
      )}
    </section>
  );
}

const gigabytes = (mb: number): string => (mb / 1024).toLocaleString("de-DE", { maximumFractionDigits: 1 });

/** „Trailer“ card of the system tab. */
export function TrailersSection({ client, state }: { client: DaemonClient; state: SystemState | null }) {
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(
    (action: TrailerSyncAction): void => {
      setBusy(true);
      setError(null);
      setAsking(false);
      controlTrailers(client, action)
        .catch((e: unknown) => setError(daemonErrorMessage(e)))
        .finally(() => setBusy(false));
    },
    [client],
  );
  const trailers = state?.trailers;
  if (!trailers) return null;
  const notice = trailerYoutubeNotice(trailers);
  const paused = trailers.paused_reasons.includes("manual");
  const used = trailers.disk_budget_mb > 0 ? Math.min(100, (trailers.disk_used_mb / trailers.disk_budget_mb) * 100) : 0;
  return (
    <Section title="Trailer" icon={<Clapperboard className="h-4 w-4" aria-hidden="true" />}>
      <p className="text-sm font-semibold">{trailerSyncLabel(trailers)}</p>
      {notice && <p className="mt-1 text-xs text-amber-200">{notice}</p>}
      {trailers.phase !== "disabled" && (
        <p className="mt-1 text-xs text-slate-400">
          {trailers.ready} bereit · {trailers.queued} ausstehend · {trailers.failed} ohne Trailer
        </p>
      )}
      <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-white/10" aria-hidden="true">
        <div className="h-full bg-indigo-400" style={{ width: `${used}%` }} />
      </div>
      <p className="mt-1 text-xs text-slate-400">
        {gigabytes(trailers.disk_used_mb)} von {gigabytes(trailers.disk_budget_mb)} GB belegt
      </p>
      {trailers.phase !== "disabled" && <DownloadList client={client} kinds={TRAILER_DOWNLOAD_KINDS} />}
      {asking ? (
        <div className="mt-3 text-sm">
          <p className="mb-2">Alle geladenen Trailer löschen? Sie werden danach nach und nach neu geladen.</p>
          <div className="grid grid-cols-2 gap-2">
            <Btn onPress={() => run("clear")} disabled={busy} className="!bg-rose-700 !py-2 text-sm">
              Löschen
            </Btn>
            <Btn onPress={() => setAsking(false)} className="!py-2 text-sm">
              Abbrechen
            </Btn>
          </div>
        </div>
      ) : (
        <div className="mt-3 grid grid-cols-2 gap-2">
          {trailers.phase !== "disabled" && (
            <>
              <Btn onPress={() => run(paused ? "resume" : "pause")} disabled={busy} className="!py-2 text-sm">
                {paused ? (
                  <Play className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <Pause className="h-4 w-4" aria-hidden="true" />
                )}
                {paused ? "Fortsetzen" : "Anhalten"}
              </Btn>
              <Btn onPress={() => run("refresh")} disabled={busy} className="!py-2 text-sm">
                <RefreshCw className="h-4 w-4" aria-hidden="true" /> Jetzt prüfen
              </Btn>
            </>
          )}
          {trailers.disk_used_mb > 0 && (
            <Btn onPress={() => setAsking(true)} disabled={busy} className="col-span-2 !py-2 text-sm">
              <Trash2 className="h-4 w-4" aria-hidden="true" /> Cache leeren
            </Btn>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="mt-2 text-sm text-rose-300">
          {error}
        </p>
      )}
    </Section>
  );
}
