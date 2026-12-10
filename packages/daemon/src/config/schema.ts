import { z } from "zod";

export const APP_IDS = ["launcher", "youtube", "jellyfin"] as const;
export const VPN_MODES = ["wireguard_service", "nordvpn_cli"] as const;

const port = z.number().int().min(1).max(65535);
const nonEmpty = z.string().min(1);

export const serverSchema = z
  .object({
    host: nonEmpty,
    port,
  })
  .strict();

export const configSchema = z
  .object({
    server: serverSchema,
    apps: z
      .object({
        launcher: z.object({ url: z.string().url() }).strict(),
        youtube: z
          .object({
            executable: nonEmpty,
            url: z.string().url(),
            user_agent: nonEmpty,
            flags: z.array(z.string()),
          })
          .strict(),
        jellyfin: z
          .object({
            executable: nonEmpty,
            args: z.array(z.string()),
          })
          .strict(),
      })
      .strict(),
    cec: z
      .object({
        enabled: z.boolean(),
        client_executable: nonEmpty,
        com_port: z.string(),
        device_name: nonEmpty,
        osd_name: nonEmpty,
        hdmi_port: z.number().int().min(1).max(15),
        base_device: z.number().int().min(0).max(15),
        power_on_tv_on_start: z.boolean(),
        standby_tv_on_stop: z.boolean(),
      })
      .strict(),
    vpn: z
      .object({
        provider: z.literal("nordvpn"),
        mode: z.enum(VPN_MODES),
        wireguard: z
          .object({
            executable: nonEmpty,
            config_dir: nonEmpty,
            config_pattern: nonEmpty,
          })
          .strict(),
        cli: z.object({ executable: nonEmpty }).strict(),
        lan_bypass_subnets: z
          .array(z.string().regex(/^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/, "must be an IPv4 CIDR"))
          .min(1),
        countries: z.array(nonEmpty).min(1),
        default_country: nonEmpty,
        ip_insights_url: z.string().url(),
      })
      .strict()
      .refine((v) => v.countries.includes(v.default_country), {
        message: "default_country must be listed in countries",
        path: ["default_country"],
      }),
    hyperion: z
      .object({
        enabled: z.boolean(),
        json_rpc_url: z.string().url(),
        token: z.string(),
        instance: z.number().int().min(0),
        poll_interval_ms: z.number().int().min(250),
        default_brightness: z.number().min(0).max(100),
        auto_sync: z
          .object({
            enabled: z.boolean(),
            off_on_tv_standby: z.boolean(),
            on_on_tv_wake: z.boolean(),
            on_on_playback: z.boolean(),
          })
          .strict(),
      })
      .strict(),
    mqtt: z
      .object({
        enabled: z.boolean(),
        broker_url: z.string().regex(/^(mqtts?|wss?|tcp|ssl):\/\/.+/, "must be a broker URL such as mqtt://host:1883"),
        username: z.string(),
        password: z.string(),
        client_id: nonEmpty,
        availability_topic: nonEmpty,
        home_assistant: z
          .object({
            discovery_prefix: nonEmpty,
            node_id: z.string().regex(/^[a-zA-Z0-9_-]+$/, "node_id may only contain [a-zA-Z0-9_-]"),
          })
          .strict(),
      })
      .strict(),
    keymaps: z
      .object({
        global_intercept_keys: z.record(z.string(), nonEmpty),
        navigation_and_media_keys: z.record(z.string(), nonEmpty),
      })
      .strict(),
  })
  .strict();

export type QouchPotatoConfig = z.infer<typeof configSchema>;
