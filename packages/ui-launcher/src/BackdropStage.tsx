import { memo, type ReactNode, useEffect, useRef, useState } from "react";
import { blurHashToDataUrl, type CatalogImage } from "@qouchpotato/ui-core";
import { backdropLoader, type ImageLoader } from "./imageLoader";

/** The focus has to rest this long before the backdrop follows (fast scrolling loads nothing). */
export const BACKDROP_DEBOUNCE_MS = 180;

export interface BackdropStageProps {
  /** Picture of the focused item; `null` fades to the plain dark background. */
  image: CatalogImage | null;
  /** Slow zoom on the visible picture (off by default; never with reduced animations). */
  kenBurns?: boolean;
  /** Tests. */
  loader?: ImageLoader;
  /** Trailer, above the picture and below the shade. */
  children?: ReactNode;
}

type Slot = 0 | 1;

interface Stage {
  /** URLs of the layers A and B. */
  urls: readonly [string | null, string | null];
  /** Opaque layer; `null` while only the placeholder is visible. */
  active: Slot | null;
  /** Layer that was shown last (the other one takes the next picture). */
  last: Slot;
  placeholder: string | null;
}

const EMPTY: Stage = { urls: [null, null], active: null, last: 1, placeholder: null };

function show(stage: Stage, url: string): Stage {
  if (stage.active !== null && stage.urls[stage.active] === url) return stage;
  const slot: Slot = stage.last === 0 ? 1 : 0;
  return {
    ...stage,
    urls: slot === 0 ? [url, stage.urls[1]] : [stage.urls[0], url],
    active: slot,
    last: slot,
  };
}

/**
 * Fullscreen picture behind the catalog; see-through without one. Two `<img>` layers crossfade (opacity only, see `.qp-backdrop-layer`); a new
 * picture is preloaded and decoded first, meanwhile its BlurHash is visible at once. It is never pixel-shifted.
 */
export const BackdropStage = memo(function BackdropStage({
  image,
  kenBurns = false,
  loader = backdropLoader,
  children,
}: BackdropStageProps) {
  const [stage, setStage] = useState<Stage>(EMPTY);
  const url = image?.url ?? null;
  const blurhash = image?.blurhash ?? null;
  const first = useRef(true);

  useEffect(() => {
    // Nothing is visible yet: no need to wait for the focus to settle.
    const delay = first.current && url !== null ? 0 : BACKDROP_DEBOUNCE_MS;
    if (url !== null) first.current = false;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      if (url === null) {
        setStage((s) => ({ ...s, active: null, placeholder: null }));
        return;
      }
      const placeholder = blurHashToDataUrl(blurhash, 32, 18);
      if (loader.has(url)) {
        setStage((s) => show({ ...s, placeholder }, url));
        return;
      }
      // Without a BlurHash the previous picture stays until the new one is ready.
      setStage((s) => (placeholder ? { ...s, placeholder, active: null } : s));
      loader.load(url, controller.signal).then(
        () => {
          if (!controller.signal.aborted) setStage((s) => show({ ...s, placeholder }, url));
        },
        () => {
          if (!controller.signal.aborted) setStage((s) => ({ ...s, active: null, placeholder }));
        },
      );
    }, delay);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [url, blurhash, loader]);

  return (
    <div
      data-testid="backdrop-stage"
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 overflow-hidden"
    >
      <div className={`absolute inset-0 ${kenBurns ? "qp-ken-burns" : ""}`}>
        {stage.placeholder && (
          <img
            data-testid="backdrop-placeholder"
            src={stage.placeholder}
            alt=""
            className="absolute inset-0 h-full w-full object-cover"
          />
        )}
        {stage.urls.map((src, slot) => (
          <img
            key={slot}
            data-testid={`backdrop-layer-${slot === 0 ? "a" : "b"}`}
            src={src ?? undefined}
            alt=""
            decoding="sync"
            style={{ opacity: stage.active === slot ? 1 : 0 }}
            className="qp-backdrop-layer absolute inset-0 h-full w-full object-cover"
          />
        ))}
      </div>
      {children}
      <div className="qp-backdrop-shade qp-chrome absolute inset-0" />
    </div>
  );
});
