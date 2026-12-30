import { useCallback, useEffect, useRef, useState } from "react";
import { type DaemonClient, daemonErrorMessage, fetchPhotoGallery, type GalleryPhoto } from "@qouchpotato/ui-core";

interface List {
  album: string | null;
  photos: readonly GalleryPhoto[];
  /** `null` until the first page is there. */
  total: number | null;
  error: string | null;
}

export interface PhotoGalleryList extends Omit<List, "album"> {
  /** Reads the next page, unless one is on its way or all are there. */
  loadMore: () => void;
}

const empty = (album: string | null): List => ({ album, photos: [], total: null, error: null });

/** The photos of an album (`null`: all of the slideshow), read page by page. */
export function usePhotoGallery(client: DaemonClient, album: string | null): PhotoGalleryList {
  const [list, setList] = useState(() => empty(album));
  /** Replaced for every album: answers for an earlier one are dropped. */
  const source = useRef({ offset: 0, pending: false, done: false });

  const loadMore = useCallback((): void => {
    const now = source.current;
    if (now.pending || now.done) return;
    now.pending = true;
    fetchPhotoGallery(client, { album, offset: now.offset }).then(
      ({ photos, total }) => {
        if (source.current !== now) return;
        now.pending = false;
        now.offset += photos.length;
        now.done = photos.length === 0 || now.offset >= total;
        setList((before) => {
          // The library may have been read again between two pages: no photo twice.
          const known = new Set(before.photos.map((p) => p.id));
          const all = [...before.photos, ...photos.filter((p) => !known.has(p.id))];
          return { album, photos: all, total: now.done ? all.length : total, error: null };
        });
      },
      (e: unknown) => {
        if (source.current !== now) return;
        now.pending = false;
        setList((before) => ({ ...before, error: daemonErrorMessage(e) }));
      },
    );
  }, [client, album]);

  useEffect(() => {
    source.current = { offset: 0, pending: false, done: false };
    setList(empty(album));
    loadMore();
  }, [album, loadMore]);

  // Until the effect has run, the list is still the one of the album before.
  const { photos, total, error } = list.album === album ? list : empty(album);
  return { photos, total, error, loadMore };
}
