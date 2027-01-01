import "./twitch-page.css";

/**
 * `twitch.html`: the official player and chat of Twitch in a window of their own. The daemon says what to show and
 * hears what happens; the key for that is in the fragment. See `twitch-player.ts` of the daemon.
 */

const SCRIPT = "https://player.twitch.tv/js/embed/v1.js";
export const INFO_MS = 8000;
const GAMEPAD_MS = 60;
/** How often the page looks whether a frame of Twitch has the focus. */
export const FOCUS_MS = 500;

interface EmbedPlayer {
  setChannel(channel: string): void;
  play(): void;
  pause(): void;
  isPaused(): boolean;
  addEventListener(event: string, listener: () => void): void;
}
type EmbedEvent = "READY" | "PLAYING" | "PAUSE" | "OFFLINE" | "ENDED" | "PLAYBACK_BLOCKED";
interface EmbedApi {
  Player: (new (
    element: string,
    options: Record<string, unknown>,
  ) => EmbedPlayer) &
    // Names of the events.
    Readonly<Record<EmbedEvent, string>>;
}
declare global {
  interface Window {
    Twitch?: EmbedApi;
  }
}

interface Show {
  type: "show";
  login: string;
  name: string;
  title: string | null;
  game: string | null;
  chat: boolean;
}
type Message = Show | { type: "play" | "pause" | "toggle" };
type Key = "back" | "next" | "previous" | "chat";

const KEYS: Readonly<Record<string, Key | "toggle">> = {
  ArrowUp: "next",
  PageUp: "next",
  ArrowDown: "previous",
  PageDown: "previous",
  ArrowLeft: "chat",
  ArrowRight: "chat",
  Enter: "toggle",
  " ": "toggle",
  Escape: "back",
  Backspace: "back",
  BrowserBack: "back",
  GoBack: "back",
};
/** Buttons of a gamepad (standard mapping). */
const BUTTONS: Readonly<Record<number, Key | "toggle">> = {
  0: "toggle",
  1: "back",
  12: "next",
  13: "previous",
  14: "chat",
  15: "chat",
};

const byId = (id: string): HTMLElement => document.getElementById(id) as HTMLElement;

function loadEmbed(): Promise<EmbedApi> {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = SCRIPT;
    script.onload = () => (window.Twitch ? resolve(window.Twitch) : reject(new Error("no player")));
    script.onerror = () => reject(new Error("not reachable"));
    document.head.append(script);
  });
}

/** Starts the page; returns how to end it. */
export function startTwitchPage(load: () => Promise<EmbedApi> = loadEmbed): () => void {
  const key = encodeURIComponent(location.hash.slice(1));
  const chat = byId("chat") as HTMLIFrameElement;
  let shown: Show | null = null;
  /** Only takes commands once it is ready. */
  let player: EmbedPlayer | null = null;
  let created = false;
  let api: EmbedApi | null = null;
  let infoTimer = 0;

  const report = (body: { event: string; login?: string }): void => {
    fetch(`/twitch/player/report?k=${key}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }).catch(() => {});
  };
  const say = (text: string | null): void => {
    byId("message").hidden = text === null;
    byId("message").textContent = text;
  };

  const createPlayer = ({ Player }: EmbedApi, { login }: Show): void => {
    created = true;
    const next = new Player("video", {
      channel: login,
      width: "100%",
      height: "100%",
      parent: [location.hostname],
      autoplay: true,
      muted: false,
    });
    const on = (event: string, state: string, text: string | null): void =>
      next.addEventListener(event, () => {
        say(text);
        if (shown) report({ event: state, login: shown.login });
      });
    on(Player.PLAYING, "playing", null);
    on(Player.PAUSE, "paused", null);
    for (const event of [Player.OFFLINE, Player.ENDED]) {
      on(event, "offline", "Der Stream ist beendet. Mit ▲ und ▼ geht es zu einem anderen Kanal.");
    }
    next.addEventListener(Player.PLAYBACK_BLOCKED, () => say("Drücke OK, um den Stream zu starten."));
    next.addEventListener(Player.READY, () => {
      player = next;
      if (shown && shown.login !== login) next.setChannel(shown.login);
      window.focus();
    });
  };

  const show = (next: Show): void => {
    const before = shown;
    shown = next;
    document.title = `Twitch – ${next.name}`;
    byId("name").textContent = next.name;
    byId("title").textContent = [next.title, next.game].filter(Boolean).join(" · ");
    byId("help").textContent = `▲▼ Kanal · ◀▶ Chat ${next.chat ? "aus" : "an"} · OK Pause · Zurück beendet`;
    byId("info").hidden = false;
    window.clearTimeout(infoTimer);
    infoTimer = window.setTimeout(() => {
      byId("info").hidden = true;
    }, INFO_MS);

    const src = `https://www.twitch.tv/embed/${next.login}/chat?parent=${location.hostname}&darkpopout`;
    if (next.chat && chat.src !== src) chat.src = src;
    if (!next.chat) chat.removeAttribute("src");
    chat.hidden = !next.chat;

    if (before?.login !== next.login) {
      say(null);
      player?.setChannel(next.login);
    }
    if (api && !created) createPlayer(api, next);
  };

  const press = (action: Key | "toggle"): void => {
    if (action !== "toggle") report({ event: action });
    else if (player?.isPaused()) player.play();
    else player?.pause();
  };

  const events = new EventSource(`/twitch/player/events?k=${key}`);
  events.onmessage = ({ data }: MessageEvent<string>) => {
    const message = JSON.parse(data) as Message;
    if (message.type === "show") show(message);
    else if (message.type === "toggle") press("toggle");
    else player?.[message.type]();
  };
  load().then(
    (loaded) => {
      api = loaded;
      if (shown) createPlayer(loaded, shown);
    },
    () => say("Twitch ist nicht erreichbar. Mit „Zurück“ geht es zum Launcher."),
  );

  const onKeyDown = (e: KeyboardEvent): void => {
    const action = Object.hasOwn(KEYS, e.key) ? KEYS[e.key] : undefined;
    if (!action || e.ctrlKey || e.altKey || e.metaKey) return;
    e.preventDefault();
    if (!e.repeat) press(action);
  };
  window.addEventListener("keydown", onKeyDown);

  // A pointer that merely rests somewhere on the TV is no mouse in use: it also enters whatever appears below it.
  let pointer: { x: number; y: number } | null = null;
  let mouseUsed = false;
  const onPointer = ({ screenX: x, screenY: y }: MouseEvent): void => {
    if (pointer && (pointer.x !== x || pointer.y !== y)) mouseUsed = true;
    pointer = { x, y };
  };
  document.addEventListener("pointerover", onPointer);

  // Keys only arrive while this page has the focus, but the frames of Twitch take it: the player when it starts or is
  // clicked, the chat when it loads. Only who went to the chat with a mouse may keep it there, to type.
  const reclaimFocus = (): void => {
    const frame = document.activeElement;
    if (!(frame instanceof HTMLIFrameElement) || !document.hasFocus()) return;
    if (frame === chat && mouseUsed && chat.matches(":hover")) return;
    frame.blur();
    window.focus();
  };
  const onBlur = (): void => void window.setTimeout(reclaimFocus);
  window.addEventListener("blur", onBlur);
  // From one frame to the other there is no event.
  const focusTimer = window.setInterval(reclaimFocus, FOCUS_MS);

  let held = new Set<number>();
  const gamepad = window.setInterval(() => {
    const now = new Set<number>();
    if (document.hasFocus()) {
      for (const pad of navigator.getGamepads?.() ?? []) {
        for (const button of Object.keys(BUTTONS).map(Number)) if (pad?.buttons[button]?.pressed) now.add(button);
      }
      for (const button of now) if (!held.has(button)) press(BUTTONS[button] as Key | "toggle");
    }
    held = now;
  }, GAMEPAD_MS);

  return () => {
    events.close();
    window.clearInterval(gamepad);
    window.clearInterval(focusTimer);
    window.clearTimeout(infoTimer);
    document.removeEventListener("pointerover", onPointer);
    window.removeEventListener("keydown", onKeyDown);
    window.removeEventListener("blur", onBlur);
  };
}

if (document.getElementById("video")) startTwitchPage();
