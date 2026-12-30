import { z } from "zod";
import { capabilitiesResponseSchema, type CapabilitiesResponse } from "./capabilities.js";
import { type CommandMessage, commandMessageSchema } from "./commands.js";
import {
  BYE_REASONS,
  type ByeReason,
  CLIENT_KINDS,
  type ClientKind,
  UI_COMMANDS,
  type UiCommand,
} from "./constants.js";
import type { JsonPatchOp } from "./json-patch.js";
import { type SystemState, systemStateSchema } from "./state.js";

/**
 * WebSocket protocol (`/ws`).
 *
 * v1 (legacy, default): right after the upgrade the daemon sends `STATE_UPDATED { payload: state }` and repeats
 * it on every state change; `UI_COMMAND` / `ERROR` as before. Clients send the command messages.
 *
 * v2 (negotiated per connection):
 *   client → `HELLO { protocol_version: 2 }`         daemon → `HELLO_ACK { protocol_version, instance_id, … }`
 *   client → `SUBSCRIBE { topics?: ["state", …] }`   daemon → `SNAPSHOT { seq, state }`
 *                                                    daemon → `PATCH { seq, base_seq, ops }` (RFC 6902) per change
 *   client → `REQUEST { id, method, params? }`       daemon → `RESPONSE { id, ok, result? | error? }`
 *                                                    daemon → `EVENT { name, payload, ts }` (e.g. `ui_command`)
 *                                                    daemon → `BYE { reason }` before it closes the socket
 *   client → `UI_ACK { request_id }`                 (answers a UI command with `request_id`, e.g. PREVIEW_RELEASE)
 *   client → `UI_READY`                              (launcher: the first page is rendered and on the screen)
 *
 * `seq` grows by one per state change; a PATCH whose `base_seq` differs from the client's last `seq` means a
 * message was lost: the client re-sends `SUBSCRIBE` (every SUBSCRIBE that includes `state` answers with a fresh
 * SNAPSHOT) or reconnects. Command messages (v1) stay valid in v2.
 */

const shortString = (max: number) => z.string().min(1).max(max);

// ---------------------------------------------------------------------------
// client → daemon
// ---------------------------------------------------------------------------

export const helloMessageSchema = z.object({
  type: z.literal("HELLO"),
  protocol_version: z.number().int().min(0).max(1000),
  client_name: shortString(64).optional(),
  client_version: shortString(64).optional(),
  client_kind: z.enum(CLIENT_KINDS).optional(),
});

export const subscribeMessageSchema = z.object({
  type: z.literal("SUBSCRIBE"),
  /** Unknown topics are ignored (forward compatibility); omitted = `DEFAULT_WS_TOPICS`. */
  topics: z.array(shortString(64)).max(32).optional(),
});

/** Request id: a client-chosen string or integer, echoed in the RESPONSE. */
export const requestIdSchema = z.union([shortString(64), z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)]);

export const requestMessageSchema = z.object({
  type: z.literal("REQUEST"),
  id: requestIdSchema,
  method: shortString(64),
  params: z.unknown().optional(),
});

export const pingMessageSchema = z.object({
  type: z.literal("PING"),
  ts: z.number().optional(),
});

/**
 * User interaction on a UI (touch, click, key): feeds the daemon's idle tracking. Needs a negotiated v2
 * connection; the daemon throttles it to one accepted event per second. No reply.
 */
export const uiActivityMessageSchema = z.object({
  type: z.literal("UI_ACTIVITY"),
});

/**
 * The launcher has rendered its first page with the daemon's state. Until then the native launch screen (and the
 * update screen) stay in front. Needs a negotiated v2 connection and is sent again on every new one. No reply.
 */
export const uiReadyMessageSchema = z.object({
  type: z.literal("UI_READY"),
});

/** Correlates a UI command that expects an acknowledgement (`PREVIEW_RELEASE`) with its `UI_ACK`. */
export const uiCommandRequestIdSchema = shortString(64);

/**
 * Acknowledges a UI command that carried a `request_id` (e.g. `PREVIEW_RELEASE`: previews are stopped). Accepted
 * on v1 and v2 connections; unknown / expired request ids are ignored silently. No reply.
 */
export const uiAckMessageSchema = z.object({
  type: z.literal("UI_ACK"),
  request_id: uiCommandRequestIdSchema,
  command: z.enum(UI_COMMANDS).optional(),
});

/** v2 control messages (client → daemon). */
export const clientControlMessageSchema = z.discriminatedUnion("type", [
  helloMessageSchema,
  subscribeMessageSchema,
  requestMessageSchema,
  pingMessageSchema,
  uiActivityMessageSchema,
  uiAckMessageSchema,
  uiReadyMessageSchema,
]);

/** Every message a client may send (v2 control messages + the v1 command messages). */
export const clientMessageSchema = z.union([clientControlMessageSchema, commandMessageSchema]);

export interface HelloMessage {
  type: "HELLO";
  protocol_version: number;
  client_name?: string;
  client_version?: string;
  client_kind?: ClientKind;
}
export interface SubscribeMessage {
  type: "SUBSCRIBE";
  topics?: string[];
}
export interface RequestMessage {
  type: "REQUEST";
  id: string | number;
  method: string;
  params?: unknown;
}
export interface PingMessage {
  type: "PING";
  ts?: number;
}
export interface UiActivityMessage {
  type: "UI_ACTIVITY";
}
export interface UiReadyMessage {
  type: "UI_READY";
}
export interface UiAckMessage {
  type: "UI_ACK";
  request_id: string;
  command?: UiCommand;
}
export type ClientControlMessage =
  HelloMessage | SubscribeMessage | RequestMessage | PingMessage | UiActivityMessage | UiAckMessage | UiReadyMessage;
export type ClientMessage = ClientControlMessage | CommandMessage;
export const CLIENT_CONTROL_MESSAGE_TYPES = [
  "HELLO",
  "SUBSCRIBE",
  "REQUEST",
  "PING",
  "UI_ACTIVITY",
  "UI_ACK",
  "UI_READY",
] as const;

/**
 * Methods of `REQUEST` (v2 RPC). Params mirror the REST bodies; results mirror the REST responses.
 * Unknown methods are answered with `RESPONSE { ok: false, error: { code: "unknown_method" } }`.
 */
export const REQUEST_METHODS = [
  "state.get",
  "capabilities.get",
  "apps.launch",
  "input.key",
  "input.text",
  "vpn.connect",
  "vpn.disconnect",
  "ambilight.set",
  "media.transport",
  "activity.set_manual_inhibitor",
  /** Both without params: the screensaver. */
  "ambient.start",
  "ambient.stop",
  "system.power",
  /** PR 15 self-update: all three are strictly parameterless (`params` absent or `{}`). */
  "updates.check",
  "updates.install",
  "updates.cancel",
  /** Params `{ id, pin? }`. */
  "jellyfin.set_active_profile",
  /** Params `{ steam_id }`. The progress is in `state.steam_switch`. */
  "steam.switch_account",
  /** Params as the bodies of `POST /api/v1/music/*`. */
  "music.transport",
  "music.volume",
  "music.mode",
  "music.play",
] as const;
export type RequestMethod = (typeof REQUEST_METHODS)[number];

// ---------------------------------------------------------------------------
// daemon → client
// ---------------------------------------------------------------------------

export const jsonPatchOpSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("add"), path: z.string(), value: z.unknown() }),
  z.object({ op: z.literal("remove"), path: z.string() }),
  z.object({ op: z.literal("replace"), path: z.string(), value: z.unknown() }),
]);

const seqSchema = z.number().int().min(0);

export const helloAckMessageSchema = z.object({
  type: z.literal("HELLO_ACK"),
  protocol_version: z.number().int().min(1),
  instance_id: z.string().min(1),
  server_version: z.string().min(1),
  capabilities: capabilitiesResponseSchema,
});

export const snapshotMessageSchema = z.object({
  type: z.literal("SNAPSHOT"),
  seq: seqSchema,
  state: systemStateSchema,
});

export const patchMessageSchema = z.object({
  type: z.literal("PATCH"),
  seq: seqSchema,
  base_seq: seqSchema,
  ops: z.array(jsonPatchOpSchema),
});

export const responseErrorSchema = z.object({ code: z.string(), message: z.string() });

export const responseMessageSchema = z.object({
  type: z.literal("RESPONSE"),
  id: requestIdSchema,
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: responseErrorSchema.optional(),
});

export const eventMessageSchema = z.object({
  type: z.literal("EVENT"),
  name: shortString(64),
  payload: z.unknown(),
  /** ISO timestamp */
  ts: z.string(),
});

export const byeMessageSchema = z.object({
  type: z.literal("BYE"),
  reason: z.enum(BYE_REASONS),
  message: z.string().optional(),
});

export const pongMessageSchema = z.object({
  type: z.literal("PONG"),
  ts: z.number().optional(),
});

/** v1 state push (still sent to every connection until it negotiated v2). */
export const stateUpdatedMessageSchema = z.object({
  type: z.literal("STATE_UPDATED"),
  payload: systemStateSchema,
});

/** Payload of a UI command push (`UI_COMMAND.payload` in v1, `EVENT { name: "ui_command" }.payload` in v2). */
export const uiCommandPayloadSchema = z.object({
  command: z.enum(UI_COMMANDS),
  /** Present when the daemon expects a `UI_ACK { request_id }` (see `ACKED_UI_COMMANDS`). */
  request_id: uiCommandRequestIdSchema.optional(),
  /** `PREVIEW_RELEASE`: there is time to fade the preview out; absent = right away. */
  fade_ms: z.number().int().min(0).max(5000).optional(),
});

export const uiCommandMessageSchema = z.object({
  type: z.literal("UI_COMMAND"),
  payload: uiCommandPayloadSchema,
});

/** Error reply to an invalid or failed message (same shape as the REST error body). */
export const errorMessageSchema = z.object({
  type: z.literal("ERROR"),
  payload: z.object({ error: z.string(), message: z.string() }),
});

export const serverMessageSchema = z.discriminatedUnion("type", [
  helloAckMessageSchema,
  snapshotMessageSchema,
  patchMessageSchema,
  responseMessageSchema,
  eventMessageSchema,
  byeMessageSchema,
  pongMessageSchema,
  stateUpdatedMessageSchema,
  uiCommandMessageSchema,
  errorMessageSchema,
]);

export interface HelloAckMessage {
  type: "HELLO_ACK";
  protocol_version: number;
  instance_id: string;
  server_version: string;
  capabilities: CapabilitiesResponse;
}
export interface SnapshotMessage<S = SystemState> {
  type: "SNAPSHOT";
  seq: number;
  state: S;
}
export interface PatchMessage {
  type: "PATCH";
  seq: number;
  base_seq: number;
  ops: JsonPatchOp[];
}
export interface ResponseError {
  code: string;
  message: string;
}
export interface ResponseMessage {
  type: "RESPONSE";
  id: string | number;
  ok: boolean;
  result?: unknown;
  error?: ResponseError;
}
export interface EventMessage {
  type: "EVENT";
  name: string;
  payload: unknown;
  ts: string;
}
export interface ByeMessage {
  type: "BYE";
  reason: ByeReason;
  message?: string;
}
export interface PongMessage {
  type: "PONG";
  ts?: number;
}
export interface StateUpdatedMessage<S = SystemState> {
  type: "STATE_UPDATED";
  payload: S;
}
export interface UiCommandPayload {
  command: UiCommand;
  request_id?: string;
  fade_ms?: number;
}
export interface UiCommandMessage {
  type: "UI_COMMAND";
  payload: UiCommandPayload;
}
export interface ErrorMessage {
  type: "ERROR";
  payload: { error: string; message: string };
}

export type ServerMessage =
  | HelloAckMessage
  | SnapshotMessage
  | PatchMessage
  | ResponseMessage
  | EventMessage
  | ByeMessage
  | PongMessage
  | StateUpdatedMessage
  | UiCommandMessage
  | ErrorMessage;
