import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Bluetooth,
  ChevronLeft,
  Clapperboard,
  Gamepad2,
  Globe,
  Home,
  Lightbulb,
  LightbulbOff,
  Moon,
  Music,
  Pause,
  Play,
  Power,
  RotateCcw,
  Search,
  Settings2,
  ShieldCheck,
  ShieldOff,
  SkipBack,
  SkipForward,
  Square,
  Tv,
  Type,
  Volume1,
  Volume2,
  VolumeX,
  Wifi,
  WifiOff,
  Hand,
  Monitor,
  X,
} from "lucide-react";
import {
  ambilightEffectsOf,
  defaultDeviceName,
  type PairingCompleteResponse,
  readPairCodeFromUrl,
  scrubPairCodeFromUrl,
  storeApiToken,
  useUpdates,
  vpnCountriesOf,
} from "@qouchpotato/ui-core";
import { UpdateBanner, UpdatingBanner } from "./UpdateBanner";
import { BluetoothView } from "./BluetoothView";
import { TwitchControls } from "./TwitchAccount";
import { LibraryView } from "./LibraryView";
import { exchangePairingCode, PairingForm, pairingErrorMessage } from "./PairingForm";
import { STEAM_SWITCH_PATH, SteamSwitchBanner } from "./SteamSwitch";
import { MusicView } from "./MusicView";
import { SystemView } from "./SystemView";
import { TrackSelect } from "./TrackSelect";
import { Btn, INPUT, Section, SELECTED } from "./ui";
import { haptic, useDaemon } from "./useDaemon";
import type { AmbilightMode, AppId, RemoteKey } from "./types";

const ICON = "h-6 w-6";

// ---------------------------------------------------------------------------
// Touchpad & D-Pad
// ---------------------------------------------------------------------------

function Touchpad({ onKey }: { onKey: (k: RemoteKey) => void }) {
  const anchor = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const STEP = 44; // px per swipe step; holding and dragging repeats

  return (
    <div
      className="flex h-64 touch-none items-center justify-center rounded-3xl bg-gradient-to-br from-indigo-900/40 to-slate-900 text-sm text-slate-400 ring-1 ring-white/10"
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        anchor.current = { x: e.clientX, y: e.clientY, moved: false };
      }}
      onPointerMove={(e) => {
        const a = anchor.current;
        if (!a) return;
        const dx = e.clientX - a.x;
        const dy = e.clientY - a.y;
        if (Math.max(Math.abs(dx), Math.abs(dy)) < STEP) return;
        const key: RemoteKey = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? "RIGHT" : "LEFT") : dy > 0 ? "DOWN" : "UP";
        haptic();
        onKey(key);
        a.x = e.clientX;
        a.y = e.clientY;
        a.moved = true;
      }}
      onPointerUp={() => {
        const a = anchor.current;
        anchor.current = null;
        if (a && !a.moved) {
          haptic(15);
          onKey("ENTER");
        }
      }}
      onPointerCancel={() => {
        anchor.current = null;
      }}
    >
      Wischen = Pfeiltasten · Tippen = OK
    </div>
  );
}

function DPad({ onKey }: { onKey: (k: RemoteKey) => void }) {
  const cell = "h-20 rounded-2xl bg-white/10 active:bg-white/25 flex items-center justify-center";
  const press = (k: RemoteKey) => () => {
    haptic();
    onKey(k);
  };
  return (
    <div className="mx-auto grid w-72 grid-cols-3 gap-2">
      <span />
      <button type="button" aria-label="Hoch" className={cell} onClick={press("UP")}>
        <ArrowUp className={ICON} />
      </button>
      <span />
      <button type="button" aria-label="Links" className={cell} onClick={press("LEFT")}>
        <ArrowLeft className={ICON} />
      </button>
      <button
        type="button"
        aria-label="OK"
        className={`${cell} !bg-indigo-600 text-lg font-bold active:!bg-indigo-400`}
        onClick={press("ENTER")}
      >
        OK
      </button>
      <button type="button" aria-label="Rechts" className={cell} onClick={press("RIGHT")}>
        <ArrowRight className={ICON} />
      </button>
      <span />
      <button type="button" aria-label="Runter" className={cell} onClick={press("DOWN")}>
        <ArrowDown className={ICON} />
      </button>
      <span />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Ambilight
// ---------------------------------------------------------------------------

const MODES: { id: AmbilightMode; label: string }[] = [
  { id: "ambilight", label: "Ambilight" },
  { id: "bias_light", label: "Cinema Bias Light" },
  { id: "effect", label: "Effect" },
  { id: "off", label: "Off" },
];
const COLOR_PRESETS: { label: string; rgb: [number, number, number]; css: string }[] = [
  { label: "Warmweiß", rgb: [255, 147, 41], css: "rgb(255,147,41)" },
  { label: "Neutralweiß", rgb: [255, 214, 170], css: "rgb(255,214,170)" },
  { label: "Rot", rgb: [255, 0, 0], css: "rgb(255,0,0)" },
  { label: "Grün", rgb: [0, 255, 0], css: "rgb(0,255,0)" },
  { label: "Blau", rgb: [0, 0, 255], css: "rgb(0,0,255)" },
  { label: "Violett", rgb: [140, 0, 255], css: "rgb(140,0,255)" },
];

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

/**
 * Entry: a scanned pairing QR code (`?pair=<code>`) is scrubbed from the address bar right away and exchanged
 * once for a device token (`POST /api/v1/pairing/complete`), which is stored like a scanned token; only then the
 * remote connects. After a manual pairing the remote reconnects with the new token (fresh `key`).
 */
export default function App() {
  const [pairCode] = useState(() => readPairCodeFromUrl());
  const [exchanging, setExchanging] = useState(pairCode !== null);
  const [pairError, setPairError] = useState<string | null>(null);
  const [generation, setGeneration] = useState(0);
  const exchange = useRef<Promise<PairingCompleteResponse> | null>(null);

  // Before the first paint: the one-time code must not linger in the URL bar, history or a home-screen bookmark.
  useLayoutEffect(() => {
    scrubPairCodeFromUrl();
  }, []);

  useEffect(() => {
    if (!pairCode) return;
    let active = true;
    // One exchange per page load (StrictMode runs effects twice; a code works only once).
    exchange.current ??= exchangePairingCode(pairCode, defaultDeviceName()).then((r) => {
      storeApiToken(r.token);
      return r;
    });
    exchange.current.then(
      () => {
        if (!active) return;
        setPairError(null);
        setExchanging(false);
      },
      (e: unknown) => {
        if (!active) return;
        setPairError(pairingErrorMessage(e));
        setExchanging(false);
      },
    );
    return () => {
      active = false;
    };
  }, [pairCode]);

  if (exchanging) {
    return (
      <div className="mx-auto flex min-h-screen max-w-md flex-col items-center justify-center gap-3 px-4 text-slate-300">
        <div role="status" className="text-lg font-semibold">
          Kopplung läuft …
        </div>
      </div>
    );
  }
  return (
    <RemoteApp
      key={generation}
      pairError={pairError}
      onPaired={(r) => {
        storeApiToken(r.token);
        setPairError(null);
        setGeneration((g) => g + 1);
      }}
    />
  );
}

function RemoteApp({
  pairError,
  onPaired,
}: {
  pairError: string | null;
  onPaired: (result: PairingCompleteResponse) => void;
}) {
  const d = useDaemon();
  const { state, connected } = d;
  const updates = useUpdates(d.client);
  const [page, setPage] = useState<"remote" | "library" | "music" | "bluetooth" | "system">("remote");
  const [padMode, setPadMode] = useState<"dpad" | "touch">("dpad");
  const [text, setText] = useState("");
  const [sliderValue, setSliderValue] = useState<number | null>(null);
  const debounce = useRef<number | undefined>(undefined);

  const key = (k: RemoteKey) => () => d.sendKey(k);
  const amb = state?.ambilight;
  // Both lists come from the daemon (Hyperion `serverinfo.effects`, config `vpn.countries`); the protocol
  // defaults are only used while the daemon has not reported them (yet).
  const effects = ambilightEffectsOf(state);
  const countries = vpnCountriesOf(state);
  const vpn = state?.vpn;
  const brightness = sliderValue ?? amb?.brightness ?? 0;

  useEffect(() => () => window.clearTimeout(debounce.current), []);

  const onSlider = (v: number): void => {
    setSliderValue(v);
    window.clearTimeout(debounce.current);
    debounce.current = window.setTimeout(() => {
      d.ambilight({ brightness: v });
      setSliderValue(null);
    }, 250);
  };

  const sendText = (submit: boolean): void => {
    if (!text && !submit) return;
    haptic();
    d.sendText(text, submit);
    if (submit) setText("");
  };

  const confirmPower = (action: "reboot" | "poweroff", label: string): void => {
    if (window.confirm(`${label} wirklich ausführen?`)) d.power(action);
  };

  const cancelSteamSwitch = (): void => {
    // The state reports what became of it.
    d.client.http.post(`${STEAM_SWITCH_PATH}/cancel`, {}).catch(() => {});
  };

  const apps: { id: AppId; label: string }[] = [
    { id: "launcher", label: "Launcher" },
    { id: "youtube", label: "YouTube" },
    { id: "jellyfin", label: "Jellyfin" },
    { id: "twitch", label: "Twitch" },
    { id: "steam", label: "Steam" },
    { id: "emulationstation", label: "ES-DE" },
    { id: "moonlight", label: "Moonlight" },
  ];

  return (
    <div className="mx-auto flex min-h-screen max-w-md flex-col gap-4 px-4 pb-10 pt-4">
      {/* Header */}
      <header className="flex items-center justify-between">
        <div className="flex items-center gap-2 text-xl font-black tracking-tight">
          <img alt="" src={`${import.meta.env.BASE_URL}icon.svg`} className="h-8 w-8 shrink-0" />
          <span>
            Qouch<span className="text-indigo-400">Potato</span>
          </span>
        </div>
        <span
          className={`flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold ring-1 ${connected ? "bg-emerald-500/20 text-emerald-200 ring-emerald-400/40" : "bg-amber-500/20 text-amber-200 ring-amber-400/40"}`}
        >
          {connected ? <Wifi className="h-4 w-4" /> : <WifiOff className="h-4 w-4" />}
          {connected ? "Verbunden" : "Getrennt"}
        </span>
      </header>

      {/* Page navigation */}
      <nav
        aria-label="Ansicht wechseln"
        className={`grid grid-cols-2 gap-2 [&>button]:text-[0.95rem] ${d.unauthorized ? "hidden" : ""}`}
      >
        <Btn onPress={() => setPage("remote")} className={page === "remote" ? SELECTED : ""}>
          <Gamepad2 className="h-5 w-5 shrink-0" /> Fernbedienung
        </Btn>
        <Btn onPress={() => setPage("library")} className={page === "library" ? SELECTED : ""}>
          <Clapperboard className="h-5 w-5" /> Mediathek
        </Btn>
        <Btn onPress={() => setPage("music")} className={page === "music" ? SELECTED : ""}>
          <Music className="h-5 w-5" /> Musik
        </Btn>
        <Btn onPress={() => setPage("bluetooth")} className={page === "bluetooth" ? SELECTED : ""}>
          <Bluetooth className="h-5 w-5" /> Bluetooth
        </Btn>
        <Btn onPress={() => setPage("system")} className={`col-span-2 ${page === "system" ? SELECTED : ""}`}>
          <Settings2 className="h-5 w-5" /> System
        </Btn>
      </nav>

      {!d.unauthorized && <UpdatingBanner client={d.client} />}
      {!d.unauthorized && <UpdateBanner updates={updates} />}
      {!d.unauthorized && state?.steam_switch && (
        <SteamSwitchBanner progress={state.steam_switch} onCancel={cancelSteamSwitch} />
      )}

      {d.unauthorized ? (
        // No / rejected / revoked token: pair manually with the code shown on the TV.
        <PairingForm onPaired={onPaired} initialError={pairError} />
      ) : page === "bluetooth" ? (
        <BluetoothView
          bluetooth={state?.bluetooth}
          onScan={d.btScan}
          onPair={d.btPair}
          onConnect={d.btConnect}
          onDisconnect={d.btDisconnect}
          onRemove={d.btRemove}
          onObserve={d.btObserve}
        />
      ) : page === "library" ? (
        <LibraryView client={d.client} state={state} />
      ) : page === "music" ? (
        <MusicView client={d.client} music={state?.music} />
      ) : page === "system" ? (
        <SystemView client={d.client} updates={updates} state={d.state} />
      ) : (
        <>
          {/* App switcher */}
          <div className="grid grid-cols-3 gap-2">
            {apps.map((a) => (
              <Btn
                key={a.id}
                onPress={() => d.launchApp(a.id)}
                className={
                  state?.active_app === a.id || (a.id === "steam" && state?.active_app === "steam_game")
                    ? "!bg-indigo-600 ring-2 ring-indigo-300"
                    : ""
                }
              >
                {a.label}
              </Btn>
            ))}
          </div>

          {state?.active_app === "twitch" && <TwitchControls client={d.client} />}
          {state?.media?.source === "mpv" && <TrackSelect client={d.client} tracks={state.media.tracks ?? []} />}

          {/* Remote */}
          <Section title="Fernbedienung" icon={<Gamepad2 className="h-4 w-4" />}>
            <div className="mb-3 grid grid-cols-2 gap-2">
              <Btn onPress={() => setPadMode("dpad")} className={padMode === "dpad" ? "!bg-indigo-600" : ""}>
                <Gamepad2 className="h-5 w-5" /> D-Pad
              </Btn>
              <Btn onPress={() => setPadMode("touch")} className={padMode === "touch" ? "!bg-indigo-600" : ""}>
                <Hand className="h-5 w-5" /> Touchpad
              </Btn>
            </div>
            {padMode === "dpad" ? <DPad onKey={(k) => d.sendKey(k)} /> : <Touchpad onKey={(k) => d.sendKey(k)} />}

            <div className="mt-3 grid grid-cols-2 gap-2">
              <Btn onPress={key("BACK")} label="Zurück">
                <ChevronLeft className="h-5 w-5" /> Back
              </Btn>
              <Btn onPress={key("HOME")} label="Home">
                <Home className="h-5 w-5" /> Home
              </Btn>
            </div>

            <div className="mt-2 grid grid-cols-4 gap-2">
              <Btn onPress={() => void d.mediaTransport("previous")} label="Zurück-Titel">
                <SkipBack className="h-5 w-5" />
              </Btn>
              <Btn onPress={() => void d.mediaTransport("toggle")} label="Play/Pause">
                <Play className="h-5 w-5" />
                <Pause className="h-5 w-5" />
              </Btn>
              <Btn onPress={key("STOP")} label="Stop">
                <Square className="h-5 w-5" />
              </Btn>
              <Btn onPress={() => void d.mediaTransport("next")} label="Nächster Titel">
                <SkipForward className="h-5 w-5" />
              </Btn>
            </div>

            <div className="mt-2 grid grid-cols-3 gap-2">
              <Btn onPress={key("VOL_DOWN")} label="Leiser">
                <Volume1 className="h-5 w-5" /> Vol−
              </Btn>
              <Btn onPress={key("MUTE")} label="Stumm">
                <VolumeX className="h-5 w-5" /> Mute
              </Btn>
              <Btn onPress={key("VOL_UP")} label="Lauter">
                <Volume2 className="h-5 w-5" /> Vol+
              </Btn>
            </div>

            <div className="mt-2 grid grid-cols-4 gap-2">
              <Btn onPress={key("RED")} label="Rot" className="!bg-red-600 active:!bg-red-400">
                &nbsp;
              </Btn>
              <Btn onPress={key("GREEN")} label="Grün" className="!bg-green-600 active:!bg-green-400">
                &nbsp;
              </Btn>
              <Btn onPress={key("YELLOW")} label="Gelb" className="!bg-yellow-500 active:!bg-yellow-300">
                &nbsp;
              </Btn>
              <Btn onPress={key("BLUE")} label="Blau" className="!bg-blue-600 active:!bg-blue-400">
                &nbsp;
              </Btn>
            </div>
          </Section>

          {/* Text sender */}
          <Section title="Tastatur" icon={<Type className="h-4 w-4" />}>
            <input
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") sendText(true);
              }}
              placeholder="Text für Suchfeld …"
              autoCapitalize="off"
              autoCorrect="off"
              enterKeyHint="search"
              className={INPUT}
            />
            <div className="mt-2 grid grid-cols-2 gap-2">
              <Btn onPress={() => sendText(false)}>
                <Type className="h-5 w-5" /> Tippen
              </Btn>
              <Btn onPress={() => sendText(true)} className="!bg-indigo-600">
                <Search className="h-5 w-5" /> Suchen / Enter
              </Btn>
            </div>
          </Section>

          {/* NordVPN */}
          <Section
            title="NordVPN"
            icon={vpn?.connected ? <ShieldCheck className="h-4 w-4" /> : <ShieldOff className="h-4 w-4" />}
          >
            <div className="mb-3 rounded-2xl bg-black/30 p-3 text-sm leading-relaxed">
              {vpn?.connected ? (
                <>
                  <div className="font-bold text-emerald-300">Verbunden</div>
                  <div>Land: {vpn.country ?? "–"}</div>
                  <div>Stadt: {vpn.city ?? "–"}</div>
                  <div>IP: {vpn.ip ?? "–"}</div>
                  <div>ISP: {vpn.isp ?? "–"}</div>
                </>
              ) : (
                <div className="font-bold text-slate-300">Nicht verbunden</div>
              )}
            </div>
            <div className="grid grid-cols-2 gap-2">
              {countries.map((c) => (
                <Btn
                  key={c}
                  onPress={() => d.vpnConnect(c)}
                  className={vpn?.connected && vpn.country === c ? "!bg-emerald-600/60 ring-2 ring-emerald-300" : ""}
                >
                  <Globe className="h-4 w-4" /> {c}
                </Btn>
              ))}
            </div>
            <Btn onPress={d.vpnDisconnect} className="mt-2 w-full !bg-rose-600/50">
              <ShieldOff className="h-5 w-5" /> Trennen
            </Btn>
          </Section>

          {/* Ambilight */}
          <Section
            title="Ambilight"
            icon={amb?.enabled ? <Lightbulb className="h-4 w-4" /> : <LightbulbOff className="h-4 w-4" />}
          >
            {amb?.reachable === false && <div className="mb-2 text-xs text-amber-300">Hyperion nicht erreichbar</div>}
            <Btn
              onPress={() => d.ambilight({ enabled: !amb?.enabled })}
              className={`w-full ${amb?.enabled ? "!bg-emerald-600/60" : ""}`}
            >
              {amb?.enabled ? <Lightbulb className="h-5 w-5" /> : <LightbulbOff className="h-5 w-5" />}
              {amb?.enabled ? "Ambilight An" : "Ambilight Aus"}
            </Btn>

            <label className="mt-4 block text-sm text-slate-300">
              Helligkeit: <b className="tabular-nums text-white">{brightness}%</b>
              <input
                type="range"
                min={0}
                max={100}
                step={1}
                value={brightness}
                onChange={(e) => onSlider(Number(e.target.value))}
                className="mt-2 w-full accent-indigo-400"
              />
            </label>

            <div className="mt-3 grid grid-cols-2 gap-2">
              {MODES.map((m) => (
                <Btn
                  key={m.id}
                  onPress={() =>
                    d.ambilight(
                      m.id === "effect"
                        ? {
                            mode: "effect",
                            effect: amb?.active_effect ?? effects[0] ?? "Rainbow Swirl",
                          }
                        : { mode: m.id },
                    )
                  }
                  className={amb?.mode === m.id ? "!bg-indigo-600" : ""}
                >
                  {m.label}
                </Btn>
              ))}
            </div>

            <div className="mt-3 text-xs font-semibold uppercase tracking-wider text-slate-400">Effekte</div>
            <div className="mt-2 grid grid-cols-2 gap-2">
              {effects.map((e) => (
                <Btn
                  key={e}
                  onPress={() => d.ambilight({ mode: "effect", effect: e })}
                  className={amb?.mode === "effect" && amb.active_effect === e ? "!bg-indigo-600" : ""}
                >
                  {e}
                </Btn>
              ))}
            </div>

            <div className="mt-3 text-xs font-semibold uppercase tracking-wider text-slate-400">Bias Light Farben</div>
            <div className="mt-2 grid grid-cols-3 gap-2">
              {COLOR_PRESETS.map((c) => (
                <Btn
                  key={c.label}
                  onPress={() => d.ambilight({ mode: "bias_light", color_rgb: c.rgb })}
                  className="text-sm"
                >
                  <span className="h-4 w-4 rounded-full ring-1 ring-white/40" style={{ background: c.css }} />
                  {c.label}
                </Btn>
              ))}
            </div>
          </Section>

          {/* Power */}
          <Section title="Power" icon={<Power className="h-4 w-4" />}>
            <div className="grid grid-cols-2 gap-2">
              <Btn onPress={() => d.power("tv_on")}>
                <Tv className="h-5 w-5" /> TV On
              </Btn>
              <Btn onPress={() => d.power("tv_standby")}>
                <Moon className="h-5 w-5" /> TV Standby
              </Btn>
              <Btn onPress={() => d.power("suspend")}>
                <Moon className="h-5 w-5" /> PC Suspend
              </Btn>
              <Btn onPress={() => confirmPower("reboot", "PC Neustart")} className="!bg-amber-600/50">
                <RotateCcw className="h-5 w-5" /> PC Reboot
              </Btn>
              <Btn onPress={() => confirmPower("poweroff", "PC Herunterfahren")} className="col-span-2 !bg-rose-600/50">
                <Power className="h-5 w-5" /> PC Poweroff
              </Btn>
              <Btn
                onPress={() => d.systemApp("desktop")}
                className={`col-span-2 ${state?.active_app === "desktop" ? "!bg-indigo-600 ring-2 ring-indigo-300" : ""}`}
              >
                <Monitor className="h-5 w-5" /> Zum Windows-Desktop
              </Btn>
            </div>
          </Section>
        </>
      )}

      {/* REST/WebSocket errors: dismissible toast above the safe area, auto-hides after ~5 s */}
      {d.lastError && (
        <div
          role="alert"
          data-testid="error-toast"
          className="fixed inset-x-4 bottom-[max(1rem,env(safe-area-inset-bottom))] z-50 mx-auto flex max-w-md items-start gap-3 rounded-2xl bg-red-700/95 px-4 py-3 text-sm font-semibold shadow-xl ring-1 ring-red-300/50"
        >
          <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 break-words">{d.lastError}</span>
          <button
            type="button"
            aria-label="Fehlermeldung schließen"
            onClick={d.clearError}
            className="-m-1 rounded-full p-2 active:bg-white/20"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
}
