import { useEffect, useState } from "react";
import { FocusContext, setFocus, useFocusable } from "@noriginmedia/norigin-spatial-navigation";
import {
  ArrowLeft,
  Battery,
  Bluetooth,
  BluetoothSearching,
  Gamepad2,
  Headphones,
  Keyboard,
  Link2,
  Mouse,
  Radar,
  Smartphone,
  Trash2,
  Unlink2,
} from "lucide-react";
import { Focusable } from "./Focusable";
import type { BluetoothDevice, BluetoothDeviceCategory, BluetoothState } from "./types";

function CategoryIcon({ category, className }: { category: BluetoothDeviceCategory; className?: string }) {
  switch (category) {
    case "gamepad":
      return <Gamepad2 className={className} />;
    case "audio":
      return <Headphones className={className} />;
    case "remote":
      return <Smartphone className={className} />;
    case "keyboard":
      return <Keyboard className={className} />;
    case "mouse":
      return <Mouse className={className} />;
    default:
      return <Bluetooth className={className} />;
  }
}

export interface BluetoothPageProps {
  bluetooth: BluetoothState | undefined;
  onClose: () => void;
  onScan: (action: "start" | "stop") => Promise<void>;
  onPair: (id: string) => Promise<void>;
  onConnect: (id: string) => Promise<void>;
  onDisconnect: (id: string) => Promise<void>;
  onRemove: (id: string) => Promise<void>;
  /** Registers Bluetooth observation while the page is open (daemon polls fast; renewed every 60 s). */
  onObserve?: (active: boolean) => Promise<void>;
}

export function BluetoothPage({
  bluetooth,
  onClose,
  onScan,
  onPair,
  onConnect,
  onDisconnect,
  onRemove,
  onObserve,
}: BluetoothPageProps) {
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    if (!onObserve) return;
    void onObserve(true);
    const timer = setInterval(() => void onObserve(true), 60_000);
    return () => {
      clearInterval(timer);
      void onObserve(false);
    };
  }, [onObserve]);
  const { ref, focusKey, focusSelf } = useFocusable<object, HTMLDivElement>({
    focusKey: "BT_PAGE",
    isFocusBoundary: true,
    focusBoundaryDirections: ["up", "down", "left", "right"],
    saveLastFocusedChild: false,
  });

  useEffect(() => {
    focusSelf();
    setFocus("BT_SCAN");
  }, [focusSelf]);

  const devices = bluetooth?.devices ?? [];
  const controllers = devices.filter((d) => d.paired && d.category === "gamepad");
  const otherPaired = devices.filter((d) => d.paired && d.category !== "gamepad");
  const nearby = devices.filter((d) => !d.paired);
  const scanning = Boolean(bluetooth?.scanning);
  const available = bluetooth?.available ?? false;
  const powered = bluetooth?.powered ?? false;

  const runAction = async (id: string, fn: () => Promise<void>): Promise<void> => {
    setBusyId(id);
    try {
      await fn();
    } finally {
      setBusyId(null);
    }
  };

  const renderDeviceRow = (d: BluetoothDevice) => {
    const busy = busyId === d.id;
    return (
      <div
        key={d.id}
        className="flex items-center justify-between gap-[1.6rem] rounded-[1.6rem] bg-white/5 px-[1.8rem] py-[1.3rem] ring-1 ring-white/10"
      >
        <div className="flex min-w-0 items-center gap-[1.3rem]">
          <div
            className={`flex h-[4rem] w-[4rem] shrink-0 items-center justify-center rounded-[1.1rem] ${
              d.connected ? "bg-emerald-500/20 text-emerald-300" : "bg-white/10 text-slate-300"
            }`}
          >
            <CategoryIcon category={d.category} className="h-[2.2rem] w-[2.2rem]" />
          </div>
          <div className="min-w-0">
            <div className="truncate text-[1.8rem] font-bold">{d.name}</div>
            <div className="flex items-center gap-[1.2rem] text-[1.25rem] text-slate-300">
              <span className={d.connected ? "font-semibold text-emerald-300" : ""}>
                {d.connected ? "Verbunden" : d.paired ? "Gekoppelt" : "In der Nähe"}
              </span>
              {d.battery_percent !== null && (
                <span className="inline-flex items-center gap-[0.4rem]">
                  <Battery className="h-[1.35rem] w-[1.35rem]" /> {d.battery_percent}%
                </span>
              )}
              {d.rssi !== null && <span>{d.rssi} dBm</span>}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-[0.9rem]">
          {!d.paired ? (
            <Focusable
              focusKey={`BT_PAIR_${d.id}`}
              onPress={() => void runAction(d.id, () => onPair(d.id))}
              label={`${d.name} koppeln`}
              className="flex items-center gap-[0.7rem] rounded-[1.1rem] bg-indigo-600/80 px-[1.5rem] py-[0.9rem] text-[1.4rem] font-bold"
            >
              <Link2 className="h-[1.6rem] w-[1.6rem]" /> {busy ? "Koppelt…" : "Koppeln"}
            </Focusable>
          ) : (
            <>
              <Focusable
                focusKey={`BT_TOGGLE_${d.id}`}
                onPress={() => void runAction(d.id, () => (d.connected ? onDisconnect(d.id) : onConnect(d.id)))}
                label={d.connected ? `${d.name} trennen` : `${d.name} verbinden`}
                className={`flex items-center gap-[0.7rem] rounded-[1.1rem] px-[1.5rem] py-[0.9rem] text-[1.4rem] font-bold ${
                  d.connected ? "bg-amber-600/40" : "bg-emerald-600/50"
                }`}
              >
                {d.connected ? (
                  <Unlink2 className="h-[1.6rem] w-[1.6rem]" />
                ) : (
                  <Link2 className="h-[1.6rem] w-[1.6rem]" />
                )}
                {busy ? "…" : d.connected ? "Trennen" : "Verbinden"}
              </Focusable>
              <Focusable
                focusKey={`BT_REMOVE_${d.id}`}
                onPress={() => void runAction(d.id, () => onRemove(d.id))}
                label={`${d.name} entfernen`}
                className="flex items-center gap-[0.6rem] rounded-[1.1rem] bg-rose-600/35 px-[1.2rem] py-[0.9rem] text-[1.4rem] font-semibold"
              >
                <Trash2 className="h-[1.6rem] w-[1.6rem]" /> Entfernen
              </Focusable>
            </>
          )}
        </div>
      </div>
    );
  };

  return (
    <FocusContext.Provider value={focusKey}>
      <div ref={ref} className="fixed inset-0 z-40 flex flex-col gap-[2rem] bg-[#05060a] p-[2.5rem]">
        {/* Header */}
        <header className="flex items-center justify-between gap-[1.5rem]">
          <div className="flex items-center gap-[1.4rem]">
            <Focusable
              focusKey="BT_BACK"
              onPress={onClose}
              label="Zurück"
              className="flex items-center gap-[0.7rem] rounded-full bg-white/10 px-[1.5rem] py-[0.9rem] text-[1.5rem] font-bold"
            >
              <ArrowLeft className="h-[1.8rem] w-[1.8rem]" /> Zurück
            </Focusable>
            <h1 className="flex items-center gap-[1rem] text-[2.6rem] font-black tracking-tight">
              <Bluetooth className="h-[2.6rem] w-[2.6rem] text-sky-400" /> Controller & Bluetooth
            </h1>
          </div>

          <div className="flex items-center gap-[1.2rem]">
            <span
              className={`rounded-full px-[1.4rem] py-[0.7rem] text-[1.35rem] font-semibold ring-2 ${
                available && powered
                  ? "bg-emerald-500/20 text-emerald-200 ring-emerald-400/40"
                  : "bg-amber-500/20 text-amber-200 ring-amber-400/40"
              }`}
            >
              {available && powered ? "Bluetooth aktiv" : "Bluetooth nicht verfügbar"}
            </span>
            <Focusable
              focusKey="BT_SCAN"
              onPress={() => void onScan(scanning ? "stop" : "start")}
              label={scanning ? "Suche stoppen" : "Nach Geräten suchen"}
              className={`flex items-center gap-[0.8rem] rounded-full px-[1.8rem] py-[0.9rem] text-[1.5rem] font-bold ${
                scanning ? "bg-sky-600/80" : "bg-indigo-600/80"
              }`}
            >
              {scanning ? (
                <BluetoothSearching className="h-[1.8rem] w-[1.8rem]" />
              ) : (
                <Radar className="h-[1.8rem] w-[1.8rem]" />
              )}
              {scanning ? "Suche läuft… (Stoppen)" : "Nach Geräten suchen"}
            </Focusable>
          </div>
        </header>

        {/* Device groups */}
        <div className="grid min-h-0 flex-1 grid-cols-2 gap-[2rem] overflow-y-auto pr-[0.4rem]">
          {/* Left column: Controllers + Other Paired */}
          <div className="flex flex-col gap-[1.8rem]">
            <section className="flex flex-col gap-[1rem]">
              <h2 className="flex items-center gap-[0.8rem] text-[1.6rem] font-extrabold uppercase tracking-wider text-indigo-300">
                <Gamepad2 className="h-[1.9rem] w-[1.9rem]" /> Controller & Gamepads ({controllers.length})
              </h2>
              {controllers.length > 0 ? (
                controllers.map(renderDeviceRow)
              ) : (
                <div className="rounded-[1.6rem] bg-white/5 p-[1.8rem] text-[1.4rem] text-slate-400 ring-1 ring-white/10">
                  Noch kein Controller gekoppelt. Versetze deinen Controller in den Pairing-Modus und starte rechts die
                  Suche.
                </div>
              )}
            </section>

            <section className="flex flex-col gap-[1rem]">
              <h2 className="flex items-center gap-[0.8rem] text-[1.6rem] font-extrabold uppercase tracking-wider text-slate-300">
                <Bluetooth className="h-[1.9rem] w-[1.9rem]" /> Weitere gekoppelte Geräte ({otherPaired.length})
              </h2>
              {otherPaired.length > 0 ? (
                otherPaired.map(renderDeviceRow)
              ) : (
                <div className="rounded-[1.6rem] bg-white/5 p-[1.8rem] text-[1.4rem] text-slate-400 ring-1 ring-white/10">
                  Keine weiteren gekoppelten Bluetooth-Geräte.
                </div>
              )}
            </section>
          </div>

          {/* Right column: Nearby / Discovered */}
          <section className="flex flex-col gap-[1rem]">
            <h2 className="flex items-center gap-[0.8rem] text-[1.6rem] font-extrabold uppercase tracking-wider text-sky-300">
              <BluetoothSearching className="h-[1.9rem] w-[1.9rem]" /> Geräte in der Nähe ({nearby.length})
            </h2>
            {nearby.length > 0 ? (
              nearby.map(renderDeviceRow)
            ) : (
              <div className="rounded-[1.6rem] bg-white/5 p-[1.8rem] text-[1.4rem] text-slate-400 ring-1 ring-white/10">
                {scanning
                  ? "Suche nach Bluetooth-Geräten im Pairing-Modus…"
                  : "Starte „Nach Geräten suchen“, um neue Controller, Kopfhörer oder Fernbedienungen zu finden."}
              </div>
            )}
          </section>
        </div>
      </div>
    </FocusContext.Provider>
  );
}
