import { z } from "zod";

/**
 * Experimental: which User-Agent YouTube TV (`youtube.com/tv`) is started with. The daemon and the launcher share
 * this list. `default` keeps `apps.youtube.user_agent` of the YAML config.
 */
export const YOUTUBE_UA_PRESET_IDS = [
  "default",
  "tizen_6_5",
  "webos",
  "cobalt",
  "playstation",
  "android_tv",
  "xbox",
  "custom",
] as const;
export type YoutubeUaPreset = (typeof YOUTUBE_UA_PRESET_IDS)[number];

export const YOUTUBE_UA_PRESETS: Readonly<Record<YoutubeUaPreset, { label: string; userAgent: string | null }>> = {
  default: { label: "Standard", userAgent: null },
  tizen_6_5: {
    label: "Samsung Tizen 6.5",
    userAgent:
      "Mozilla/5.0 (SMART-TV; Linux; Tizen 6.5) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/5.0 Chrome/85.0.4183.93 TV Safari/537.36",
  },
  webos: {
    label: "LG webOS",
    userAgent:
      "Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/87.0.4280.88 Safari/537.36 WebAppManager",
  },
  cobalt: {
    label: "Cobalt",
    userAgent: "Mozilla/5.0 (X11; Linux armv7l) Cobalt/21.lts.4.302146 (unlike Gecko) Starboard/12",
  },
  playstation: {
    label: "PlayStation 4",
    userAgent: "Mozilla/5.0 (PlayStation; PlayStation 4/11.00) AppleWebKit/605.1.15 (KHTML, like Gecko)",
  },
  android_tv: {
    label: "Android TV",
    userAgent:
      "Mozilla/5.0 (Linux; Android 11; BRAVIA 4K VH2) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/96.0.4664.104 Safari/537.36",
  },
  xbox: {
    label: "Xbox One",
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64; Xbox; Xbox One) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/70.0.3538.102 Safari/537.36 Edge/18.19041",
  },
  custom: { label: "Eigener", userAgent: null },
};

export const YOUTUBE_UA_MAX_LENGTH = 300;

/**
 * A hand-written User-Agent: printable ASCII without quotes (so no control characters either), and it must not look
 * like a command line flag. `""` = none.
 */
export const youtubeUserAgentCustomSchema = z
  .string()
  .max(YOUTUBE_UA_MAX_LENGTH)
  .regex(/^(?!\s*-)[\x20\x21\x23-\x26\x28-\x5f\x61-\x7e]*$/);

/** The User-Agent in effect; `configured` is the one of the YAML config. */
export function resolveYoutubeUserAgent(
  choice: { youtube_user_agent_preset: YoutubeUaPreset; youtube_user_agent_custom: string },
  configured: string,
): string {
  const preset = choice.youtube_user_agent_preset;
  if (preset === "custom") return choice.youtube_user_agent_custom.trim() || configured;
  return YOUTUBE_UA_PRESETS[preset].userAgent ?? configured;
}

/** `GET /api/v1/apps/youtube/user-agent`. */
export const youtubeUserAgentResponseSchema = z.object({
  ok: z.literal(true),
  /** `apps.youtube.user_agent` of the YAML config: what `default` stands for. */
  configured: z.string(),
});
export type YoutubeUserAgentResponse = z.output<typeof youtubeUserAgentResponseSchema>;
