import { useEffect, useMemo, useRef, useState } from "react";
import { FocusContext, setFocus, useFocusable } from "@noriginmedia/norigin-spatial-navigation";
import QRCode from "qrcode";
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
  ShieldCheck,
  ShieldOff,
  Smartphone,
  Tv,
  Wifi,
  WifiOff,
  X,
} from "lucide-react";
import { BluetoothPage } from "./BluetoothPage";
import { Focusable } from "./Focusable";
import { DAEMON_URL, useDaemon } from "./useDaemon";
import { useGamepadNavigation } from "./useGamepadNavigation";
import { VPN_COUNTRIES, type AmbilightMode, type AppId, type SystemState } from "./types";

const REMOTE_URL: string = (import.meta.env.VITE_REMOTE_URL as string | undefined) || `${DAEMON_URL}/remote`;

/** URL encoded in the QR code: with an active API token the phone is authenticated right away. */
export function remoteQrUrl(base: string, token: string | null): string {
  if (!token) return base;
  try {
    const u = new URL(base);
    u.searchParams.set("token", token);
    return u.toString();
  } catch {
    return `${base}${base.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}`;
  }
}

const MODE_LABELS: Record<AmbilightMode, string> = {
  ambilight: "Ambilight",
  bias_light: "Cinema Bias Light",
  effect: "Effect",
  off: "Off",
};
const MODE_ORDER: AmbilightMode[] = ["ambilight", "bias_light", "effect", "off"];

function useClock(): string {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(t);
  }, []);
  return now.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
}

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

function fmtTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** The pairing QR code (it carries the API token) disappears on its own after this long. */
export const PAIR_QR_TIMEOUT_MS = 60_000;

function QrWidget({ token }: { token: string | null }) {
  const [src, setSrc] = useState<string>("");
  const target = remoteQrUrl(REMOTE_URL, token);
  useEffect(() => {
    let cancelled = false;
    QRCode.toDataURL(target, {
      margin: 1,
      width: 480,
      color: { dark: "#05060a", light: "#ffffff" },
    })
      .then((url) => !cancelled && setSrc(url))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [target]);
  return (
    <div className="flex flex-col items-center gap-[1rem]">
      {src ? (
        <img src={src} alt="QR-Code Mobile Remote" className="h-[22rem] w-[22rem] rounded-[1rem] bg-white" />
      ) : (
        <div className="h-[22rem] w-[22rem]" />
      )}
      <div className="text-[1.3rem] text-slate-300">QR scannen oder öffnen:</div>
      {/* The token itself is only inside the QR code, never printed on the TV. */}
      <div className="break-all text-center text-[1.4rem] font-mono text-indigo-200">{REMOTE_URL}</div>
      {token && <div className="text-[1.15rem] text-slate-400">QR-Code enthält den Zugangs-Token</div>}
    </div>
  );
}

/**
 * "Handy koppeln" overlay: shows the pairing QR code on demand only (it contains the API token, so it must not sit
 * on the home screen permanently). Closes via the close button, a click on the backdrop, Back/Escape (App key
 * handler) or automatically after {@link PAIR_QR_TIMEOUT_MS}.
 */
function PairPhoneOverlay({ token, onClose }: { token: string | null; onClose: () => void }) {
  const { ref, focusKey, focusSelf } = useFocusable<object, HTMLDivElement>({
    focusKey: "PAIR_OVERLAY",
    isFocusBoundary: true,
    focusBoundaryDirections: ["up", "down", "left", "right"],
    saveLastFocusedChild: false,
  });
  useEffect(() => {
    focusSelf();
  }, [focusSelf]);
  const [remaining, setRemaining] = useState(() => Math.ceil(PAIR_QR_TIMEOUT_MS / 1000));
  useEffect(() => {
    const t = window.setInterval(() => setRemaining((s) => Math.max(0, s - 1)), 1000);
    return () => window.clearInterval(t);
  }, []);
  return (
    <FocusContext.Provider value={focusKey}>
      {/* biome-ignore lint/a11y/useKeyWithClickEvents lint/a11y/noStaticElementInteractions: backdrop click is a mouse convenience; Back/Escape is handled globally */}
      <div
        data-testid="pair-backdrop"
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose(); // clicks inside the panel do not close it
        }}
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm"
      >
        <div
          ref={ref}
          role="dialog"
          aria-modal="true"
          aria-label="QR-Code zum Koppeln"
          className="flex w-[40rem] flex-col items-center gap-[1.4rem] rounded-[2.4rem] bg-[#0b0d16] p-[2.5rem] shadow-2xl ring-1 ring-white/10"
        >
          <div className="flex w-full items-center justify-between">
            <h2 className="flex items-center gap-[1rem] text-[2.4rem] font-extrabold">
              <Smartphone className="h-[2.6rem] w-[2.6rem] text-indigo-300" /> Handy koppeln
            </h2>
            <Focusable
              focusKey="PAIR_CLOSE"
              onPress={onClose}
              label="QR-Code schließen"
              className="rounded-full bg-white/10 p-[0.9rem]"
            >
              <X className="h-[2rem] w-[2rem]" />
            </Focusable>
          </div>
          <QrWidget token={token} />
          <div className="text-[1.15rem] tabular-nums text-slate-400" aria-live="polite">
            Wird in {remaining} s automatisch ausgeblendet
          </div>
        </div>
      </div>
    </FocusContext.Provider>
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
            {VPN_COUNTRIES.map((c) => {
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
    },
  });
  const { state, connected } = daemon;
  const clock = useClock();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [btOpen, setBtOpen] = useState(false);
  const [pairOpen, setPairOpen] = useState(false);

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
  const live = useRef({ state, drawerOpen, btOpen, pairOpen, daemon });
  live.current = { state, drawerOpen, btOpen, pairOpen, daemon };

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

  // The pairing QR code (contains the API token) hides itself after 60 s; closing earlier clears the timer.
  useEffect(() => {
    if (!pairOpen) return;
    const t = window.setTimeout(() => closePairRef.current(), PAIR_QR_TIMEOUT_MS);
    return () => window.clearTimeout(t);
  }, [pairOpen]);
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
            <div className="min-w-[8rem] text-right text-[2.8rem] font-bold tabular-nums">{clock}</div>
          </div>
        </header>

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
            {/* The QR code carries the API token: shown on demand only (see PairPhoneOverlay). */}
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
                <div className="mt-[0.8rem] h-[0.5rem] overflow-hidden rounded-full bg-white/10">
                  <div
                    className="h-full bg-indigo-400"
                    style={{
                      width: `${media.duration_sec > 0 ? Math.min(100, (media.position_sec / media.duration_sec) * 100) : 0}%`,
                    }}
                  />
                </div>
                <div className="mt-[0.4rem] text-[1.1rem] tabular-nums text-slate-400">
                  {fmtTime(media.position_sec)} / {fmtTime(media.duration_sec)}
                </div>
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
          />
        )}
        {pairOpen && <PairPhoneOverlay token={daemon.token} onClose={closePair} />}
      </div>
    </FocusContext.Provider>
  );
}
