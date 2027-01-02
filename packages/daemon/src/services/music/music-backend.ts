import type { MusicCommand, MusicEntry, MusicItem, MusicRepeatMode, MusicState } from "@qouchpotato/protocol";

/** What QouchPotato needs from an app that plays music in the background. */

export type MusicErrorCode =
  | "music_off"
  | "music_not_installed"
  | "music_not_set_up"
  | "music_offline"
  | "music_starting"
  | "music_start_failed"
  | "music_config_unreadable"
  | "music_busy"
  | "music_nothing_loaded"
  | "music_unreachable";

/** Messages are German: launcher and phone show them. */
const ERRORS: Readonly<Record<MusicErrorCode, readonly [status: number, message: string]>> = Object.freeze({
  music_off: [409, "Musik ist ausgeschaltet."],
  music_not_installed: [409, "Die App „YouTube Music“ (Pear Desktop) ist nicht installiert."],
  music_not_set_up: [409, "Die Musik-App ist noch nicht verbunden."],
  music_offline: [409, "Die Musik-App läuft gerade nicht."],
  music_starting: [503, "Die Musik-App startet gerade. Versuche es gleich noch einmal."],
  music_start_failed: [502, "Die Musik-App ist nicht gestartet."],
  music_config_unreadable: [502, "Die Einstellungen der Musik-App lassen sich nicht lesen."],
  music_busy: [409, "Jellyfin belegt gerade die Tonausgabe."],
  music_nothing_loaded: [409, "Wähle zuerst Musik aus."],
  music_unreachable: [502, "Die Musik-App antwortet nicht."],
});

export class MusicError extends Error {
  readonly status: number;

  constructor(
    readonly code: MusicErrorCode,
    options?: ErrorOptions,
  ) {
    const [status, message] = ERRORS[code];
    super(message, options);
    this.name = "MusicError";
    this.status = status;
  }
}

export interface MusicPlayback {
  state: MusicState["state"];
  /** The app says it plays, but nothing has moved yet: `state` stays `paused` until it does. */
  unproven: boolean;
  songId: string | null;
  title: string | null;
  artist: string | null;
  album: string | null;
  /** On the servers of the provider. */
  artwork: string | null;
  positionSec: number;
  durationSec: number;
  /** On the scale of `setVolume`: what was set comes back. */
  volume: number;
  muted: boolean;
  shuffle: boolean;
  repeat: MusicRepeatMode;
}

export const NO_PLAYBACK: Readonly<MusicPlayback> = Object.freeze({
  state: "idle",
  unproven: false,
  songId: null,
  title: null,
  artist: null,
  album: null,
  artwork: null,
  positionSec: 0,
  durationSec: 0,
  volume: 100,
  muted: false,
  shuffle: false,
  repeat: "none",
});

/** Search result; `artwork` on the servers of the provider. */
export type MusicHit = Omit<MusicItem, "artwork_url"> & { artwork: string | null };

export type MusicBackendStatus = Exclude<MusicState["status"], "off">;

export interface MusicBackend {
  readonly status: MusicBackendStatus;
  readonly playback: Readonly<MusicPlayback>;
  /** Hosts artwork is loaded from. */
  readonly artworkHosts: readonly string[];
  /** Connects if the app is running, now and later. Never starts it. */
  connect(onChange: () => void): void;
  /** Lets go of the app, which keeps running. */
  disconnect(): Promise<void>;
  /** Prepares the installed app for QouchPotato and starts it. */
  setup(): Promise<void>;
  /** `play` and `toggle` start the app if necessary; the rest rejects with `music_offline`. */
  transport(command: MusicCommand, positionSec?: number): Promise<void>;
  /** 0..100; anything above 0 also ends a mute. */
  setVolume(volume: number): Promise<void>;
  setMuted(muted: boolean): Promise<void>;
  setShuffle(on: boolean): Promise<void>;
  setRepeat(mode: MusicRepeatMode): Promise<void>;
  /** Resolves once it is playing, which can take a while. */
  play(entry: Pick<MusicEntry, "kind" | "id">): Promise<void>;
  search(query: string): Promise<MusicHit[]>;
  /**
   * Playlists in the library of the signed-in account that match `query` (empty: any). Never starts the app. They are
   * played with {@link play}.
   */
  listPlaylists(query: string): Promise<MusicHit[]>;
}
