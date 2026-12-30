import { memo, useEffect, useState } from "react";
import { type DaemonClient, fetchBackgrounds, fetchPhotoPlaylist, type IdleBackgroundMode } from "@qouchpotato/ui-core";
import { Slideshow } from "./slideshow";

/** How long one photo of the slideshow stays. */
export const IDLE_SLIDE_MS = 30_000;
const FADE_MS = 2000;

async function decodeImage(url: string): Promise<void> {
  const image = new Image();
  image.src = url;
  await image.decode();
}

export interface IdleBackgroundProps {
  client: DaemonClient;
  mode: IdleBackgroundMode;
  /** Chosen picture of the `static` mode. */
  image: string;
  /** Immich is set up. */
  immich: boolean;
  /** No title is selected: the picture may be seen. */
  visible: boolean;
  /** Nobody sees the launcher: the slideshow stands still. */
  paused: boolean;
  /** Tests. */
  load?: (url: string) => Promise<unknown>;
}

/**
 * Own picture or Immich slideshow behind the catalog, dimmed for OLED screens. Until a picture has loaded, and
 * whenever none can be, the plain dark background stays.
 */
export const IdleBackground = memo(function IdleBackground({
  client,
  mode,
  image,
  immich,
  visible,
  paused,
  load = decodeImage,
}: IdleBackgroundProps) {
  /** The picture on the screen, below the one that fades in over it. */
  const [frames, setFrames] = useState<readonly string[]>([]);
  const slideshow = mode === "immich" && immich;
  const source = mode === "static" && image ? `static:${image}` : slideshow ? "immich" : "";

  // Another source: nothing of the old one stays. A mere pause keeps the picture.
  useEffect(() => setFrames([]), [source]);

  useEffect(() => {
    if (mode !== "static" || !image) return;
    let current = true;
    const show = async (): Promise<void> => {
      const { images } = await fetchBackgrounds(client);
      const url = images?.find((i) => i.name === image)?.url;
      if (!url) return;
      await load(url);
      if (current) setFrames([url]);
    };
    // A picture that is gone or broken leaves the dark background.
    show().catch(() => {});
    return () => {
      current = false;
    };
  }, [client, mode, image, load]);

  useEffect(() => {
    if (!slideshow || paused) return;
    const show = new Slideshow({
      fetch: (cursor) => fetchPhotoPlaylist(client, { cursor, order: "shuffle" }),
      load,
      onFrame: ({ slides: [slide] }) => {
        if (slide) setFrames((before) => (before.at(-1) === slide.url ? before : [...before.slice(-1), slide.url]));
      },
      durationMs: IDLE_SLIDE_MS,
      pair: false,
    });
    show.start();
    return () => show.stop();
  }, [client, slideshow, paused, load]);

  if (!source || frames.length === 0) return null;
  return (
    <div
      data-testid="idle-background"
      aria-hidden="true"
      className="qp-backdrop-layer pointer-events-none absolute inset-0 overflow-hidden"
      style={{ opacity: visible ? 1 : 0 }}
    >
      {/* The slow zoom keeps a still picture from burning in. */}
      <div className="qp-ken-burns qp-idle-picture absolute inset-0">
        {frames.map((url) => (
          <img
            key={url}
            src={url}
            alt=""
            className="qp-ambient-frame absolute inset-0 h-full w-full object-cover"
            style={{ animationDuration: `${FADE_MS}ms` }}
          />
        ))}
      </div>
      <div className="qp-idle-shade absolute inset-0" />
    </div>
  );
});
