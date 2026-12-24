import { useCallback, useEffect, useRef, useState } from "react";
import { FocusContext, setFocus, useFocusable } from "@noriginmedia/norigin-spatial-navigation";
import { Check, Delete, Lock, X } from "lucide-react";
import { DaemonHttpError, daemonErrorMessage, type JellyfinAccountSummary } from "@qouchpotato/ui-core";
import { Focusable } from "./Focusable";
import type { DaemonApi } from "./useDaemon";

export const APP_LAUNCH_PATH = "/api/v1/jellyfin/app-launch";
/** The answer arrives once Jellyfin Media Player has its window. */
const APP_LAUNCH_TIMEOUT_MS = 40_000;
const PIN_MIN = 4;
const PIN_MAX = 8;
const DIGITS = ["1", "2", "3", "4", "5", "6", "7", "8", "9"];
const BACK_KEYS = ["Escape", "Backspace", "BrowserBack", "GoBack"];

function errorText(e: unknown): string {
  if (e instanceof DaemonHttpError) {
    if (e.code === "invalid_pin") return "Falsche PIN";
    if (e.code === "pin_required") return "Bitte PIN eingeben";
    if (e.code === "pin_locked" || e.code === "rate_limited") {
      return "Zu viele Versuche. Bitte in einer Minute erneut versuchen.";
    }
  }
  return daemonErrorMessage(e);
}

export interface ProfilePickerOverlayProps {
  accounts: readonly JellyfinAccountSummary[];
  activeId: string | null;
  client: DaemonApi["client"];
  onClose: () => void;
}

/**
 * „Wer schaut?“ before Jellyfin Media Player starts: pick an account (with PIN if it has one), then
 * `POST /api/v1/jellyfin/app-launch`. Back leaves the PIN step, then the overlay.
 */
export function ProfilePickerOverlay({ accounts, activeId, client, onClose }: ProfilePickerOverlayProps) {
  const initial = accounts.find((a) => a.id === activeId) ?? accounts[0];
  const { ref, focusKey, focusSelf } = useFocusable<object, HTMLDivElement>({
    focusKey: "PROFILE_PICKER",
    isFocusBoundary: true,
    focusBoundaryDirections: ["up", "down", "left", "right"],
    saveLastFocusedChild: false,
    ...(initial ? { preferredChildFocusKey: `PROFILE_${initial.id}` } : {}),
  });

  const [selected, setSelected] = useState<JellyfinAccountSummary | null>(null);
  const [pin, setPin] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Focus follows the step: the account tiles (again on the one just left), or the PIN pad.
  const lastAccount = useRef<string | null>(null);
  useEffect(() => {
    if (selected) {
      lastAccount.current = selected.id;
      void setFocus("PIN_1");
    } else if (lastAccount.current) void setFocus(`PROFILE_${lastAccount.current}`);
    else focusSelf();
  }, [selected, focusSelf]);

  const start = async (account: JellyfinAccountSummary, code?: string): Promise<void> => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    try {
      await client.http.post(
        APP_LAUNCH_PATH,
        { account_id: account.id, ...(code ? { pin: code } : {}) },
        { timeoutMs: APP_LAUNCH_TIMEOUT_MS },
      );
      if (mounted.current) onClose();
    } catch (e) {
      if (!mounted.current) return;
      if (e instanceof DaemonHttpError && e.code === "pin_required") setSelected(account);
      setError(errorText(e));
      setPin("");
    } finally {
      running.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const choose = (account: JellyfinAccountSummary): void => {
    setPin("");
    setError(null);
    if (account.has_pin) setSelected(account);
    else void start(account);
  };
  const type = useCallback((digit: string) => {
    setError(null);
    setPin((p) => (p.length < PIN_MAX ? p + digit : p));
  }, []);
  const erase = (): void => setPin((p) => p.slice(0, -1));
  const submit = (): void => {
    const { selected: account, pin: code } = latest.current;
    if (account && code.length >= PIN_MIN) void start(account, code);
  };

  const latest = useRef({ selected, pin, onClose, submit });
  latest.current = { selected, pin, onClose, submit };

  // Capture phase: while the picker is open, Back (and digits) belong to it and not to the page behind.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const { selected: account, pin: code } = latest.current;
      if (account && /^\d$/.test(e.key)) type(e.key);
      else if (BACK_KEYS.includes(e.key)) {
        if (account && e.key === "Backspace" && code) setPin(code.slice(0, -1));
        else if (account) {
          setSelected(null);
          setError(null);
          setPin("");
        } else latest.current.onClose();
      } else return;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [type]);

  const key = "flex h-[5rem] w-[7rem] items-center justify-center rounded-[1.2rem] bg-white/10 text-[2.4rem] font-bold";

  return (
    <FocusContext.Provider value={focusKey}>
      <div className="fixed inset-0 z-[52] flex items-center justify-center bg-black/90">
        <div
          ref={ref}
          role="dialog"
          aria-modal="true"
          aria-label="Wer schaut?"
          className="flex max-h-[95vh] w-[80rem] max-w-[95vw] flex-col items-center gap-[2rem] overflow-y-auto rounded-[2.4rem] bg-[#0b0d16] p-[3rem] shadow-2xl ring-1 ring-white/10"
        >
          <div className="flex w-full items-center justify-between">
            <h2 className="text-[3.2rem] font-extrabold">{selected ? `PIN für ${selected.name}` : "Wer schaut?"}</h2>
            <Focusable
              focusKey="PROFILE_CLOSE"
              onPress={onClose}
              label="Profilauswahl schließen"
              className="rounded-full bg-white/10 p-[0.9rem]"
            >
              <X className="h-[2rem] w-[2rem]" />
            </Focusable>
          </div>

          {selected === null ? (
            <div className="flex flex-wrap justify-center gap-[2rem]">
              {accounts.map((a) => (
                <Focusable
                  key={a.id}
                  focusKey={`PROFILE_${a.id}`}
                  onPress={() => choose(a)}
                  label={a.has_pin ? `${a.name}, mit PIN` : a.name}
                  current={a.id === activeId}
                  className="flex w-[16rem] flex-col items-center gap-[1rem] rounded-[1.6rem] bg-white/5 p-[1.6rem]"
                >
                  <span
                    className="flex h-[9rem] w-[9rem] items-center justify-center rounded-full text-[4rem] font-black"
                    style={{ backgroundColor: a.color }}
                    aria-hidden="true"
                  >
                    {a.name.slice(0, 1).toUpperCase()}
                  </span>
                  <span className="flex max-w-full items-center gap-[0.6rem] text-[1.8rem] font-bold">
                    <span className="truncate">{a.name}</span>
                    {a.has_pin && <Lock className="h-[1.6rem] w-[1.6rem] shrink-0" aria-hidden="true" />}
                  </span>
                  <span className="h-[1.6rem] text-[1.1rem] font-bold text-emerald-300">
                    {a.id === activeId ? "AKTIV" : ""}
                  </span>
                </Focusable>
              ))}
            </div>
          ) : (
            <>
              <output
                aria-label={`${pin.length} Ziffern eingegeben`}
                className="h-[4rem] text-[3.4rem] tracking-[0.6em]"
              >
                {"●".repeat(pin.length)}
              </output>
              <div className="grid grid-cols-3 gap-[1rem]">
                {DIGITS.map((d) => (
                  <Focusable key={d} focusKey={`PIN_${d}`} onPress={() => type(d)} className={key}>
                    {d}
                  </Focusable>
                ))}
                <Focusable focusKey="PIN_BACKSPACE" onPress={erase} label="Ziffer löschen" className={key}>
                  <Delete className="h-[2.4rem] w-[2.4rem]" />
                </Focusable>
                <Focusable focusKey="PIN_0" onPress={() => type("0")} className={key}>
                  0
                </Focusable>
                <Focusable
                  focusKey="PIN_OK"
                  onPress={submit}
                  label="OK"
                  disabled={busy || pin.length < PIN_MIN}
                  className={key}
                >
                  <Check className="h-[2.4rem] w-[2.4rem]" />
                </Focusable>
              </div>
            </>
          )}

          {error && (
            <div role="alert" className="rounded-[1.2rem] bg-red-700/80 px-[1.6rem] py-[1rem] text-[1.6rem] font-bold">
              {error}
            </div>
          )}
          {busy && (
            <div role="status" className="text-[1.4rem] text-slate-300">
              Jellyfin wird gestartet …
            </div>
          )}
        </div>
      </div>
    </FocusContext.Provider>
  );
}
