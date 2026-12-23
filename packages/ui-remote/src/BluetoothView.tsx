import { useEffect, useState } from "react";
import {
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
import { haptic } from "./useDaemon";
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

export interface BluetoothViewProps {
  bluetooth: BluetoothState | undefined;
  onScan: (action: "start" | "stop") => Promise<void>;
  onPair: (id: string) => Promise<void>;
  onConnect: (id: string) => Promise<void>;
  onDisconnect: (id: string) => Promise<void>;
  onRemove: (id: string) => Promise<void>;
  /** Registers Bluetooth observation while the view is mounted (daemon polls fast; renewed every 60 s). */
  onObserve?: (active: boolean) => Promise<void>;
}

export function BluetoothView({
  bluetooth,
  onScan,
  onPair,
  onConnect,
  onDisconnect,
  onRemove,
  onObserve,
}: BluetoothViewProps) {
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

  const devices = bluetooth?.devices ?? [];
  const controllers = devices.filter((d) => d.paired && d.category === "gamepad");
  const otherPaired = devices.filter((d) => d.paired && d.category !== "gamepad");
  const nearby = devices.filter((d) => !d.paired);
  const scanning = Boolean(bluetooth?.scanning);
  const available = bluetooth?.available ?? false;
  const powered = bluetooth?.powered ?? false;

  const run = async (id: string, fn: () => Promise<void>): Promise<void> => {
    haptic();
    setBusyId(id);
    try {
      await fn();
    } finally {
      setBusyId(null);
    }
  };

  const confirmRemove = (d: BluetoothDevice): void => {
    if (window.confirm(`„${d.name}“ wirklich entkoppeln?`)) {
      void run(d.id, () => onRemove(d.id));
    }
  };

  const renderDevice = (d: BluetoothDevice) => {
    const busy = busyId === d.id;
    return (
      <div key={d.id} className="flex flex-col gap-2.5 rounded-2xl bg-white/5 p-3 ring-1 ring-white/10">
        <div className="flex items-center gap-3">
          <div
            className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${
              d.connected ? "bg-emerald-500/20 text-emerald-300" : "bg-white/10 text-slate-300"
            }`}
          >
            <CategoryIcon category={d.category} className="h-5 w-5" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-bold">{d.name}</div>
            <div className="flex items-center gap-2 text-xs text-slate-400">
              <span className={d.connected ? "font-semibold text-emerald-300" : ""}>
                {d.connected ? "Verbunden" : d.paired ? "Gekoppelt" : "In der Nähe"}
              </span>
              {d.battery_percent !== null && (
                <span className="inline-flex items-center gap-1">
                  <Battery className="h-3.5 w-3.5" /> {d.battery_percent}%
                </span>
              )}
              {d.rssi !== null && <span>{d.rssi} dBm</span>}
            </div>
          </div>
        </div>

        <div className="flex gap-2">
          {!d.paired ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void run(d.id, () => onPair(d.id))}
              className="flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-indigo-600 px-3 py-2 text-sm font-semibold active:bg-indigo-500 disabled:opacity-40"
            >
              <Link2 className="h-4 w-4" /> {busy ? "Koppelt…" : "Koppeln"}
            </button>
          ) : (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => void run(d.id, () => (d.connected ? onDisconnect(d.id) : onConnect(d.id)))}
                className={`flex flex-1 items-center justify-center gap-1.5 rounded-xl px-3 py-2 text-sm font-semibold disabled:opacity-40 ${
                  d.connected ? "bg-amber-600/40 active:bg-amber-600/60" : "bg-emerald-600/50 active:bg-emerald-600/70"
                }`}
              >
                {d.connected ? <Unlink2 className="h-4 w-4" /> : <Link2 className="h-4 w-4" />}
                {busy ? "…" : d.connected ? "Trennen" : "Verbinden"}
              </button>
              <button
                type="button"
                aria-label={`${d.name} entfernen`}
                disabled={busy}
                onClick={() => confirmRemove(d)}
                className="flex items-center justify-center rounded-xl bg-rose-600/35 px-3 py-2 text-sm font-semibold active:bg-rose-600/55 disabled:opacity-40"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            </>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="flex flex-col gap-4">
      {/* Status + Scan button */}
      <section className="flex flex-col gap-3 rounded-3xl bg-white/5 p-4 ring-1 ring-white/10">
        <div className="flex items-center justify-between">
          <span className="flex items-center gap-2 text-sm font-bold uppercase tracking-wider text-slate-300">
            <Bluetooth className="h-4 w-4 text-sky-400" /> Bluetooth-Status
          </span>
          <span
            className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ring-1 ${
              available && powered
                ? "bg-emerald-500/20 text-emerald-200 ring-emerald-400/40"
                : "bg-amber-500/20 text-amber-200 ring-amber-400/40"
            }`}
          >
            {available && powered ? "Aktiv" : "Nicht verfügbar"}
          </span>
        </div>
        <button
          type="button"
          onClick={() => {
            haptic();
            void onScan(scanning ? "stop" : "start");
          }}
          className={`flex items-center justify-center gap-2 rounded-2xl px-4 py-3 text-sm font-bold transition-colors ${
            scanning ? "bg-sky-600 active:bg-sky-500" : "bg-indigo-600 active:bg-indigo-500"
          }`}
        >
          {scanning ? <BluetoothSearching className="h-5 w-5" /> : <Radar className="h-5 w-5" />}
          {scanning ? "Suche läuft… (Stoppen)" : "Nach Geräten suchen"}
        </button>
      </section>

      {/* Controllers */}
      <section className="rounded-3xl bg-white/5 p-4 ring-1 ring-white/10">
        <h2 className="mb-3 flex items-center gap-2 text-sm font-bold uppercase tracking-wider text-indigo-300">
          <Gamepad2 className="h-4 w-4" /> Controller & Gamepads ({controllers.length})
        </h2>
        {controllers.length > 0 ? (
          <div className="flex flex-col gap-2.5">{controllers.map(renderDevice)}</div>
        ) : (
          <p className="text-sm text-slate-400">Kein Controller gekoppelt.</p>
        )}
      </section>

      {/* Other paired */}
      <section className="rounded-3xl bg-white/5 p-4 ring-1 ring-white/10">
        <h2 className="mb-3 flex items-center gap-2 text-sm font-bold uppercase tracking-wider text-slate-300">
          <Bluetooth className="h-4 w-4" /> Weitere gekoppelte Geräte ({otherPaired.length})
        </h2>
        {otherPaired.length > 0 ? (
          <div className="flex flex-col gap-2.5">{otherPaired.map(renderDevice)}</div>
        ) : (
          <p className="text-sm text-slate-400">Keine weiteren gekoppelten Geräte.</p>
        )}
      </section>

      {/* Nearby */}
      <section className="rounded-3xl bg-white/5 p-4 ring-1 ring-white/10">
        <h2 className="mb-3 flex items-center gap-2 text-sm font-bold uppercase tracking-wider text-sky-300">
          <BluetoothSearching className="h-4 w-4" /> Geräte in der Nähe ({nearby.length})
        </h2>
        {nearby.length > 0 ? (
          <div className="flex flex-col gap-2.5">{nearby.map(renderDevice)}</div>
        ) : (
          <p className="text-sm text-slate-400">
            {scanning
              ? "Suche nach Geräten im Pairing-Modus…"
              : "Tippe oben auf „Nach Geräten suchen“, um neue Geräte zu finden."}
          </p>
        )}
      </section>
    </div>
  );
}
