import { AUDIO_PASSTHROUGH_FORMATS, type AudioPassthroughFormat, type PlayerSettings } from "@qouchpotato/protocol";

/** Names of the formats in mpv's `--audio-spdif`. */
const MPV_CODECS: Readonly<Record<AudioPassthroughFormat, string>> = {
  ac3: "ac3",
  eac3: "eac3",
  dts: "dts",
  dts_hd: "dts-hd",
  truehd: "truehd",
};

/**
 * `--audio-spdif` value: what the configuration allows, without the formats the viewer switched off (mpv decodes
 * those to PCM). To mpv `dts-hd` includes plain DTS, so it goes as well once DTS is off.
 */
export function audioSpdif(configured: string, enabled?: PlayerSettings["audio_passthrough"]): string {
  if (!enabled) return configured;
  const off = new Set(AUDIO_PASSTHROUGH_FORMATS.filter((format) => !enabled[format]).map((f) => MPV_CODECS[f]));
  if (off.has(MPV_CODECS.dts)) off.add(MPV_CODECS.dts_hd);
  return configured
    .split(",")
    .filter((codec) => codec !== "" && !off.has(codec))
    .join(",");
}
