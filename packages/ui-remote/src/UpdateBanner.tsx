import { useState } from "react";
import { ChevronDown, ChevronUp, Download, Loader2 } from "lucide-react";
import {
  type DaemonClient,
  hasAvailableUpdate,
  SafeMarkdown,
  useUpdateRestart,
  type UseUpdates,
} from "@qouchpotato/ui-core";
import { reloadForUpdate } from "./reload";

/** Banner while a newer release is available (expandable release notes, „Jetzt installieren“). */
export function UpdateBanner({ updates }: { updates: UseUpdates }) {
  const { status } = updates;
  const [expanded, setExpanded] = useState(false);
  if (!hasAvailableUpdate(status)) return null;
  return (
    <section
      aria-label="Update verfügbar"
      data-testid="update-banner"
      className="flex flex-col gap-2 rounded-2xl bg-indigo-500/15 p-3 text-sm ring-1 ring-indigo-400/40"
    >
      <div className="flex items-center gap-2 font-bold">
        <Download className="h-4 w-4 shrink-0 text-indigo-300" aria-hidden="true" />
        <span>Update verfügbar</span>
        <span data-testid="update-banner-versions" className="text-indigo-200">
          v{status.current_version} → v{status.latest_version}
        </span>
      </div>
      {updates.error && (
        <div role="alert" className="font-semibold text-amber-200">
          {updates.error}
        </div>
      )}
      <div className="flex gap-2">
        {status.release_notes && (
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
            className="flex flex-1 items-center justify-center gap-1 rounded-xl bg-white/10 px-3 py-2 font-semibold active:bg-white/25"
          >
            {expanded ? (
              <ChevronUp className="h-4 w-4" aria-hidden="true" />
            ) : (
              <ChevronDown className="h-4 w-4" aria-hidden="true" />
            )}
            Details
          </button>
        )}
        <button
          type="button"
          disabled={!status.can_install || updates.installing}
          onClick={() => void updates.install()}
          className="flex-1 rounded-xl bg-indigo-600 px-3 py-2 font-bold active:bg-indigo-400 disabled:opacity-40"
        >
          Jetzt installieren
        </button>
      </div>
      {expanded && status.release_notes && (
        <SafeMarkdown
          source={status.release_notes}
          className="max-h-64 overflow-y-auto rounded-xl bg-black/30 p-3 text-xs leading-relaxed text-slate-200"
        />
      )}
    </section>
  );
}

/**
 * Non-blocking banner after `BYE { reason: "update" }`: the remote keeps working visually, reconnects on its own
 * and – once the daemon runs the new version – activates the new service worker and reloads.
 */
export function UpdatingBanner({ client, pollMs }: { client: DaemonClient; pollMs?: number }) {
  const { restarting, targetVersion } = useUpdateRestart(client, {
    onReady: () => reloadForUpdate(),
    ...(pollMs ? { pollMs } : {}),
  });
  if (!restarting) return null;
  return (
    <div
      role="status"
      data-testid="updating-banner"
      className="flex items-center gap-2 rounded-2xl bg-amber-500/20 px-3 py-2 text-sm font-semibold text-amber-100 ring-1 ring-amber-400/40"
    >
      <Loader2 className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />
      Aktualisierung{targetVersion ? ` auf v${targetVersion}` : ""} läuft … Bitte warten.
    </div>
  );
}
