import { useEffect, useState } from "react";
import { FocusContext, setFocus, useFocusable } from "@noriginmedia/norigin-spatial-navigation";
import { ArrowLeft, CircleCheck, CircleSlash, RefreshCw, Settings2, TriangleAlert } from "lucide-react";
import {
  type CapabilitiesResponse,
  type CapabilityStatus,
  capabilityRows,
  type DaemonClient,
  installModeLabel,
  useCapabilities,
} from "@qouchpotato/ui-core";
import { Focusable } from "./Focusable";
import { UpdatesSection } from "./UpdatesSection";

const BADGE: Record<CapabilityStatus, string> = {
  available: "bg-emerald-500/20 text-emerald-200 ring-emerald-400/40",
  limited: "bg-amber-500/20 text-amber-200 ring-amber-400/40",
  unavailable: "bg-white/10 text-slate-400 ring-white/15",
};

function StatusIcon({ status }: { status: CapabilityStatus }) {
  const cls = "h-[1.6rem] w-[1.6rem]";
  if (status === "available") return <CircleCheck className={cls} aria-hidden="true" />;
  if (status === "limited") return <TriangleAlert className={cls} aria-hidden="true" />;
  return <CircleSlash className={cls} aria-hidden="true" />;
}

export interface SystemPageProps {
  client: DaemonClient;
  onClose: () => void;
}

interface SystemInfo {
  capabilities: CapabilitiesResponse | null;
  error: Error | null;
  refreshing: boolean;
  refresh: () => Promise<void>;
}

/** Capabilities of the installation, probed again whenever the page opens. */
function useSystemInfo(client: DaemonClient): SystemInfo {
  const { capabilities, error } = useCapabilities(client);
  const [refreshing, setRefreshing] = useState(false);

  const refresh = async (): Promise<void> => {
    setRefreshing(true);
    try {
      await client.refreshCapabilities();
    } catch {
      /* the cached HELLO_ACK capabilities stay visible */
    } finally {
      setRefreshing(false);
    }
  };

  // Fresh probe whenever the page opens (the broker / helper may have come up since the connection started).
  useEffect(() => {
    void refresh();
  }, [client]);
  return { capabilities, error, refreshing, refresh };
}

function InstallInfo({ info: { capabilities, refreshing, refresh } }: { info: SystemInfo }) {
  return (
    <div className="flex items-center gap-[1.2rem]">
      <span
        data-testid="install-mode"
        className="rounded-full bg-white/10 px-[1.4rem] py-[0.7rem] text-[1.35rem] font-semibold ring-2 ring-white/15"
      >
        {installModeLabel(capabilities?.install_mode)}
        {capabilities?.version ? ` · v${capabilities.version}` : ""}
      </span>
      <Focusable
        focusKey="SYSTEM_REFRESH"
        onPress={() => void refresh()}
        label="Funktionen aktualisieren"
        className="flex items-center gap-[0.7rem] rounded-full bg-white/10 px-[1.5rem] py-[0.9rem] text-[1.4rem] font-semibold"
      >
        <RefreshCw className={`h-[1.6rem] w-[1.6rem] ${refreshing ? "animate-spin" : ""}`} /> Aktualisieren
      </Focusable>
    </div>
  );
}

function SystemSections({ client, info: { capabilities, error } }: { client: DaemonClient; info: SystemInfo }) {
  const rows = capabilityRows(capabilities);
  return (
    <>
      <UpdatesSection client={client} />
      <section aria-labelledby="system-features" className="flex flex-col gap-[1.2rem]">
        <h2 id="system-features" className="text-[1.9rem] font-bold">
          Funktionen
        </h2>
        {rows.length === 0 ? (
          <p className="text-[1.5rem] text-slate-400">
            {error
              ? "Funktionen konnten nicht geladen werden."
              : capabilities
                ? "Dieser Daemon meldet keine Funktionsdetails."
                : "Funktionen werden geladen …"}
          </p>
        ) : (
          <ul className="grid grid-cols-2 content-start gap-[1rem]">
            {rows.map((row) => (
              <li key={row.key}>
                <Focusable
                  focusKey={`SYSTEM_CAP_${row.key}`}
                  label={`${row.label}: ${row.statusLabel}${row.reason ? ` – ${row.reason}` : ""}`}
                  className="flex h-full items-start justify-between gap-[1.2rem] rounded-[1.4rem] bg-white/5 px-[1.6rem] py-[1.2rem] ring-1 ring-white/10"
                >
                  <div className="min-w-0">
                    <div className="text-[1.6rem] font-bold">{row.label}</div>
                    {row.reason && <div className="text-[1.2rem] leading-snug text-slate-400">{row.reason}</div>}
                  </div>
                  <span
                    data-status={row.status}
                    className={`inline-flex shrink-0 items-center gap-[0.5rem] rounded-full px-[1.1rem] py-[0.5rem] text-[1.2rem] font-semibold ring-2 ${BADGE[row.status]}`}
                  >
                    <StatusIcon status={row.status} /> {row.statusLabel}
                  </span>
                </Focusable>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

/** The same content without page header and „Zurück“ (tab of the settings). */
export function SystemContent({ client }: { client: DaemonClient }) {
  const info = useSystemInfo(client);
  return (
    <>
      <InstallInfo info={info} />
      <SystemSections client={client} info={info} />
    </>
  );
}

/**
 * System → Funktionen: what this installation can do (daemon `CapabilityProbe`), with install mode and the
 * reason for every limited / unavailable function. D-pad navigable: back, refresh and every row are focusable.
 */
export function SystemPage({ client, onClose }: SystemPageProps) {
  const info = useSystemInfo(client);
  const { ref, focusKey, focusSelf } = useFocusable<object, HTMLDivElement>({
    focusKey: "SYSTEM_PAGE",
    isFocusBoundary: true,
    focusBoundaryDirections: ["up", "down", "left", "right"],
    saveLastFocusedChild: false,
  });
  useEffect(() => {
    focusSelf();
    setFocus("SYSTEM_BACK");
  }, [focusSelf]);

  return (
    <FocusContext.Provider value={focusKey}>
      <div ref={ref} className="qp-page fixed inset-0 z-40 flex flex-col gap-[2rem] bg-[#05060a]">
        <header className="flex items-center justify-between gap-[1.5rem]">
          <div className="flex items-center gap-[1.4rem]">
            <Focusable
              focusKey="SYSTEM_BACK"
              onPress={onClose}
              label="Zurück"
              className="flex items-center gap-[0.7rem] rounded-full bg-white/10 px-[1.5rem] py-[0.9rem] text-[1.5rem] font-bold"
            >
              <ArrowLeft className="h-[1.8rem] w-[1.8rem]" /> Zurück
            </Focusable>
            <h1 className="flex items-center gap-[1rem] text-[2.6rem] font-black tracking-tight">
              <Settings2 className="h-[2.6rem] w-[2.6rem] text-indigo-300" /> System
            </h1>
          </div>
          <InstallInfo info={info} />
        </header>

        <div className="flex min-h-0 flex-1 flex-col gap-[2rem] overflow-y-auto">
          <SystemSections client={client} info={info} />
        </div>
      </div>
    </FocusContext.Provider>
  );
}
