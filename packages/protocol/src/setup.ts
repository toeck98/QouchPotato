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
