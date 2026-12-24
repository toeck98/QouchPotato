import { useState } from "react";

/** Up to 1 % of the screen in each direction, so that the text never burns in at one place. */
const wander = (): number => (Math.random() * 2 - 1) * 1;

/** Tells for a few seconds how to get the menu back. */
export function CinemaHint() {
  const [shift] = useState(() => `translate(${wander()}vw, ${wander()}vh)`);
  return (
    <div className="qp-cinema-hint" data-testid="cinema-hint" role="status">
      <span style={{ transform: shift }}>Beliebige Taste drücken, um das Menü einzublenden</span>
    </div>
  );
}
