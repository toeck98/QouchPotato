import { readFileSync } from "node:fs";
import path from "node:path";
import { act, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_UI_SETTINGS } from "@qouchpotato/ui-core";
import App from "../src/App";
import { OledProtection, PIXEL_SHIFT_STEPS, pixelShiftAt, usePixelShift } from "../src/useOledProtection";
import { flushAsync, installDaemonFakes } from "./support/daemon-fakes";
import { installCatalogRoutes, makeItem, makeRow, makeSettings } from "./support/catalog";

const MINUTE = 60_000;
const rootVar = (name: string) => document.documentElement.style.getPropertyValue(name);

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("pixelShiftAt", () => {
  it("visits nine different positions within ±px, starting at the regular one", () => {
    const steps = Array.from({ length: PIXEL_SHIFT_STEPS }, (_, i) => pixelShiftAt(i, 4));
    expect(steps[0]).toEqual({ x: 0, y: 0 });
    expect(new Set(steps.map((s) => `${s.x},${s.y}`)).size).toBe(9);
    for (const { x, y } of steps) {
      expect(Math.abs(x)).toBeLessThanOrEqual(4);
      expect(Math.abs(y)).toBeLessThanOrEqual(4);
    }
    expect(pixelShiftAt(PIXEL_SHIFT_STEPS, 4)).toEqual(steps[0]);
  });

  it("moves at most `px` per axis from one step to the next", () => {
    for (let i = 0; i < PIXEL_SHIFT_STEPS; i++) {
      const [a, b] = [pixelShiftAt(i, 3), pixelShiftAt(i + 1, 3)];
      expect(Math.abs(a.x - b.x)).toBeLessThanOrEqual(3);
      expect(Math.abs(a.y - b.y)).toBeLessThanOrEqual(3);
    }
  });
});

describe("usePixelShift", () => {
  it("moves on every `intervalMin` minutes", () => {
    const { result } = renderHook(() => usePixelShift({ enabled: true, px: 4, intervalMin: 3 }));
    expect(result.current).toEqual(pixelShiftAt(0, 4));
    act(() => void vi.advanceTimersByTime(3 * MINUTE - 1));
    expect(result.current).toEqual(pixelShiftAt(0, 4));
    for (let step = 1; step <= PIXEL_SHIFT_STEPS; step++) {
      act(() => void vi.advanceTimersByTime(step === 1 ? 1 : 3 * MINUTE));
      expect(result.current).toEqual(pixelShiftAt(step, 4));
    }
  });

  it.each([
    { enabled: false, px: 4, intervalMin: 3 },
    { enabled: true, px: 0, intervalMin: 3 },
  ])("stays put with %o", (options) => {
    const { result } = renderHook(() => usePixelShift(options));
    act(() => void vi.advanceTimersByTime(30 * MINUTE));
    expect(result.current).toEqual({ x: 0, y: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("OledProtection", () => {
  it("publishes the display settings on <html> and removes them again", () => {
    const ui = { ...DEFAULT_UI_SETTINGS, safe_area_pct: 5, max_ui_luminance_pct: 70, animations: "reduced" as const };
    const { rerender, unmount } = render(<OledProtection ui={ui} />);
    expect(rootVar("--qp-safe-area")).toBe("5");
    expect(rootVar("--qp-max-luminance")).toBe("70%");
    expect(document.documentElement).toHaveAttribute("data-animations", "reduced");
    act(() => void vi.advanceTimersByTime(ui.pixel_shift_interval_min * MINUTE));
    expect([rootVar("--qp-shift-x"), rootVar("--qp-shift-y")]).toEqual(["4px", "0px"]);
    rerender(<OledProtection ui={{ ...ui, pixel_shift_enabled: false }} />);
    expect([rootVar("--qp-shift-x"), rootVar("--qp-shift-y")]).toEqual(["0px", "0px"]);
    unmount();
    expect(document.documentElement.getAttribute("style") ?? "").not.toContain("--qp-");
    expect(document.documentElement).not.toHaveAttribute("data-animations");
  });
});

describe("Launcher shell", () => {
  it("applies the stored settings and shifts only static elements, never the backdrop or the rows", async () => {
    const routes = installCatalogRoutes(installDaemonFakes());
    routes.settings = makeSettings({ safe_area_pct: 7, max_ui_luminance_pct: 65 }, { dashboard_bars: true });
    routes.sections.home = [makeRow("a", [makeItem("1")])];
    render(<App />);
    await flushAsync();
    await flushAsync();
    expect(rootVar("--qp-safe-area")).toBe("7");
    expect(rootVar("--qp-max-luminance")).toBe("65%");

    expect(screen.getByRole("navigation", { name: "Hauptnavigation" }).closest(".qp-hud")).not.toBeNull();
    expect(screen.getByTestId("connection-status").closest(".qp-hud")).not.toBeNull();
    for (const id of ["backdrop-stage", "rows-track"]) expect(screen.getByTestId(id).closest(".qp-hud")).toBeNull();
  });
});

describe("index.css", () => {
  const css = readFileSync(path.resolve(process.cwd(), "src/index.css"), "utf8");

  it("never blurs over pictures and honours reduced motion both ways", () => {
    expect(css).not.toContain("backdrop-filter");
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toContain('[data-animations="reduced"]');
  });

  it("crossfades the backdrop layers by opacity only", () => {
    const rule = /\.qp-backdrop-layer \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toContain("transition: opacity 500ms ease-out;");
    expect(rule).toContain("will-change: opacity;");
    expect(css.match(/will-change/g)).toHaveLength(1);
  });
});
