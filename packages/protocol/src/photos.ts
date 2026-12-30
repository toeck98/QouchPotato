import { z } from "zod";

/** Photos of an Immich server: `/api/v1/immich/*` (setup) and `GET /api/v1/photos/playlist` (slideshow). */

export const PHOTO_MAX_ALBUMS = 200;
const id = z.string().min(1).max(128);

/** `off`: not connected. `loading`: the first list is on its way. `error`: see `error`; known photos stay usable. */
export const PHOTO_STATES = ["off", "loading", "ready", "error"] as const;

export const immichStatusSchema = z.object({
  state: z.enum(PHOTO_STATES),
  server_url: z.string(),
  /** Version of the Immich server, once it answered. */
  version: z.string().nullable(),
  /** Photos in the slideshow. */
  photos: z.number().int().min(0),
  /** `message` is German and shown as it is. */
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
});
export type ImmichStatus = z.output<typeof immichStatusSchema>;
export const immichStatusResponseSchema = z.object({ ok: z.literal(true), immich: immichStatusSchema });
export type ImmichStatusResponse = z.output<typeof immichStatusResponseSchema>;

export const photoAlbumSchema = z.object({
  id,
  name: z.string(),
  /** Photos and videos; the slideshow only shows the photos. */
  count: z.number().int().min(0),
  selected: z.boolean(),
  /** Signed and relative. */
  cover_url: z.string().nullable(),
});
export type PhotoAlbum = z.output<typeof photoAlbumSchema>;
export const photoAlbumsResponseSchema = z.object({ ok: z.literal(true), albums: z.array(photoAlbumSchema) });
export type PhotoAlbumsResponse = z.output<typeof photoAlbumsResponseSchema>;

/** `POST /api/v1/immich/connect`. The key is stored in the secret store and never returned. */
export const immichConnectRequestSchema = z
  .object({
    server_url: z.string().trim().min(1).max(2048),
    api_key: z
      .string()
      .trim()
      .regex(/^[\x21-\x7e]{1,512}$/, "must be printable without spaces"),
  })
  .strict();
export type ImmichConnectRequest = z.output<typeof immichConnectRequestSchema>;

/** `POST /api/v1/immich/selection` */
export const photoSelectionRequestSchema = z
  .object({ album_ids: z.array(id).max(PHOTO_MAX_ALBUMS).optional(), memories: z.boolean().optional() })
  .strict();
export type PhotoSelectionRequest = z.output<typeof photoSelectionRequestSchema>;

export const PHOTO_ORDERS = ["shuffle", "chronological", "memories_first"] as const;
export type PhotoOrder = (typeof PHOTO_ORDERS)[number];

export const photoSlideSchema = z.object({
  id,
  /** Signed and relative; valid for some hours. */
  url: z.string().min(1),
  /** As displayed, i.e. after the EXIF rotation; `null` if Immich does not know. */
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  /** Base64, see https://evanw.github.io/thumbhash/ */
  thumbhash: z.string().nullable(),
  /** Wall-clock time at the place of the photo, written as UTC: format it with `timeZone: "UTC"`. */
  taken_at: z.string().nullable(),
  city: z.string().nullable(),
  country: z.string().nullable(),
  /** Where the photo was taken (WGS 84); both `null` without a position. */
  latitude: z.number().min(-90).max(90).nullable(),
  longitude: z.number().min(-180).max(180).nullable(),
  album: z.string().nullable(),
  /** Year of an "on this day" memory. */
  memory_year: z.number().int().nullable(),
});
export type PhotoSlide = z.output<typeof photoSlideSchema>;

/** Query of `GET /api/v1/photos/playlist`; without `cursor` a new round starts. */
export const photoPlaylistQuerySchema = z.object({
  cursor: z
    .string()
    .regex(/^[0-9a-f]{8}\.\d{1,6}$/)
    .optional(),
  n: z.coerce.number().int().min(1).max(50).default(10),
  order: z.enum(PHOTO_ORDERS).default("shuffle"),
});
export const photoPlaylistResponseSchema = z.object({
  ok: z.literal(true),
  slides: z.array(photoSlideSchema),
  /** Continues here; no photo comes twice within a round. `null` without photos. */
  cursor: z.string().nullable(),
  total: z.number().int().min(0),
});
export type PhotoPlaylistResponse = z.output<typeof photoPlaylistResponseSchema>;

export const PHOTO_GALLERY_PAGE = 40;
export const PHOTO_GALLERY_MAX_PAGE = 100;

/** Query of `GET /api/v1/photos/gallery`: without `album` every photo of the slideshow, newest first. */
export const photoGalleryQuerySchema = z.object({
  album: z
    .string()
    .regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
    .optional(),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
  n: z.coerce.number().int().min(1).max(PHOTO_GALLERY_MAX_PAGE).default(PHOTO_GALLERY_PAGE),
});
export type PhotoGalleryQuery = z.output<typeof photoGalleryQuerySchema>;
export const galleryPhotoSchema = photoSlideSchema.extend({
  /** Small version for the grid; signed and relative like `url`. */
  thumb_url: z.string().min(1),
});
export type GalleryPhoto = z.output<typeof galleryPhotoSchema>;
export const photoGalleryResponseSchema = z.object({
  ok: z.literal(true),
  photos: z.array(galleryPhotoSchema),
  offset: z.number().int().min(0),
  total: z.number().int().min(0),
});
export type PhotoGalleryResponse = z.output<typeof photoGalleryResponseSchema>;
