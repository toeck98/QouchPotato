import { LAND } from "./world-outline";

/** Equirectangular projection into the 360 × 180 map: one unit per degree, 0/0 in the middle. */
export function project(latitude: number, longitude: number): { x: number; y: number } {
  return { x: longitude + 180, y: 90 - latitude };
}

const LAND_PATH = LAND.map(
  (ring) =>
    `M${ring
      .map(([longitude, latitude]) => {
        const { x, y } = project(latitude, longitude);
        return `${x} ${y}`;
      })
      .join("L")}Z`,
).join("");

/** Half transparent world map with a pin, and the name of the place below. */
export function GeoMap({ latitude, longitude, label }: { latitude: number; longitude: number; label: string }) {
  const { x, y } = project(latitude, longitude);
  // The empty south is cut off, unless the photo was taken there.
  const height = y > 140 ? 180 : 150;
  return (
    <figure data-testid="ambient-map" className="m-0 w-[22rem] text-right">
      <svg
        viewBox={`0 0 360 ${height}`}
        role="img"
        aria-label="Aufnahmeort auf der Weltkarte"
        className="block w-full rounded-[1rem] bg-black/30 text-white"
      >
        <path d={LAND_PATH} fill="currentColor" fillOpacity="0.3" fillRule="evenodd" />
        <circle cx={x} cy={y} r="10" fill="#fbbf24" fillOpacity="0.25" />
        <circle data-testid="ambient-pin" cx={x} cy={y} r="4" fill="#fbbf24" stroke="#000" strokeWidth="1" />
      </svg>
      {label && <figcaption className="mt-[0.6rem] text-[1.5rem] leading-snug">{label}</figcaption>}
    </figure>
  );
}
