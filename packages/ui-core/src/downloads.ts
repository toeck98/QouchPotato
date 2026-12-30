import {
  DOWNLOAD_PROGRESS_EVENT,
  type DownloadJob,
  type DownloadKind,
  type DownloadRetryResponse,
  type DownloadStatus,
  type DownloadsResponse,
  downloadProgressPayloadSchema,
} from "@qouchpotato/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import type { DaemonClient } from "./client.js";
import { daemonErrorMessage } from "./http.js";

/** Downloads of all kinds with their progress, for the bars and the „Wiederholen“ buttons of the UIs. */

export const DOWNLOADS_PATH = "/api/v1/downloads";
/** Removed jobs are not announced: the list is read again now and then. */
export const DOWNLOADS_POLL_MS = 10_000;

export const TRAILER_DOWNLOAD_KINDS: readonly DownloadKind[] = ["trailer_youtube", "trailer_jellyfin", "trailer_steam"];

export const DOWNLOAD_STATUS_LABELS: Readonly<Record<DownloadStatus, string>> = Object.freeze({
  queued: "Eingereiht",
  downloading: "Lädt",
  completed: "Fertig",
  failed: "Fehlgeschlagen",
  cancelled: "Abgebrochen",
});

const megabytes = (bytes: number): string =>
  `${(bytes / (1024 * 1024)).toLocaleString("de-DE", { maximumFractionDigits: 0 })} MB`;

/** Status, progress and failure of a job in one line. */
export function downloadDetail(job: DownloadJob): string {
  const label = DOWNLOAD_STATUS_LABELS[job.status];
  if (job.status === "failed") return job.error ? `${label}: ${job.error}` : label;
  if (job.status !== "downloading") return label;
  if (job.progressPct !== null) return `${label} · ${Math.round(job.progressPct)} %`;
  return job.bytesDownloaded ? `${label} · ${megabytes(job.bytesDownloaded)}` : `${label} …`;
}

/** What there is still something to see of: running, waiting and failed jobs of these kinds. */
export function openDownloads(jobs: readonly DownloadJob[], kinds: readonly DownloadKind[]): DownloadJob[] {
  return jobs.filter((job) => kinds.includes(job.kind) && job.status !== "completed" && job.status !== "cancelled");
}

/** Takes over the jobs of an answer or event; an older one never replaces a newer one. */
function merge(known: readonly DownloadJob[], next: readonly DownloadJob[]): DownloadJob[] {
  const byId = new Map(known.map((job) => [job.id, job]));
  for (const job of next) {
    const old = byId.get(job.id);
    if (!old || old.updatedAt <= job.updatedAt) byId.set(job.id, job);
  }
  return [...byId.values()];
}

export interface UseDownloads {
  jobs: readonly DownloadJob[];
  /** Why the last „Wiederholen“ did not work. */
  error: string | null;
  retry: (id: string) => void;
}

/** The download jobs, kept current by `EVENT download.progress`. A daemon without them has an empty list. */
export function useDownloads(client: DaemonClient): UseDownloads {
  const [jobs, setJobs] = useState<readonly DownloadJob[]>([]);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);

  const refresh = useCallback((): void => {
    client.http.get<DownloadsResponse>(DOWNLOADS_PATH).then(
      (body) => {
        if (!mounted.current || !Array.isArray(body?.jobs)) return;
        // The answer is complete: what it does not name is gone.
        setJobs((known) => {
          const listed = new Set(body.jobs.map((job) => job.id));
          return merge(
            known.filter((job) => listed.has(job.id)),
            body.jobs,
          );
        });
      },
      () => {},
    );
  }, [client]);

  useEffect(() => {
    mounted.current = true;
    refresh();
    const timer = setInterval(refresh, DOWNLOADS_POLL_MS);
    const off = client.onEvent((event) => {
      if (event.type !== "event" || event.name !== DOWNLOAD_PROGRESS_EVENT) return;
      const payload = downloadProgressPayloadSchema.safeParse(event.payload).data;
      if (payload) setJobs((known) => merge(known, payload.jobs));
    });
    return () => {
      mounted.current = false;
      clearInterval(timer);
      off();
    };
  }, [client, refresh]);

  const retry = useCallback(
    (id: string): void => {
      setError(null);
      client.http.post<DownloadRetryResponse>(`${DOWNLOADS_PATH}/${encodeURIComponent(id)}/retry`, {}).then(
        (body) => {
          if (mounted.current && body?.job) setJobs((known) => merge(known, [body.job]));
        },
        (e: unknown) => {
          if (mounted.current) setError(daemonErrorMessage(e));
          refresh();
        },
      );
    },
    [client, refresh],
  );

  return { jobs, error, retry };
}
