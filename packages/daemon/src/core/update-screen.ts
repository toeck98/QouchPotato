import { randomUUID } from "node:crypto";
import { constants as fsConstants, readFileSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { WinHelperClient } from "../platform/win-helper-client.js";

/**
 * The full screen shown during a self-update (`qp-splash --update`, `native/src/Qp.Splash`). It stays while the
 * daemon stops, the installer replaces the app and the new daemon starts, so it runs from a copy outside the app
 * directory: a running program cannot be replaced, and the installer must not have to end it.
 *
 * Everything goes through one per-user directory:
 * - `screen.json`: written by the daemon that starts the update; rewritten while it lives (the screen closes after a
 *   while without any progress) and with `failed` / `closed` when the update does not go on.
 * - `ready`: written by the next daemon once its launcher is there to be seen; closes the screen.
 * The install steps in between come from the updater's own `status.json`.
 */

export const UPDATE_SCREEN_STATE_FILE = "screen.json";
export const UPDATE_SCREEN_READY_FILE = "ready";
const RUN_PREFIX = "run-";
/** A screen older than this is gone for sure (`UpdateScreenModel.MaxDuration`). */
export const UPDATE_SCREEN_MAX_AGE_MS = 75 * 60_000;

export function updateScreenDir(env: NodeJS.ProcessEnv, tmp: string = os.tmpdir()): string {
  return path.join(env["LOCALAPPDATA"]?.trim() || tmp, "QouchPotato", "update-screen");
}

/**
 * The file that closes the update screen a previous daemon left open; `undefined` if there is none. Read at daemon
 * start.
 */
export function pendingUpdateScreen(dir: string, now: number = Date.now()): string | undefined {
  try {
    const raw = JSON.parse(readFileSync(path.join(dir, UPDATE_SCREEN_STATE_FILE), "utf8")) as {
      state?: unknown;
      started_at?: unknown;
    };
    if (raw.state !== "running" || typeof raw.started_at !== "string") return undefined;
    const age = now - Date.parse(raw.started_at);
    return age >= -60_000 && age < UPDATE_SCREEN_MAX_AGE_MS ? path.join(dir, UPDATE_SCREEN_READY_FILE) : undefined;
  } catch {
    return undefined;
  }
}

/** What the update service needs; every method is best effort and never fails the update. */
export interface UpdateScreenControl {
  /** Puts the screen up (nothing happens while it is up). */
  show(targetVersion: string): Promise<void>;
  /** The update is still going on. */
  keepAlive(): void;
  /** Shows the reason for a moment, then the screen closes. */
  fail(message: string): void;
  /** Gets out of the way right now. */
  close(): void;
}

export interface UpdateScreenOptions {
  /** See {@link updateScreenDir}. */
  dir: string;
  /** The installed `bin\qp-splash.exe` (copied, never started in place). */
  splashExe: string;
  /** `<dataDir>\updates\status.json` of `qp-updater`. */
  statusFile: string;
  /** Starts the screen outside every job, so that stopping the daemon (or its task) does not end it. */
  helper: Pick<WinHelperClient, "launchBreakaway">;
  now?: () => number;
  newId?: () => string;
  log?: { warn(message: string): void };
}

export class UpdateScreen implements UpdateScreenControl {
  private shown: { target: string; startedAt: string } | null = null;

  constructor(private readonly options: UpdateScreenOptions) {}

  async show(targetVersion: string): Promise<void> {
    if (this.shown) return;
    const { dir, splashExe, statusFile, helper } = this.options;
    const id = (this.options.newId ?? randomUUID)();
    const runDir = path.join(dir, `${RUN_PREFIX}${id}`);
    const executable = path.join(runDir, "qp-splash.exe");
    this.shown = { target: targetVersion, startedAt: new Date(this.now()).toISOString() };
    try {
      await fs.mkdir(runDir, { recursive: true });
      await this.prune(runDir);
      await fs.rm(path.join(dir, UPDATE_SCREEN_READY_FILE), { force: true });
      this.write("running");
      await fs.copyFile(splashExe, executable, fsConstants.COPYFILE_EXCL);
      await helper.launchBreakaway({
        executable,
        args: ["--update", "--status-file", statusFile, "--handover", dir, "--target", targetVersion],
        cwd: runDir,
      });
    } catch (e) {
      this.shown = null;
      this.options.log?.warn(`[updates] update screen not shown: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  keepAlive(): void {
    if (this.shown) this.write("running");
  }

  fail(message: string): void {
    if (!this.shown) return;
    this.write("failed", message);
    this.shown = null;
  }

  close(): void {
    if (!this.shown) return;
    this.write("closed");
    this.shown = null;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  /** Written in place: renaming over a file the screen is reading can fail; it ignores half a document. */
  private write(state: "running" | "failed" | "closed", message?: string): void {
    if (!this.shown) return;
    try {
      writeFileSync(
        path.join(this.options.dir, UPDATE_SCREEN_STATE_FILE),
        JSON.stringify({
          state,
          message: message ?? null,
          target_version: this.shown.target,
          started_at: this.shown.startedAt,
          updated_at: new Date(this.now()).toISOString(),
        }),
      );
    } catch (e) {
      this.options.log?.warn(`[updates] update screen state not written: ${e instanceof Error ? e.message : e}`);
    }
  }

  /** Copies of earlier updates; one that is still running stays until the next time. */
  private async prune(keep: string): Promise<void> {
    for (const name of await fs.readdir(this.options.dir).catch(() => [])) {
      const old = path.join(this.options.dir, name);
      if (!name.startsWith(RUN_PREFIX) || old === keep) continue;
      await fs.rm(old, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
