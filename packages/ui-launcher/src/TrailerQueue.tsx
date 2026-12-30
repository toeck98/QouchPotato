import { useCallback, useEffect, useRef, useState } from "react";
import {
  type DaemonClient,
  daemonErrorMessage,
  fetchTrailerQueue,
  TRAILER_DOWNLOAD_KINDS,
  trailerDownloadId,
  trailerQueueDetail,
  useDownloads,
} from "@qouchpotato/ui-core";
import { ProgressBar, RetryChip } from "./DownloadProgress";
import { Focusable } from "./Focusable";

type Queue = Awaited<ReturnType<typeof fetchTrailerQueue>>;

const STATUS = {
  running: { label: "Lädt", className: "bg-indigo-600/70" },
  queued: { label: "Eingereiht", className: "bg-white/15" },
  waiting: { label: "Wartet", className: "bg-amber-600/50" },
  failed: { label: "Fehlgeschlagen", className: "bg-red-800/70" },
} as const;

/** The trailers that are still to be loaded. Read on demand; every row takes the focus so the D-pad can scroll. */
export function TrailerQueue({ client }: { client: DaemonClient }) {
  const [queue, setQueue] = useState<Queue | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  /** Only the answer of the latest request counts. */
  const latest = useRef(0);
  const downloads = useDownloads(client);
  const jobs = new Map(downloads.jobs.map((job) => [job.id, job]));
  /** Changes when a trailer starts, ends or fails: then the queue is different. */
  const progress = downloads.jobs
    .filter((job) => TRAILER_DOWNLOAD_KINDS.includes(job.kind))
    .map((job) => `${job.id}=${job.status}`)
    .sort()
    .join();

  const load = useCallback(
    (quiet = false): void => {
      const request = ++latest.current;
      if (!quiet) setLoading(true);
      fetchTrailerQueue(client).then(
        (result) => {
          if (request !== latest.current) return;
          setQueue(result);
          setError(null);
          setLoading(false);
        },
        (e: unknown) => {
          if (request !== latest.current) return;
          setError(daemonErrorMessage(e));
          setLoading(false);
        },
      );
    },
    [client],
  );

  useEffect(() => {
    load();
    return () => {
      latest.current++;
    };
  }, [load]);

  const seen = useRef("");
  useEffect(() => {
    if (seen.current === progress) return;
    // The first list of downloads tells nothing new about the queue that was just read.
    if (seen.current !== "") load(true);
    seen.current = progress;
  }, [progress, load]);

  const items = queue?.items ?? [];
  const counts = queue?.counts;
  const total = counts ? counts.running + counts.queued + counts.waiting + counts.failed : 0;
  const summary = counts
    ? `${counts.running} lädt · ${counts.queued} eingereiht · ${counts.waiting} wartet · ${counts.failed} fehlgeschlagen`
    : null;

  return (
    <section aria-label="Warteschlange" className="flex flex-col gap-[0.6rem]">
      <div className="flex items-center justify-between gap-[2rem] rounded-[1.4rem] bg-white/5 px-[1.8rem] py-[1.1rem] ring-1 ring-white/10">
        <div className="min-w-0">
          <h3 className="text-[1.5rem] font-bold">Warteschlange</h3>
          <p className="text-[1.15rem] leading-snug text-slate-400">
            {loading ? "Wird geladen …" : (summary ?? "Noch nicht geladen")}
          </p>
        </div>
        <Focusable
          focusKey="SET_TRAILER_QUEUE_REFRESH"
          onPress={() => load()}
          className="shrink-0 rounded-[1rem] bg-white/10 px-[1.2rem] py-[0.7rem] text-[1.3rem] font-semibold"
        >
          Aktualisieren
        </Focusable>
      </div>
      {downloads.error && (
        <p role="alert" className="rounded-[1.2rem] bg-red-800/80 px-[1.6rem] py-[0.9rem] text-[1.3rem]">
          {downloads.error}
        </p>
      )}
      {error && (
        <p role="alert" className="rounded-[1.2rem] bg-red-800/80 px-[1.6rem] py-[0.9rem] text-[1.3rem]">
          Warteschlange: {error}
        </p>
      )}
      {queue && total === 0 && !error && (
        <p className="px-[1.8rem] py-[0.6rem] text-[1.3rem] text-slate-400">
          {queue.enabled ? "Die Warteschlange ist leer." : "Trailer-Downloads sind abgeschaltet."}
        </p>
      )}
      {items.length > 0 && (
        <ul className="flex flex-col gap-[0.5rem]">
          {items.map((item) => {
            const job = jobs.get(trailerDownloadId(item.id));
            const title = item.season ? `${item.title} (Staffel ${item.season})` : item.title;
            return (
              <li key={item.id}>
                <Focusable
                  focusKey={`SET_TRAILER_QUEUE_${item.id}`}
                  onPress={() => job?.retryable && downloads.retry(job.id)}
                  className="flex items-center gap-[1.4rem] rounded-[1.2rem] bg-white/5 px-[1.8rem] py-[0.8rem]"
                >
                  <span
                    className={`w-[13rem] shrink-0 rounded-[0.8rem] py-[0.3rem] text-center text-[1.1rem] font-semibold ${STATUS[item.status].className}`}
                  >
                    {STATUS[item.status].label}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[1.35rem] font-bold">{title}</span>
                    <span className="block truncate text-[1.1rem] text-slate-400">{trailerQueueDetail(item)}</span>
                    {job?.status === "downloading" && (
                      <ProgressBar pct={job.progressPct} label={`Fortschritt ${title}`} />
                    )}
                  </span>
                  {job?.retryable && <RetryChip />}
                </Focusable>
              </li>
            );
          })}
        </ul>
      )}
      {total > items.length && (
        <p className="px-[1.8rem] text-[1.2rem] text-slate-400">und {total - items.length} weitere</p>
      )}
    </section>
  );
}
