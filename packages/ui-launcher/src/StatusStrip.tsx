import { FocusContext, useFocusable } from "@noriginmedia/norigin-spatial-navigation";
import {
  Bluetooth,
  Gamepad2,
  Lightbulb,
  LightbulbOff,
  Pause,
  Play,
  Power,
  Settings2,
  ShieldCheck,
  ShieldOff,
  Smartphone,
  Tv,
  Wifi,
  WifiOff,
} from "lucide-react";
import { ambilightTone, MODE_LABELS } from "./ambilight";
import { Focusable } from "./Focusable";
import { MediaProgress } from "./MediaProgress";
import { Pill } from "./Pill";
import type { MediaState, SystemState } from "./types";

const ICON = "h-[1.4rem] w-[1.4rem]";

function NowPlaying({ media }: { media: MediaState }) {
  const Icon = media.state === "playing" ? Play : Pause;
  return (
    <div className="w-[30rem] rounded-[1.4rem] bg-white/5 px-[1.4rem] py-[0.9rem] ring-1 ring-white/10">
      <div className="flex items-center gap-[0.6rem] text-[1.05rem] font-semibold uppercase tracking-wider text-indigo-300">
        <Icon className="h-[1.2rem] w-[1.2rem]" aria-hidden="true" />
        Now Playing
      </div>
      <div className="truncate text-[1.4rem] font-bold leading-tight">{media.title ?? "–"}</div>
      {media.artist_or_series && <div className="truncate text-[1.15rem] text-slate-300">{media.artist_or_series}</div>}
      <MediaProgress media={media} />
    </div>
  );
}

const COLOR_KEYS = [
  ["bg-red-500", "Rot", "YouTube"],
  ["bg-green-500", "Grün", "Jellyfin"],
  ["bg-yellow-400", "Gelb", "Schnelleinstellungen"],
  ["bg-blue-500", "Blau", "VPN"],
] as const;

export interface StatusStripProps {
  state: SystemState | null;
  connected: boolean;
  onBluetooth: () => void;
  onVpn: () => void;
  onAmbilight: () => void;
  onStandby: () => void;
  onSystem: () => void;
  onPairPhone: () => void;
}

/** Bottom of „Start“: playback, status pills and the colour key legend. */
export function StatusStrip({
  state,
  connected,
  onBluetooth,
  onVpn,
  onAmbilight,
  onStandby,
  onSystem,
  onPairPhone,
}: StatusStripProps) {
  const { ref, focusKey } = useFocusable<object, HTMLElement>({ focusKey: "HUD", saveLastFocusedChild: false });
  const { media, vpn, ambilight: amb, bluetooth: bt } = state ?? {};
  const controllers = (bt?.devices ?? []).filter((d) => d.category === "gamepad" && d.connected).length;
  return (
    <FocusContext.Provider value={focusKey}>
      <footer ref={ref} className="qp-hud qp-chrome qp-page-x relative z-10 flex flex-col gap-[1rem]">
        <div className="flex items-end justify-between gap-[1.5rem]">
          {media && media.state !== "idle" ? <NowPlaying media={media} /> : <span />}
          <div className="flex flex-wrap items-center justify-end gap-[0.9rem]">
            <span data-testid="connection-status">
              <Pill tone={connected ? "ok" : "warn"}>
                {connected ? <Wifi className={ICON} /> : <WifiOff className={ICON} />}
                {connected ? "Live" : "Offline"}
              </Pill>
            </span>
            <Pill tone={state?.tv_cec_connected ? "ok" : "off"}>
              <Tv className={ICON} /> CEC {state?.tv_cec_connected ? "verbunden" : "getrennt"}
            </Pill>
            <Focusable
              focusKey="BTN_BLUETOOTH"
              onPress={onBluetooth}
              label="Controller & Bluetooth"
              className="rounded-full"
            >
              <Pill tone={controllers > 0 ? "ok" : bt?.available ? "off" : "warn"}>
                {controllers > 0 ? <Gamepad2 className={ICON} /> : <Bluetooth className={ICON} />}
                {controllers > 0 ? `${controllers} Controller` : "Bluetooth"}
              </Pill>
            </Focusable>
            <Focusable focusKey="BTN_VPN" onPress={onVpn} label="NordVPN" className="rounded-full">
              <Pill tone={vpn?.connected ? "ok" : "off"}>
                {vpn?.connected ? <ShieldCheck className={ICON} /> : <ShieldOff className={ICON} />}
                {vpn?.connected ? `${vpn.country ?? "VPN"} · ${vpn.ip ?? "–"}` : "VPN aus"}
              </Pill>
            </Focusable>
            <Focusable focusKey="BTN_AMBI_PILL" onPress={onAmbilight} label="Ambilight" className="rounded-full">
              <Pill tone={ambilightTone(amb)}>
                {amb?.enabled ? <Lightbulb className={ICON} /> : <LightbulbOff className={ICON} />}
                {amb?.reachable === false
                  ? "Hyperion n/a"
                  : `${amb?.enabled ? "An" : "Aus"} · ${amb?.brightness ?? 0}% · ${amb ? MODE_LABELS[amb.mode] : "–"}`}
              </Pill>
            </Focusable>
            <Focusable focusKey="BTN_STANDBY" onPress={onStandby} label="TV Standby" className="rounded-full">
              <Pill tone="off">
                <Power className={ICON} /> TV Standby
              </Pill>
            </Focusable>
            <Focusable focusKey="BTN_SYSTEM" onPress={onSystem} label="System" className="rounded-full">
              <Pill tone="off">
                <Settings2 className={ICON} /> System
              </Pill>
            </Focusable>
            {/* Pairing code / QR code on demand only (see PairPhoneOverlay); legacy daemons: token QR. */}
            <Focusable focusKey="BTN_PAIR_PHONE" onPress={onPairPhone} label="Handy koppeln" className="rounded-full">
              <Pill tone="off">
                <Smartphone className={ICON} /> Handy koppeln
              </Pill>
            </Focusable>
          </div>
        </div>
        <div className="flex items-center justify-center gap-[2.5rem] text-[1.15rem] text-slate-400">
          {COLOR_KEYS.map(([color, name, action]) => (
            <span key={name} className="flex items-center gap-[0.6rem]">
              <span className={`h-[0.9rem] w-[0.9rem] rounded-full opacity-70 ${color}`} />
              <b>{name}</b> = {action}
            </span>
          ))}
        </div>
      </footer>
    </FocusContext.Provider>
  );
}
