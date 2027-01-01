import { randomBytes, timingSafeEqual } from "node:crypto";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Daemon side of the Edge extension in `assets/youtube-bridge` (only loaded into the YouTube kiosk).
 *
 * The extension long-polls {@link YoutubeBridge.heartbeat}: the reply says whether YouTube is on the screen, and the
 * next heartbeat carries the state number back, which confirms that it was applied (videos paused).
 */

export const YOUTUBE_BRIDGE_ASSETS = fileURLToPath(new URL("../../assets/youtube-bridge/", import.meta.url));

/** How long a heartbeat is held. Below the 30 s after which Edge ends a waiting service worker. */
const HOLD_MS = 20_000;
/** A heartbeat that is not pending must have ended this recently for the extension to count as there. */
const ALIVE_MS = 3000;
/** How long the extension has to confirm the pause. */
const PAUSE_TIMEOUT_MS = 3000;

export interface YoutubeBridgeFeatures {
  backExit: boolean;
  pauseOnHome: boolean;
  kioskCss: boolean;
}

export const DEFAULT_YOUTUBE_BRIDGE_FEATURES: Readonly<YoutubeBridgeFeatures> = {
  backExit: true,
  pauseOnHome: true,
  kioskCss: true,
};

export interface YoutubeBridgeState {
  seq: number;
  foreground: boolean;
  backExit: boolean;
  pauseOnHome: boolean;
}

export interface YoutubeBridgeOptions {
  /** Port of the daemon API, asked at every YouTube start. */
  port: () => number;
  assetsDir?: string;
  holdMs?: number;
  aliveMs?: number;
  pauseTimeoutMs?: number;
  onError?: (error: Error) => void;
}

export class YoutubeBridge {
  private token: string | null = null;
  private seq = 0;
  private foreground = true;
  private features: YoutubeBridgeFeatures = { ...DEFAULT_YOUTUBE_BRIDGE_FEATURES };
  /** The extension has confirmed a state since the last YouTube start. */
  private confirmed = false;
  private lastSeen = 0;
  /** Held heartbeats: released as soon as the state changes. */
  private readonly held = new Set<() => void>();
  /** Waiting for the confirmation of the current state. */
  private readonly waiting = new Set<(confirmed: boolean) => void>();

  constructor(private readonly options: YoutubeBridgeOptions) {}

  /**
   * Copies the extension to `dir` with a new token for the YouTube start that follows. `null`: not possible, YouTube
   * then starts without it.
   */
  prepare(dir: string, features?: Partial<YoutubeBridgeFeatures>): string | null {
    this.revoke();
    const resolved: YoutubeBridgeFeatures = { ...DEFAULT_YOUTUBE_BRIDGE_FEATURES, ...features };
    // Nothing active: no need to load an empty extension.
    if (!resolved.backExit && !resolved.pauseOnHome && !resolved.kioskCss) return null;
    // `--load-extension` takes a comma-separated list.
    if (dir.includes(",")) return null;
    try {
      const assets = this.options.assetsDir ?? YOUTUBE_BRIDGE_ASSETS;
      mkdirSync(dir, { recursive: true });
      for (const file of readdirSync(assets)) {
        if (file === "kiosk.css" && !resolved.kioskCss) {
          rmSync(path.join(dir, file), { force: true });
          continue;
        }
        if (file === "manifest.json" && !resolved.kioskCss) {
          const manifest = JSON.parse(readFileSync(path.join(assets, file), "utf8")) as {
            content_scripts?: { css?: string[] }[];
          };
          for (const script of manifest.content_scripts ?? []) delete script.css;
          writeFileSync(path.join(dir, file), JSON.stringify(manifest, null, 2));
          continue;
        }
        copyFileSync(path.join(assets, file), path.join(dir, file));
      }
      const token = randomBytes(32).toString("base64url");
      const config = { base: `http://127.0.0.1:${this.options.port()}`, token };
      writeFileSync(path.join(dir, "config.json"), JSON.stringify(config), { mode: 0o600 });
      this.token = token;
      this.features = resolved;
      return dir;
    } catch (err) {
      this.options.onError?.(err instanceof Error ? err : new Error(String(err)));
      return null;
    }
  }

  /** YouTube is gone: its token ends, held heartbeats are answered. */
  revoke(): void {
    this.token = null;
    this.confirmed = false;
    this.lastSeen = 0;
    this.change(true);
  }

  authorize(token: string | undefined): boolean {
    if (this.token === null || token === undefined) return false;
    const given = Buffer.from(token);
    const expected = Buffer.from(this.token);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  /** The extension is running and has been heard from just now. */
  get connected(): boolean {
    if (!this.confirmed) return false;
    return this.held.size > 0 || Date.now() - this.lastSeen < (this.options.aliveMs ?? ALIVE_MS);
  }

  /** `seq`: the state the extension has applied (`null`: none yet, e.g. after a page load). */
  async heartbeat(seq: number | null): Promise<YoutubeBridgeState> {
    this.lastSeen = Date.now();
    if (seq === this.seq) {
      this.confirmed = true;
      for (const done of [...this.waiting]) done(true);
      await new Promise<void>((resolve) => {
        const release = (): void => {
          clearTimeout(timer);
          this.held.delete(release);
          this.lastSeen = Date.now();
          resolve();
        };
        const timer = setTimeout(release, this.options.holdMs ?? HOLD_MS);
        timer.unref?.();
        this.held.add(release);
      });
    }
    return {
      seq: this.seq,
      foreground: this.foreground,
      backExit: this.features.backExit,
      pauseOnHome: this.features.pauseOnHome,
    };
  }

  /** Pauses YouTube. `true` once the extension confirmed it. */
  background(): Promise<boolean> {
    if (!this.connected) return Promise.resolve(false);
    this.change(false);
    return new Promise<boolean>((resolve) => {
      const done = (confirmed: boolean): void => {
        clearTimeout(timer);
        this.waiting.delete(done);
        resolve(confirmed);
      };
      const timer = setTimeout(() => done(false), this.options.pauseTimeoutMs ?? PAUSE_TIMEOUT_MS);
      timer.unref?.();
      this.waiting.add(done);
    });
  }

  /** YouTube is on the screen again (the video stays paused until the viewer presses play). */
  bringToForeground(): void {
    this.change(true);
  }

  private change(foreground: boolean): void {
    this.seq++;
    this.foreground = foreground;
    for (const done of [...this.waiting]) done(false);
    for (const release of [...this.held]) release();
  }
}
