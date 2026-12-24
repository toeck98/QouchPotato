import { createHash } from "node:crypto";
import * as fs from "node:fs";
import {
  MUSIC_MAX_RECENT,
  type MusicEntry,
  musicEntrySchema,
  type MusicItem,
  type MusicModeRequest,
  type MusicPlayRequest,
  type MusicState,
  type MusicTransportRequest,
  type MusicVolumeRequest,
} from "@qouchpotato/protocol";
import { atomicWriteFile } from "../../core/atomic-write.js";
import type { SettingsStore } from "../../core/settings-store.js";
import type { MediaUrlSigner } from "../../security/media-signer.js";
import type { StateStore } from "../../state/state-store.js";
import type { ImageProxy } from "../image-proxy.js";
import { type MusicBackend, MusicError } from "./music-backend.js";

/** Background music for all clients: `state.music`, favourites, what was started last, and covers. */

export const MUSIC_IMAGE_PROVIDER = "music";
const URL_TTL_S = 24 * 3600;
const URL_BUCKET_S = 3600;
const MAX_ARTWORK = 500;
/** Clients count on by themselves; only a jump is worth a message. */
const JUMP_SEC = 2;

export interface MusicServiceOptions {
  backend: MusicBackend;
  settings: SettingsStore;
  state: StateStore;
  imageProxy: ImageProxy;
  signer: MediaUrlSigner;
  /** What was started last; `null` = only in memory. */
  recentFile: string | null;
  now?: () => number;
  log?: { warn(message: string): void };
}

export class MusicService {
  private readonly now: () => number;
  /** Covers the image proxy may load, by the hash of their address. */
  private readonly artwork = new Map<string, string>();
  private recent: MusicEntry[] = [];
  private label: string | null = null;
  private error: string | null = null;
  private connected = false;
  private unsubscribe: (() => void) | null = null;
  private wish = 0;

  constructor(private readonly options: MusicServiceOptions) {
    this.now = options.now ?? Date.now;
  }

  /** After the settings were loaded. */
  async start(): Promise<void> {
    if (this.unsubscribe) return;
    const { imageProxy, settings, backend, recentFile } = this.options;
    imageProxy.registerProvider(MUSIC_IMAGE_PROVIDER, {
      allowedHosts: backend.artworkHosts,
      accepts: (ref) => this.artwork.has(ref),
      resolve: (ref) => {
        const url = this.artwork.get(ref);
        return url ? { url } : null;
      },
    });
    this.unsubscribe = settings.subscribe(({ music }, { music: before }) => {
      if (music.enabled !== before.enabled) this.follow();
    });
    if (recentFile) {
      const saved = await fs.promises.readFile(recentFile, "utf8").then(JSON.parse, () => null);
      const list = musicEntrySchema.array().max(MUSIC_MAX_RECENT).safeParse(saved);
      if (list.success) this.recent = list.data;
    }
    this.follow();
  }

  async stop(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.options.imageProxy.unregisterProvider(MUSIC_IMAGE_PROVIDER);
    this.connected = false;
    await this.options.backend.disconnect();
  }

  library(): { favorites: MusicEntry[]; recent: MusicEntry[] } {
    return { favorites: this.options.settings.get().music.favorites, recent: this.recent };
  }

  async setFavorites(favorites: MusicEntry[]): Promise<{ favorites: MusicEntry[]; recent: MusicEntry[] }> {
    const unique = [...new Map(favorites.map((f) => [f.id, f])).values()];
    await this.options.settings.patch({ music: { favorites: unique } }, { flush: true });
    return this.library();
  }

  /** Connects the installed app and switches the music on. Answers before the app is running. */
  setup(): Promise<MusicState> {
    return this.background(async () => {
      await this.options.settings.patch({ music: { enabled: true } }, { flush: true });
      this.follow();
      await this.options.backend.setup();
    });
  }

  async transport({ command, position_sec }: MusicTransportRequest): Promise<MusicState> {
    const { backend } = this.requireOn();
    // Starting the app takes longer than anybody waits for an answer.
    if (backend.status === "offline" && (command === "play" || command === "toggle")) {
      return this.background(() => backend.transport(command));
    }
    await backend.transport(command, position_sec);
    return this.answer();
  }

  async setVolume({ volume, muted }: MusicVolumeRequest): Promise<MusicState> {
    const { backend } = this.requireOn();
    if (volume !== undefined) await backend.setVolume(volume);
    if (muted !== undefined) await backend.setMuted(muted);
    return this.answer();
  }

  async setMode({ shuffle, repeat }: MusicModeRequest): Promise<MusicState> {
    const { backend } = this.requireOn();
    if (shuffle !== undefined) await backend.setShuffle(shuffle);
    if (repeat !== undefined) await backend.setRepeat(repeat);
    return this.answer();
  }

  /** Answers before it is playing; if that fails, `state.music.error` says why. */
  async play({ kind, id, title, subtitle }: MusicPlayRequest): Promise<MusicState> {
    const { backend } = this.requireOn();
    if (backend.status === "not_installed") throw new MusicError("music_not_installed");
    if (backend.status === "setup") throw new MusicError("music_not_set_up");
    const entry = title === undefined ? this.known(id) : { kind, id, title, subtitle: subtitle ?? null };
    this.label = entry?.title ?? null;
    if (entry) {
      this.recent = [entry, ...this.recent.filter((r) => r.id !== id)].slice(0, MUSIC_MAX_RECENT);
      await this.saveRecent();
    }
    return this.background(() => backend.play({ kind, id }));
  }

  async search(query: string): Promise<MusicItem[]> {
    const { backend } = this.requireOn();
    if (backend.status === "not_installed") throw new MusicError("music_not_installed");
    if (backend.status === "setup") throw new MusicError("music_not_set_up");
    const hits = await backend.search(query);
    return hits.map(({ artwork, ...hit }) => ({ ...hit, artwork_url: this.sign(artwork) }));
  }

  // ---- internals ---------------------------------------------------------------

  private requireOn(): { backend: MusicBackend } {
    if (!this.options.settings.get().music.enabled) throw new MusicError("music_off");
    return this.options;
  }

  private known(id: string): MusicEntry | undefined {
    const { favorites, recent } = this.library();
    return [...favorites, ...recent].find((e) => e.id === id);
  }

  /** Connects to the app or lets go of it, as the settings say. */
  private follow(): void {
    const { settings, backend } = this.options;
    const { enabled } = settings.get().music;
    if (enabled && !this.connected) {
      this.connected = true;
      backend.connect(() => this.publish());
    } else if (!enabled && this.connected) {
      this.connected = false;
      this.error = null;
      this.wish++;
      const { state } = backend.playback;
      void (state === "playing" ? backend.transport("pause").catch(() => {}) : Promise.resolve()).then(() => {
        if (!this.connected) return backend.disconnect();
      });
    }
    this.publish();
  }

  private async background(run: () => Promise<void>): Promise<MusicState> {
    const wish = ++this.wish;
    this.error = null;
    run().catch((e: unknown) => {
      if (wish !== this.wish) return;
      const error = e instanceof MusicError ? e : new MusicError("music_start_failed");
      this.options.log?.warn(`[music] ${error.code}`);
      this.error = error.message;
      this.publish();
    });
    return this.answer();
  }

  private answer(): MusicState {
    this.publish();
    return this.snapshot();
  }

  private snapshot(): MusicState {
    const { backend, settings } = this.options;
    const { playback: p } = backend;
    const on = settings.get().music.enabled;
    const shown = on && backend.status === "ready";
    return {
      status: on ? backend.status : "off",
      state: shown ? p.state : "idle",
      song_id: shown ? p.songId : null,
      title: shown ? p.title : null,
      artist: shown ? p.artist : null,
      album: shown ? p.album : null,
      artwork_url: shown ? this.sign(p.artwork) : null,
      position_sec: shown ? Math.floor(p.positionSec) : 0,
      position_at: shown && p.state !== "idle" ? new Date(this.now()).toISOString() : null,
      duration_sec: shown ? Math.floor(p.durationSec) : 0,
      volume: p.volume,
      muted: p.muted,
      shuffle: p.shuffle,
      repeat: p.repeat,
      source_label: shown ? this.label : null,
      error: this.error,
    };
  }

  private publish(): void {
    const { state } = this.options;
    const next = this.snapshot();
    const before = state.getState().music;
    if (before?.position_at && next.position_at) {
      const passed =
        before.state === "playing" ? (Date.parse(next.position_at) - Date.parse(before.position_at)) / 1000 : 0;
      const steady = Math.abs(before.position_sec + passed - next.position_sec) <= JUMP_SEC;
      if (steady && before.state === next.state && before.song_id === next.song_id) {
        next.position_sec = before.position_sec;
        next.position_at = before.position_at;
      }
    }
    state.setMusic(next);
  }

  /** Signed address of a cover, the same for a while so that browsers can keep it. */
  private sign(url: string | null): string | null {
    if (!url || !URL.canParse(url) || !this.options.backend.artworkHosts.includes(new URL(url).hostname)) return null;
    const ref = createHash("sha256").update(url).digest("hex").slice(0, 32);
    this.artwork.delete(ref);
    this.artwork.set(ref, url);
    for (const oldest of this.artwork.keys()) {
      if (this.artwork.size <= MAX_ARTWORK) break;
      this.artwork.delete(oldest);
    }
    const { signer } = this.options;
    return signer.buildSignedPath("img", MUSIC_IMAGE_PROVIDER, ref, URL_TTL_S - (signer.nowSec() % URL_BUCKET_S));
  }

  private async saveRecent(): Promise<void> {
    const { recentFile, log } = this.options;
    if (!recentFile) return;
    await atomicWriteFile(recentFile, JSON.stringify(this.recent), { mode: 0o600 }).catch((e: unknown) =>
      log?.warn(`[music] saving failed: ${e instanceof Error ? e.message : String(e)}`),
    );
  }
}
