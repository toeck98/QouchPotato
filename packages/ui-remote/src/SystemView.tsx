import { useEffect, useState } from "react";
import { CircleCheck, CircleSlash, RefreshCw, Settings2, TriangleAlert } from "lucide-react";
import {
  type CapabilityStatus,
  capabilityRows,
  type DaemonClient,
  installModeLabel,
  useCapabilities,
  type UseUpdates,
} from "@qouchpotato/ui-core";
import { PhotosSection } from "./Photos";
import { TrailersSection } from "./Trailers";
import type { SystemState } from "./types";
import { StandaloneUpdatesSection, UpdatesSection } from "./UpdatesSection";

const BADGE: Record<CapabilityStatus, string> = {
  available: "bg-emerald-500/20 text-emerald-200 ring-emerald-400/40",
  limited: "bg-amber-500/20 text-amber-200 ring-amber-400/40",
  unavailable: "bg-white/10 text-slate-400 ring-white/15",
};

function StatusIcon({ status }: { status: CapabilityStatus }) {
  if (status === "available") return <CircleCheck className="h-3.5 w-3.5" aria-hidden="true" />;
  if (status === "limited") return <TriangleAlert className="h-3.5 w-3.5" aria-hidden="true" />;
  return <CircleSlash className="h-3.5 w-3.5" aria-hidden="true" />;
}

/** System tab: compact „Funktionen“ card (daemon `CapabilityProbe`) with install mode and reasons. */
export function SystemView({
  client,
  updates,
  state = null,
}: {
  client: DaemonClient;
  updates?: UseUpdates;
  state?: SystemState | null;
}) {
  const { capabilities, error } = useCapabilities(client);
  const [refreshing, setRefreshing] = useState(false);

  const refresh = async (): Promise<void> => {
    setRefreshing(true);
    try {
      await client.refreshCapabilities();
    } catch {
      /* keep showing the cached capabilities */
    } finally {
      setRefreshing(false);
    }
  };
  // Fresh probe whenever the tab opens.
  useEffect(() => {
    void refresh();
  }, [client]);

  const rows = capabilityRows(capabilities);

  return (
    <>
      {updates ? <UpdatesSection client={client} updates={updates} /> : <StandaloneUpdatesSection client={client} />}
      <PhotosSection client={client} state={state} />
      <TrailersSection client={client} state={state} />
      <section aria-labelledby="remote-features" className="rounded-3xl bg-white/5 p-4 ring-1 ring-white/10">
        <div className="mb-3 flex items-center justify-between gap-2">
          <h2
            id="remote-features"
            className="flex items-center gap-2 text-sm font-bold uppercase tracking-wider text-slate-300"
          >
            <Settings2 className="h-4 w-4" /> Funktionen
          </h2>
          <button
            type="button"
            aria-label="Funktionen aktualisieren"
            onClick={() => void refresh()}
            className="rounded-full p-2 active:bg-white/20"
          >
            <RefreshCw className={`h-4 w-4 ${refreshing ? "animate-spin" : ""}`} aria-hidden="true" />
          </button>
        </div>
        <div data-testid="install-mode" className="mb-3 text-xs text-slate-400">
          Installation: <b className="text-slate-200">{installModeLabel(capabilities?.install_mode)}</b>
          {capabilities?.version ? ` · v${capabilities.version}` : ""}
        </div>
        {rows.length === 0 ? (
          <p className="text-sm text-slate-400">
            {error
              ? "Funktionen konnten nicht geladen werden."
              : capabilities
                ? "Dieser Daemon meldet keine Funktionsdetails."
                : "Funktionen werden geladen …"}
          </p>
        ) : (
          <ul className="flex flex-col divide-y divide-white/5">
            {rows.map((row) => (
              <li key={row.key} className="flex items-start justify-between gap-3 py-2">
                <div className="min-w-0">
                  <div className="text-sm font-semibold">{row.label}</div>
                  {row.reason && <div className="text-xs leading-snug text-slate-400">{row.reason}</div>}
                </div>
                <span
                  data-status={row.status}
                  className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs font-semibold ring-1 ${BADGE[row.status]}`}
                >
                  <StatusIcon status={row.status} /> {row.statusLabel}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}
