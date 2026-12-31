import { z } from "zod";

/** Twitch account of the TV: `/api/v1/twitch/auth*`. The live streams are part of the catalog (`tw:<login>`). */

/** `off`: not connected. `pending`: waiting for the user to enter the code. `error`: see `error`. */
export const TWITCH_STATES = ["off", "pending", "ready", "error"] as const;

/**
 * Who plays a stream: `embed` the official player of Twitch in a window of its own (default), `mpv` the built-in
 * player, which needs no mouse but shows no chat.
 */
export const TWITCH_PLAYER_MODES = ["embed", "mpv"] as const;
export type TwitchPlayerMode = (typeof TWITCH_PLAYER_MODES)[number];

/** Of an application registered at dev.twitch.tv as a public client. Not a secret. */
export const twitchClientIdSchema = z.string().regex(/^[a-z0-9]{10,64}$/, "expected a Twitch client id");
/** Login name of a channel. */
export const twitchLoginSchema = z.string().regex(/^[a-z0-9_]{1,25}$/);

export const twitchStatusSchema = z.object({
  state: z.enum(TWITCH_STATES),
  /** Empty until an application was entered. */
  client_id: z.string(),
  user_name: z.string().nullable(),
  /** The chat is shown beside the stream. Older daemons cannot play. */
  chat: z.boolean().optional(),
  /** Older daemons only have the embed. */
  player: z.enum(TWITCH_PLAYER_MODES).optional(),
  /** While `pending`: the code and the page of Twitch where it is entered. */
  login: z.object({ user_code: z.string(), verification_uri: z.string(), expires_at: z.string() }).nullable(),
  /** `message` is German and shown as it is. */
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
});
export type TwitchStatus = z.output<typeof twitchStatusSchema>;
export const twitchStatusResponseSchema = z.object({ ok: z.literal(true), twitch: twitchStatusSchema });
export type TwitchStatusResponse = z.output<typeof twitchStatusResponseSchema>;

/** `POST /api/v1/twitch/auth/device`; without `client_id` the known application is used. */
export const twitchLoginRequestSchema = z.object({ client_id: twitchClientIdSchema.optional() }).strict();
export type TwitchLoginRequest = z.output<typeof twitchLoginRequestSchema>;

/** `POST /api/v1/twitch/chat` */
export const twitchChatRequestSchema = z.object({ enabled: z.boolean() }).strict();
export type TwitchChatRequest = z.output<typeof twitchChatRequestSchema>;

/** `POST /api/v1/twitch/player` */
export const twitchPlayerRequestSchema = z.object({ mode: z.enum(TWITCH_PLAYER_MODES) }).strict();
export type TwitchPlayerRequest = z.output<typeof twitchPlayerRequestSchema>;
