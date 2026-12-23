import { type DaemonClient, useUpdateRestart } from "@qouchpotato/ui-core";
import { Loader2 } from "lucide-react";
import { reloadPage } from "./reload";

/**
 * Fullscreen „Aktualisierung läuft“ screen after `BYE { reason: "update" }`: the daemon is being replaced. The
 * shared watcher keeps probing the daemon and reloads the launcher once it is back with a different version.
 */
export function UpdateOverlay({ client, pollMs }: { client: DaemonClient; pollMs?: number }) {
  const { restarting, targetVersion } = useUpdateRestart(client, {
    onReady: () => reloadPage(),
    ...(pollMs ? { pollMs } : {}),
  });
  if (!restarting) return null;
  return (
    <div
      role="alert"
      data-testid="update-overlay"
      className="fixed inset-0 z-[70] flex flex-col items-center justify-center gap-[2.4rem] bg-[#05060a]"
    >
      <Loader2 className="h-[7rem] w-[7rem] animate-spin text-indigo-300" aria-hidden="true" />
      <div className="text-[3.4rem] font-black">
        Aktualisierung{targetVersion ? ` auf v${targetVersion}` : ""} … Bitte warten.
      </div>
      <div className="text-[1.8rem] text-slate-400">Der Launcher startet danach automatisch neu.</div>
    </div>
  );
}
