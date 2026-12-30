import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { GeoMap, project } from "../src/GeoMap";
import { LAND, type Point } from "../src/world-outline";

/** Even-odd rule over all rings, like the SVG path is filled. */
function onLand(longitude: number, latitude: number): boolean {
  let inside = false;
  for (const ring of LAND) {
    ring.forEach(([x1, y1], i) => {
      const [x2, y2] = ring[(i + 1) % ring.length] as Point;
      if (y1 > latitude !== y2 > latitude && longitude < x1 + ((latitude - y1) / (y2 - y1)) * (x2 - x1)) {
        inside = !inside;
      }
    });
  }
  return inside;
}

describe("world map", () => {
  it.each([
    [90, -180, 0, 0],
    [0, 0, 180, 90],
    [-90, 180, 360, 180],
    [51.05, 13.74, 193.74, 38.95],
  ])("projects %f / %f", (latitude, longitude, x, y) => {
    expect(project(latitude, longitude).x).toBeCloseTo(x);
    expect(project(latitude, longitude).y).toBeCloseTo(y);
  });

  it("has only valid points", () => {
    for (const [longitude, latitude] of LAND.flat()) {
      expect(Math.abs(longitude)).toBeLessThanOrEqual(180);
      expect(Math.abs(latitude)).toBeLessThanOrEqual(90);
    }
  });

  it.each([
    ["Dresden", 13.74, 51.05],
    ["Chicago", -87.6, 41.9],
    ["Brasília", -47.9, -15.8],
    ["Nairobi", 36.8, -1.3],
    ["Delhi", 77.2, 28.6],
    ["Alice Springs", 133.9, -23.7],
  ])("draws land under %s", (_name, longitude, latitude) => expect(onLand(longitude, latitude)).toBe(true));

  it.each([
    ["the Atlantic", -40, 30],
    ["the Pacific", -150, 0],
    ["the Indian Ocean", 80, -30],
    ["the Caspian Sea", 51, 42],
  ])("draws water in %s", (_name, longitude, latitude) => expect(onLand(longitude, latitude)).toBe(false));

  it("cuts off the empty south unless the photo was taken there", () => {
    const view = () => screen.getByRole("img", { name: "Aufnahmeort auf der Weltkarte" }).getAttribute("viewBox");
    const { rerender } = render(<GeoMap latitude={51} longitude={13} label="" />);
    expect(view()).toBe("0 0 360 150");
    expect(screen.getByTestId("ambient-map")).toHaveTextContent("");
    rerender(<GeoMap latitude={-77.8} longitude={166.7} label="McMurdo" />);
    expect(view()).toBe("0 0 360 180");
    expect(screen.getByTestId("ambient-map")).toHaveTextContent("McMurdo");
  });
});
