import { useEffect, useRef, useState } from "react";
import { useFocusable } from "@noriginmedia/norigin-spatial-navigation";
import { Pause, Play } from "lucide-react";
import type { GalleryPhoto } from "@qouchpotato/ui-core";
import { photoDate, placeOf } from "./AmbientScreen";
import { GAMEPAD_DIRECTION_EVENT } from "./useGamepadNavigation";

/** How long date, place and the hints stay after a press: nothing stands still on the OLED for longer. */
export const VIEWER_INFO_MS = 5000;

export interface PhotoViewerProps {
  photos: readonly GalleryPhoto[];
  index: number;
  /** Of the whole album; may be more than `photos` holds yet. */
  total: number;
  slideDurationS: number;
  onIndex: (index: number) => void;
  /** The next photo is not there yet. */
  onMore: () => void;
  /** The screensaver is over it: the slideshow stops. */
  covered?: boolean;
}

/** One photo over the whole screen. Left / right turn the pages, OK runs a slideshow from here, BACK: the grid. */
export function PhotoViewer(props: PhotoViewerProps) {
  const { photos, index, total, slideDurationS, onIndex, onMore, covered = false } = props;
  const [playing, setPlaying] = useState(false);
  /** Counts the turns that had to wait for a page, so that the slideshow tries again. */
  const [waits, setWaits] = useState(0);
  /** The photo that has arrived; the slideshow counts from then on. */
  const [loaded, setLoaded] = useState<string | null>(null);
  const [presses, setPresses] = useState(0);
  const [info, setInfo] = useState(true);
  const photo = photos[index];

  const step = (by: number): void => {
    const complete = photos.length >= total;
    const to = index + by;
    if (to >= 0 && to < photos.length) onIndex(to);
    // Round and round, but never past a page that is still on its way.
    else if (complete && photos.length > 0) onIndex((to + photos.length) % photos.length);
    else if (to > 0) {
      onMore();
      setWaits((n) => n + 1);
    }
  };
  const toggle = (): void => {
    setPlaying((now) => !now);
    setPresses((n) => n + 1);
  };
  const move = (direction: string): void => {
    if (direction === "left") step(-1);
    else if (direction === "right") step(1);
    setPresses((n) => n + 1);
  };

  const { ref, focused, focusSelf } = useFocusable<object, HTMLDivElement>({
    focusKey: "GALLERY_VIEWER",
    onEnterPress: toggle,
    onArrowPress: (direction) => {
      move(direction);
      return false;
    },
  });
  useEffect(() => {
    focusSelf();
  }, [focusSelf]);

  const latest = useRef({ move, step, focused });
  latest.current = { move, step, focused };
  // A gamepad moves the focus without keys, so `onArrowPress` does not hear of it.
  useEffect(() => {
    const onDirection = (event: Event): void => {
      if (!latest.current.focused) return;
      event.preventDefault();
      latest.current.move((event as CustomEvent<string>).detail);
    };
    window.addEventListener(GAMEPAD_DIRECTION_EVENT, onDirection);
    return () => window.removeEventListener(GAMEPAD_DIRECTION_EVENT, onDirection);
  }, []);

  const shown = photo !== undefined && loaded === photo.id;
  useEffect(() => {
    if (!playing || !shown) return;
    const timer = window.setTimeout(() => latest.current.step(1), slideDurationS * 1000);
    return () => window.clearTimeout(timer);
  }, [playing, shown, slideDurationS, waits]);
  useEffect(() => {
    if (covered) setPlaying(false);
  }, [covered]);

  useEffect(() => {
    setInfo(true);
    const timer = window.setTimeout(() => setInfo(false), VIEWER_INFO_MS);
    return () => window.clearTimeout(timer);
  }, [presses]);

  const next = photos[index + 1]?.url;
  useEffect(() => {
    if (next) new Image().src = next;
  }, [next]);

  if (!photo) return null;
  const details = [photo.taken_at ? photoDate(photo.taken_at) : "", placeOf(photo), photo.album].filter(Boolean);
  const Icon = playing ? Pause : Play;
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents lint/a11y/noStaticElementInteractions: OK and arrows are driven by norigin spatial navigation
    <div ref={ref} data-testid="gallery-viewer" onClick={toggle} className="fixed inset-0 z-[41] bg-black outline-none">
      <img
        key={photo.id}
        src={photo.url}
        alt={`Foto ${index + 1} von ${total}`}
        onLoad={() => setLoaded(photo.id)}
        onError={() => setLoaded(photo.id)}
        className="absolute inset-0 h-full w-full object-contain"
      />
      <div
        data-testid="gallery-info"
        aria-hidden={!info}
        className={`qp-page-x qp-page-y absolute inset-x-0 bottom-0 flex items-end justify-between gap-[3rem] bg-gradient-to-t from-black/70 to-transparent transition-opacity duration-700 ${info ? "opacity-100" : "opacity-0"}`}
      >
        <div className="min-w-0 text-[1.6rem] leading-snug">
          {details.map((line) => (
            <div key={line}>{line}</div>
          ))}
        </div>
        <div className="shrink-0 text-right">
          <div className="flex items-center justify-end gap-[0.6rem] text-[1.6rem] tabular-nums">
            <Icon className="h-[1.6rem] w-[1.6rem]" aria-hidden="true" />
            {playing ? "Diashow läuft" : "Angehalten"} · {index + 1} / {total}
          </div>
          <p className="text-[1.2rem] text-slate-300">
            ◀ ▶ Blättern · OK {playing ? "Pause" : "Diashow ab hier"} · Zurück zum Raster
          </p>
        </div>
      </div>
    </div>
  );
}
