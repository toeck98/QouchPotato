import {
  type DaemonClient,
  type DownloadKind,
  downloadDetail,
  openDownloads,
  useDownloads,
} from "@qouchpotato/ui-core";
import { Btn } from "./ui";

/** Progress bar; `pct: null` = how far it is is unknown. */
export function ProgressBar({ pct, label }: { pct: number | null; label: string }) {
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      {...(pct === null ? {} : { "aria-valuenow": Math.round(pct) })}
      className="mt-1 h-1.5 overflow-hidden rounded-full bg-white/10"
    >
      <div
        className={`h-full bg-indigo-400 ${pct === null ? "w-full animate-pulse opacity-60" : ""}`}
        style={pct === null ? undefined : { width: `${pct}%` }}
      />
    </div>
  );
}

/** Running, waiting and failed downloads of some kinds; nothing at all if there are none. */
export function DownloadList({
  client,
  kinds,
  limit = 5,
}: {
  client: DaemonClient;
  kinds: readonly DownloadKind[];
  limit?: number;
}) {
  const { jobs, error, retry } = useDownloads(client);
  const open = openDownloads(jobs, kinds);
  if (open.length === 0 && !error) return null;
  return (
    <section aria-label="Downloads" className="mt-3 text-xs">
      <ul className="flex flex-col gap-2">
        {open.slice(0, limit).map((job) => (
          <li key={job.id} className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <p className="truncate font-semibold">{job.title}</p>
              <p className="truncate text-slate-400">{downloadDetail(job)}</p>
              {job.status === "downloading" && <ProgressBar pct={job.progressPct} label={`Fortschritt ${job.title}`} />}
            </div>
            {job.retryable && (
              <Btn onPress={() => retry(job.id)} className="shrink-0 !py-2 text-xs">
                Wiederholen
              </Btn>
            )}
          </li>
        ))}
      </ul>
      {open.length > limit && <p className="mt-1 text-slate-400">und {open.length - limit} weitere</p>}
      {error && (
        <p role="alert" className="mt-2 text-rose-300">
          {error}
        </p>
      )}
    </section>
  );
}
