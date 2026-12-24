import { useCallback, useRef, useState } from "react";
import { controlAmbient, type DaemonClient } from "@qouchpotato/ui-core";
import type { SystemState } from "./types";

export interface Ambient {
  active: boolean;
  /** Somebody pressed something: the menu is back at once, the daemon hears of it. */
  dismiss: () => void;
}

/** Whether the screensaver covers the launcher. The daemon decides when it starts. */
export function useAmbient(client: DaemonClient, state: SystemState | null): Ambient {
  const since = state?.ambient?.active === true && state.active_app === "launcher" ? state.ambient.since : null;
  /** Start of the screensaver that was ended here. */
  const [dismissed, setDismissed] = useState<string | null>(null);
  const active = since !== null && since !== dismissed;
  const live = useRef({ active, since });
  live.current = { active, since };
  const dismiss = useCallback(() => {
    if (!live.current.active) return;
    setDismissed(live.current.since);
    controlAmbient(client, "stop").catch(() => {});
  }, [client]);
  return { active, dismiss };
}
