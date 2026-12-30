import { z } from "zod";
import {
  AMBILIGHT_MODES,
  type AmbilightMode,
  type AppId,
  KEY_TARGETS,
  type KeyTarget,
  MEDIA_TRANSPORT_ACTIONS,
  REMOTE_KEYS,
  type RemoteKey,
  SYSTEM_APP_ACTIONS,
  SYSTEM_POWER_ACTIONS,
  VOLUME_KEYS,
} from "./constants.js";
import { appIdSchema, rgbColorSchema } from "./state.js";

/**
 * Command payloads shared by the REST API (`POST /api/v1/...` bodies) and the WebSocket command messages
 * (`INPUT_KEY`, `INPUT_TEXT`, `LAUNCH_APP`, `VPN_ACTION`, `AMBILIGHT_ACTION`; accepted in protocol v1 and v2).
 * All of them are strict: unknown fields are a validation error.
 */

/** Longest accepted launch `url` / `deep_link`. */
export const MAX_LAUNCH_URL_LENGTH = 2048;
export const MAX_LAUNCH_EXTRA_ARGS = 16;

/**
 * Optional parameters of an app launch. This is only the shape: which of them an app accepts (hosts, URI schemes,
 * forbidden flags) is decided by the daemon's `AppManager`.
 */
export const launchParamsSchema = z
  .object({
    url: z.string().min(1).max(MAX_LAUNCH_URL_LENGTH).optional(),
    deep_link: z.string().min(1).max(MAX_LAUNCH_URL_LENGTH).optional(),
    extra_args: z.array(z.string().min(1).max(256)).max(MAX_LAUNCH_EXTRA_ARGS).optional(),
    return_to: appIdSchema.optional(),
  })
  .strict();
export type LaunchParams = z.output<typeof launchParamsSchema>;

export const launchBodySchema = z.object({ app: appIdSchema, params: launchParamsSchema.optional() }).strict();
/** `target: "cec"` sends a volume key to the TV / AV receiver instead of injecting it on the appliance. */
export const keyBodySchema = z
  .object({ key: z.enum(REMOTE_KEYS), target: z.enum(KEY_TARGETS).optional() })
  .strict()
  .refine((v) => v.target !== "cec" || (VOLUME_KEYS as readonly string[]).includes(v.key), {
    message: "target 'cec' is only supported for volume keys",
    path: ["target"],
  });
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

export const powerBodySchema = z.object({ action: z.enum(SYSTEM_POWER_ACTIONS) }).strict();
export const systemAppBodySchema = z.object({ action: z.enum(SYSTEM_APP_ACTIONS) }).strict();

/** Longest accepted seek position (7 days). */
export const MAX_SEEK_POSITION_S = 604_800;

/** `POST /api/v1/media/transport` / `media.transport`: `position_s` belongs to `seek` and only to `seek`. */
export const mediaTransportActionSchema = z
  .object({
    action: z.enum(MEDIA_TRANSPORT_ACTIONS),
    position_s: z.number().min(0).max(MAX_SEEK_POSITION_S).optional(),
  })
  .strict()
  .refine((v) => v.action !== "seek" || v.position_s !== undefined, {
    message: "position_s is required for action 'seek'",
    path: ["position_s"],
  })
  .refine((v) => v.action === "seek" || v.position_s === undefined, {
    message: "position_s is only allowed for action 'seek'",
    path: ["position_s"],
  });
export type MediaTransportAction = z.output<typeof mediaTransportActionSchema>;

/** `POST /api/v1/activity/manual-inhibitor` / `activity.set_manual_inhibitor`. */
export const manualInhibitorBodySchema = z
  .object({ active: z.boolean(), reason: z.string().trim().min(1).max(128).optional() })
  .strict();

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
  | { type: "INPUT_KEY"; payload: { key: RemoteKey; target?: KeyTarget } }
  | { type: "INPUT_TEXT"; payload: { text: string; submit?: boolean } }
  | { type: "LAUNCH_APP"; payload: { app: AppId; params?: LaunchParams } }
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
