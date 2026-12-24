import type { AudioConfig } from "../config/schema.js";
import type { WinHelperAudioEndpoint, WinHelperClient, WinHelperDisplayOutput } from "../platform/win-helper-client.js";

/** Which audio output of Windows leads to the TV, and keeping it the default one. */

export const TV_NAME = /\btv\b|oled|webos/i;
const HDMI_AUDIO = /hdmi|display audio|(?:nvidia|amd) high definition/i;
const GPU_VENDOR = /nvidia|intel|amd/i;

/** The render endpoint that leads to the TV, `null` if none can be identified. */
export function pickTvAudioEndpoint(
  endpoints: readonly WinHelperAudioEndpoint[],
  tv?: Pick<WinHelperDisplayOutput, "monitorName" | "adapterName"> | null,
): WinHelperAudioEndpoint | null {
  const vendor = tv?.adapterName?.match(GPU_VENDOR)?.[0].toLowerCase();
  // The output belongs to the graphics card the TV is plugged into, not to the other one.
  const rank = (e: WinHelperAudioEndpoint): number =>
    (vendor && e.name.toLowerCase().includes(vendor) ? 2 : 0) + (e.isDefault === true ? 1 : 0);
  const render = endpoints.filter((e) => e.flow === "render").sort((a, b) => rank(b) - rank(a));
  const monitor = tv?.monitorName?.trim().toLowerCase() ?? "";
  const named = monitor !== "" && !monitor.startsWith("generic") ? monitor : null;
  return (
    (named ? render.find((e) => e.name.toLowerCase().includes(named)) : undefined) ??
    render.find((e) => TV_NAME.test(e.name)) ??
    render.find((e) => HDMI_AUDIO.test(e.name)) ??
    null
  );
}

export interface TvAudioOutputOptions {
  config: AudioConfig;
  helper: Pick<WinHelperClient, "getAudioEndpoints" | "selectAudioEndpoint">;
  /** The display the TV is, `null` = unknown. */
  tvDisplay: () => Promise<WinHelperDisplayOutput | null>;
  log?: { info(message: string): void; warn(message: string): void };
}

/**
 * Apps other than the built-in player use the default output. It gets lost when the TV was off or another device was
 * plugged in, so it is checked before every start.
 */
export class TvAudioOutput {
  private failure: string | null = null;

  constructor(private readonly options: TvAudioOutputOptions) {}

  /** Never rejects: without it there is still sound, maybe from another device. */
  async pin(): Promise<void> {
    const { config, helper, tvDisplay, log } = this.options;
    const wanted = config.tv_output.trim().toLowerCase();
    if (wanted === "off") return;
    try {
      const { supported, endpoints } = await helper.getAudioEndpoints();
      if (!supported) return;
      const target =
        wanted === "auto"
          ? pickTvAudioEndpoint(endpoints, await tvDisplay())
          : endpoints.find((e) => e.flow === "render" && e.name.toLowerCase().includes(wanted));
      if (!target) return this.warn("no output that leads to the TV");
      // The TV or the soundbar sets the volume; anything below 100 % only costs quality.
      const louder = config.tv_full_volume && (target.volume !== 1 || target.muted === true);
      if (target.isDefault !== true || louder) {
        await helper.selectAudioEndpoint({ id: target.id, ...(config.tv_full_volume ? { volume: 1 } : {}) });
        log?.info(`[audio] output: ${target.name}`);
      }
      this.failure = null;
    } catch (e) {
      this.warn(e instanceof Error ? e.message : String(e));
    }
  }

  /** Once per reason, not before every start. */
  private warn(reason: string): void {
    if (this.failure === reason) return;
    this.failure = reason;
    this.options.log?.warn(`[audio] the output for the TV was not set: ${reason}`);
  }
}
