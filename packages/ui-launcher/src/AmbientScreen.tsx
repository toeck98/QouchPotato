import { type CSSProperties, memo, useEffect, useMemo, useRef, useState } from "react";
import {
  type AmbientSettings,
  type DaemonClient,
  fetchPhotoPlaylist,
  type PhotoSlide,
  type MusicState,
  reportAmbientColor,
  type RgbColor,
} from "@qouchpotato/ui-core";
import { thumbHashToAverageRGBA, thumbHashToDataURL } from "thumbhash";
import { Clock } from "./Clock";
import { GeoMap } from "./GeoMap";
import { Cover } from "./MiniPlayer";
import { fillsScreen, isPortrait, type SlideFrame, Slideshow } from "./slideshow";

/** The clock moves as often, so that it burns in nowhere. */
export const AMBIENT_WANDER_MS = 3 * 60_000;

const bytes = (hash: string): Uint8Array => Uint8Array.from(atob(hash), (c) => c.charCodeAt(0));

/** Tiny blurred version of the photo; scaled up it is a background that costs the GPU nothing. */
function blurredImage({ thumbhash }: PhotoSlide): string | null {
  try {
    return thumbhash ? thumbHashToDataURL(bytes(thumbhash)) : null;
  } catch {
    return null;
  }
}

export function averageColor({ thumbhash }: PhotoSlide): RgbColor | null {
  try {
    if (!thumbhash) return null;
    const { r, g, b } = thumbHashToAverageRGBA(bytes(thumbhash));
    return [r, g, b].map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255)) as unknown as RgbColor;
  } catch {
    return null;
  }
}

async function loadImage(url: string): Promise<void> {
  const image = new Image();
  image.src = url;
  await image.decode();
}

/** The daemon sends the wall-clock time of the place, written as UTC. */
const DATE = new Intl.DateTimeFormat("de-DE", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

export const placeOf = (slide: PhotoSlide): string => [slide.city, slide.country].filter(Boolean).join(", ");

export const photoDate = (takenAt: string): string => DATE.format(new Date(takenAt));

export function captionOf(slide: PhotoSlide, show: AmbientSettings["overlays"], year = new Date().getFullYear()) {
  const place = placeOf(slide);
  const ago = slide.memory_year === null ? 0 : year - slide.memory_year;
  return [
    ago > 0 && show.taken_at ? `Heute vor ${ago === 1 ? "einem Jahr" : `${ago} Jahren`}` : null,
    show.album ? slide.album : null,
    show.location ? place : null,
    show.taken_at && slide.taken_at ? photoDate(slide.taken_at) : null,
  ].filter((line): line is string => Boolean(line));
}

function Photo({ slide, settings, half }: { slide: PhotoSlide; settings: AmbientSettings; half: boolean }) {
  const cover = half || fillsScreen(slide);
  const background = useMemo(
    () => (cover || settings.portrait_mode === "contain" ? null : blurredImage(slide)),
    [cover, settings.portrait_mode, slide],
  );
  const [origin] = useState(() => `${30 + Math.random() * 40}% ${30 + Math.random() * 40}%`);
  const moving = cover && !half && settings.transition === "kenburns";
  const style: CSSProperties = moving
    ? { transformOrigin: origin, animationDuration: `${settings.slide_duration_s * 1000 + settings.transition_ms}ms` }
    : {};
  return (
    <div className="relative h-full min-w-0 flex-1 overflow-hidden">
      {background && (
        <img src={background} alt="" data-testid="ambient-blur" className="absolute inset-0 h-full w-full opacity-50" />
      )}
      <img
        src={slide.url}
        alt=""
        data-testid="ambient-photo"
        style={style}
        className={`absolute inset-0 h-full w-full ${cover ? "object-cover" : "object-contain"} ${moving ? "qp-ambient-zoom" : ""}`}
      />
    </div>
  );
}

/** Random place within `range` (vw / vh) around the regular one. */
const wander = (): number => Math.random() * 2 - 1;

function useWander(range: number): string {
  const [shift, setShift] = useState(() => ({ x: wander(), y: wander() }));
  useEffect(() => {
    const timer = window.setInterval(() => setShift({ x: wander(), y: wander() }), AMBIENT_WANDER_MS);
    return () => window.clearInterval(timer);
  }, []);
  return `translate(${shift.x * range}vw, ${shift.y * range}vh)`;
}

const TODAY = new Intl.DateTimeFormat("de-DE", { weekday: "long", day: "numeric", month: "long" });

export interface AmbientScreenProps {
  client: DaemonClient;
  settings: AmbientSettings;
  music?: MusicState | undefined;
}

/** The screensaver: photos over the whole screen, without any just the clock. Input is handled by the `InputGate`. */
export const AmbientScreen = memo(function AmbientScreen({ client, settings, music }: AmbientScreenProps) {
  /** The photo on the screen, below the one that replaces it. */
  const [frames, setFrames] = useState<readonly SlideFrame[]>([]);
  const { slide_duration_s, transition_ms, portrait_mode, order, overlays } = settings;
  const palette = settings.ambilight === "palette";
  const report = useRef<(frame: SlideFrame) => void>(() => {});
  report.current = ({ slides: [slide] }) => {
    const color = palette && slide ? averageColor(slide) : null;
    if (color) reportAmbientColor(client, color);
  };

  useEffect(() => {
    let fade = 0;
    const show = new Slideshow({
      fetch: (cursor) => fetchPhotoPlaylist(client, { cursor, order }),
      load: loadImage,
      onFrame: (frame) => {
        setFrames((before) => [...before.slice(-1), frame]);
        window.clearTimeout(fade);
        fade = window.setTimeout(() => setFrames((now) => now.slice(-1)), transition_ms + 100);
        report.current(frame);
      },
      durationMs: slide_duration_s * 1000 + transition_ms,
      pair: portrait_mode === "pair",
    });
    show.start();
    return () => {
      show.stop();
      window.clearTimeout(fade);
    };
  }, [client, order, slide_duration_s, transition_ms, portrait_mode]);

  const current = frames.at(-1);
  const [slide] = current?.slides ?? [];
  const single = current?.slides.length === 1 ? slide : undefined;
  const pin =
    overlays.map && single && typeof single.latitude === "number" && typeof single.longitude === "number"
      ? { latitude: single.latitude, longitude: single.longitude, label: overlays.location ? placeOf(single) : "" }
      : null;
  // With the map the place stands below it instead of in the caption.
  const caption = single ? captionOf(single, pin ? { ...overlays, location: false } : overlays) : [];
  // Without photos the clock is alone and has the whole screen to move.
  const place = useWander(current ? 1.5 : 30);
  const time = overlays.clock || !current;
  const song = overlays.now_playing && music?.state === "playing" ? music : null;
  return (
    <div data-testid="ambient" className="qp-ambient fixed inset-0 z-[56] overflow-hidden bg-black">
      {frames.map((frame) => (
        <div
          key={frame.key}
          className="qp-ambient-frame absolute inset-0 flex gap-[0.4rem] bg-black"
          style={{ animationDuration: `${transition_ms}ms` }}
        >
          {frame.slides.map((s) => (
            <Photo
              key={s.id}
              slide={s}
              settings={settings}
              half={frame.slides.length === 2 && frame.slides.every(isPortrait)}
            />
          ))}
        </div>
      ))}
      {current && (time || overlays.date || song || caption.length > 0) && (
        <div className="absolute inset-x-0 bottom-0 h-1/3 bg-gradient-to-t from-black/60 to-transparent" />
      )}
      <div
        // Moves into the corner at once: on the way there it would leave the screen.
        key={current ? "corner" : "alone"}
        className={`qp-ambient-text absolute inset-0 flex justify-between gap-[4rem] p-[4rem] ${current ? "items-end" : "items-center justify-center"}`}
        style={{ transform: place }}
      >
        {pin && (
          // Wanders with the text and follows the pixel shift of the display settings.
          <div className="qp-hud absolute right-[4rem] top-[4rem]">
            <GeoMap {...pin} />
          </div>
        )}
        <div className={current ? "" : "text-center opacity-60"}>
          {time && <Clock className="text-[6.4rem] font-light leading-none tabular-nums" />}
          {overlays.date && <div className="mt-[0.8rem] text-[1.9rem]">{TODAY.format(new Date())}</div>}
          {song?.title && (
            <div
              data-testid="ambient-music"
              className="mt-[1.2rem] flex max-w-[44rem] items-center gap-[1rem] text-left"
            >
              <Cover url={song.artwork_url} className="h-[4.4rem] w-[4.4rem] rounded-[0.8rem]" />
              <div className="min-w-0 leading-snug">
                <div className="truncate text-[1.6rem]">{song.title}</div>
                <div className="truncate text-[1.3rem] opacity-80">{song.artist}</div>
              </div>
            </div>
          )}
        </div>
        {caption.length > 0 && (
          <div data-testid="ambient-caption" className="max-w-[50rem] text-right text-[1.6rem] leading-snug">
            {caption.map((line) => (
              <div key={line}>{line}</div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
});
