import { z } from "zod";
import { AMBILIGHT_MODES, type AmbilightMode, type AppId, REMOTE_KEYS, type RemoteKey } from "./constants.js";
import { appIdSchema, rgbColorSchema } from "./state.js";

/**
 * Command payloads shared by the REST API (`POST /api/v1/...` bodies) and the WebSocket command messages
 * (`INPUT_KEY`, `INPUT_TEXT`, `LAUNCH_APP`, `VPN_ACTION`, `AMBILIGHT_ACTION`; accepted in protocol v1 and v2).
 * All of them are strict: unknown fields are a validation error.
 */

export const launchBodySchema = z.object({ app: appIdSchema }).strict();
export const keyBodySchema = z.object({ key: z.enum(REMOTE_KEYS) }).strict();
export const textBodySchema = z.object({ text: z.string().max(4000), submit: z.boolean().optional() }).strict();
export const vpnConnectBodySchema = z.object({ country: z.string().trim().min(1) }).strict();

export const ambilightBodySchema = z
  .object({
    enabled: z.boolean().optional(),
    brightness: z.number().min(0).max(100).optional(),
    mode: z.enum(AMBILIGHT_MODES).optional(),
    effect: z.string().trim().min(1).optional(),
    color_rgb: rgbColorSchema.optional(),
  })
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: "at least one field is required",
  });

export const vpnActionBodySchema = z
  .object({
    action: z.enum(["connect", "disconnect"]),
    country: z.string().trim().min(1).optional(),
  })
  .strict()
  .refine((v) => v.action !== "connect" || v.country !== undefined, {
    message: "country is required for action 'connect'",
    path: ["country"],
  });

/** Ambilight patch as sent by the UIs (`POST /api/v1/ambilight/state`, `AMBILIGHT_ACTION`). */
export interface AmbilightPatch {
  enabled?: boolean;
  brightness?: number;
  mode?: AmbilightMode;
  effect?: string;
  color_rgb?: readonly [number, number, number];
}

/** Legacy (v1, still accepted in v2) client → daemon command messages. */
export type CommandMessage =
  | { type: "INPUT_KEY"; payload: { key: RemoteKey } }
  | { type: "INPUT_TEXT"; payload: { text: string; submit?: boolean } }
  | { type: "LAUNCH_APP"; payload: { app: AppId } }
  | { type: "VPN_ACTION"; payload: { action: "connect" | "disconnect"; country?: string } }
  | { type: "AMBILIGHT_ACTION"; payload: AmbilightPatch };

export const COMMAND_MESSAGE_TYPES = [
  "INPUT_KEY",
  "INPUT_TEXT",
  "LAUNCH_APP",
  "VPN_ACTION",
  "AMBILIGHT_ACTION",
] as const;
export type CommandMessageType = (typeof COMMAND_MESSAGE_TYPES)[number];

export const commandMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("INPUT_KEY"), payload: keyBodySchema }),
  z.object({ type: z.literal("INPUT_TEXT"), payload: textBodySchema }),
  z.object({ type: z.literal("LAUNCH_APP"), payload: launchBodySchema }),
  z.object({ type: z.literal("VPN_ACTION"), payload: vpnActionBodySchema }),
  z.object({ type: z.literal("AMBILIGHT_ACTION"), payload: ambilightBodySchema }),
]);
