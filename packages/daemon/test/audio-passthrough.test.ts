import { defaultSettings } from "@qouchpotato/protocol";
import { describe, expect, it } from "vitest";
import { audioSpdif } from "../src/services/player/audio-passthrough.js";

const CONFIGURED = "ac3,eac3,dts,dts-hd,truehd";

describe("audioSpdif", () => {
  const all = defaultSettings().player.audio_passthrough;

  it("passes everything through by default", () => {
    expect(Object.values(all)).toEqual([true, true, true, true, true]);
    expect(audioSpdif(CONFIGURED, all)).toBe(CONFIGURED);
    expect(audioSpdif(CONFIGURED)).toBe(CONFIGURED);
  });

  it("leaves out what is switched off", () => {
    expect(audioSpdif(CONFIGURED, { ...all, truehd: false, eac3: false })).toBe("ac3,dts,dts-hd");
    expect(audioSpdif(CONFIGURED, { ...all, dts_hd: false })).toBe("ac3,eac3,dts,truehd");
    const none = { ac3: false, eac3: false, dts: false, dts_hd: false, truehd: false };
    expect(audioSpdif(CONFIGURED, none)).toBe("");
  });

  it("drops DTS-HD together with DTS, which mpv would pass through otherwise", () => {
    expect(audioSpdif(CONFIGURED, { ...all, dts: false })).toBe("ac3,eac3,truehd");
  });

  it("never adds to the configuration", () => {
    expect(audioSpdif("", all)).toBe("");
    expect(audioSpdif("ac3,aac", { ...all, ac3: false })).toBe("aac");
  });
});
