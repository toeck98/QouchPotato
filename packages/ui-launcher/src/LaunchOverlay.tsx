import { useEffect, useRef, useState } from "react";
import { blurHashToDataUrl, type CatalogImage, type CatalogItem } from "@qouchpotato/ui-core";
import { Loader2 } from "lucide-react";
import { backdropOf, primaryTitle } from "./catalog-ui";
import { backdropLoader, type ImageLoader } from "./imageLoader";
import { GAMEPAD_DIRECTION_EVENT } from "./useGamepadNavigation";

const BACK_KEYS = ["Escape", "Backspace", "BrowserBack", "GoBack"];

/** Mostly decoded already, because it was behind the catalog: then it is there at once. */
function Picture({ image, loader }: { image: CatalogImage; loader: ImageLoader }) {
  const { url } = image;
  const [ready, setReady] = useState(() => loader.has(url));
  useEffect(() => {
    if (ready) return;
    const controller = new AbortController();
    loader.load(url, controller.signal).then(
      () => setReady(true),
      // Without the picture the background stays dark.
      () => {},
    );
    return () => controller.abort();
  }, [ready, url, loader]);
  const src = ready ? url : blurHashToDataUrl(image.blurhash, 32, 18);
  return src ? (
    <img data-testid="launch-backdrop" src={src} alt="" className="absolute inset-0 h-full w-full object-cover" />
  ) : null;
}

/**
 * Fullscreen „Wird gestartet …“: the backdrop of the title with a spinner in the middle. Keeps all keys to itself, the
 * menu behind it cannot be seen; Back closes it without stopping the start.
 */
export function LaunchOverlay({
  item,
  onBack,
  loader = backdropLoader,
}: {
  item: CatalogItem;
  onBack: () => void;
  /** Tests. */
  loader?: ImageLoader;
}) {
  const back = useRef(onBack);
  back.current = onBack;
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (BACK_KEYS.includes(e.key)) back.current();
    };
    const onDirection = (e: Event): void => e.preventDefault();
    window.addEventListener("keydown", onKey, true);
    window.addEventListener(GAMEPAD_DIRECTION_EVENT, onDirection);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener(GAMEPAD_DIRECTION_EVENT, onDirection);
    };
  }, []);

  const image = backdropOf(item);
  return (
    <div
      role="status"
      data-testid="launch-overlay"
      className="qp-launch fixed inset-0 z-[51] flex flex-col items-center justify-center gap-[2rem] overflow-hidden bg-[#05060a] text-center"
    >
      {image && <Picture key={image.url} image={image} loader={loader} />}
      <div className="qp-launch-shade absolute inset-0" />
      <Loader2 className="relative h-[7rem] w-[7rem] animate-spin text-white" aria-hidden="true" />
      <div className="relative max-w-[80rem] px-[3rem]">
        <div className="line-clamp-2 text-[2.6rem] font-black">{primaryTitle(item)}</div>
        <div className="mt-[0.6rem] text-[1.6rem] text-slate-300">Wird gestartet …</div>
      </div>
    </div>
  );
}
