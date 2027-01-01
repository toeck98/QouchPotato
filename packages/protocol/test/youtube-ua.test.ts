import { describe, expect, it } from "vitest";
import {
  defaultSettings,
  resolveYoutubeUserAgent,
  settingsSchema,
  YOUTUBE_UA_PRESET_IDS,
  YOUTUBE_UA_PRESETS,
  youtubeUserAgentCustomSchema,
} from "../src/index.js";

const parse = (experimental: object) => settingsSchema.safeParse({ experimental });

describe("experimental YouTube user agent", () => {
  it("defaults to the configured user agent, also for settings written before the section existed", () => {
    const expected = {
      youtube_user_agent_preset: "default",
      youtube_user_agent_custom: "",
      youtube_extension_enabled: false,
      youtube_extension_back_exit: true,
      youtube_extension_pause_on_home: true,
      youtube_extension_kiosk_css: true,
      player_html_overlay: false,
      dashboard_bars: false,
    };
    expect(defaultSettings().experimental).toEqual(expected);
    expect(settingsSchema.parse({ ui: {} }).experimental).toEqual(expected);
  });

  it("ships only user agents its own validation accepts", () => {
    for (const id of YOUTUBE_UA_PRESET_IDS) {
      const { userAgent } = YOUTUBE_UA_PRESETS[id];
      if (userAgent !== null) expect(youtubeUserAgentCustomSchema.safeParse(userAgent).success).toBe(true);
    }
  });

  it.each([
    "--remote-debugging-port=9222",
    "  -x",
    'UA" --no-sandbox',
    "UA' x",
    "UA` x",
    "UA\r\nX-Injected: 1",
    "UA\u0000",
    "UA\t",
    "UA\u007f",
    "UA\u2028",
    "a".repeat(301),
  ])("rejects the custom user agent %j", (value) => {
    expect(parse({ youtube_user_agent_custom: value }).success).toBe(false);
  });

  it("accepts a normal user agent and rejects unknown presets and fields", () => {
    expect(parse({ youtube_user_agent_custom: "Mozilla/5.0 (SMART-TV; Linux) TV Safari/537.36" }).success).toBe(true);
    expect(parse({ youtube_user_agent_custom: "a".repeat(300) }).success).toBe(true);
    expect(parse({ youtube_user_agent_preset: "nokia" }).success).toBe(false);
    expect(parse({ other: true }).success).toBe(false);
  });

  it("resolves presets, custom and the configured fallback", () => {
    const resolve = (preset: (typeof YOUTUBE_UA_PRESET_IDS)[number], custom = "") =>
      resolveYoutubeUserAgent({ youtube_user_agent_preset: preset, youtube_user_agent_custom: custom }, "YAML");
    expect(resolve("default", "ignored")).toBe("YAML");
    expect(resolve("xbox")).toContain("Xbox");
    expect(resolve("custom", " Mine/1.0 ")).toBe("Mine/1.0");
    expect(resolve("custom", "   ")).toBe("YAML");
  });
});
