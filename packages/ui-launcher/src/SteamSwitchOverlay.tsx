import { type ReactNode, useEffect, useRef } from "react";
import { FocusContext, useFocusable } from "@noriginmedia/norigin-spatial-navigation";
import type { CatalogPlayConfirmation, SteamSwitchState } from "@qouchpotato/ui-core";
import { Focusable } from "./Focusable";

const BACK_KEYS = ["Escape", "Backspace", "BrowserBack", "GoBack"];

interface DialogProps {
  title: string;
  /** Focused when the dialog opens. */
  preferred: string;
  /** Back key; absent: Back does nothing. */
  onBack?: () => void;
  children: ReactNode;
}

/** Modal over the whole launcher that keeps focus and Back to itself. */
function Dialog({ title, preferred, onBack, children }: DialogProps) {
  const { ref, focusKey, focusSelf } = useFocusable<object, HTMLDivElement>({
    focusKey: "STEAM_SWITCH",
    isFocusBoundary: true,
    focusBoundaryDirections: ["up", "down", "left", "right"],
    preferredChildFocusKey: preferred,
  });
  // Again when the buttons change with the step.
  useEffect(() => focusSelf(), [focusSelf, preferred]);

  const back = useRef(onBack);
  back.current = onBack;
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!BACK_KEYS.includes(e.key)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      back.current?.();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  return (
    <FocusContext.Provider value={focusKey}>
      <div className="fixed inset-0 z-[52] flex items-center justify-center bg-black/90">
        <div
          ref={ref}
          role="dialog"
          aria-modal="true"
          aria-label={title}
          className="flex w-[64rem] max-w-[95vw] flex-col items-center gap-[2rem] rounded-[2.4rem] bg-[#0b0d16] p-[3rem] text-center shadow-2xl ring-1 ring-white/10"
        >
          <h2 className="text-[3rem] font-extrabold">{title}</h2>
          {children}
        </div>
      </div>
    </FocusContext.Provider>
  );
}

const BUTTON = "rounded-[1.2rem] bg-white/10 px-[2.4rem] py-[1.2rem] text-[1.8rem] font-bold";

export interface SteamSwitchConfirmProps {
  confirmation: CatalogPlayConfirmation;
  title: string;
  onConfirm: () => void;
  onCancel: () => void;
}

/** Asked before a game of another Steam account starts. */
export function SteamSwitchConfirm({ confirmation, title, onConfirm, onCancel }: SteamSwitchConfirmProps) {
  return (
    <Dialog title="Steam-Konto wechseln?" preferred="STEAM_SWITCH_OK" onBack={onCancel}>
      <p className="text-[1.8rem] text-slate-300">
        „{title}“ gehört zu <b className="text-white">{confirmation.persona}</b>. Steam wird dafür neu gestartet, das
        dauert etwa {confirmation.eta_s} Sekunden.
      </p>
      <div className="flex gap-[1.6rem]">
        <Focusable focusKey="STEAM_SWITCH_OK" onPress={onConfirm} className={BUTTON}>
          Wechseln und starten
        </Focusable>
        <Focusable focusKey="STEAM_SWITCH_CANCEL" onPress={onCancel} className={BUTTON}>
          Abbrechen
        </Focusable>
      </div>
    </Dialog>
  );
}

export interface SteamSwitchProgressProps {
  progress: SteamSwitchState;
  /** Stops waiting for the sign-in. */
  onCancel: () => void;
}

/** Shown while the daemon switches the account; only the wait for a sign-in by hand can be cancelled. */
export function SteamSwitchProgress({ progress, onCancel }: SteamSwitchProgressProps) {
  const waiting = progress.phase === "waiting_for_login";
  return (
    <Dialog
      title={waiting ? `Anmeldung für ${progress.persona} abschließen` : `Steam wechselt zu ${progress.persona}`}
      preferred={waiting ? "STEAM_SWITCH_ABORT" : "STEAM_SWITCH"}
      {...(waiting ? { onBack: onCancel } : {})}
    >
      <p role="status" className="text-[1.8rem] text-slate-300">
        {waiting
          ? "Bitte in der Steam-App auf dem Handy freigeben oder im Steam-Fenster anmelden."
          : progress.phase === "shutting_down"
            ? "Steam wird beendet …"
            : "Steam wird gestartet …"}
      </p>
      {waiting && (
        <Focusable focusKey="STEAM_SWITCH_ABORT" onPress={onCancel} className={BUTTON}>
          Abbrechen
        </Focusable>
      )}
    </Dialog>
  );
}
