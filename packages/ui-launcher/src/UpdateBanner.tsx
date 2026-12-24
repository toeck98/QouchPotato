import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { FocusContext, setFocus, useFocusable } from "@noriginmedia/norigin-spatial-navigation";
import { ChevronDown, ChevronUp, Download, TriangleAlert } from "lucide-react";
import { hasAvailableUpdate, SafeMarkdown, type UseUpdates } from "@qouchpotato/ui-core";
import { Focusable } from "./Focusable";

export interface ConfirmInstallDialogProps {
  onConfirm: () => void;
  onCancel: () => void;
}

/** Playback is running: installing restarts the appliance, so ask first (focus starts on „Abbrechen“). */
export function ConfirmInstallDialog({ onConfirm, onCancel }: ConfirmInstallDialogProps) {
  const { ref, focusKey, focusSelf } = useFocusable<object, HTMLDivElement>({
    focusKey: "UPDATE_CONFIRM",
    isFocusBoundary: true,
    focusBoundaryDirections: ["up", "down", "left", "right"],
    saveLastFocusedChild: false,
  });
  useEffect(() => {
    focusSelf();
    setFocus("UPDATE_CONFIRM_CANCEL");
  }, [focusSelf]);
  // Rendered at <body>: the banner is part of the pixel-shifted HUD, whose transform would trap `position: fixed`.
  return createPortal(
    <FocusContext.Provider value={focusKey}>
      <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/80">
        <div
          ref={ref}
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="update-confirm-title"
          className="flex w-[60rem] flex-col gap-[1.8rem] rounded-[2.4rem] bg-[#0b0d16] p-[3rem] ring-2 ring-amber-400/40"
        >
          <h2 id="update-confirm-title" className="flex items-center gap-[1rem] text-[2.4rem] font-extrabold">
            <TriangleAlert className="h-[2.8rem] w-[2.8rem] text-amber-300" aria-hidden="true" /> Wiedergabe läuft
          </h2>
          <p className="text-[1.6rem] leading-relaxed text-slate-300">
            Die Installation beendet die laufende Wiedergabe und startet QouchPotato neu. Jetzt trotzdem installieren?
          </p>
          <div className="flex justify-end gap-[1.2rem]">
            <Focusable
              focusKey="UPDATE_CONFIRM_CANCEL"
              onPress={onCancel}
              label="Abbrechen"
              className="rounded-full bg-white/10 px-[2rem] py-[1rem] text-[1.6rem] font-bold"
            >
              Abbrechen
            </Focusable>
            <Focusable
              focusKey="UPDATE_CONFIRM_OK"
              onPress={onConfirm}
              label="Trotzdem installieren"
              className="rounded-full bg-indigo-600/70 px-[2rem] py-[1rem] text-[1.6rem] font-bold"
            >
              Trotzdem installieren
            </Focusable>
          </div>
        </div>
      </div>
    </FocusContext.Provider>,
    document.body,
  );
}

export interface UpdateBannerProps {
  updates: UseUpdates;
  /** `state.media.state === "playing"`: installing asks for confirmation first. */
  playing: boolean;
  /** Focus target after the confirmation dialog closed (default: the banner's install button). */
  returnFocusKey?: string;
}

/** Non-intrusive banner (not a modal, takes no initial focus) while a newer release is available. */
export function UpdateBanner({ updates, playing, returnFocusKey = "UPDATE_BANNER_INSTALL" }: UpdateBannerProps) {
  const { status } = updates;
  const [expanded, setExpanded] = useState(false);
  const [confirming, setConfirming] = useState(false);
  if (!hasAvailableUpdate(status)) return null;

  const install = (): void => {
    if (playing) setConfirming(true);
    else void updates.install();
  };
  const closeConfirm = (): void => {
    setConfirming(false);
    window.setTimeout(() => setFocus(returnFocusKey), 0);
  };

  return (
    <>
      <section
        aria-label="Update verfügbar"
        data-testid="update-banner"
        className="flex flex-col gap-[1rem] rounded-[2rem] bg-indigo-500/15 px-[2rem] py-[1.2rem] ring-2 ring-indigo-400/40"
      >
        <div className="flex items-center justify-between gap-[1.5rem]">
          <div className="flex items-center gap-[1.2rem] text-[1.7rem] font-bold">
            <Download className="h-[2.2rem] w-[2.2rem] text-indigo-300" aria-hidden="true" />
            <span>Update verfügbar</span>
            <span data-testid="update-banner-versions" className="text-indigo-200">
              v{status.current_version} → v{status.latest_version}
            </span>
          </div>
          <div className="flex items-center gap-[1rem]">
            {status.release_notes && (
              <Focusable
                focusKey="UPDATE_BANNER_DETAILS"
                onPress={() => setExpanded((v) => !v)}
                label={expanded ? "Details ausblenden" : "Details anzeigen"}
                className="flex items-center gap-[0.6rem] rounded-full bg-white/10 px-[1.4rem] py-[0.7rem] text-[1.4rem] font-semibold"
              >
                {expanded ? (
                  <ChevronUp className="h-[1.6rem] w-[1.6rem]" aria-hidden="true" />
                ) : (
                  <ChevronDown className="h-[1.6rem] w-[1.6rem]" aria-hidden="true" />
                )}
                Details
              </Focusable>
            )}
            <Focusable
              focusKey="UPDATE_BANNER_INSTALL"
              onPress={install}
              disabled={!status.can_install || updates.installing}
              label="Jetzt installieren"
              className="rounded-full bg-indigo-600/70 px-[1.6rem] py-[0.7rem] text-[1.4rem] font-bold"
            >
              Jetzt installieren
            </Focusable>
          </div>
        </div>
        {updates.error && (
          <div role="alert" className="text-[1.4rem] font-semibold text-amber-200">
            {updates.error}
          </div>
        )}
        {expanded && status.release_notes && (
          <SafeMarkdown
            source={status.release_notes}
            className="max-h-[18rem] overflow-y-auto text-[1.4rem] leading-relaxed text-slate-200"
          />
        )}
      </section>
      {confirming && (
        <ConfirmInstallDialog
          onCancel={closeConfirm}
          onConfirm={() => {
            closeConfirm();
            void updates.install();
          }}
        />
      )}
    </>
  );
}
