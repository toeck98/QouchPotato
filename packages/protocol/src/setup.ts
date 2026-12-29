/** The getting-started guide of the launcher. */
import { z } from "zod";

/** Its steps in order. Every one of them can be skipped. */
export const SETUP_STEPS = ["media_tools", "jellyfin", "steam", "music", "photos", "twitch", "ambilight"] as const;
export type SetupStep = (typeof SETUP_STEPS)[number];

export const setupSettingsSchema = z
  .object({
    /** Gone through or closed: it does not open by itself again. */
    finished: z.boolean().default(false),
    completed: z.array(z.enum(SETUP_STEPS)).max(SETUP_STEPS.length).default([]),
    skipped: z.array(z.enum(SETUP_STEPS)).max(SETUP_STEPS.length).default([]),
  })
  .strict();

/** The built-in player (`GET /api/v1/player/mpv`, `POST /api/v1/player/mpv/install`). */
export interface MpvStatus {
  available: boolean;
  source: "config" | "system" | "managed" | null;
  installing: boolean;
  /** The daemon can download it (Windows x64, default configuration). */
  installable: boolean;
  /** Why the last download failed. */
  error: string | null;
}

/**
 * Apps the guide can install through winget (`GET /api/v1/setup/apps`, `POST /api/v1/setup/apps/:id/install`).
 * The API only ever takes one of these IDs; package names and commands live in the daemon.
 */
export const INSTALLABLE_APPS = ["steam", "hyperion", "pear"] as const;
export type InstallableApp = (typeof INSTALLABLE_APPS)[number];

export interface AppInstallStatus {
  id: InstallableApp;
  label: string;
  state: "idle" | "installing" | "installed" | "failed";
  /** `winget` can be run on this PC. */
  winget: boolean;
  /** The maker's download page, to be scanned if winget is no help. */
  url: string;
  /** Why the last installation failed. */
  error: string | null;
}
