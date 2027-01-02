import type { AppId, DaemonState } from "@qouchpotato/protocol";
import type { SettingsStore } from "../core/settings-store.js";
import type { StateStore } from "../state/state-store.js";
import type { AudioArbiterHook } from "./app-manager.js";
import type { MusicService } from "./music/music-service.js";

/**
 * Who may be heard: the background music makes room for apps and comes back afterwards. For the built-in player it is
 * more than courtesy – Dolby TrueHD needs the output exclusively, which fails while something else is playing.
 */

/** `exclusive`: may take the output for itself. */
const AUDIO_CLASS: Readonly<Record<AppId, "ui" | "exclusive" | "media" | "game">> = {
  launcher: "ui",
  jellyfin: "exclusive",
  youtube: "media",
  twitch: "media",
  steam: "game",
  steam_game: "game",
  emulationstation: "game",
  moonlight: "game",
  // Whatever is played on the Windows desktop is heard instead of the background music.
  desktop: "media",
};

export const usesOutputExclusively = (app: AppId): boolean => AUDIO_CLASS[app] === "exclusive";

/** The trailer was muted by hand: a short breath, then the music goes on. */
export const PREVIEW_MUTED_MS = 800;
/** The trailer is over or the focus moved on. The next one with sound often follows, no music in between. */
export const PREVIEW_ENDED_MS = 3000;
/** … and time to load it, on top of the delay before a trailer starts. */
export const PREVIEW_GAP_MS = 1500;

/** A trailer in the launcher can be heard. */
const isPreviewAudible = ({ active_app, preview }: DaemonState): boolean =>
  active_app === "launcher" && preview !== undefined && preview.phase !== "idle" && !preview.muted;

/** Keys of a remote for whatever is playing. */
export type MediaKey = "play" | "pause" | "toggle" | "stop" | "next" | "previous" | "channel_up" | "channel_down";

export interface AudioArbiterOptions {
  music: Pick<MusicService, "hold" | "release" | "transport" | "isComingBack">;
  settings: SettingsStore;
  state: StateStore;
  /** Makes the TV the default output of Windows. */
  pinOutput?: () => Promise<void>;
  /** Mutes the trailer of the launcher. */
  mutePreview?: () => void;
  log?: { warn(message: string): void };
}

export class AudioArbiter implements AudioArbiterHook {
  private unsubscribe: (() => void) | null = null;
  /** An app has the word: what the launcher reports late does not bring the music back. */
  private appHolds = false;
  private previewHolds = false;

  constructor(private readonly options: AudioArbiterOptions) {}

  start(): void {
    const { state, settings, music, pinOutput } = this.options;
    this.unsubscribe ??= state.subscribe(({ previous, state: current }) => {
      if (current.active_app === "launcher" && previous.active_app !== "launcher") {
        this.appHolds = false;
        music.release(settings.get().music.resume_on_return);
      }
      this.followPreview(previous, current);
    });
    void pinOutput?.();
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  async beforeLaunch(app: AppId): Promise<void> {
    const kind = AUDIO_CLASS[app];
    if (kind === "ui") return;
    const { settings, pinOutput } = this.options;
    const keep = kind === "game" && settings.get().music.on_game === "keep";
    await Promise.all([pinOutput?.(), keep ? undefined : this.holdForApp()]);
  }

  private holdForApp(): Promise<void> {
    this.appHolds = true;
    this.previewHolds = false;
    return this.options.music.hold();
  }

  /** Whoever was switched on last is heard. The user never left the launcher, so nobody is asked. */
  private followPreview(before: DaemonState, now: DaemonState): void {
    const { music, mutePreview, log } = this.options;
    const audible = isPreviewAudible(now);
    const playing = now.music?.state === "playing";
    if (audible && !isPreviewAudible(before)) {
      if (!playing && !music.isComingBack) return;
      this.previewHolds = true;
      music.hold().catch((e: unknown) => log?.warn(`[music] ${e instanceof Error ? e.message : String(e)}`));
    } else if (audible && playing && before.music?.state !== "playing") {
      this.previewHolds = false;
      mutePreview?.();
    } else if (!audible && this.previewHolds) {
      this.previewHolds = false;
      const muted = now.preview !== undefined && now.preview.phase !== "idle";
      // The next trailer only starts after the focus has rested on its card.
      const ended = Math.max(PREVIEW_ENDED_MS, this.options.settings.get().trailers.debounce_ms + PREVIEW_GAP_MS);
      if (!this.appHolds) music.release("auto", muted ? PREVIEW_MUTED_MS : ended);
    }
  }

  /** The app did not start, so nobody left the launcher. */
  launchFailed(): void {
    if (this.options.state.getState().active_app !== "launcher") return;
    this.appHolds = false;
    this.options.music.release("auto");
  }

  /** `true`: the key was for the music. Only in the launcher, and only if there is something to control. */
  handleKey(key: MediaKey): boolean {
    if (key === "channel_up" || key === "channel_down") return false;
    const { state, music, log } = this.options;
    const { active_app, music: playing } = state.getState();
    if (active_app !== "launcher" || !playing || playing.state === "idle") return false;
    // They belong to what can be heard.
    if (isPreviewAudible(state.getState())) return false;
    music
      .transport({ command: key === "stop" ? "pause" : key })
      .catch((e: unknown) => log?.warn(`[music] ${e instanceof Error ? e.message : String(e)}`));
    return true;
  }
}
