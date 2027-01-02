import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  doesFocusableExist,
  FocusContext,
  getCurrentFocusKey,
  useFocusable,
} from "@noriginmedia/norigin-spatial-navigation";
import { AlertTriangle, Globe, Info, ShieldCheck, ShieldOff, X } from "lucide-react";
import {
  type CatalogItem,
  type CatalogPlayConfirmation,
  daemonErrorMessage,
  playCatalogItem,
  REMOTE_KEY_EVENT,
  uiSettingsOf,
  useSettings,
  useUpdates,
  vpnCountriesOf,
} from "@qouchpotato/ui-core";
import type { LaunchableApp } from "./AppsRow";
import { AmbientScreen } from "./AmbientScreen";
import { BluetoothPage } from "./BluetoothPage";
import type { CacheControls } from "./CacheBrowser";
import { CachePage, type CacheView } from "./CachePage";
import { CinemaHint } from "./CinemaHint";
import { type NavTarget, primaryAction } from "./catalog-ui";
import { DetailsPage } from "./DetailsPage";
import { Focusable } from "./Focusable";
import type { PlayHandler } from "./HeroInfo";
import { IdleBackground } from "./IdleBackground";
import { LaunchOverlay } from "./LaunchOverlay";
import { MiniPlayer } from "./MiniPlayer";
import { MusicPage } from "./MusicPage";
import { type GalleryControls, PhotoGallery } from "./PhotoGallery";
import { PhotosPage } from "./PhotosPage";
import { PairPhoneOverlay } from "./PairPhoneOverlay";
import { ProfilePickerOverlay } from "./ProfilePickerOverlay";
import { SteamSwitchConfirm, SteamSwitchProgress } from "./SteamSwitchOverlay";
import { QuickSettingsDrawer } from "./QuickSettingsDrawer";
import { SectionPage } from "./SectionPage";
import { SettingsPage, type SettingsTab } from "./SettingsPage";
import { SetupGuide } from "./SetupGuide";
import { afterPaint, dismissSplash, SPLASH_MAX_MS, UI_READY_SETTINGS_GRACE_MS } from "./splash";
import { StatusStrip } from "./StatusStrip";
import { SystemPage } from "./SystemPage";
import { navKeyOf, TopNav } from "./TopNav";
import type { SystemState } from "./types";
import { UpdateBanner } from "./UpdateBanner";
import { UpdateOverlay } from "./UpdateOverlay";
import { ERROR_CLEAR_MS, useDaemon } from "./useDaemon";
import { fadeOutTrailers, hasAudibleTrailer, releaseMedia } from "./trailer-player";
import { useAmbient } from "./useAmbient";
import { useGamepadNavigation } from "./useGamepadNavigation";
import { useLaunchScreen } from "./useLaunchScreen";
import { useTrailerSession } from "./useTrailerSession";
import { OledProtection } from "./useOledProtection";
import { focusLater, type OverlayRoute, useRouter } from "./useRouter";

export { PAIR_QR_TIMEOUT_MS, remoteQrUrl } from "./PairPhoneOverlay";

/** Below the 300 ms the daemon waits for the acknowledgement before it starts an app. */
const APP_FADE_MS = 200;

/**
 * PREVIEW_RELEASE (an app is about to start): stop every playing video/audio preview so the decoder and the
 * audio device are free. The shared hook acknowledges with UI_ACK afterwards.
 */
export function releasePreviews(root: ParentNode = document): number {
  let paused = 0;
  for (const media of root.querySelectorAll<HTMLMediaElement>("video, audio")) {
    try {
      if (!media.paused) paused++;
      releaseMedia(media);
    } catch {
      /* a media element that cannot pause must not block the app launch */
    }
  }
  return paused;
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
      <div className="fixed inset-0 z-50 flex justify-end bg-black/70">
        <aside
          ref={ref}
          className="qp-drawer flex h-full w-[40rem] flex-col gap-[1.4rem] overflow-y-auto bg-[#0b0d16] ring-1 ring-white/10"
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

/** Slide-out panel above the pages; opening one replaces the other. */
type Panel = "quick" | "vpn";

interface PlayMessage {
  kind: "error" | "notice";
  text: string;
}

/** 10-foot sized message; not focusable: the remote's focus must not be stolen. */
function Banner({ message }: { message: PlayMessage }) {
  const error = message.kind === "error";
  const Icon = error ? AlertTriangle : Info;
  return (
    <div
      role={error ? "alert" : "status"}
      data-testid={error ? "error-banner" : "notice-banner"}
      className={`pointer-events-none fixed inset-x-[2.5rem] bottom-[2.5rem] z-[55] flex items-center justify-center gap-[1.2rem] rounded-[2rem] px-[2.4rem] py-[1.6rem] text-[2rem] font-bold shadow-2xl ring-2 ${error ? "bg-red-700/95 ring-red-300/60" : "bg-slate-800/95 ring-white/20"}`}
    >
      <Icon className="h-[2.6rem] w-[2.6rem] shrink-0" aria-hidden="true" />
      <span>{message.text}</span>
    </div>
  );
}

/** Static elements at the top or bottom edge, moved by the pixel shift. */
function Hud({ children }: { children: ReactNode }) {
  return <div className="qp-hud qp-chrome qp-page-x relative z-10 empty:hidden">{children}</div>;
}

/** Focus container of an open overlay page (fallback when the element to return to is gone). */
const OVERLAY_KEYS: Record<OverlayRoute["name"], string> = {
  details: "DETAILS_PAGE",
  bluetooth: "BT_PAGE",
  system: "SYSTEM_PAGE",
  gallery: "GALLERY_PAGE",
  cache: "CACHE_PAGE",
};

interface SteamAsk {
  item: CatalogItem;
  confirmation: CatalogPlayConfirmation;
  returnFocus: string;
}

export default function App() {
  // Blue remote key (daemon ACTION_TOGGLE_VPN_OVERLAY → WS UI_COMMAND) toggles the VPN drawer directly.
  const daemon = useDaemon({
    onUiCommand: (command, { fadeMs }) => {
      if (command === "toggle_vpn_overlay") togglePanel("vpn");
      else if (command === "PREVIEW_RELEASE") {
        // Before an app starts the daemon names no time; a trailer with sound still gets a short fade.
        const ms = fadeMs ?? (hasAudibleTrailer() ? APP_FADE_MS : 0);
        if (ms) return fadeOutTrailers(ms).then(() => void releasePreviews());
        releasePreviews();
      } else if (command === "UI_REVEAL") trailers.cinema.gate.reveal();
      else if (command === "PREVIEW_MUTE") trailers.mute();
      else if (command === "open_jellyfin_profile_picker") openPicker();
    },
  });
  const { state, connected, client } = daemon;

  const ready = connected && state !== null;
  useEffect(() => {
    if (ready) {
      dismissSplash();
      return;
    }
    const timeout = window.setTimeout(dismissSplash, SPLASH_MAX_MS);
    return () => window.clearTimeout(timeout);
  }, [ready]);
  const updates = useUpdates(client);
  const settings = useSettings(client);
  // The native launch / update screen stays in front until this page is really there (daemon `UI_READY`).
  const settled = settings.settings !== null;
  useEffect(() => {
    if (!ready) return;
    return afterPaint(() => client.reportUiReady(), settled ? 0 : UI_READY_SETTINGS_GRACE_MS);
  }, [ready, settled, client]);
  const ui = useMemo(() => uiSettingsOf(settings.settings), [settings.settings]);
  const router = useRouter();
  const { page, overlay, navigate, open, back, setRoot } = router;
  const [panel, setPanel] = useState<Panel | null>(null);
  const [pairOpen, setPairOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [message, setMessage] = useState<PlayMessage | null>(null);
  /** A game that needs another Steam account, until the user has decided. */
  const [steamAsk, setSteamAsk] = useState<SteamAsk | null>(null);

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

  // „Startbereich“: applied once, when the settings arrive for the first time.
  const loaded = settings.settings !== null;
  const rootApplied = useRef(false);
  useEffect(() => {
    if (!loaded || rootApplied.current) return;
    rootApplied.current = true;
    setRoot(ui.default_section);
  }, [loaded, ui.default_section, setRoot]);

  // Latest values for the global key handler and the stable callbacks below.
  const live = useRef({ state, daemon, panel, pairOpen, pickerOpen, page, overlay, updates, modal: false });
  const steamSwitch = state?.steam_switch ?? null;
  const steamProgress = steamSwitch && steamSwitch.phase !== "failed" ? steamSwitch : null;
  const [setupOpen, setSetupOpen] = useState(false);
  const onScreen = state?.active_app === undefined || state.active_app === "launcher";
  const launch = useLaunchScreen(onScreen);
  const { show: showLaunch, started: launchStarted, hide: hideLaunch } = launch;
  // Switching the Steam account has a progress of its own.
  const launching = steamProgress === null ? launch.item : null;
  const modal = steamAsk !== null || steamProgress !== null || setupOpen || launching !== null;
  live.current = { state, daemon, panel, pairOpen, pickerOpen, page, overlay, updates, modal };

  const details = overlay?.name === "details";
  const ambient = useAmbient(client, state);
  const trailers = useTrailerSession({
    client,
    settings: settings.settings,
    state,
    covered: modal || pairOpen || pickerOpen || (overlay !== null && !details) || page.name === "settings",
    busy: panel !== null || message !== null,
    ambient,
  });
  useGamepadNavigation(trailers.cinema.gate);
  const { toggleSound, sound: trailerOn } = trailers;
  const trailerPlays = trailers.status?.phase === "playing" && trailers.status.hasAudio;
  const trailerSound = useMemo(
    () => (trailerPlays ? { on: trailerOn, toggle: () => void toggleSound() } : undefined),
    [trailerPlays, trailerOn, toggleSound],
  );

  // Leaving a page with its own update state: re-read it so the banner reflects a check / install done there.
  const previousPage = useRef(page.name);
  useEffect(() => {
    if (previousPage.current === "settings" && page.name !== "settings") void live.current.updates.refresh();
    previousPage.current = page.name;
  }, [page.name]);

  const fallbackKey = (): string => {
    const { page: currentPage, overlay: currentOverlay } = live.current;
    return currentOverlay ? OVERLAY_KEYS[currentOverlay.name] : navKeyOf(currentPage.name);
  };

  /** Focused again when the open panel (and everything opened from it) is closed. */
  const panelReturn = useRef<string>("TILE_YOUTUBE");
  const showPanel = (next: Panel): void => {
    if (live.current.pairOpen || live.current.pickerOpen) return;
    if (live.current.panel === null) {
      // The VPN pill is the home of the VPN drawer, no matter how it was opened.
      const pill = next === "vpn" && !live.current.overlay && doesFocusableExist("BTN_VPN");
      panelReturn.current = pill ? "BTN_VPN" : getCurrentFocusKey();
    }
    setPanel(next);
  };
  const closePanel = (): void => {
    setPanel(null);
    focusLater(panelReturn.current, fallbackKey());
  };
  const togglePanel = (which: Panel): void => {
    if (live.current.panel === which) closePanel();
    else showPanel(which);
  };

  const pairReturn = useRef<string>("BTN_PAIR_PHONE");
  const openPair = (returnKey: string): void => {
    pairReturn.current = returnKey;
    setPairOpen(true);
  };
  const closePair = (): void => {
    setPairOpen(false);
    focusLater(pairReturn.current, fallbackKey());
  };

  /** „Wer schaut?“: replaces an open panel; closing returns to where that was opened from. */
  const pickerReturn = useRef<string>("TILE_JELLYFIN");
  const openPicker = (): void => {
    const { pickerOpen: already, panel: openPanel, pairOpen: pairing } = live.current;
    if (already) return;
    pickerReturn.current = pairing ? pairReturn.current : openPanel ? panelReturn.current : getCurrentFocusKey();
    setPanel(null);
    setPairOpen(false);
    setPickerOpen(true);
  };
  const closePicker = (): void => {
    setPickerOpen(false);
    focusLater(pickerReturn.current, fallbackKey());
  };

  const gallery = useRef<GalleryControls>(null);
  const cache = useRef<CacheControls>(null);
  const goBack = (): boolean => {
    // A photo over the whole screen goes back to the grid first, a cache entry to its list.
    if (gallery.current?.back() || cache.current?.back()) return true;
    // The System page has its own update state, see above.
    if (live.current.overlay?.name === "system") void live.current.updates.refresh();
    return back();
  };

  // Jellyfin filter chip; kept while moving between sections.
  const [accountFilter, setAccountFilter] = useState<string | null>(null);

  // Playback of catalog items: one request at a time, errors and questions of the daemon appear as a banner.
  const starting = useRef(false);
  const play = useCallback<PlayHandler>(
    (item, options = {}) => {
      if (starting.current) return;
      starting.current = true;
      setMessage(null);
      showLaunch(item);
      // A card of exactly one account (e.g. its „Weiterschauen“) plays as that account.
      const only = item.accounts?.length === 1 ? item.accounts[0]?.id : undefined;
      playCatalogItem({ client, id: item.id, ...(only ? { profile: only } : {}), ...options })
        .then(
          (result) => {
            if (result.started) launchStarted();
            else hideLaunch();
            if (result.confirmation?.kind === "steam_account") {
              setSteamAsk({ item, confirmation: result.confirmation, returnFocus: getCurrentFocusKey() });
            } else if (result.message && (result.confirmation_required || !result.started)) {
              setMessage({ kind: "notice", text: result.message });
            }
          },
          (e: unknown) => {
            hideLaunch();
            setMessage({ kind: "error", text: `${item.title}: ${daemonErrorMessage(e)}` });
          },
        )
        .finally(() => {
          starting.current = false;
        });
    },
    [client, showLaunch, launchStarted, hideLaunch],
  );
  const closeSteamAsk = (): void => {
    setSteamAsk(null);
    if (steamAsk) focusLater(steamAsk.returnFocus, fallbackKey());
  };
  const confirmSteamSwitch = (): void => {
    if (!steamAsk) return;
    closeSteamAsk();
    play(steamAsk.item, { profile: steamAsk.confirmation.steam_id, confirm: true });
  };
  const cancelSteamSwitch = useCallback(() => {
    client.http
      .post("/api/v1/steam/switch-account/cancel", {})
      .catch((e: unknown) => setMessage({ kind: "error", text: daemonErrorMessage(e) }));
  }, [client]);
  // The progress takes the focus; it goes back to where it was.
  const switching = steamProgress !== null;
  const switchReturn = useRef<string | null>(null);
  useEffect(() => {
    if (switching) switchReturn.current ??= getCurrentFocusKey();
    else if (switchReturn.current) {
      const key = /^STEAM_SWITCH/.test(switchReturn.current) ? "" : switchReturn.current;
      switchReturn.current = null;
      focusLater(key || navKeyOf(live.current.page.name), navKeyOf(live.current.page.name));
    }
  }, [switching]);
  const switchFailure = steamSwitch?.phase === "failed" ? steamSwitch.message : undefined;
  useEffect(() => {
    if (switchFailure) setMessage({ kind: "error", text: switchFailure });
  }, [switchFailure]);

  useEffect(() => {
    if (!message) return;
    const timer = window.setTimeout(() => setMessage(null), ERROR_CLEAR_MS);
    return () => window.clearTimeout(timer);
  }, [message]);

  const focusedItem = useRef<CatalogItem | null>(null);
  const handleItemFocus = useCallback((item: CatalogItem | null) => {
    focusedItem.current = item;
  }, []);
  /** A title is selected on the section page: the idle background gives way to its backdrop. */
  const [selection, setSelection] = useState(false);
  const openDetails = useCallback((item: CatalogItem) => open({ name: "details", item }), [open]);
  const openGallery = useCallback(() => open({ name: "gallery" }), [open]);
  const openCache = useCallback((view: CacheView) => open({ name: "cache", view }), [open]);
  /** PLAY_PAUSE / gamepad X: starts the item on screen; `false` if there is none. */
  const playCurrent = (): boolean => {
    const { overlay: top, panel: openPanel, pairOpen: pairing, pickerOpen: picking } = live.current;
    if (openPanel || pairing || picking || live.current.modal || (top && top.name !== "details")) return false;
    const item = top ? top.item : /^(CARD_|HERO)/.test(getCurrentFocusKey()) ? focusedItem.current : null;
    if (!item) return false;
    const action = primaryAction(item);
    if (action) play(item, action.resume !== undefined ? { resume: action.resume } : {});
    else if (!top) openDetails(item);
    return true;
  };

  const handleNavigate = useCallback((target: NavTarget) => navigate({ name: target }), [navigate]);
  const openSettings = useCallback(
    (tab: SettingsTab) => {
      navigate({ name: "settings", tab });
      focusLater(`SETTINGS_TAB_${tab}`, navKeyOf("settings"));
    },
    [navigate],
  );
  // Getting started: by itself once on a new installation, later from the settings.
  const setupReturn = useRef("TILE_YOUTUBE");
  const setupOffered = useRef(false);
  const setup = settings.settings?.setup;
  useEffect(() => {
    if (!setup || setupOffered.current) return;
    setupOffered.current = true;
    if (!setup.finished) setSetupOpen(true);
  }, [setup]);
  const openSetup = useCallback(() => {
    setupReturn.current = getCurrentFocusKey();
    setSetupOpen(true);
  }, []);
  const closeSetup = (): void => {
    setSetupOpen(false);
    focusLater(setupReturn.current, fallbackKey());
  };
  const openMusic = useCallback(() => {
    navigate({ name: "music" });
    focusLater("MUSIC_TOGGLE", navKeyOf("music"));
  }, [navigate]);
  const controlMusic = useCallback(
    (command: "toggle" | "play") =>
      void client.http
        .post("/api/v1/music/transport", { command })
        .catch((e: unknown) => setMessage({ kind: "error", text: daemonErrorMessage(e) })),
    [client],
  );
  const music = state?.music;
  const miniPlayer = useMemo(
    () => <MiniPlayer music={music} onOpen={openMusic} onResume={() => controlMusic("play")} />,
    [music, openMusic, controlMusic],
  );
  const launchApp = useCallback((app: LaunchableApp) => live.current.daemon.launchApp(app), []);
  /** The Jellyfin tile asks who is watching when there is a choice (the F3 / green key: the daemon decides). */
  const launchTile = useCallback((app: LaunchableApp) => {
    const accounts = live.current.state?.profiles?.jellyfin_accounts ?? [];
    if (app === "jellyfin" && accounts.length > 1) handlersRef.current.openPicker();
    else live.current.daemon.launchApp(app);
  }, []);

  /** Play/pause of a keyboard; the daemon does the same with the keys of remote and phone. */
  const playPause = (): boolean => {
    if (trailerOn || !music || music.state === "idle") return playCurrent();
    controlMusic("toggle");
    return true;
  };

  const handlers = { togglePanel, closePanel, closePair, goBack, playCurrent, playPause, openPicker, toggleSound };
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;
  const toggleQuickSettings = useCallback(() => handlersRef.current.togglePanel("quick"), []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const h = handlersRef.current;
      // The profile picker handles its own keys; nothing behind it reacts.
      if (live.current.pickerOpen || live.current.modal) return;
      switch (e.key) {
        case "F1":
          e.preventDefault();
          h.togglePanel("vpn");
          break;
        case "F2":
          e.preventDefault();
          launchApp("youtube");
          break;
        case "F3":
          e.preventDefault();
          launchApp("jellyfin");
          break;
        case "F4":
          e.preventDefault();
          h.togglePanel("quick");
          break;
        case "m":
        case "M":
          if (!e.repeat && h.toggleSound()) e.preventDefault();
          break;
        case "MediaPlayPause":
          if (!e.repeat && h.playPause()) e.preventDefault();
          break;
        // X on the gamepad: always the title on screen.
        case "MediaPlay":
          if (!e.repeat && h.playCurrent()) e.preventDefault();
          break;
        case "Escape":
        case "Backspace":
        case "BrowserBack":
        case "GoBack":
          // Always handled: at the start section there is nothing to go back to and the page must stay open.
          e.preventDefault();
          if (live.current.pairOpen) h.closePair();
          else if (live.current.panel) h.closePanel();
          else h.goBack();
          break;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [launchApp]);

  // Yellow key of the TV remote: arrives as an event, the daemon leaves it to the launcher while that is on screen.
  useEffect(
    () =>
      client.onEvent((event) => {
        if (event.type !== "event" || event.name !== REMOTE_KEY_EVENT) return;
        const key = (event.payload as { key?: unknown } | null)?.key;
        if (key === "YELLOW" && live.current.state?.active_app === "launcher") handlersRef.current.togglePanel("quick");
      }),
    [client],
  );

  const banner: PlayMessage | null = daemon.lastError ? { kind: "error", text: daemon.lastError } : message;

  const sectionPage = page.name !== "settings" && page.name !== "photos" && page.name !== "music";

  return (
    <FocusContext.Provider value={focusKey}>
      <OledProtection ui={ui} />
      <div ref={ref} className="qp-page-y relative flex h-screen w-screen flex-col gap-[1rem] overflow-clip">
        {/* First: everything else is painted above it. */}
        <IdleBackground
          client={client}
          mode={ui.idle_background}
          image={ui.idle_background_image}
          immich={settings.settings?.immich?.enabled === true}
          visible={sectionPage && !selection}
          paused={ambient.active || !onScreen}
        />
        <TopNav
          active={page.name}
          onNavigate={handleNavigate}
          onQuickSettings={toggleQuickSettings}
          player={miniPlayer}
        />

        {/* Update banner: only while a newer release is available; never steals the focus */}
        <Hud>
          <UpdateBanner updates={updates} playing={state?.media?.state === "playing"} />
        </Hud>

        {page.name === "settings" ? (
          <SettingsPage
            youtubeRunning={state?.active_app === "youtube"}
            key={page.tab ?? "display"}
            client={client}
            store={settings}
            trailerState={state?.trailers}
            onOpenSetup={openSetup}
            onOpenCache={openCache}
            cacheOpen={overlay?.name === "cache"}
            {...(page.tab ? { initialTab: page.tab } : {})}
          />
        ) : page.name === "photos" ? (
          <PhotosPage client={client} onOpenSettings={openSettings} onOpenGallery={openGallery} />
        ) : page.name === "music" ? (
          <MusicPage client={client} music={state?.music} onOpenSettings={openSettings} />
        ) : (
          <SectionPage
            key={page.name}
            section={page.name}
            client={client}
            activeApp={state?.active_app}
            onLaunchApp={launchTile}
            onPlay={play}
            onDetails={openDetails}
            onOpenSettings={openSettings}
            onItemFocus={handleItemFocus}
            onSelectionChange={setSelection}
            accounts={state?.profiles?.jellyfin_accounts}
            profile={accountFilter}
            onProfileChange={setAccountFilter}
            trailers={details ? null : trailers.session}
            trailerSound={trailerSound}
          />
        )}

        {/* Opt-in: everything in it is also in the quick settings or under „Einstellungen“. */}
        {page.name === "home" && settings.settings?.experimental?.dashboard_bars === true && (
          <StatusStrip
            state={state}
            connected={connected}
            onBluetooth={() => open({ name: "bluetooth" }, "BTN_BLUETOOTH")}
            onVpn={() => togglePanel("vpn")}
            onAmbilight={() => daemon.ambilight({ enabled: !(state?.ambilight?.enabled ?? false) })}
            onStandby={() => daemon.power("tv_standby")}
            onSystem={() => open({ name: "system" }, "BTN_SYSTEM")}
            onPairPhone={() => openPair("BTN_PAIR_PHONE")}
          />
        )}

        {overlay?.name === "details" && (
          <DetailsPage
            key={overlay.item.id}
            item={overlay.item}
            client={client}
            onPlay={play}
            onClose={goBack}
            trailers={trailers.session}
            trailerSound={trailerSound}
          />
        )}
        {overlay?.name === "bluetooth" && (
          <BluetoothPage
            bluetooth={state?.bluetooth}
            onClose={goBack}
            onScan={daemon.btScan}
            onPair={daemon.btPair}
            onConnect={daemon.btConnect}
            onDisconnect={daemon.btDisconnect}
            onRemove={daemon.btRemove}
            onObserve={daemon.btObserve}
          />
        )}
        {overlay?.name === "system" && <SystemPage client={client} onClose={goBack} />}
        {overlay?.name === "cache" && (
          <CachePage
            ref={cache}
            client={client}
            view={overlay.view}
            accounts={state?.profiles?.jellyfin_accounts}
            onClose={goBack}
          />
        )}
        {overlay?.name === "gallery" && (
          <PhotoGallery
            ref={gallery}
            client={client}
            slideDurationS={settings.settings?.ambient?.slide_duration_s ?? 12}
            onClose={goBack}
            covered={ambient.active}
          />
        )}

        {panel === "quick" && (
          <QuickSettingsDrawer
            state={state}
            onClose={closePanel}
            onAmbilight={daemon.ambilight}
            onOpenVpn={() => showPanel("vpn")}
            onVpnDisconnect={daemon.vpnDisconnect}
            onOpenBluetooth={() => {
              setPanel(null);
              open({ name: "bluetooth" }, panelReturn.current);
            }}
            onOpenPairPhone={() => {
              setPanel(null);
              openPair(panelReturn.current);
            }}
            onPower={daemon.power}
            onSystemApp={daemon.systemApp}
          />
        )}
        {panel === "vpn" && (
          <VpnDrawer
            state={state}
            onClose={closePanel}
            onConnect={daemon.vpnConnect}
            onDisconnect={daemon.vpnDisconnect}
          />
        )}
        {setupOpen && <SetupGuide client={client} store={settings} state={state} onClose={closeSetup} />}
        {pairOpen && <PairPhoneOverlay daemon={daemon} onClose={closePair} />}
        {pickerOpen && (
          <ProfilePickerOverlay
            accounts={state?.profiles?.jellyfin_accounts ?? []}
            activeId={state?.profiles?.jellyfin_active ?? null}
            client={client}
            onClose={closePicker}
          />
        )}

        {launching && <LaunchOverlay item={launching} onBack={hideLaunch} />}
        {steamAsk && !steamProgress && (
          <SteamSwitchConfirm
            confirmation={steamAsk.confirmation}
            title={steamAsk.item.title}
            onConfirm={confirmSteamSwitch}
            onCancel={closeSteamAsk}
          />
        )}
        {steamProgress && <SteamSwitchProgress progress={steamProgress} onCancel={cancelSteamSwitch} />}

        {trailers.cinema.active && <CinemaHint />}
        {ambient.active && settings.settings?.ambient && (
          <AmbientScreen client={client} settings={settings.settings.ambient} music={music} />
        )}
        {/* REST/WebSocket errors and answers of the daemon to „Abspielen“ */}
        {banner && <Banner message={banner} />}
        <UpdateOverlay client={client} />
      </div>
    </FocusContext.Provider>
  );
}
