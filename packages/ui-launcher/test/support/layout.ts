/**
 * jsdom has no layout engine (all offsets are 0). Norigin spatial navigation measures elements via
 * offsetLeft/offsetTop/offsetWidth/offsetHeight, so tests assign rectangles to elements by aria-label.
 */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

const PROPS = {
  offsetLeft: (r: Rect) => r.x,
  offsetTop: (r: Rect) => r.y,
  offsetWidth: (r: Rect) => r.w,
  offsetHeight: (r: Rect) => r.h,
} as const;

/** `fallback` is used for focusable elements (`.focusable`) without a listed aria-label. */
export function mockLayout(byLabel: Record<string, Rect>, fallback?: Rect): () => void {
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const [prop, pick] of Object.entries(PROPS)) {
    originals.set(prop, Object.getOwnPropertyDescriptor(HTMLElement.prototype, prop));
    Object.defineProperty(HTMLElement.prototype, prop, {
      configurable: true,
      get(this: HTMLElement) {
        const label = this.getAttribute("aria-label");
        const rect =
          (label !== null ? byLabel[label] : undefined) ??
          (this.classList.contains("focusable") ? fallback : undefined);
        return rect ? pick(rect) : 0;
      },
    });
  }
  return () => {
    for (const [prop, desc] of originals) {
      if (desc) Object.defineProperty(HTMLElement.prototype, prop, desc);
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[prop];
    }
  };
}
