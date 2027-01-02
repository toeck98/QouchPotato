import { randomBytes } from "node:crypto";
import type { MusicCommand, MusicEntry, MusicRepeatMode } from "@qouchpotato/protocol";
import type { WebSocket } from "ws";
import { resolveSecret, type SecretStore } from "../../core/secret-store.js";
import {
  type MusicBackend,
  type MusicBackendStatus,
  MusicError,
  type MusicHit,
  type MusicPlayback,
  NO_PLAYBACK,
} from "./music-backend.js";
import {
  applyPearMessage,
  LIBRARY_PLAYLISTS_PARAMS,
  parsePearSearch,
  PearApiClient,
  queueIndexOf,
} from "./pear-api.js";
import { PEAR_HOME, type PearApp } from "./pear-app.js";
import { PearVolume } from "./pear-volume.js";

/** Plays music with Pear Desktop, which runs on its own in the background. */

/** How often a running app is looked for. */
const LOOK_MS = 10_000;
const HELLO_TIMEOUT_MS = 5_000;
const START_TIMEOUT_MS = 45_000;
const SONG_TIMEOUT_MS = 10_000;
const REPEAT_ORDER: readonly MusicRepeatMode[] = ["none", "all", "one"];

export interface PearBackendOptions {
  app: PearApp;
  secrets: SecretStore;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  /** Hides the client id in the log. */
  onKey?: (key: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: { info(message: string): void; warn(message: string): void };
}

export class PearBackend implements MusicBackend {
  readonly artworkHosts = ["lh3.googleusercontent.com", "yt3.googleusercontent.com", "yt3.ggpht.com", "i.ytimg.com"];
  status: MusicBackendStatus = "offline";
  playback: Readonly<MusicPlayback> = NO_PLAYBACK;
  private onChange: (() => void) | null = null;
  private api: PearApiClient | null = null;
  private socket: WebSocket | null = null;
  private timer: NodeJS.Timeout | null = null;
  private looking: Promise<boolean> | null = null;
  private launching: Promise<void> | null = null;
  private searches: Promise<unknown> = Promise.resolve();
  /** The latest wish wins: a start that takes long must not replace it. */
  private wish = 0;
  private readonly volume: PearVolume;
  private volumes: Promise<unknown> = Promise.resolve();
  private readonly fetchFn: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(private readonly options: PearBackendOptions) {
    this.fetchFn = options.fetch ?? globalThis.fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = options.now ?? Date.now;
    this.volume = new PearVolume(this.now);
  }

  connect(onChange: () => void): void {
    if (this.onChange) return;
    this.onChange = onChange;
    void this.look();
    this.timer = setInterval(() => void this.look(), LOOK_MS);
    this.timer.unref();
  }

  async disconnect(): Promise<void> {
    this.onChange = null;
    this.wish++;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.drop();
  }

  async setup(): Promise<void> {
    if (!this.options.app.isInstalled()) throw new MusicError("music_not_installed");
    const known = await this.client();
    // Whoever knows this id gets a token without a question on the screen.
    const client = known ?? `qouchpotato-${randomBytes(16).toString("hex")}`;
    this.options.onKey?.(client);
    if (!known) await this.options.secrets.set("ytmusic.api_token", client);
    this.wish++;
    await this.relaunch(PEAR_HOME);
  }

  async transport(command: MusicCommand, positionSec = 0): Promise<void> {
    if (command === "play" || command === "toggle") {
      // Goes on with the song from last time.
      if (!this.api) return this.start(undefined);
      if (this.playback.state === "idle") throw new MusicError("music_nothing_loaded");
      const pause = command === "toggle" && this.playback.state === "playing";
      if (pause) this.wish++;
      await this.api.call("POST", pause ? "pause" : "play");
      return;
    }
    // A start that is still on its way must not play it again.
    if (command === "pause") this.wish++;
    const api = this.requireApi();
    if (command === "seek") await api.call("POST", "seek-to", { seconds: positionSec });
    else await api.call("POST", command);
  }

  async setVolume(volume: number): Promise<void> {
    const api = this.requireApi();
    // First: the report may overtake the answer.
    this.volume.ask(volume);
    // One after the other, or an older one could arrive last. Those that are outdated by then are left out.
    const sent = this.volumes.then(async () => {
      if (this.volume.isLatest(volume)) await api.call("POST", "volume", { volume });
    });
    this.volumes = sent.catch(() => {});
    try {
      await sent;
    } catch (e) {
      this.volume.forget(volume);
      throw e;
    }
    // The next step counts from here, even if it comes before the report. The app itself ends a mute.
    if (this.volume.isLatest(volume)) this.change(volume > 0 ? { volume, muted: false } : { volume });
  }

  /** The app only knows a button, so the next press must not rely on a report that is still on its way. */
  async setMuted(muted: boolean): Promise<void> {
    if (muted === this.playback.muted) return;
    await this.requireApi().call("POST", "toggle-mute");
    this.change({ muted });
  }

  async setShuffle(on: boolean): Promise<void> {
    if (on !== this.playback.shuffle) await this.requireApi().call("POST", "shuffle");
  }

  /** The app only knows a button that goes on to the next mode. */
  async setRepeat(mode: MusicRepeatMode): Promise<void> {
    const api = this.requireApi();
    const steps = (REPEAT_ORDER.indexOf(mode) - REPEAT_ORDER.indexOf(this.playback.repeat) + 3) % 3;
    if (steps > 0) await api.call("POST", "switch-repeat", { iteration: steps });
  }

  async play({ kind, id }: Pick<MusicEntry, "kind" | "id">): Promise<void> {
    const wish = ++this.wish;
    if (kind === "song" && this.api && this.playback.state !== "idle" && (await this.playInQueue(id, wish))) return;
    if (wish !== this.wish) return;
    // The API cannot open a playlist, but the app opens the last address when it starts.
    await this.start(`${PEAR_HOME}/watch?${kind === "list" ? "list" : "v"}=${id}`, wish);
  }

  async search(query: string): Promise<MusicHit[]> {
    if (!this.api) {
      // It would start with the last song otherwise.
      if (!this.launching) this.start(PEAR_HOME).catch(() => {});
      throw new MusicError("music_starting");
    }
    return this.ask({ query });
  }

  async listPlaylists(query: string): Promise<MusicHit[]> {
    const hits = await this.ask({ query, params: LIBRARY_PLAYLISTS_PARAMS });
    return hits.filter((hit) => hit.kind === "list");
  }

  // ---- internals ---------------------------------------------------------------

  /** The name QouchPotato has for the app. */
  private async client(): Promise<string | null> {
    const { secrets, env, log } = this.options;
    const { value } = await resolveSecret("ytmusic.api_token", {
      ...(env ? { env } : {}),
      store: secrets,
      warn: (m) => log?.warn(m),
    });
    return value;
  }

  private requireApi(): PearApiClient {
    if (!this.api) throw new MusicError("music_offline");
    return this.api;
  }

  /** One search after the other: the app answers all that are waiting with the first result that arrives. */
  private async ask(body: { query: string; params?: string }): Promise<MusicHit[]> {
    const api = this.requireApi();
    const answer = this.searches.then(() => api.call("POST", "search", body));
    this.searches = answer.catch(() => {});
    return parsePearSearch(await answer);
  }

  /** `false`: the song did not arrive in the queue. */
  private async playInQueue(id: string, wish: number): Promise<boolean> {
    const api = this.requireApi();
    await api.call("POST", "queue", { videoId: id, insertPosition: "INSERT_AFTER_CURRENT_VIDEO" });
    for (let i = 0; i < 10; i++) {
      const index = queueIndexOf(await api.call("GET", "queue"), id);
      if (wish !== this.wish) return true;
      if (index >= 0) {
        await api.call("PATCH", "queue", { index });
        await api.call("POST", "play");
        return true;
      }
      await this.sleep(300);
    }
    return false;
  }

  /** Opens `url` in a fresh app, or starts it where it was. Without `url` it does not disturb a running one. */
  private async start(url: string | undefined, wish = ++this.wish): Promise<void> {
    // Two starts at the same time would get into each other's way.
    await this.launching?.catch(() => {});
    if (wish !== this.wish) return;
    if (url === undefined && (await this.look())) {
      if (this.playback.state === "paused") await this.api?.call("POST", "play");
      return;
    }
    await this.relaunch(url);
    if (url === PEAR_HOME) return;
    const deadline = this.now() + SONG_TIMEOUT_MS;
    while (wish === this.wish && this.playback.state !== "playing" && this.now() < deadline) {
      if (this.playback.state === "paused") await this.api?.call("POST", "play");
      await this.sleep(500);
    }
    if (wish === this.wish && this.playback.state === "idle") throw new MusicError("music_nothing_loaded");
  }

  private relaunch(url: string | undefined): Promise<void> {
    this.launching ??= (async () => {
      const { app, log } = this.options;
      const client = await this.client();
      if (!app.isInstalled()) throw new MusicError("music_not_installed");
      if (!client) throw new MusicError("music_not_set_up");
      this.setStatus("starting");
      try {
        this.drop();
        await app.quit();
        await app.configure({ client, url });
        await app.launch();
      } catch (cause) {
        log?.warn(`[music] start failed: ${cause instanceof Error ? cause.message : String(cause)}`);
        throw cause instanceof MusicError ? cause : new MusicError("music_start_failed", { cause });
      }
      const deadline = this.now() + START_TIMEOUT_MS;
      while (!(await this.look())) {
        if (this.now() >= deadline) throw new MusicError("music_start_failed");
        await this.sleep(1000);
      }
      log?.info("[music] the app is running");
    })().finally(() => {
      this.launching = null;
      if (!this.api) void this.look();
    });
    return this.launching;
  }

  /** Connects to a running app. `true` = connected. */
  private look(): Promise<boolean> {
    if (this.api) return Promise.resolve(true);
    this.looking ??= this.tryConnect()
      .catch(() => false)
      .finally(() => {
        this.looking = null;
      });
    return this.looking;
  }

  private async tryConnect(): Promise<boolean> {
    const { app } = this.options;
    if (!app.isInstalled()) return this.setStatus("not_installed");
    const client = await this.client();
    const config = client ? await app.api() : null;
    if (!client || !config?.clients.includes(client)) return this.setStatus("setup");
    this.options.onKey?.(client);
    let socket: WebSocket | null = null;
    try {
      const api = await PearApiClient.login(config.port, client, this.fetchFn);
      const opened = api.openSocket();
      socket = opened;
      await new Promise<void>((resolve, reject) => {
        // The first message brings the whole state.
        const timeout = setTimeout(() => reject(new Error("timeout")), HELLO_TIMEOUT_MS);
        opened.on("message", (data) => {
          clearTimeout(timeout);
          this.receive(data);
          resolve();
        });
        opened.once("error", reject);
        opened.once("close", () => reject(new Error("closed")));
      });
      if (!this.onChange) throw new Error("disconnected");
      this.api = api;
      this.socket = opened;
      opened.on("error", () => {});
      opened.on("close", () => {
        if (this.socket !== opened) return;
        this.drop();
        this.setStatus(this.launching ? "starting" : "offline");
      });
      this.setStatus("ready");
      return true;
    } catch {
      socket?.on("error", () => {});
      socket?.terminate();
      return this.setStatus(this.launching ? "starting" : "offline");
    }
  }

  private receive(data: unknown): void {
    let message: unknown;
    try {
      message = JSON.parse(String(data));
    } catch {
      return;
    }
    const next = applyPearMessage(this.playback, message, (reported, muted) => this.volume.read(reported, muted));
    if (next) this.change(next);
  }

  private change(patch: Partial<MusicPlayback>): void {
    this.playback = { ...this.playback, ...patch };
    this.onChange?.();
  }

  private drop(): void {
    const { socket } = this;
    this.socket = null;
    this.api = null;
    this.playback = NO_PLAYBACK;
    socket?.terminate();
  }

  private setStatus(status: MusicBackendStatus): boolean {
    if (this.status !== status) {
      this.status = status;
      this.onChange?.();
    }
    return status === "ready";
  }
}
