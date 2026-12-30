import { execFile } from "node:child_process";
import * as fs from "node:fs";
import path from "node:path";
import { type AppInstallStatus, INSTALLABLE_APPS, type InstallableApp } from "@qouchpotato/protocol";
import type { DownloadRef, DownloadRegistry } from "./downloads.js";
import { WindowsPearApp } from "./music/pear-app.js";

/**
 * Installs the few optional apps of the getting-started guide with winget. The table below is the whole whitelist:
 * callers pick an ID, never a package name or a command line. winget runs unelevated; an installer that needs
 * admin rights shows the Windows prompt (UAC), which the user answers with mouse or keyboard.
 */

/** IDs as published in github.com/microsoft/winget-pkgs. */
export const APP_CATALOG: Readonly<Record<InstallableApp, { wingetId: string; fallbackUrl: string; label: string }>> =
  Object.freeze({
    steam: { wingetId: "Valve.Steam", fallbackUrl: "https://store.steampowered.com/about/", label: "Steam" },
    hyperion: {
      wingetId: "Hyperion.Hyperion",
      fallbackUrl: "https://github.com/hyperion-project/hyperion.ng/releases/latest",
      label: "Hyperion",
    },
    // Pear Desktop is still listed under its former name.
    pear: {
      wingetId: "th-ch.YouTubeMusic",
      fallbackUrl: "https://github.com/pear-devs/pear-desktop/releases/latest",
      label: "Pear Desktop (YouTube Music)",
    },
  });

/** Waits for the UAC prompt and a large download. */
export const INSTALL_TIMEOUT_MS = 20 * 60_000;
const QUERY_TIMEOUT_MS = 30_000;
/** How long the answer of `winget list` is reused. */
export const DETECT_TTL_MS = 30_000;

export interface WingetResult {
  /** Exit code; `null`: it did not run or was ended. */
  code: number | null;
}

export type WingetRunner = (args: readonly string[], options: { timeoutMs: number }) => Promise<WingetResult>;

export const runWinget: WingetRunner = (args, { timeoutMs }) =>
  new Promise((resolve) => {
    execFile(
      "winget",
      [...args],
      // Its progress bar is a lot of output.
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
      (error) => resolve({ code: !error ? 0 : typeof error.code === "number" ? error.code : null }),
    );
  });

/** See `doc/windows/package-manager/winget/returnCodes.md` of microsoft/winget-cli. */
const ALREADY_INSTALLED = new Set([0x8a15002b, 0x8a150061, 0x8a15010d, 0x8a15010e]);
const FAILURES = new Map<number, string>([
  [0x8a15010c, "Die Installation wurde abgebrochen."],
  [1223, "Die Windows-Abfrage (UAC) wurde abgelehnt."],
  [1602, "Die Installation wurde abgebrochen."],
  [0x8a150014, "winget kennt das Paket nicht."],
  [0x8a150011, "Die geladene Datei passt nicht zur Prüfsumme."],
  [0x8a15003a, "Eine Richtlinie von Windows verbietet die Installation."],
  [0x8a15010f, "Eine Richtlinie von Windows verbietet die Installation."],
  [0x8a150102, "Es läuft bereits eine andere Installation. Bitte später erneut versuchen."],
  [0x8a150105, "Der Speicherplatz reicht nicht."],
  [0x8a150107, "Keine Internetverbindung."],
  [0x8a15010a, "Bitte den PC neu starten und erneut versuchen."],
]);

export function failureText(code: number | null): string {
  if (code === null) return "winget wurde nicht fertig oder ließ sich nicht starten.";
  return FAILURES.get(code >>> 0) ?? `winget meldet den Fehler 0x${(code >>> 0).toString(16).toUpperCase()}.`;
}

export class AppInstallError extends Error {
  constructor(
    readonly code: "winget_missing" | "install_busy",
    message: string,
  ) {
    super(message);
    this.name = "AppInstallError";
  }
}

export interface AppInstaller {
  status(): Promise<AppInstallStatus[]>;
  /** Answers at once; `status` tells how it went. */
  install(id: InstallableApp): Promise<AppInstallStatus>;
}

export type AppDetector = (id: InstallableApp) => boolean;

/** Looks into the usual install folders, which also finds apps installed without winget. */
export function windowsAppDetector(
  env: NodeJS.ProcessEnv,
  exists: (file: string) => boolean = fs.existsSync,
): AppDetector {
  const pear = new WindowsPearApp({ env, exists });
  const found = (files: string[][]): boolean =>
    [env["ProgramFiles"], env["ProgramFiles(x86)"]].some(
      (root) => root !== undefined && files.some((parts) => exists(path.join(root, ...parts))),
    );
  return (id) => {
    switch (id) {
      case "steam":
        return found([["Steam", "steam.exe"]]);
      case "hyperion":
        return found([
          ["Hyperion", "bin", "hyperiond.exe"],
          ["Hyperion", "hyperiond.exe"],
        ]);
      case "pear":
        return pear.isInstalled();
    }
  };
}

export interface WingetAppInstallerOptions {
  env?: NodeJS.ProcessEnv;
  run?: WingetRunner;
  detect?: AppDetector;
  now?: () => number;
  /** Where installations are listed; winget tells nothing about how far it is. */
  downloads?: DownloadRegistry;
  log?: { info(message: string): void; warn(message: string): void };
}

const downloadRef = (id: InstallableApp): DownloadRef => ({
  id: `winget:${id}`,
  kind: "winget",
  title: APP_CATALOG[id].label,
});

export class WingetAppInstaller implements AppInstaller {
  private readonly run: WingetRunner;
  private readonly detect: AppDetector;
  private readonly now: () => number;
  private readonly listed = new Map<InstallableApp, { at: number; installed: boolean }>();
  private readonly errors = new Map<InstallableApp, string>();
  private installing: InstallableApp | null = null;

  constructor(private readonly options: WingetAppInstallerOptions = {}) {
    this.run = options.run ?? runWinget;
    this.detect = options.detect ?? windowsAppDetector(options.env ?? process.env);
    this.now = options.now ?? Date.now;
  }

  async status(): Promise<AppInstallStatus[]> {
    const winget = await this.available();
    return Promise.all(INSTALLABLE_APPS.map((id) => this.describe(id, winget)));
  }

  async install(id: InstallableApp): Promise<AppInstallStatus> {
    const winget = await this.available();
    const current = await this.describe(id, winget);
    if (current.state === "installed" || current.state === "installing") return current;
    if (!winget) throw new AppInstallError("winget_missing", "winget ist auf diesem PC nicht verfügbar");
    // No await between this check and taking the slot: two requests cannot both get here.
    if (this.installing !== null && this.installing !== id) {
      throw new AppInstallError("install_busy", `Erst muss ${APP_CATALOG[this.installing].label} fertig werden`);
    }
    if (this.installing === null) {
      this.installing = id;
      this.errors.delete(id);
      const state = { status: "downloading" as const, progressPct: null };
      this.options.downloads?.set(downloadRef(id), state, () => this.retry(id));
      void this.execute(id);
    }
    return { ...current, state: "installing", error: null };
  }

  private async retry(id: InstallableApp): Promise<void> {
    const { state } = await this.install(id);
    if (state === "installed") this.options.downloads?.set(downloadRef(id), { status: "completed" });
  }

  private async execute(id: InstallableApp): Promise<void> {
    const { wingetId } = APP_CATALOG[id];
    this.options.log?.info(`[apps] installing ${wingetId}`);
    try {
      const { code } = await this.run(
        [
          "install",
          "--id",
          wingetId,
          "-e",
          "--source",
          "winget",
          "--accept-package-agreements",
          "--accept-source-agreements",
        ],
        { timeoutMs: INSTALL_TIMEOUT_MS },
      );
      if (code === 0 || (code !== null && ALREADY_INSTALLED.has(code >>> 0))) {
        this.listed.set(id, { at: this.now(), installed: true });
        this.options.log?.info(`[apps] ${wingetId} installed`);
        this.options.downloads?.set(downloadRef(id), { status: "completed" });
      } else {
        this.listed.delete(id);
        this.errors.set(id, failureText(code));
        this.options.downloads?.set(downloadRef(id), { status: "failed", error: failureText(code) });
        this.options.log?.warn(`[apps] ${wingetId} failed with exit code ${code}`);
      }
    } catch {
      this.errors.set(id, failureText(null));
      this.options.downloads?.set(downloadRef(id), { status: "failed", error: failureText(null) });
    } finally {
      this.installing = null;
    }
  }

  private async available(): Promise<boolean> {
    return (await this.run(["--version"], { timeoutMs: QUERY_TIMEOUT_MS })).code === 0;
  }

  private async describe(id: InstallableApp, winget: boolean): Promise<AppInstallStatus> {
    const { label, fallbackUrl } = APP_CATALOG[id];
    const base = { id, label, winget, url: fallbackUrl, error: null };
    if (this.installing === id) return { ...base, state: "installing" };
    if (this.detect(id) || (winget && (await this.isListed(id)))) {
      this.errors.delete(id);
      // Installed by hand after a failure.
      if (this.options.downloads?.get(`winget:${id}`)?.status === "failed") {
        this.options.downloads.set(downloadRef(id), { status: "completed" });
      }
      return { ...base, state: "installed" };
    }
    const error = this.errors.get(id);
    return error === undefined ? { ...base, state: "idle" } : { ...base, state: "failed", error };
  }

  private async isListed(id: InstallableApp): Promise<boolean> {
    const cached = this.listed.get(id);
    if (cached && this.now() - cached.at < DETECT_TTL_MS) return cached.installed;
    const { code } = await this.run(
      ["list", "--id", APP_CATALOG[id].wingetId, "-e", "--source", "winget", "--accept-source-agreements"],
      { timeoutMs: QUERY_TIMEOUT_MS },
    );
    const installed = code === 0;
    this.listed.set(id, { at: this.now(), installed });
    return installed;
  }
}
