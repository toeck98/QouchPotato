import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { afterPaint, dismissSplash, PAINT_FALLBACK_MS, SPLASH_FADE_MS, SPLASH_MIN_MS } from "../src/splash";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

const splash = () => document.getElementById("qp-splash");

describe("launch screen", () => {
  it("is part of the page itself and needs no inline script (CSP)", () => {
    const html = readFileSync(path.resolve(__dirname, "../index.html"), "utf8");
    const page = new DOMParser().parseFromString(html, "text/html");
    expect(page.querySelector("#qp-splash")).not.toBeNull();
    expect(page.querySelector("#root #qp-splash")).toBeNull();
    expect([...page.querySelectorAll("script")].every((s) => s.hasAttribute("src"))).toBe(true);
  });

  it("stays for a moment, fades out and goes away", () => {
    document.body.innerHTML = '<div id="qp-splash"></div>';
    dismissSplash(100);
    dismissSplash(100);
    vi.advanceTimersByTime(SPLASH_MIN_MS - 101);
    expect(splash()?.classList.contains("qp-splash-out")).toBe(false);
    vi.advanceTimersByTime(1);
    expect(splash()?.classList.contains("qp-splash-out")).toBe(true);
    vi.advanceTimersByTime(SPLASH_FADE_MS);
    expect(splash()).toBeNull();
    dismissSplash();
  });
});

describe("UI ready", () => {
  it("is reported only after two painted frames", () => {
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => frames.push(cb));
    const ready = vi.fn();
    afterPaint(ready);
    vi.advanceTimersByTime(0);
    frames.shift()?.(0);
    expect(ready).not.toHaveBeenCalled();
    frames.shift()?.(16);
    expect(ready).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(PAINT_FALLBACK_MS);
    expect(ready).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });

  it("is reported without frames as well (covered window), after the delay, unless cancelled", () => {
    vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const ready = vi.fn();
    const cancelled = vi.fn();
    afterPaint(ready, 1000);
    afterPaint(cancelled, 1000)();
    vi.advanceTimersByTime(1000 + PAINT_FALLBACK_MS - 1);
    expect(ready).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(ready).toHaveBeenCalledTimes(1);
    expect(cancelled).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});
