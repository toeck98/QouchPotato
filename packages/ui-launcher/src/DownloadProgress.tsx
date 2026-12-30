import {
  type DaemonClient,
  type DownloadJob,
  type DownloadKind,
  downloadDetail,
  openDownloads,
  useDownloads,
} from "@qouchpotato/ui-core";
import { Focusable } from "./Focusable";

/** Progress bar; `pct: null` = how far it is is unknown. */
export function ProgressBar({ pct, label }: { pct: number | null; label: string }) {
  return (
    <span
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      {...(pct === null ? {} : { "aria-valuenow": Math.round(pct) })}
      className="block h-[0.6rem] overflow-hidden rounded-full bg-white/10"
    >
      <span
        className={`block h-full rounded-full bg-indigo-400 ${pct === null ? "w-full animate-pulse opacity-60" : ""}`}
        style={pct === null ? undefined : { width: `${pct}%` }}
      />
    </span>
  );
}

export function RetryChip() {
  return (
    <span className="shrink-0 rounded-[0.8rem] bg-indigo-600/60 px-[1.2rem] py-[0.5rem] text-[1.2rem] font-semibold">
      Wiederholen
    </span>
  );
}

function DownloadRow({ job, focusKey, onRetry }: { job: DownloadJob; focusKey: string; onRetry: () => void }) {
  return (
    <Focusable
      focusKey={focusKey}
      onPress={() => job.retryable && onRetry()}
      className="flex items-center gap-[1.4rem] rounded-[1.2rem] bg-white/5 px-[1.8rem] py-[0.8rem]"
    >
      <span className="flex min-w-0 flex-1 flex-col gap-[0.4rem]">
        <span className="block truncate text-[1.35rem] font-bold">{job.title}</span>
        <span className="block truncate text-[1.1rem] text-slate-400">{downloadDetail(job)}</span>
        {job.status === "downloading" && <ProgressBar pct={job.progressPct} label={`Fortschritt ${job.title}`} />}
      </span>
      {job.retryable && <RetryChip />}
    </Focusable>
  );
}

/**
 * Running, waiting and failed downloads of some kinds; nothing at all if there are none. Every row takes the focus, OK
 * repeats a failed one. `name` keeps the focus keys of several lists apart.
 */
export function DownloadList({
  client,
  kinds,
  name,
  limit = 20,
}: {
  client: DaemonClient;
  kinds: readonly DownloadKind[];
  name: string;
  limit?: number;
}) {
  const { jobs, error, retry } = useDownloads(client);
  const open = openDownloads(jobs, kinds);
  if (open.length === 0 && !error) return null;
  return (
    <section aria-label="Downloads" className="flex flex-col gap-[0.5rem]">
      {error && (
        <p role="alert" className="rounded-[1.2rem] bg-red-800/80 px-[1.6rem] py-[0.9rem] text-[1.3rem]">
          {error}
        </p>
      )}
      <ul className="flex flex-col gap-[0.5rem]">
        {open.slice(0, limit).map((job) => (
          <li key={job.id}>
            <DownloadRow job={job} focusKey={`${name}_DL_${job.id}`} onRetry={() => retry(job.id)} />
          </li>
        ))}
      </ul>
      {open.length > limit && (
        <p className="px-[1.8rem] text-[1.2rem] text-slate-400">und {open.length - limit} weitere</p>
      )}
    </section>
  );
}
