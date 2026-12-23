import { useEffect, useMemo, useRef, useState } from "react";
import { FocusContext, setFocus, useFocusable } from "@noriginmedia/norigin-spatial-navigation";
import {
  AlertTriangle,
  Bluetooth,
  Gamepad2,
  Globe,
  Lightbulb,
  LightbulbOff,
  Minus,
  Pause,
  Play,
  Plus,
  Power,
  Settings2,
  ShieldCheck,
  ShieldOff,
  Smartphone,
  Tv,
  Wifi,
  WifiOff,
  X,
} from "lucide-react";
import { BluetoothPage } from "./BluetoothPage";
import { Clock } from "./Clock";
import { Focusable } from "./Focusable";
import { MediaProgress } from "./MediaProgress";
import { PairPhoneOverlay } from "./PairPhoneOverlay";
import { SystemPage } from "./SystemPage";
import { useUpdates, vpnCountriesOf } from "@qouchpotato/ui-core";
import { UpdateBanner } from "./UpdateBanner";
import { UpdateOverlay } from "./UpdateOverlay";
import { useDaemon } from "./useDaemon";
import { useGamepadNavigation } from "./useGamepadNavigation";
import type { AmbilightMode, AppId, SystemState } from "./types";

export { PAIR_QR_TIMEOUT_MS, remoteQrUrl } from "./PairPhoneOverlay";

/**
 * PREVIEW_RELEASE (an app is about to start): stop every playing video/audio preview so the decoder and the
 * audio device are free. The shared hook acknowledges with UI_ACK afterwards.
 */
export function releasePreviews(root: ParentNode = document): number {
  let paused = 0;
  for (const media of root.querySelectorAll<HTMLMediaElement>("video, audio")) {
    if (media.paused) continue;
    try {
      media.pause();
      paused++;
    } catch {
      /* a media element that cannot pause must not block the app launch */
    }
  }
  return paused;
}

const MODE_LABELS: Record<AmbilightMode, string> = {
  ambilight: "Ambilight",
  bias_light: "Cinema Bias Light",
  effect: "Effect",
  off: "Off",
};
const MODE_ORDER: AmbilightMode[] = ["ambilight", "bias_light", "effect", "off"];

function Pill({ tone, children }: { tone: "ok" | "warn" | "off"; children: React.ReactNode }) {
  const tones = {
    ok: "bg-emerald-500/20 text-emerald-200 ring-emerald-400/40",
    warn: "bg-amber-500/20 text-amber-200 ring-amber-400/40",
    off: "bg-white/10 text-slate-300 ring-white/15",
  };
  return (
    <span
      className={`inline-flex items-center gap-[0.6rem] rounded-full px-[1.4rem] py-[0.7rem] text-[1.35rem] font-semibold ring-2 ${tones[tone]}`}
    >
      {children}
    </span>
  );
}

function VpnDrawer({
  state,
  onClose,
  onConnect,
  onDisconnect,
}: {
  state: SystemState | null;
  onClose: () => void;
  onConnect: (country: string) => void;
  onDisconnect: () => void;
}) {
  const { ref, focusKey, focusSelf } = useFocusable<object, HTMLDivElement>({
    focusKey: "VPN_DRAWER",
    isFocusBoundary: true,
    focusBoundaryDirections: ["up", "down", "left", "right"],
    saveLastFocusedChild: false,
  });
  useEffect(() => {
    focusSelf();
  }, [focusSelf]);
  const vpn = state?.vpn;
  // Countries come from the daemon config (`vpn.countries`); defaults only while it has not reported them.
  const countries = vpnCountriesOf(state);
  return (
    <FocusContext.Provider value={focusKey}>
      <div className="fixed inset-0 z-50 flex justify-end bg-black/70 backdrop-blur-sm">
        <aside
          ref={ref}
          className="flex h-full w-[40rem] flex-col gap-[1.4rem] bg-[#0b0d16] p-[2.5rem] shadow-2xl ring-1 ring-white/10"
        >
          <div className="flex items-center justify-between">
            <h2 className="flex items-center gap-[1rem] text-[2.4rem] font-extrabold">
              <ShieldCheck className="h-[2.6rem] w-[2.6rem] text-sky-300" /> NordVPN
            </h2>
            <Focusable
              focusKey="VPN_CLOSE"
              onPress={onClose}
              label="Schließen"
              className="rounded-full bg-white/10 p-[0.9rem]"
            >
              <X className="h-[2rem] w-[2rem]" />
            </Focusable>
          </div>
          <div className="rounded-[1.4rem] bg-white/5 p-[1.4rem] text-[1.3rem] leading-relaxed ring-1 ring-white/10">
            {vpn?.connected ? (
              <>
                <div className="text-[1.7rem] font-bold text-emerald-300">Verbunden</div>
                <div>Land: {vpn.country ?? "–"}</div>
                <div>Stadt: {vpn.city ?? "–"}</div>
                <div>IP: {vpn.ip ?? "–"}</div>
                <div>ISP: {vpn.isp ?? "–"}</div>
              </>
            ) : (
              <div className="text-[1.7rem] font-bold text-slate-300">Nicht verbunden</div>
            )}
          </div>
          <div className="flex flex-col gap-[0.8rem]">
            {countries.map((c) => {
              const active = vpn?.connected && vpn.country === c;
              return (
                <Focusable
                  key={c}
                  focusKey={`VPN_${c}`}
                  onPress={() => onConnect(c)}
                  className={`flex items-center justify-between rounded-[1.2rem] px-[1.6rem] py-[1.1rem] text-[1.7rem] font-semibold ${active ? "bg-emerald-600/40" : "bg-white/10"}`}
                >
                  <span className="flex items-center gap-[0.9rem]">
                    <Globe className="h-[1.8rem] w-[1.8rem]" /> {c}
                  </span>
                  {active && <span className="text-[1.2rem] text-emerald-200">aktiv</span>}
                </Focusable>
              );
            })}
          </div>
          <Focusable
            focusKey="VPN_DISCONNECT"
            onPress={onDisconnect}
            className="mt-auto flex items-center justify-center gap-[0.9rem] rounded-[1.2rem] bg-rose-600/40 px-[1.6rem] py-[1.2rem] text-[1.7rem] font-bold"
          >
            <ShieldOff className="h-[1.8rem] w-[1.8rem]" /> Trennen
          </Focusable>
        </aside>
      </div>
    </FocusContext.Provider>
  );
}

const APP_TILES: {
  id: Exclude<AppId, "launcher">;
  name: string;
  sub: string;
  gradient: string;
  key: string;
}[] = [
  {
    id: "youtube",
    name: "YouTube TV",
    sub: "Rot · F2",
    gradient: "from-red-600 to-rose-900",
    key: "TILE_YOUTUBE",
  },
  {
    id: "jellyfin",
    name: "Jellyfin",
    sub: "Grün · F3",
    gradient: "from-fuchsia-600 to-indigo-900",
    key: "TILE_JELLYFIN",
  },
  {
    id: "steam",
    name: "Steam",
    sub: "Big Picture",
    gradient: "from-sky-700 to-slate-900",
    key: "TILE_STEAM",
  },
  {
    id: "emulationstation",
    name: "EmulationStation",
    sub: "ES-DE · Retro Gaming",
    gradient: "from-emerald-600 to-teal-950",
    key: "TILE_EMULATIONSTATION",
  },
];

export default function App() {
  // Blue remote key (daemon ACTION_TOGGLE_VPN_OVERLAY → WS UI_COMMAND) toggles the VPN drawer directly.
  const daemon = useDaemon({
    onUiCommand: (command) => {
      if (command === "toggle_vpn_overlay") toggleDrawer();
      else if (command === "PREVIEW_RELEASE") releasePreviews();
    },
  });
  const { state, connected } = daemon;
  const updates = useUpdates(daemon.client);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [btOpen, setBtOpen] = useState(false);
  const [pairOpen, setPairOpen] = useState(false);
  const [systemOpen, setSystemOpen] = useState(false);

  useGamepadNavigation(true);

  // `preferredChildFocusKey` makes focusSelf() resolve straight to the YouTube tile (a separate setFocus() before
  // focusSelf() would be pulled back to ROOT's first child again).
  const { ref, focusKey, focusSelf } = useFocusable<object, HTMLDivElement>({
    focusKey: "ROOT",
    trackChildren: true,
    preferredChildFocusKey: "TILE_YOUTUBE",
  });
  useEffect(() => {
    focusSelf();
  }, [focusSelf]);

  // Latest values for the global key handler without re-binding it constantly.
  const live = useRef({ state, drawerOpen, btOpen, pairOpen, systemOpen, daemon });
  live.current = { state, drawerOpen, btOpen, pairOpen, systemOpen, daemon };

  const closeDrawer = (): void => {
    setDrawerOpen(false);
    window.setTimeout(() => setFocus("BTN_VPN"), 0);
  };
  const closeBt = (): void => {
    setBtOpen(false);
    window.setTimeout(() => setFocus("BTN_BLUETOOTH"), 0);
  };
  const closePair = (): void => {
    setPairOpen(false);
    window.setTimeout(() => setFocus("BTN_PAIR_PHONE"), 0);
  };
  const closePairRef = useRef(closePair);
  closePairRef.current = closePair;
  const closeSystem = (): void => {
    setSystemOpen(false);
    // The System page has its own update state: re-read it so the banner reflects a check / install done there.
    void updates.refresh();
    window.setTimeout(() => setFocus("BTN_SYSTEM"), 0);
  };

  // The overlay closes itself when the pairing code expires (legacy token QR: after 60 s); closing earlier or
  // unmounting clears its timer.
  const toggleDrawer = (): void => {
    if (live.current.drawerOpen) closeDrawer();
    else setDrawerOpen(true);
  };
  const toggleAmbilight = (): void => {
    const a = live.current.state?.ambilight;
    live.current.daemon.ambilight({ enabled: !(a?.enabled ?? false) });
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const d = live.current.daemon;
      switch (e.key) {
        case "F1":
          e.preventDefault();
          toggleDrawer();
          break;
        case "F2":
          e.preventDefault();
          d.launchApp("youtube");
          break;
        case "F3":
          e.preventDefault();
          d.launchApp("jellyfin");
          break;
        case "F4":
          e.preventDefault();
          toggleAmbilight();
          break;
        case "Escape":
        case "Backspace":
        case "BrowserBack":
          e.preventDefault();
          if (live.current.pairOpen) closePairRef.current();
          else if (live.current.systemOpen) closeSystem();
          else if (live.current.btOpen) closeBt();
          else if (live.current.drawerOpen) closeDrawer();
          break;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const amb = state?.ambilight;
  const vpn = state?.vpn;
  const media = state?.media;
  const bt = state?.bluetooth;
  const connectedControllers = useMemo(
    () => (bt?.devices ?? []).filter((d) => d.category === "gamepad" && d.connected).length,
    [bt],
  );
  const brightness = amb?.brightness ?? 0;
  // Step to the next multiple of 10 in the pressed direction (45 → 50 / 40), never by 15 or 20 points.
  const setBrightness = (delta: number): void => {
    const snapped = delta > 0 ? Math.floor(brightness / 10) * 10 : Math.ceil(brightness / 10) * 10;
    daemon.ambilight({ brightness: Math.min(100, Math.max(0, snapped + delta)) });
  };
  const setMode = (m: AmbilightMode): void =>
    daemon.ambilight(m === "effect" ? { mode: "effect", effect: amb?.active_effect ?? "Rainbow Swirl" } : { mode: m });

  const ambTone = useMemo(() => (!amb?.reachable ? "warn" : amb.enabled && amb.mode !== "off" ? "ok" : "off"), [amb]);

  return (
    <FocusContext.Provider value={focusKey}>
      <div ref={ref} className="relative flex h-screen w-screen flex-col gap-[2rem] p-[2.5rem]">
        {/* Status bar */}
        <header className="flex items-center justify-between gap-[1.5rem]">
          <div className="flex items-center gap-[1.2rem]">
            <div className="text-[2.6rem] font-black tracking-tight">
              Qouch<span className="text-indigo-400">Potato</span>
            </div>
            <Pill tone={connected ? "ok" : "warn"}>
              {connected ? <Wifi className="h-[1.5rem] w-[1.5rem]" /> : <WifiOff className="h-[1.5rem] w-[1.5rem]" />}
              {connected ? "Live" : "Offline"}
            </Pill>
          </div>
          <div className="flex items-center gap-[1.2rem]">
            <Pill tone={state?.tv_cec_connected ? "ok" : "off"}>
              <Tv className="h-[1.5rem] w-[1.5rem]" /> CEC {state?.tv_cec_connected ? "verbunden" : "getrennt"}
            </Pill>
            <Focusable
              focusKey="BTN_BLUETOOTH"
              onPress={() => setBtOpen(true)}
              label="Controller & Bluetooth"
              className="rounded-full"
            >
              <Pill tone={connectedControllers > 0 ? "ok" : bt?.available ? "off" : "warn"}>
                {connectedControllers > 0 ? (
                  <Gamepad2 className="h-[1.5rem] w-[1.5rem]" />
                ) : (
                  <Bluetooth className="h-[1.5rem] w-[1.5rem]" />
                )}
                {connectedControllers > 0 ? `${connectedControllers} Controller` : "Bluetooth"}
              </Pill>
            </Focusable>
            <Focusable focusKey="BTN_VPN" onPress={toggleDrawer} label="NordVPN" className="rounded-full">
              <Pill tone={vpn?.connected ? "ok" : "off"}>
                {vpn?.connected ? (
                  <ShieldCheck className="h-[1.5rem] w-[1.5rem]" />
                ) : (
                  <ShieldOff className="h-[1.5rem] w-[1.5rem]" />
                )}
                {vpn?.connected ? `${vpn.country ?? "VPN"} · ${vpn.ip ?? "–"}` : "VPN aus"}
              </Pill>
            </Focusable>
            <Focusable focusKey="BTN_AMBI_PILL" onPress={toggleAmbilight} label="Ambilight" className="rounded-full">
              <Pill tone={ambTone}>
                {amb?.enabled ? (
                  <Lightbulb className="h-[1.5rem] w-[1.5rem]" />
                ) : (
                  <LightbulbOff className="h-[1.5rem] w-[1.5rem]" />
                )}
                {amb?.reachable === false
                  ? "Hyperion n/a"
                  : `${amb?.enabled ? "An" : "Aus"} · ${brightness}% · ${amb ? MODE_LABELS[amb.mode] : "–"}`}
              </Pill>
            </Focusable>
            <Focusable
              focusKey="BTN_STANDBY"
              onPress={() => daemon.power("tv_standby")}
              label="TV Standby"
              className="rounded-full bg-white/10 p-[0.9rem]"
            >
              <span className="flex items-center gap-[0.7rem] px-[0.8rem] text-[1.35rem] font-semibold">
                <Power className="h-[1.6rem] w-[1.6rem]" /> TV Standby
              </span>
            </Focusable>
            <Focusable
              focusKey="BTN_SYSTEM"
              onPress={() => setSystemOpen(true)}
              label="System"
              className="rounded-full bg-white/10 p-[0.9rem]"
            >
              <span className="flex items-center gap-[0.7rem] px-[0.8rem] text-[1.35rem] font-semibold">
                <Settings2 className="h-[1.6rem] w-[1.6rem]" /> System
              </span>
            </Focusable>
            <Clock className="min-w-[8rem] text-right text-[2.8rem] font-bold tabular-nums" />
          </div>
        </header>

        {/* Update banner: only while a newer release is available; never steals the focus */}
        <UpdateBanner updates={updates} playing={state?.media?.state === "playing"} />

        {/* Main */}
        <main className="grid min-h-0 flex-1 grid-cols-[1fr_1fr_24rem] grid-rows-[1fr_auto] gap-[2rem]">
          <div className="col-span-2 grid min-h-0 grid-cols-2 grid-rows-2 gap-[1.8rem]">
            {APP_TILES.map((t) => {
              const active = state?.active_app === t.id;
              return (
                <Focusable
                  key={t.id}
                  focusKey={t.key}
                  onPress={() => daemon.launchApp(t.id)}
                  label={t.name}
                  className={`relative flex flex-col justify-end overflow-hidden rounded-[2.4rem] bg-gradient-to-br ${t.gradient} p-[2.2rem]`}
                >
                  {active && (
                    <span className="absolute right-[1.6rem] top-[1.6rem] flex items-center gap-[0.6rem] rounded-full bg-black/50 px-[1.2rem] py-[0.5rem] text-[1.2rem] font-bold">
                      <span className="h-[0.8rem] w-[0.8rem] rounded-full bg-emerald-400" /> AKTIV
                    </span>
                  )}
                  <div className="text-[3.4rem] font-black leading-none">{t.name}</div>
                  <div className="mt-[0.5rem] text-[1.4rem] text-white/80">{t.sub}</div>
                </Focusable>
              );
            })}
          </div>
          <div className="row-span-2 flex flex-col gap-[1.6rem]">
            {/* Pairing code / QR code on demand only (see PairPhoneOverlay); legacy daemons: token QR. */}
            <Focusable
              focusKey="BTN_PAIR_PHONE"
              onPress={() => setPairOpen(true)}
              label="Handy koppeln"
              className="flex flex-col items-center gap-[1rem] rounded-[2rem] bg-white/5 p-[1.8rem] ring-1 ring-white/10"
            >
              <Smartphone className="h-[3.4rem] w-[3.4rem] text-indigo-300" aria-hidden="true" />
              <span className="text-[1.7rem] font-bold">Handy koppeln</span>
              <span className="text-center text-[1.15rem] text-slate-400">
                QR-Code für die Smartphone-Fernbedienung anzeigen
              </span>
            </Focusable>
            {media && media.state !== "idle" && (
              <div className="rounded-[2rem] bg-white/5 p-[1.6rem] ring-1 ring-white/10">
                <div className="flex items-center gap-[0.7rem] text-[1.2rem] font-semibold uppercase tracking-wider text-indigo-300">
                  {media.state === "playing" ? (
                    <Play className="h-[1.3rem] w-[1.3rem]" />
                  ) : (
                    <Pause className="h-[1.3rem] w-[1.3rem]" />
                  )}
                  Now Playing
                </div>
                <div className="mt-[0.5rem] text-[1.7rem] font-bold leading-tight">{media.title ?? "–"}</div>
                {media.artist_or_series && <div className="text-[1.3rem] text-slate-300">{media.artist_or_series}</div>}
                <MediaProgress media={media} />
              </div>
            )}
          </div>

          {/* Ambilight quick control */}
          <section className="col-span-2 flex items-center gap-[2rem] rounded-[2rem] bg-white/5 p-[1.8rem] ring-1 ring-white/10">
            <div className="flex items-center gap-[1rem] text-[1.8rem] font-bold">
              <Lightbulb className="h-[2.2rem] w-[2.2rem] text-amber-300" /> Ambilight
            </div>
            <Focusable
              focusKey="AMBI_TOGGLE"
              onPress={toggleAmbilight}
              className={`rounded-[1.2rem] px-[1.6rem] py-[0.9rem] text-[1.5rem] font-bold ${amb?.enabled ? "bg-emerald-600/50" : "bg-white/10"}`}
            >
              {amb?.enabled ? "An" : "Aus"}
            </Focusable>
            <div className="flex items-center gap-[0.8rem]">
              <Focusable
                focusKey="AMBI_BRI_DOWN"
                onPress={() => setBrightness(-10)}
                label="Dunkler"
                className="rounded-[1rem] bg-white/10 p-[0.9rem]"
              >
                <Minus className="h-[1.7rem] w-[1.7rem]" />
              </Focusable>
              <div className="w-[6rem] text-center text-[1.7rem] font-bold tabular-nums">{brightness}%</div>
              <Focusable
                focusKey="AMBI_BRI_UP"
                onPress={() => setBrightness(10)}
                label="Heller"
                className="rounded-[1rem] bg-white/10 p-[0.9rem]"
              >
                <Plus className="h-[1.7rem] w-[1.7rem]" />
              </Focusable>
            </div>
            <div className="flex flex-wrap gap-[0.8rem]">
              {MODE_ORDER.map((m) => (
                <Focusable
                  key={m}
                  focusKey={`AMBI_MODE_${m}`}
                  onPress={() => setMode(m)}
                  className={`rounded-[1rem] px-[1.2rem] py-[0.8rem] text-[1.3rem] font-semibold ${amb?.mode === m ? "bg-indigo-600/60" : "bg-white/10"}`}
                >
                  {MODE_LABELS[m]}
                </Focusable>
              ))}
            </div>
          </section>
        </main>

        {/* Footer: SIMPLINK legend */}
        <footer className="flex items-center justify-center gap-[2.5rem] text-[1.3rem] text-slate-300">
          {[
            ["bg-red-500", "Rot", "YouTube"],
            ["bg-green-500", "Grün", "Jellyfin"],
            ["bg-yellow-400", "Gelb", "Ambilight"],
            ["bg-blue-500", "Blau", "VPN"],
          ].map(([c, name, action]) => (
            <span key={name} className="flex items-center gap-[0.7rem]">
              <span className={`h-[1.1rem] w-[1.1rem] rounded-full ${c}`} />
              <b>{name}</b> = {action}
            </span>
          ))}
        </footer>

        {/* REST/WebSocket errors (10-foot sized, not focusable: the remote's focus must not be stolen) */}
        {daemon.lastError && (
          <div
            role="alert"
            data-testid="error-banner"
            className="pointer-events-none absolute inset-x-[2.5rem] bottom-[2.5rem] z-50 flex items-center justify-center gap-[1.2rem] rounded-[2rem] bg-red-700/95 px-[2.4rem] py-[1.6rem] text-[2rem] font-bold shadow-2xl ring-2 ring-red-300/60"
          >
            <AlertTriangle className="h-[2.6rem] w-[2.6rem] shrink-0" aria-hidden="true" />
            <span>{daemon.lastError}</span>
          </div>
        )}

        {drawerOpen && (
          <VpnDrawer
            state={state}
            onClose={closeDrawer}
            onConnect={daemon.vpnConnect}
            onDisconnect={daemon.vpnDisconnect}
          />
        )}
        {btOpen && (
          <BluetoothPage
            bluetooth={bt}
            onClose={closeBt}
            onScan={daemon.btScan}
            onPair={daemon.btPair}
            onConnect={daemon.btConnect}
            onDisconnect={daemon.btDisconnect}
            onRemove={daemon.btRemove}
            onObserve={daemon.btObserve}
          />
        )}
        {pairOpen && <PairPhoneOverlay daemon={daemon} onClose={closePair} />}
        {systemOpen && <SystemPage client={daemon.client} onClose={closeSystem} />}
        <UpdateOverlay client={daemon.client} />
      </div>
    </FocusContext.Provider>
  );
}
