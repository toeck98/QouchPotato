import type { AppId } from "@qouchpotato/protocol";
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
  steam: "game",
  steam_game: "game",
  emulationstation: "game",
};

export const usesOutputExclusively = (app: AppId): boolean => AUDIO_CLASS[app] === "exclusive";

/** Keys of a remote, as far as they mean music. */
export type MediaKey = "play" | "pause" | "toggle" | "stop" | "next" | "previous";

export interface AudioArbiterOptions {
  music: Pick<MusicService, "hold" | "release" | "transport">;
  settings: SettingsStore;
  state: StateStore;
  /** Makes the TV the default output of Windows. */
  pinOutput?: () => Promise<void>;
  log?: { warn(message: string): void };
}

export class AudioArbiter implements AudioArbiterHook {
  private unsubscribe: (() => void) | null = null;

  constructor(private readonly options: AudioArbiterOptions) {}

  start(): void {
    const { state, settings, music, pinOutput } = this.options;
    this.unsubscribe ??= state.subscribe(({ previous, state: { active_app } }) => {
      if (active_app === "launcher" && previous.active_app !== "launcher") {
        music.release(settings.get().music.resume_on_return);
      }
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
    const { music, settings, pinOutput } = this.options;
    const keep = kind === "game" && settings.get().music.on_game === "keep";
    await Promise.all([pinOutput?.(), keep ? undefined : music.hold()]);
  }

  /** The app did not start, so nobody left the launcher. */
  launchFailed(): void {
    if (this.options.state.getState().active_app === "launcher") this.options.music.release("auto");
  }

  /** `true`: the key was for the music. Only in the launcher, and only if there is something to control. */
  handleKey(key: MediaKey): boolean {
    const { state, music, log } = this.options;
    const { active_app, music: playing } = state.getState();
    if (active_app !== "launcher" || !playing || playing.state === "idle") return false;
    music
      .transport({ command: key === "stop" ? "pause" : key })
      .catch((e: unknown) => log?.warn(`[music] ${e instanceof Error ? e.message : String(e)}`));
    return true;
  }
}
