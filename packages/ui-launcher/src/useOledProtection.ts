import { useEffect, useMemo, useState } from "react";
import type { UiSettings } from "@qouchpotato/ui-core";

/**
 * OLED burn-in protection of the 10-foot shell. Static elements (navigation, clock, hints) wander a few pixels every
 * few minutes; the picture (backdrop, video) never moves. Everything is published as CSS custom properties on
 * `<html>` and used by `.qp-hud` / `.qp-safe` / the colour palette in `index.css`, so a shift re-renders no component.
 */

export interface PixelShiftOptions {
  enabled: boolean;
  /** Maximum distance from the regular position. */
  px: number;
  intervalMin: number;
}

export interface PixelShift {
  x: number;
  y: number;
}

/**
 * 9-point grid in units of `px`. The order starts at the regular position and never moves an element by more than
 * one grid step per axis, so the shift stays unnoticeable.
 */
const GRID: readonly (readonly [number, number])[] = [
  [0, 0],
  [1, 0],
  [1, 1],
  [0, 1],
  [-1, 1],
  [-1, 0],
  [-1, -1],
  [0, -1],
  [1, -1],
];
export const PIXEL_SHIFT_STEPS = GRID.length;

const NO_SHIFT: PixelShift = Object.freeze({ x: 0, y: 0 });

export function pixelShiftAt(step: number, px: number): PixelShift {
  const [x, y] = GRID[((step % GRID.length) + GRID.length) % GRID.length] as readonly [number, number];
  return { x: x * px || 0, y: y * px || 0 };
}

/** Current offset; changes every `intervalMin` minutes while enabled. */
export function usePixelShift({ enabled, px, intervalMin }: PixelShiftOptions): PixelShift {
  const [step, setStep] = useState(0);
  const active = enabled && px > 0 && intervalMin > 0;
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setStep((s) => (s + 1) % GRID.length), intervalMin * 60_000);
    return () => window.clearInterval(timer);
  }, [active, intervalMin]);
  return useMemo(() => (active ? pixelShiftAt(step, px) : NO_SHIFT), [active, step, px]);
}

/** Applies the display settings (safe area, brightness cap, animations, pixel shift) to `<html>`. */
export function useOledProtection(ui: UiSettings): void {
  const shift = usePixelShift({
    enabled: ui.pixel_shift_enabled,
    px: ui.pixel_shift_px,
    intervalMin: ui.pixel_shift_interval_min,
  });
  useEffect(() => {
    const { style } = document.documentElement;
    style.setProperty("--qp-shift-x", `${shift.x}px`);
    style.setProperty("--qp-shift-y", `${shift.y}px`);
  }, [shift]);
  useEffect(() => {
    const root = document.documentElement;
    root.style.setProperty("--qp-safe-area", String(ui.safe_area_pct));
    root.style.setProperty("--qp-max-luminance", `${ui.max_ui_luminance_pct}%`);
    root.dataset["animations"] = ui.animations;
  }, [ui.safe_area_pct, ui.max_ui_luminance_pct, ui.animations]);
  useEffect(
    () => () => {
      const root = document.documentElement;
      for (const name of ["--qp-shift-x", "--qp-shift-y", "--qp-safe-area", "--qp-max-luminance"]) {
        root.style.removeProperty(name);
      }
      delete root.dataset["animations"];
    },
    [],
  );
}

/** Renders nothing: keeps the pixel shift timer out of the shell, which therefore never re-renders for it. */
export function OledProtection({ ui }: { ui: UiSettings }): null {
  useOledProtection(ui);
  return null;
}
