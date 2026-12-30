import { type ReactNode, useEffect, useState } from "react";
import { FocusContext, setFocus, useFocusable } from "@noriginmedia/norigin-spatial-navigation";
import {
  Bluetooth,
  Lightbulb,
  LogOut,
  Minus,
  Monitor,
  Moon,
  Plus,
  Power,
  RotateCcw,
  ShieldCheck,
  ShieldOff,
  SlidersHorizontal,
  Smartphone,
  Tv,
  X,
} from "lucide-react";
import { ambilightEffectsOf, UPDATE_RUNNING_STATES } from "@qouchpotato/ui-core";
import { DEFAULT_EFFECT, MODE_LABELS, MODE_ORDER, stepBrightness } from "./ambilight";
import { Focusable } from "./Focusable";
import type { AmbilightMode, AmbilightPatch, PowerAction, SystemAppAction, SystemState } from "./types";

/** Restarting or shutting down needs a second press within this time. */
export const POWER_CONFIRM_MS = 5000;

const POWER_ACTIONS: readonly { action: PowerAction; label: string; icon: typeof Power; confirm?: string }[] = [
  { action: "tv_standby", label: "Fernseher in Standby", icon: Tv },
  { action: "suspend", label: "Energie sparen", icon: Moon },
  { action: "reboot", label: "Neu starten", icon: RotateCcw, confirm: "Wirklich neu starten?" },
  { action: "poweroff", label: "Herunterfahren", icon: Power, confirm: "Wirklich herunterfahren?" },
];

const TILE =
  "flex items-center gap-[0.9rem] rounded-[1.1rem] px-[1.4rem] py-[0.9rem] text-[1.35rem] font-semibold leading-tight";

/** Asked before QouchPotato is quit: nothing but the PC itself brings it back. */
function QuitDialog({ onCancel, onConfirm }: { onCancel: () => void; onConfirm: () => void }) {
  const { ref, focusKey, focusSelf } = useFocusable<object, HTMLDivElement>({
    focusKey: "QUIT_DIALOG",
    isFocusBoundary: true,
    focusBoundaryDirections: ["up", "down", "left", "right"],
    preferredChildFocusKey: "QUIT_CANCEL",
    saveLastFocusedChild: false,
  });
  useEffect(() => {
    focusSelf();
  }, [focusSelf]);

  return (
    <FocusContext.Provider value={focusKey}>
      <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/80">
        <div
          ref={ref}
          role="alertdialog"
          aria-modal="true"
          aria-label="QouchPotato beenden?"
          className="flex w-[40rem] flex-col gap-[1.6rem] rounded-[1.6rem] bg-[#0b0d16] p-[2.4rem] ring-1 ring-white/15"
        >
          <h2 className="text-[2rem] font-extrabold">QouchPotato beenden?</h2>
          <p className="text-[1.35rem] text-slate-300">
            Laufende Apps werden geschlossen, Handy und Home Assistant erreichen das Gerät nicht mehr. Zurück geht es
            über die Verknüpfung oder mit der nächsten Anmeldung.
          </p>
          <div className="grid grid-cols-2 gap-[0.8rem]">
            <Focusable focusKey="QUIT_CANCEL" onPress={onCancel} className={`${TILE} justify-center bg-white/10`}>
              Abbrechen
            </Focusable>
            <Focusable focusKey="QUIT_CONFIRM" onPress={onConfirm} className={`${TILE} justify-center bg-rose-600/60`}>
              Beenden
            </Focusable>
          </div>
        </div>
      </div>
    </FocusContext.Provider>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="flex flex-col gap-[0.8rem]">
      <h3 className="text-[1.15rem] font-bold uppercase tracking-wider text-slate-400">{title}</h3>
      {children}
    </section>
  );
}

export interface QuickSettingsDrawerProps {
  state: SystemState | null;
  onClose: () => void;
  onAmbilight: (patch: AmbilightPatch) => void;
  /** Opens the VPN drawer (countries) in place of this one. */
  onOpenVpn: () => void;
  onVpnDisconnect: () => void;
  onOpenBluetooth: () => void;
  onOpenPairPhone: () => void;
  onPower: (action: PowerAction) => void;
  onSystemApp: (action: SystemAppAction) => void;
}

/** Slide-out panel for everything that is changed in passing (yellow key or the button in the navigation). */
export function QuickSettingsDrawer({
  state,
  onClose,
  onAmbilight,
  onOpenVpn,
  onVpnDisconnect,
  onOpenBluetooth,
  onOpenPairPhone,
  onPower,
  onSystemApp,
}: QuickSettingsDrawerProps) {
  const { ref, focusKey, focusSelf } = useFocusable<object, HTMLDivElement>({
    focusKey: "QUICK_SETTINGS",
    isFocusBoundary: true,
    focusBoundaryDirections: ["up", "down", "left", "right"],
    preferredChildFocusKey: "AMBI_TOGGLE",
    saveLastFocusedChild: false,
  });
  useEffect(() => {
    focusSelf();
  }, [focusSelf]);

  const [confirming, setConfirming] = useState<PowerAction | null>(null);
  useEffect(() => {
    if (!confirming) return;
    const timer = window.setTimeout(() => setConfirming(null), POWER_CONFIRM_MS);
    return () => window.clearTimeout(timer);
  }, [confirming]);

  const [askingQuit, setAskingQuit] = useState(false);
  const updating = UPDATE_RUNNING_STATES.includes(state?.updates?.state ?? "");
  const closeQuitDialog = (): void => {
    setAskingQuit(false);
    setFocus("QS_QUIT");
  };

  const amb = state?.ambilight;
  const vpn = state?.vpn;
  const brightness = amb?.brightness ?? 0;
  const enabled = amb?.enabled ?? false;
  const effect = amb?.active_effect ?? DEFAULT_EFFECT;
  const setMode = (mode: AmbilightMode): void => onAmbilight(mode === "effect" ? { mode, effect } : { mode });

  const pressPower = (action: PowerAction, needsConfirmation: boolean): void => {
    if (needsConfirmation && confirming !== action) {
      setConfirming(action);
      return;
    }
    setConfirming(null);
    onPower(action);
  };

  return (
    <FocusContext.Provider value={focusKey}>
      <div className="fixed inset-0 z-50 flex justify-end bg-black/70">
        <div
          ref={ref}
          role="dialog"
          aria-modal="true"
          aria-label="Schnelleinstellungen"
          className="qp-drawer flex h-full w-[42rem] flex-col gap-[1.6rem] overflow-y-auto bg-[#0b0d16] ring-1 ring-white/10"
        >
          <div className="flex items-center justify-between">
            <h2 className="flex items-center gap-[1rem] text-[2.2rem] font-extrabold">
              <SlidersHorizontal className="h-[2.3rem] w-[2.3rem] text-indigo-300" aria-hidden="true" />
              Schnelleinstellungen
            </h2>
            <Focusable
              focusKey="QS_CLOSE"
              onPress={onClose}
              label="Schnelleinstellungen schließen"
              className="rounded-full bg-white/10 p-[0.8rem]"
            >
              <X className="h-[1.8rem] w-[1.8rem]" />
            </Focusable>
          </div>

          <Group title="Beleuchtung">
            {amb?.reachable === false && (
              <div className="text-[1.25rem] text-amber-200">Hyperion ist nicht erreichbar.</div>
            )}
            <div className="flex items-center justify-between gap-[1.2rem]">
              <Focusable
                focusKey="AMBI_TOGGLE"
                onPress={() => onAmbilight({ enabled: !enabled })}
                label={enabled ? "Ambilight ausschalten" : "Ambilight einschalten"}
                pressed={enabled}
                className={`${TILE} ${enabled ? "bg-emerald-600/50" : "bg-white/10"}`}
              >
                <Lightbulb className="h-[1.6rem] w-[1.6rem]" aria-hidden="true" /> {enabled ? "An" : "Aus"}
              </Focusable>
              <div className="flex items-center gap-[0.8rem]">
                <Focusable
                  focusKey="AMBI_BRI_DOWN"
                  onPress={() => onAmbilight({ brightness: stepBrightness(brightness, -10) })}
                  label="Dunkler"
                  className="rounded-[1rem] bg-white/10 p-[0.9rem]"
                >
                  <Minus className="h-[1.6rem] w-[1.6rem]" />
                </Focusable>
                <div data-testid="brightness" className="w-[5.5rem] text-center text-[1.6rem] font-bold tabular-nums">
                  {brightness}%
                </div>
                <Focusable
                  focusKey="AMBI_BRI_UP"
                  onPress={() => onAmbilight({ brightness: stepBrightness(brightness, 10) })}
                  label="Heller"
                  className="rounded-[1rem] bg-white/10 p-[0.9rem]"
                >
                  <Plus className="h-[1.6rem] w-[1.6rem]" />
                </Focusable>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-[0.8rem]">
              {MODE_ORDER.map((mode) => (
                <Focusable
                  key={mode}
                  focusKey={`AMBI_MODE_${mode}`}
                  onPress={() => setMode(mode)}
                  pressed={amb?.mode === mode}
                  className={`${TILE} ${amb?.mode === mode ? "bg-indigo-600/60" : "bg-white/10"}`}
                >
                  {MODE_LABELS[mode]}
                </Focusable>
              ))}
            </div>
            {amb?.mode === "effect" && (
              <div className="grid grid-cols-2 gap-[0.8rem]">
                {ambilightEffectsOf(state).map((name) => (
                  <Focusable
                    key={name}
                    focusKey={`AMBI_EFFECT_${name}`}
                    onPress={() => onAmbilight({ mode: "effect", effect: name })}
                    label={`Effekt ${name}`}
                    pressed={amb.active_effect === name}
                    className={`${TILE} text-[1.2rem] ${amb.active_effect === name ? "bg-indigo-600/60" : "bg-white/5"}`}
                  >
                    <span className="truncate">{name}</span>
                  </Focusable>
                ))}
              </div>
            )}
          </Group>

          <Group title="Netzwerk & Geräte">
            <div className="flex gap-[0.8rem]">
              <Focusable
                focusKey="QS_VPN"
                onPress={onOpenVpn}
                label={vpn?.connected ? `VPN-Land ändern, verbunden: ${vpn.country ?? "–"}` : "VPN verbinden"}
                className={`${TILE} flex-1 ${vpn?.connected ? "bg-emerald-600/40" : "bg-white/10"}`}
              >
                {vpn?.connected ? (
                  <ShieldCheck className="h-[1.6rem] w-[1.6rem]" aria-hidden="true" />
                ) : (
                  <ShieldOff className="h-[1.6rem] w-[1.6rem]" aria-hidden="true" />
                )}
                {vpn?.connected ? `VPN: ${vpn.country ?? "verbunden"}` : "VPN verbinden"}
              </Focusable>
              {vpn?.connected && (
                <Focusable
                  focusKey="QS_VPN_OFF"
                  onPress={onVpnDisconnect}
                  label="VPN trennen"
                  className={`${TILE} bg-rose-600/40`}
                >
                  Trennen
                </Focusable>
              )}
            </div>
            <div className="grid grid-cols-2 gap-[0.8rem]">
              <Focusable focusKey="QS_BLUETOOTH" onPress={onOpenBluetooth} className={`${TILE} bg-white/10`}>
                <Bluetooth className="h-[1.6rem] w-[1.6rem]" aria-hidden="true" /> Bluetooth
              </Focusable>
              <Focusable focusKey="QS_PAIR_PHONE" onPress={onOpenPairPhone} className={`${TILE} bg-white/10`}>
                <Smartphone className="h-[1.6rem] w-[1.6rem]" aria-hidden="true" /> Handy koppeln
              </Focusable>
            </div>
          </Group>

          <Group title="Ein/Aus">
            <div className="grid grid-cols-2 gap-[0.8rem]">
              {POWER_ACTIONS.map(({ action, label, icon: Icon, confirm }) => (
                <Focusable
                  key={action}
                  focusKey={`QS_POWER_${action}`}
                  onPress={() => pressPower(action, confirm !== undefined)}
                  className={`${TILE} ${confirming === action ? "bg-rose-600/60" : "bg-white/10"}`}
                >
                  <Icon className="h-[1.6rem] w-[1.6rem] shrink-0" aria-hidden="true" />
                  {confirming === action ? confirm : label}
                </Focusable>
              ))}
              <Focusable focusKey="QS_DESKTOP" onPress={() => onSystemApp("desktop")} className={`${TILE} bg-white/10`}>
                <Monitor className="h-[1.6rem] w-[1.6rem] shrink-0" aria-hidden="true" />
                Zum Windows-Desktop
              </Focusable>
              <Focusable
                focusKey="QS_QUIT"
                onPress={() => setAskingQuit(true)}
                disabled={updating}
                className={`${TILE} bg-white/10`}
              >
                <LogOut className="h-[1.6rem] w-[1.6rem] shrink-0" aria-hidden="true" />
                QouchPotato beenden
              </Focusable>
            </div>
            {updating && <div className="text-[1.25rem] text-amber-200">Während eines Updates nicht möglich.</div>}
          </Group>
        </div>
      </div>
      {/* An update that starts meanwhile takes the question away. */}
      {askingQuit && !updating && (
        <QuitDialog
          onCancel={closeQuitDialog}
          onConfirm={() => {
            closeQuitDialog();
            onSystemApp("quit");
          }}
        />
      )}
    </FocusContext.Provider>
  );
}
