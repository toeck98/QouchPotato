import { z } from "zod";

/** `POST /api/v1/ambient` and the REQUEST methods `ambient.start` / `ambient.stop`: the screensaver of the launcher. */
export const ambientRequestSchema = z.object({ action: z.enum(["start", "stop"]) }).strict();
export type AmbientRequest = z.output<typeof ambientRequestSchema>;

/** `POST /api/v1/ambient/color`: average colour of the photo on the screen, for `ambient.ambilight: palette`. */
export const ambientColorRequestSchema = z
  .object({
    color_rgb: z.tuple(
      [0, 1, 2].map(() => z.number().int().min(0).max(255)) as [z.ZodNumber, z.ZodNumber, z.ZodNumber],
    ),
  })
  .strict();
