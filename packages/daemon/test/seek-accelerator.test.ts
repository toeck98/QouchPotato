import { describe, expect, it } from "vitest";
import {
  SEEK_HOLD_GAP_MS,
  SEEK_REPEAT_INTERVAL_MS,
  SEEK_STEPS_PER_SIZE,
  SeekAccelerator,
} from "../src/services/player/seek-accelerator.js";

function setup() {
  let now = 1000;
  const accelerator = new SeekAccelerator(() => now);
  const after = (ms: number, direction: "back" | "forward" = "forward"): number => {
    now += ms;
    return accelerator.next(direction);
  };
  return { accelerator, after };
}

describe("SeekAccelerator", () => {
  it("takes bigger steps the longer the key is held", () => {
    const { after } = setup();
    const steps = Array.from({ length: 4 * SEEK_STEPS_PER_SIZE + 3 }, () => after(200));
    const sizes = [10, 30, 60, 120].flatMap((size) => Array(SEEK_STEPS_PER_SIZE).fill(size));
    expect(steps).toEqual([...sizes, 120, 120, 120]);
  });

  it("starts again with a small step once the key was released", () => {
    const { after } = setup();
    for (let i = 0; i < SEEK_STEPS_PER_SIZE; i++) after(SEEK_HOLD_GAP_MS - 1);
    expect(after(SEEK_HOLD_GAP_MS - 1)).toBe(30);
    expect(after(SEEK_HOLD_GAP_MS)).toBe(10);
  });

  it("starts again in the other direction and after a reset", () => {
    const { accelerator, after } = setup();
    for (let i = 0; i < 8; i++) after(200);
    expect(after(200)).toBe(30);
    expect(after(20, "back")).toBe(-10);
    for (let i = 0; i < 8; i++) after(200, "back");
    expect(after(200, "back")).toBe(-30);
    accelerator.reset();
    expect(after(200, "back")).toBe(-10);
  });

  it("keeps its pace however fast mpv repeats the key", () => {
    const { after } = setup();
    // One second at 40 messages a second.
    const steps = Array.from({ length: 40 }, () => after(25)).filter((step) => step !== 0);
    expect(steps).toHaveLength(Math.ceil(1000 / SEEK_REPEAT_INTERVAL_MS));
    expect(steps.slice(0, 6)).toEqual([10, 10, 10, 10, 10, 30]);
  });
});
