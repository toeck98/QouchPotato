import type {
  ImmichConnectRequest,
  ImmichStatus,
  ImmichStatusResponse,
  PhotoAlbum,
  PhotoAlbumsResponse,
  PhotoGalleryResponse,
  PhotoOrder,
  PhotoPlaylistResponse,
  PhotoSelectionRequest,
  RgbColor,
} from "@qouchpotato/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import type { DaemonClient } from "./client.js";
import { daemonErrorMessage } from "./http.js";

/** Photos from Immich and the screensaver: what launcher and phone share. */

type Http = Pick<DaemonClient, "http">;
const IMMICH = "/api/v1/immich";
export const PHOTO_STATUS_POLL_MS = 2000;

export function controlAmbient(client: Http, action: "start" | "stop"): Promise<unknown> {
  return client.http.post("/api/v1/ambient", { action });
}

/** Colour of the photo on the screen, for the light behind the TV. */
export function reportAmbientColor(client: Http, color_rgb: RgbColor): void {
  client.http.post("/api/v1/ambient/color", { color_rgb }).catch(() => {});
}

export function fetchPhotoPlaylist(
  client: Http,
  options: { cursor?: string | undefined; order: PhotoOrder; n?: number },
): Promise<PhotoPlaylistResponse> {
  const query = new URLSearchParams({ order: options.order, n: String(options.n ?? 10) });
  if (options.cursor) query.set("cursor", options.cursor);
  return client.http.get<PhotoPlaylistResponse>(`/api/v1/photos/playlist?${query}`);
}

/** One page of the gallery; without `album` every photo of the slideshow. */
export function fetchPhotoGallery(
  client: Http,
  options: { album?: string | null; offset: number },
): Promise<PhotoGalleryResponse> {
  const query = new URLSearchParams({ offset: String(options.offset) });
  if (options.album) query.set("album", options.album);
  return client.http.get<PhotoGalleryResponse>(`/api/v1/photos/gallery?${query}`);
}

export function photoStatusLabel(status: ImmichStatus): string {
  if (status.state === "off") return "Nicht verbunden";
  if (status.error) return status.error.message;
  if (status.state === "loading") return "Fotos werden gelesen …";
  return status.photos === 1 ? "1 Foto" : `${status.photos.toLocaleString("de-DE")} Fotos`;
}

export interface UseImmich {
  /** `null`: not known yet, or a daemon without photos. */
  status: ImmichStatus | null;
  albums: readonly PhotoAlbum[];
  busy: boolean;
  /** Last refused action. */
  error: string | null;
  toggleAlbum: (id: string) => void;
  setMemories: (memories: boolean) => void;
  /** Resolves with `true` once connected. */
  connect: (request: ImmichConnectRequest) => Promise<boolean>;
  disconnect: () => Promise<boolean>;
}

export function useImmich(client: DaemonClient): UseImmich {
  const [status, setStatus] = useState<ImmichStatus | null>(null);
  const [albums, setAlbums] = useState<readonly PhotoAlbum[]>([]);
  const [pending, setPending] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const live = useRef({ albums, mounted: true });
  live.current.albums = albums;
  useEffect(() => {
    const current = live.current;
    current.mounted = true;
    return () => {
      current.mounted = false;
    };
  }, []);

  const read = useCallback(
    () =>
      client.http.get<ImmichStatusResponse>(`${IMMICH}/status`).then(
        ({ immich }) => live.current.mounted && setStatus(immich ?? null),
        () => {},
      ),
    [client],
  );
  useEffect(() => void read(), [read]);

  const loading = status?.state === "loading";
  useEffect(() => {
    if (!loading) return;
    const timer = window.setInterval(() => void read(), PHOTO_STATUS_POLL_MS);
    return () => window.clearInterval(timer);
  }, [loading, read]);

  // The albums belong to a server; an error of the library may have a reason the list has as well.
  const server = status && status.state !== "off" ? status.server_url : null;
  useEffect(() => {
    setAlbums([]);
    if (server === null) return;
    let current = true;
    client.http.get<PhotoAlbumsResponse>(`${IMMICH}/albums`).then(
      (answer) => current && setAlbums(answer.albums ?? []),
      () => {},
    );
    return () => {
      current = false;
    };
  }, [client, server]);

  const run = useCallback(async (request: Promise<ImmichStatusResponse>): Promise<boolean> => {
    setPending((n) => n + 1);
    try {
      const { immich } = await request;
      if (live.current.mounted) {
        setStatus(immich);
        setError(null);
      }
      return true;
    } catch (e) {
      if (live.current.mounted) setError(daemonErrorMessage(e));
      return false;
    } finally {
      if (live.current.mounted) setPending((n) => n - 1);
    }
  }, []);
  const select = useCallback(
    (selection: PhotoSelectionRequest) => run(client.http.post(`${IMMICH}/selection`, selection)),
    [client, run],
  );

  const toggleAlbum = useCallback(
    (id: string): void => {
      const before = live.current.albums;
      const after = before.map((a) => (a.id === id ? { ...a, selected: !a.selected } : a));
      // The next press may come before the next render.
      live.current.albums = after;
      setAlbums(after);
      void select({ album_ids: after.filter((a) => a.selected).map((a) => a.id) }).then((ok) => {
        if (!ok && live.current.mounted) setAlbums(before);
      });
    },
    [select],
  );
  const setMemories = useCallback((memories: boolean) => void select({ memories }), [select]);
  const connect = useCallback(
    (request: ImmichConnectRequest) => run(client.http.post(`${IMMICH}/connect`, request)),
    [client, run],
  );
  const disconnect = useCallback(() => run(client.http.delete(`${IMMICH}/connect`)), [client, run]);
  return { status, albums, busy: pending > 0, error, toggleAlbum, setMemories, connect, disconnect };
}
