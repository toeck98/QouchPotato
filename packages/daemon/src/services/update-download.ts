import type { UpdateState, UpdateStatusDto, UpdateTriggerSource } from "@qouchpotato/protocol";
import type { DownloadRef, DownloadRegistry, DownloadRetry } from "./downloads.js";
import { UPDATE_REASONS } from "./update-service.js";

/**
 * Lists the self-update among the downloads, derived from its status alone. A version on the blocklist (failed or
 * rolled back after installing) is shown as failed and cannot be repeated.
 */

const RUNNING: ReadonlySet<UpdateState> = new Set(["downloading", "verifying", "installing"]);
const WAITING: ReadonlySet<UpdateState> = new Set(["waiting_idle", "deferred"]);
const BROKEN: ReadonlySet<UpdateState> = new Set(["failed", "rolled_back"]);

const downloadRef = (version: string): DownloadRef => ({
  id: `app_update:${version}`,
  kind: "app_update",
  title: `QouchPotato ${version}`,
});

export function trackUpdateDownload(
  downloads: DownloadRegistry,
  install: (source: UpdateTriggerSource) => Promise<unknown>,
): (status: UpdateStatusDto) => void {
  let version: string | null = null;
  /** The job is running or waiting according to the last status. */
  let active = false;
  const retry: DownloadRetry = ({ source }) => install(source);

  const fail = (status: UpdateStatusDto, reason: string | null): void => {
    if (version === null) return;
    const blocked = status.blocked_versions.includes(version);
    const possible = !blocked && status.can_install && status.latest_version === version;
    const error = blocked ? UPDATE_REASONS.blocklist : reason;
    downloads.set(downloadRef(version), { status: "failed", error }, possible ? retry : null);
  };

  const follow = (next: string): void => {
    if (version !== null && version !== next) downloads.remove(downloadRef(version).id);
    version = next;
  };

  return (status) => {
    const running = RUNNING.has(status.state);
    if (running || (status.install_pending && WAITING.has(status.state))) {
      // While an updater of an earlier daemon still runs, the release is not known yet.
      const target = status.latest_version ?? version;
      if (target === null) return;
      follow(target);
      downloads.set(downloadRef(target), {
        status: running ? "downloading" : "queued",
        progressPct: status.progress_pct,
      });
      active = true;
      return;
    }
    if (active) {
      active = false;
      if (BROKEN.has(status.state)) fail(status, status.reason);
      else if (version !== null) downloads.set(downloadRef(version), { status: "cancelled" });
      return;
    }
    // A run that failed before a restart of the daemon.
    const last = status.last_result;
    if (
      BROKEN.has(status.state) &&
      (last?.result === "failed" || last?.result === "rolled_back") &&
      last.to_version !== null &&
      last.to_version !== status.current_version &&
      version === null
    ) {
      version = last.to_version;
      fail(status, status.reason);
      return;
    }
    if (version === null) return;
    const job = downloads.get(downloadRef(version).id);
    if (job?.status !== "failed") return;
    // A newer release, or this one got installed after all.
    if (version === status.current_version || (status.latest_version ?? version) !== version) {
      downloads.remove(job.id);
      version = null;
    } else fail(status, job.error);
  };
}
