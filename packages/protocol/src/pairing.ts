import { z } from "zod";

/**
 * Device pairing (`/api/v1/pairing/*`, PR 10).
 *
 * The TV (authenticated with the master token) starts a pairing session and shows a 6-digit code; a phone or the
 * Home Assistant integration exchanges that code once for its own device token. Device tokens are scoped by role
 * and can be revoked individually; the master token is never handed to a device.
 *
 *   POST   /api/v1/pairing/start          (master)        → { code, expires_at, ttl_s, max_attempts, remote_url?, remote_urls? }
 *   POST   /api/v1/pairing/complete       (no token)      { code, device_name, role? } → 201 { device_id, token, … }
 *   GET    /api/v1/pairing/devices        (master)        → { devices: PairedDevice[] }
 *   DELETE /api/v1/pairing/devices/:id    (master)        → { revoked: true, device_id }
 *   GET    /api/v1/pairing/firewall       (master)        → { status, method }
 *   POST   /api/v1/pairing/firewall       (launcher on the TV, empty body) → { status, method }
 */

/** `master`: the appliance's own API token (full access). `device` / `ha`: paired device tokens. */
export const DEVICE_ROLES = ["master", "device", "ha"] as const;
export type DeviceRole = (typeof DEVICE_ROLES)[number];

/** Roles a pairing code can be exchanged for (never `master`). */
export const PAIRABLE_ROLES = ["device", "ha"] as const;
export type PairableRole = (typeof PAIRABLE_ROLES)[number];

/** Six decimal digits, e.g. `"042917"`. */
export const PAIRING_CODE_PATTERN = /^\d{6}$/;
export const PAIRING_CODE_LENGTH = 6;

/** Printable device name (no control characters), 1–64 characters after trimming. */
export const deviceNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
  .refine((v) => !/[\u0000-\u001f\u007f]/.test(v), "must not contain control characters");

export const pairingCompleteBodySchema = z
  .object({
    code: z.string().regex(PAIRING_CODE_PATTERN, "must be 6 digits"),
    device_name: deviceNameSchema,
    role: z.enum(PAIRABLE_ROLES).optional(),
  })
  .strict();
export type PairingCompleteBody = z.input<typeof pairingCompleteBodySchema>;

export const pairingStartResponseSchema = z.object({
  ok: z.literal(true).optional(),
  code: z.string().regex(PAIRING_CODE_PATTERN),
  /** ISO timestamp. */
  expires_at: z.string(),
  ttl_s: z.number().int().min(1),
  max_attempts: z.number().int().min(1),
  /**
   * Mobile remote as other devices in the LAN reach it (`http://192.168.1.20:8080/remote`); `null`: the daemon only
   * listens on this PC. Absent: older daemon.
   */
  remote_url: z.string().nullable().optional(),
  /** All candidates, `remote_url` first (several network adapters, host names). */
  remote_urls: z.array(z.string()).optional(),
});
export type PairingStartResponse = z.output<typeof pairingStartResponseSchema>;

export const pairingCompleteResponseSchema = z.object({
  ok: z.literal(true).optional(),
  device_id: z.string().min(1),
  /** The device token – shown exactly once, stored only as a salted hash by the daemon. */
  token: z.string().min(1),
  role: z.enum(PAIRABLE_ROLES),
  name: z.string(),
  created_at: z.string(),
});
export type PairingCompleteResponse = z.output<typeof pairingCompleteResponseSchema>;

export const pairedDeviceSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  role: z.enum(PAIRABLE_ROLES),
  created_at: z.string(),
  last_used_at: z.string().nullable(),
});
export type PairedDevice = z.output<typeof pairedDeviceSchema>;

export const pairedDevicesResponseSchema = z.object({
  ok: z.literal(true).optional(),
  devices: z.array(pairedDeviceSchema),
});
export type PairedDevicesResponse = z.output<typeof pairedDevicesResponseSchema>;

export const revokeDeviceResponseSchema = z.object({
  ok: z.literal(true).optional(),
  revoked: z.literal(true),
  device_id: z.string(),
  /** WebSocket connections of the device that were closed with `BYE { reason: "token_revoked" }`. */
  disconnected: z.number().int().min(0).optional(),
});
export type RevokeDeviceResponse = z.output<typeof revokeDeviceResponseSchema>;

/**
 * Windows firewall: `active` = other devices in the LAN can reach the daemon, `missing` = no rule (or a block rule),
 * `unknown` = cannot be read, `unsupported` = nothing to set here (not Windows, or the daemon only listens locally).
 */
export const LAN_FIREWALL_STATES = ["active", "missing", "unknown", "unsupported"] as const;
export type LanFirewallState = (typeof LAN_FIREWALL_STATES)[number];

export const lanFirewallStatusSchema = z.object({
  ok: z.literal(true).optional(),
  status: z.enum(LAN_FIREWALL_STATES),
  /** How the rule is created: by the service of a system install, or after a Windows prompt (`uac`) on the TV. */
  method: z.enum(["broker", "uac"]).nullable(),
});
export type LanFirewallStatus = z.output<typeof lanFirewallStatusSchema>;

/** v2 `EVENT` names pushed to master connections (the launcher refreshes its device list). */
export const PAIRING_COMPLETED_EVENT = "pairing.completed";
export const PAIRING_REVOKED_EVENT = "pairing.revoked";
