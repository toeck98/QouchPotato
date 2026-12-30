import { type Ref, useEffect, useImperativeHandle, useState } from "react";
import { FocusContext, useFocusable } from "@noriginmedia/norigin-spatial-navigation";
import { thumbHashToDataURL } from "thumbhash";
import { type DaemonClient, type GalleryPhoto, type PhotoAlbum, useImmich } from "@qouchpotato/ui-core";
import { photoDate } from "./AmbientScreen";
import { Focusable } from "./Focusable";
import { PhotoViewer } from "./PhotoViewer";
import { usePhotoGallery } from "./usePhotoGallery";
import { focusLater } from "./useRouter";

export const GALLERY_COLUMNS = 5;
/** Only these rows are in the DOM, however large the album is; the focused one stays in the middle. */
export const GALLERY_ROWS = 3;
const RETRY_MS = 5000;
const RETRIES = 3;

const tileKey = (id: string): string => `GALLERY_PHOTO_${id}`;
const sourceKey = (album: string | null): string => `GALLERY_SOURCE_${album ?? "all"}`;

export interface GalleryControls {
  /** BACK inside the gallery; `false` if there is nothing left to close but the gallery itself. */
  back: () => boolean;
}

/** The blurred preview stays until the thumbnail is there; a refused one is asked for again a few times. */
function Thumbnail({ photo }: { photo: GalleryPhoto }) {
  const [failed, setFailed] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [preview] = useState(() => {
    try {
      const hash = photo.thumbhash;
      return hash ? thumbHashToDataURL(Uint8Array.from(atob(hash), (c) => c.charCodeAt(0))) : null;
    } catch {
      return null;
    }
  });
  useEffect(() => {
    if (failed === 0 || failed > RETRIES) return;
    const timer = window.setTimeout(() => setAttempt(failed), RETRY_MS * failed);
    return () => window.clearTimeout(timer);
  }, [failed]);
  return (
    <>
      {preview && <img src={preview} alt="" className="absolute inset-0 h-full w-full object-cover" />}
      <img
        key={attempt}
        src={photo.thumb_url}
        alt=""
        onError={() => setFailed(attempt + 1)}
        className="absolute inset-0 h-full w-full object-cover"
      />
    </>
  );
}

/** „Alle Fotos“ and one entry per album, in a line that scrolls with the focus. */
function Sources({
  albums,
  active,
  onSelect,
}: {
  albums: readonly PhotoAlbum[];
  active: string | null;
  onSelect: (album: string | null) => void;
}) {
  const { ref, focusKey } = useFocusable<object, HTMLElement>({
    focusKey: "GALLERY_SOURCES",
    preferredChildFocusKey: sourceKey(active),
    saveLastFocusedChild: false,
  });
  return (
    <FocusContext.Provider value={focusKey}>
      <nav ref={ref} aria-label="Album wählen" className="flex shrink-0 gap-[0.8rem] overflow-x-auto p-[0.6rem]">
        {[{ id: null, name: "Alle Fotos" }, ...albums].map(({ id, name }) => (
          <Focusable
            key={id ?? "all"}
            focusKey={sourceKey(id)}
            onPress={() => onSelect(id)}
            pressed={id === active}
            className={`shrink-0 rounded-full px-[1.2rem] py-[0.6rem] text-[1.3rem] font-semibold ${id === active ? "bg-indigo-600/60" : "bg-white/10"}`}
          >
            {name}
          </Focusable>
        ))}
      </nav>
    </FocusContext.Provider>
  );
}

function Grid({
  photos,
  first,
  onFocus,
  onOpen,
}: {
  photos: readonly GalleryPhoto[];
  /** Index of the first photo of `photos` in the whole list. */
  first: number;
  onFocus: (index: number) => void;
  onOpen: (index: number) => void;
}) {
  const { ref, focusKey } = useFocusable<object, HTMLElement>({
    focusKey: "GALLERY_GRID",
    focusable: photos.length > 0,
  });
  return (
    <FocusContext.Provider value={focusKey}>
      <section
        ref={ref}
        aria-label="Fotos"
        className="grid min-h-0 flex-1 grid-cols-5 grid-rows-3 gap-[1rem] overflow-clip p-[0.8rem]"
      >
        {photos.map((photo, i) => (
          <Focusable
            key={photo.id}
            focusKey={tileKey(photo.id)}
            label={`Foto ${first + i + 1}${photo.taken_at ? `, ${photoDate(photo.taken_at)}` : ""}`}
            onFocus={() => onFocus(first + i)}
            onPress={() => onOpen(first + i)}
            className="relative min-h-0 overflow-hidden rounded-[0.8rem] bg-white/5"
          >
            <Thumbnail photo={photo} />
          </Focusable>
        ))}
      </section>
    </FocusContext.Provider>
  );
}

export interface PhotoGalleryProps {
  client: DaemonClient;
  /** Time per photo of the slideshow, as in the screensaver. */
  slideDurationS: number;
  onClose: () => void;
  /** The screensaver is over the launcher. */
  covered?: boolean;
  ref?: Ref<GalleryControls>;
}

/** The photos of Immich to browse with the D-pad: a grid, and each photo over the whole screen. */
export function PhotoGallery({ client, slideDurationS, onClose, covered, ref: controls }: PhotoGalleryProps) {
  const { albums } = useImmich(client);
  const [album, setAlbum] = useState<string | null>(null);
  const { photos, total, error, loadMore } = usePhotoGallery(client, album);
  const [focused, setFocused] = useState(0);
  const [viewing, setViewing] = useState<number | null>(null);

  const { ref, focusKey, focusSelf } = useFocusable<object, HTMLDivElement>({
    focusKey: "GALLERY_PAGE",
    isFocusBoundary: true,
    preferredChildFocusKey: "GALLERY_SOURCES",
  });
  useEffect(() => {
    focusSelf();
  }, [focusSelf]);

  const current = viewing ?? focused;
  const row = Math.floor(current / GALLERY_COLUMNS);
  const rows = Math.ceil(photos.length / GALLERY_COLUMNS);
  const firstRow = Math.max(0, Math.min(row - 1, rows - GALLERY_ROWS));
  const first = firstRow * GALLERY_COLUMNS;

  // The next page is asked for before the last row is on the screen.
  const nearEnd = photos.length > 0 && row + GALLERY_ROWS >= rows;
  useEffect(() => {
    if (nearEnd) loadMore();
  }, [nearEnd, row, loadMore]);

  const closeViewer = (): boolean => {
    if (viewing === null) return false;
    const id = photos[viewing]?.id;
    setFocused(viewing);
    setViewing(null);
    focusLater(id ? tileKey(id) : sourceKey(album), sourceKey(album));
    return true;
  };
  useImperativeHandle(controls, () => ({ back: closeViewer }));

  const select = (next: string | null): void => {
    setFocused(0);
    setAlbum(next);
  };

  return (
    <FocusContext.Provider value={focusKey}>
      <div
        ref={ref}
        role="dialog"
        aria-label="Galerie"
        className="qp-page-x qp-page-y fixed inset-0 z-[40] flex flex-col gap-[0.8rem] bg-[#05060a]"
      >
        <header className="qp-hud flex items-center gap-[1.4rem]">
          <h1 className="text-[2.4rem] font-black">Galerie</h1>
          <p role="status" className="mr-auto text-[1.4rem] tabular-nums text-slate-400">
            {total === null
              ? !error && "Fotos werden gelesen …"
              : total === 0
                ? "Keine Fotos"
                : `${(focused + 1).toLocaleString("de-DE")} von ${total.toLocaleString("de-DE")}`}
          </p>
          <Focusable
            focusKey="GALLERY_CLOSE"
            onPress={onClose}
            className="rounded-[1rem] bg-white/10 px-[1.2rem] py-[0.6rem] text-[1.3rem] font-semibold"
          >
            Schließen
          </Focusable>
        </header>
        <Sources albums={albums} active={album} onSelect={select} />
        {error && (
          <p role="alert" className="text-[1.4rem] text-rose-300">
            {error}
          </p>
        )}
        <Grid
          photos={photos.slice(first, first + GALLERY_ROWS * GALLERY_COLUMNS)}
          first={first}
          onFocus={setFocused}
          onOpen={setViewing}
        />
      </div>
      {viewing !== null && total !== null && (
        <PhotoViewer
          photos={photos}
          index={viewing}
          total={total}
          slideDurationS={slideDurationS}
          onIndex={setViewing}
          onMore={loadMore}
          {...(covered === undefined ? {} : { covered })}
        />
      )}
    </FocusContext.Provider>
  );
}
