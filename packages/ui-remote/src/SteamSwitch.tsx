import { LoaderCircle, TriangleAlert } from "lucide-react";
import type { SteamSwitchState } from "@qouchpotato/ui-core";
import { Btn } from "./ui";

export const STEAM_SWITCH_PATH = "/api/v1/steam/switch-account";

/** Progress of a Steam account switch, on every page: a sign-in may have to be approved on this very phone. */
export function SteamSwitchBanner({ progress, onCancel }: { progress: SteamSwitchState; onCancel: () => void }) {
  const { phase, persona } = progress;
  if (phase === "failed") {
    return (
      <div
        role="alert"
        className="flex items-start gap-3 rounded-2xl bg-red-700/80 px-4 py-3 text-sm font-semibold ring-1 ring-red-300/50"
      >
        <TriangleAlert className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
        {progress.message ?? "Der Steam-Kontowechsel ist fehlgeschlagen"}
      </div>
    );
  }
  const waiting = phase === "waiting_for_login";
  return (
    <div className="flex flex-col gap-3 rounded-2xl bg-indigo-900/60 px-4 py-3 text-sm ring-1 ring-indigo-300/40">
      <div role="status" className="flex items-start gap-3">
        <LoaderCircle className="mt-0.5 h-5 w-5 shrink-0 animate-spin" aria-hidden="true" />
        <span>
          <b className="block">Steam wechselt zu {persona}</b>
          {waiting
            ? "Bitte die Anmeldung in der Steam-App freigeben oder am TV abschließen."
            : phase === "shutting_down"
              ? "Steam wird beendet …"
              : "Steam wird gestartet …"}
        </span>
      </div>
      {waiting && <Btn onPress={onCancel}>Wechsel abbrechen</Btn>}
    </div>
  );
}
