import type { AmbilightMode, AmbilightState } from "./types";

export const MODE_LABELS: Record<AmbilightMode, string> = {
  ambilight: "Ambilight",
  bias_light: "Cinema Bias Light",
  effect: "Effect",
  off: "Off",
};
export const MODE_ORDER: AmbilightMode[] = ["ambilight", "bias_light", "effect", "off"];
export const DEFAULT_EFFECT = "Rainbow Swirl";

/** Next multiple of 10 in the pressed direction (45 → 50 / 40), never a jump of 15 or 20 points. */
export function stepBrightness(brightness: number, delta: number): number {
  const snapped = delta > 0 ? Math.floor(brightness / 10) * 10 : Math.ceil(brightness / 10) * 10;
  return Math.min(100, Math.max(0, snapped + delta));
}

export function ambilightTone(amb: AmbilightState | undefined): "ok" | "warn" | "off" {
  if (!amb?.reachable) return "warn";
  return amb.enabled && amb.mode !== "off" ? "ok" : "off";
}
