import type { MusicCommand, MusicEntry, MusicRepeatMode } from "@qouchpotato/protocol";
import {
  type MusicBackend,
  type MusicBackendStatus,
  MusicError,
  type MusicHit,
  type MusicPlayback,
  NO_PLAYBACK,
} from "./music-backend.js";

const SONGS = ["Morgenlicht", "Regen am Fenster", "Nachtzug", "Kaffeepause"].map((title, i) => ({
  songId: `simulated-${i}`,
  title,
  artist: "Die Simulierten",
  album: "Probelauf",
  durationSec: 180 + i * 20,
}));

const PLAYLISTS = ["Morgenroutine", "Abendruhe"].map((title, i) => ({
  kind: "list" as const,
  id: `simulated-list-${i}`,
  title,
  subtitle: `Playlist • ${SONGS.length} Titel`,
  artwork: null,
}));

/** Music without an app, for development and tests. */
export class SimulatedMusicBackend implements MusicBackend {
  readonly artworkHosts = [];
  status: MusicBackendStatus = "setup";
  playback: Readonly<MusicPlayback> = NO_PLAYBACK;
  private onChange: (() => void) | null = null;
  private since = 0;
  private index = 0;

  constructor(private readonly now: () => number = Date.now) {}

  connect(onChange: () => void): void {
    this.onChange = onChange;
  }

  async disconnect(): Promise<void> {
    this.onChange = null;
  }

  async setup(): Promise<void> {
    this.status = "ready";
    this.onChange?.();
  }

  async transport(command: MusicCommand, positionSec = 0): Promise<void> {
    const { state } = this.playback;
    if (state === "idle") throw new MusicError("music_nothing_loaded");
    const position = state === "playing" ? this.playback.positionSec + (this.now() - this.since) / 1000 : 0;
    if (command === "seek") this.change({ positionSec });
    else if (command === "next") this.load(this.index + 1);
    else if (command === "previous") this.load(this.index + SONGS.length - 1);
    else {
      const playing = command === "play" || (command === "toggle" && state !== "playing");
      if (playing !== (state === "playing")) {
        this.change({ state: playing ? "playing" : "paused", ...(playing ? {} : { positionSec: position }) });
      }
    }
  }

  async setVolume(volume: number): Promise<void> {
    this.change(volume > 0 ? { volume, muted: false } : { volume });
  }

  async setMuted(muted: boolean): Promise<void> {
    this.change({ muted });
  }

  async setShuffle(shuffle: boolean): Promise<void> {
    this.change({ shuffle });
  }

  async setRepeat(repeat: MusicRepeatMode): Promise<void> {
    this.change({ repeat });
  }

  async play({ id }: Pick<MusicEntry, "kind" | "id">): Promise<void> {
    if (this.status !== "ready") throw new MusicError("music_not_set_up");
    this.load(
      Math.max(
        0,
        SONGS.findIndex((s) => s.songId === id),
      ),
    );
  }

  async search(query: string): Promise<MusicHit[]> {
    const wanted = query.toLowerCase();
    return SONGS.filter((s) => `${s.title} ${s.artist}`.toLowerCase().includes(wanted)).map((s) => ({
      kind: "song",
      id: s.songId,
      title: s.title,
      subtitle: s.artist,
      artwork: null,
    }));
  }

  async listPlaylists(query: string): Promise<MusicHit[]> {
    if (this.status !== "ready") throw new MusicError("music_offline");
    const wanted = query.toLowerCase();
    return PLAYLISTS.filter((p) => p.title.toLowerCase().includes(wanted));
  }

  private load(index: number): void {
    this.index = index % SONGS.length;
    this.change({ ...SONGS[this.index], state: "playing", positionSec: 0 });
  }

  private change(patch: Partial<MusicPlayback>): void {
    this.playback = { ...this.playback, ...patch };
    this.since = this.now();
    this.onChange?.();
  }
}
