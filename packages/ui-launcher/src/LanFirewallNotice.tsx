import { type RefObject, useEffect, useRef, useState } from "react";
import { setFocus } from "@noriginmedia/norigin-spatial-navigation";
import { CheckCircle2, ShieldAlert } from "lucide-react";
import {
  allowLanFirewall,
  type DaemonHttp,
  daemonErrorMessage,
  fetchLanFirewall,
  type LanFirewallStatus,
} from "@qouchpotato/ui-core";
import { Focusable } from "./Focusable";

/** „Nicht jetzt“ is remembered: from then on one line instead of the whole explanation. */
export const FIREWALL_DISMISSED_KEY = "qouchpotato.firewallNoticeDismissed";

function readDismissed(): boolean {
  try {
    return localStorage.getItem(FIREWALL_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

function storeDismissed(dismissed: boolean): void {
  try {
    if (dismissed) localStorage.setItem(FIREWALL_DISMISSED_KEY, "1");
    else localStorage.removeItem(FIREWALL_DISMISSED_KEY);
  } catch {
    /* storage unavailable: asked again next time */
  }
}

/**
 * Part of "Handy koppeln": if the Windows firewall keeps phones out, explains it and opens the daemon for the LAN at
 * the press of a button. Nothing happens without that press, and nothing is shown once the rule exists.
 */
export function LanFirewallNotice({
  http,
  returnFocusKey,
  busyRef,
}: {
  http: DaemonHttp;
  /** Gets the focus when the buttons disappear. */
  returnFocusKey: string;
  /** `true` while the request runs, i.e. possibly while Windows waits for an answer. */
  busyRef: RefObject<boolean>;
}) {
  const [firewall, setFirewall] = useState<LanFirewallStatus | null>(null);
  const [dismissed, setDismissed] = useState(readDismissed);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    const abort = new AbortController();
    fetchLanFirewall(http, { signal: abort.signal })
      .then((status) => !abort.signal.aborted && setFirewall(status))
      .catch(() => undefined); // older daemon or connection lost: the code still works
    return () => abort.abort();
  }, [http]);

  const allow = async (): Promise<void> => {
    setBusy(true);
    busyRef.current = true;
    setError(null);
    try {
      const status = await allowLanFirewall(http);
      if (!mounted.current) return;
      storeDismissed(false);
      // The focused button is about to disappear.
      void setFocus(returnFocusKey);
      setFirewall(status);
      setDone(status.status === "active");
    } catch (e) {
      if (mounted.current) setError(daemonErrorMessage(e));
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const dismiss = (): void => {
    storeDismissed(true);
    void setFocus(returnFocusKey);
    setDismissed(true);
    setError(null);
  };

  if (done) {
    return (
      <div aria-live="polite" className="flex items-center gap-[0.7rem] text-[1.25rem] font-semibold text-emerald-300">
        <CheckCircle2 className="h-[1.5rem] w-[1.5rem]" /> Firewall freigegeben
      </div>
    );
  }
  if (firewall?.status === "unknown") {
    return (
      <div className="text-center text-[1.1rem] text-slate-400">
        Der Zustand der Windows-Firewall ist nicht bekannt. Falls das Handy keine Verbindung bekommt, dort den Zugriff
        für QouchPotato erlauben.
      </div>
    );
  }
  if (firewall?.status !== "missing") return null;

  const uac = firewall.method === "uac";
  return (
    <section
      aria-label="Windows-Firewall"
      className="flex w-full flex-col gap-[0.8rem] rounded-[1.2rem] bg-amber-600/20 px-[1.6rem] py-[1rem]"
    >
      <div className="flex items-center gap-[0.8rem] text-[1.3rem] font-semibold">
        <ShieldAlert className="h-[1.8rem] w-[1.8rem] shrink-0 text-amber-300" />
        Die Windows-Firewall lässt Handys noch nicht zu
      </div>
      {!dismissed && (
        <p className="text-[1.15rem] text-slate-300">
          Die Freigabe gilt nur für QouchPotato und nur für Geräte im eigenen Netz, nicht in öffentlichen Netzwerken.
          {uac && " Windows fragt dafür nach Adminrechten, das geht nur mit Maus oder Tastatur."}
        </p>
      )}
      {error && (
        <div role="alert" className="text-[1.2rem] font-semibold text-rose-300">
          {error}
        </div>
      )}
      <div className="flex gap-[0.8rem]">
        <Focusable
          focusKey="PAIR_FIREWALL_ALLOW"
          onPress={() => void allow()}
          disabled={busy}
          label="Firewall freigeben"
          className="rounded-full bg-indigo-600 px-[1.4rem] py-[0.6rem] text-[1.2rem] font-semibold"
        >
          {busy ? (uac ? "Warte auf Windows …" : "Wird freigegeben …") : "Freigeben"}
        </Focusable>
        {!dismissed && (
          <Focusable
            focusKey="PAIR_FIREWALL_DISMISS"
            onPress={dismiss}
            disabled={busy}
            label="Firewall nicht jetzt freigeben"
            className="rounded-full bg-white/10 px-[1.4rem] py-[0.6rem] text-[1.2rem] font-semibold"
          >
            Nicht jetzt
          </Focusable>
        )}
      </div>
    </section>
  );
}
