import { existsSync } from "node:fs";
import path from "node:path";
import type { MpvStatus } from "@qouchpotato/protocol";
import type { MpvConfig } from "../config/index.js";
import type { DownloadRegistry } from "./downloads.js";
import { ToolInstaller } from "./trailers/tool-installer.js";
import { type LockedDownload, MPV_LOCK } from "./trailers/tools-lock.js";

/**
 * Where the built-in player's mpv comes from: the configured file, an installation on this computer, or a copy the
 * daemon loads from the mpv project's GitHub releases (Windows x64, pinned version and checksum). mpv is GPL and
 * therefore never part of the repository or the installer.
 */

export type MpvSource = "config" | "system" | "managed";

export type { MpvStatus };

export interface MpvProviderOptions {
  config: Pick<MpvConfig, "executable" | "auto_install">;
  /** `<dataDir>/tools/mpv`: a directory of its own, so this installer never touches the trailer tools. */
  dir: string;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  /** `false`: never download (simulate mode). */
  download?: boolean;
  fetch?: typeof fetch;
  lock?: readonly LockedDownload[];
  exists?: (file: string) => boolean;
  /** Where the download is listed with its progress. */
  downloads?: DownloadRegistry;
  log?: { info(message: string): void; warn(message: string): void };
}

/** The default name; only for it we look beyond `PATH` and load our own copy. */
const DEFAULT_NAME = /^mpv(\.exe)?$/i;

export class MpvProvider {
  private readonly platform: NodeJS.Platform;
  private readonly path: typeof path.posix;
  private readonly env: NodeJS.ProcessEnv;
  private readonly exists: (file: string) => boolean;
  private readonly installer: ToolInstaller | null;
  private readonly stopped = new AbortController();
  private running: Promise<boolean> | null = null;

  constructor(private readonly options: MpvProviderOptions) {
    this.platform = options.platform ?? process.platform;
    this.path = this.platform === "win32" ? path.win32 : path.posix;
    this.env = options.env ?? process.env;
    this.exists = options.exists ?? existsSync;
    const { executable, auto_install } = options.config;
    const wanted =
      options.download !== false &&
      auto_install &&
      this.platform === "win32" &&
      (options.arch ?? process.arch) === "x64" &&
      DEFAULT_NAME.test(executable);
    this.installer = wanted
      ? new ToolInstaller({
          dir: options.dir,
          lock: options.lock ?? MPV_LOCK,
          updateYtDlp: false,
          ...(options.fetch ? { fetch: options.fetch } : {}),
          ...(options.downloads ? { downloads: options.downloads, retry: () => this.retry() } : {}),
          ...(options.log ? { log: options.log } : {}),
        })
      : null;
  }

  /** Absolute path of mpv, `null` if there is none. Looked up anew: it may just have been installed. */
  locate(): { file: string; source: MpvSource } | null {
    const { executable } = this.options.config;
    if (/[\\/]/.test(executable)) {
      return this.exists(executable) ? { file: executable, source: "config" } : null;
    }
    const windows = this.platform === "win32";
    const name = windows && !/\.exe$/i.test(executable) ? `${executable}.exe` : executable;
    const search = (this.env["PATH"] ?? this.env["Path"] ?? "").split(this.path.delimiter);
    for (const dir of [...search, ...this.wellKnownDirs()]) {
      // Relative entries would depend on the working directory.
      if (!this.path.isAbsolute(dir)) continue;
      const file = this.path.join(dir, name);
      if (this.exists(file)) return { file, source: "system" };
    }
    if (windows && DEFAULT_NAME.test(executable)) {
      const file = this.path.join(this.options.dir, "mpv.exe");
      if (this.exists(file)) return { file, source: "managed" };
    }
    return null;
  }

  status(): MpvStatus {
    const found = this.locate();
    return {
      available: found !== null,
      source: found?.source ?? null,
      installing: this.running !== null,
      installable: this.installer !== null,
      error: found ? null : (this.installer?.status().mpv?.error ?? null),
    };
  }

  /** Loads mpv if it is missing; concurrent calls share one download. `true`: mpv can be used now. */
  install(): Promise<boolean> {
    if (this.locate()) return Promise.resolve(true);
    const { installer } = this;
    if (!installer || this.stopped.signal.aborted) return Promise.resolve(false);
    this.running ??= installer
      .ensure(this.stopped.signal)
      .catch((e: unknown) => {
        this.options.log?.warn(`[tools] installing mpv failed: ${e instanceof Error ? e.message : String(e)}`);
        return false;
      })
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  private retry(): void {
    const found = this.locate();
    if (!found) void this.install();
    // A failed new load of the own copy has left the old one in place.
    else if (found.source === "managed" && this.installer?.status().mpv?.error) this.reload();
    // Installed by hand since the failure: nothing to load any more.
    else this.options.downloads?.set({ id: "tool:mpv", kind: "tool", title: "mpv" }, { status: "completed" });
  }

  /** Only the daemon's own copy can be loaded again, or one that is missing. */
  get reloadable(): boolean {
    const found = this.locate();
    return this.installer !== null && (found === null || found.source === "managed");
  }

  /** Loads the own copy again in the background; `false`: not {@link reloadable}. */
  reload(): boolean {
    const { installer } = this;
    if (!installer || !this.reloadable || this.stopped.signal.aborted) return false;
    this.running ??= installer
      .reinstall("mpv", this.stopped.signal)
      .catch((e: unknown) => {
        this.options.log?.warn(`[tools] installing mpv failed: ${e instanceof Error ? e.message : String(e)}`);
        return false;
      })
      .finally(() => {
        this.running = null;
      });
    return true;
  }

  /** What to tell the viewer who wants to play something without mpv. Starts the download if that is possible. */
  missingMessage(): string {
    if (/[\\/]/.test(this.options.config.executable)) {
      return "mpv wurde nicht gefunden: Die Datei unter player.mpv.executable gibt es nicht.";
    }
    if (!this.installer) {
      return "mpv ist nicht installiert. Bitte mpv installieren oder den Pfad unter player.mpv.executable eintragen.";
    }
    const failed = this.running ? null : this.status().error;
    void this.install();
    return failed
      ? `mpv konnte nicht geladen werden (${failed}). Ein neuer Versuch läuft gerade.`
      : "mpv fehlt noch und wird gerade geladen (ca. 65 MB). Bitte in ein paar Minuten noch einmal abspielen.";
  }

  dispose(): void {
    this.stopped.abort();
  }

  /** Usual places of an installation; only ones other users of the computer cannot write to. */
  private wellKnownDirs(): string[] {
    if (this.platform !== "win32" || !DEFAULT_NAME.test(this.options.config.executable)) return [];
    const under = (variable: string, ...parts: string[]): string[] => {
      const base = this.env[variable];
      return base ? [this.path.join(base, ...parts)] : [];
    };
    return [
      ...under("ProgramFiles", "mpv"),
      ...under("ProgramFiles", "MPV Player"),
      ...under("ProgramFiles(x86)", "mpv"),
      ...under("LOCALAPPDATA", "Programs", "mpv"),
      ...under("USERPROFILE", "scoop", "apps", "mpv", "current"),
    ];
  }
}
