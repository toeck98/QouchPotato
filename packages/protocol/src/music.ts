import { z } from "zod";

/**
 * Background music (`state.music`, `/api/v1/music/*`). It is played by a separate desktop app; `state.media` stays
 * reserved for what is in the foreground.
 */

/**
 * `off`: switched off. `not_installed`: the app is missing. `setup`: installed, but not connected with QouchPotato yet.
 * `offline`: ready, the app is not running (it starts with the next command). `starting`: the app is on its way.
 */
export const MUSIC_STATUSES = ["off", "not_installed", "setup", "offline", "starting", "ready"] as const;
export const MUSIC_REPEAT_MODES = ["none", "all", "one"] as const;
export type MusicRepeatMode = (typeof MUSIC_REPEAT_MODES)[number];

const nullableText = z.string().nullable();

export const musicStateSchema = z.object({
  status: z.enum(MUSIC_STATUSES),
  state: z.enum(["idle", "playing", "paused"]),
  /** Video id of the song. */
  song_id: nullableText,
  title: nullableText,
  artist: nullableText,
  album: nullableText,
  /** Signed and relative. */
  artwork_url: nullableText,
  /** At `position_at`; clients count on by themselves while it is playing. */
  position_sec: z.number().min(0),
  position_at: nullableText,
  duration_sec: z.number().min(0),
  volume: z.number().int().min(0).max(100),
  muted: z.boolean(),
  shuffle: z.boolean(),
  repeat: z.enum(MUSIC_REPEAT_MODES),
  /** What was started last: name of the playlist, album or song. */
  source_label: nullableText,
  /** An app has interrupted the music: ask whether it should go on. */
  resume_offer: z.boolean(),
  /** Why the last command failed after it was accepted; German, shown as it is. */
  error: nullableText,
});
export type MusicState = z.output<typeof musicStateSchema>;

export const MUSIC_COMMANDS = ["play", "pause", "toggle", "next", "previous", "seek"] as const;
export type MusicCommand = (typeof MUSIC_COMMANDS)[number];

/** `POST /api/v1/music/transport`, REQUEST `music.transport` */
export const musicTransportRequestSchema = z
  .object({
    command: z.enum(MUSIC_COMMANDS),
    /** For `seek`. */
    position_sec: z.number().min(0).max(86_400).optional(),
  })
  .strict()
  .refine((v) => (v.command === "seek") === (v.position_sec !== undefined), "position_sec belongs to seek");
export type MusicTransportRequest = z.output<typeof musicTransportRequestSchema>;

/** `POST /api/v1/music/volume`, REQUEST `music.volume` */
export const musicVolumeRequestSchema = z
  .object({ volume: z.number().int().min(0).max(100).optional(), muted: z.boolean().optional() })
  .strict()
  .refine((v) => v.volume !== undefined || v.muted !== undefined, "volume or muted is required");
export type MusicVolumeRequest = z.output<typeof musicVolumeRequestSchema>;

/** `POST /api/v1/music/mode`, REQUEST `music.mode` */
export const musicModeRequestSchema = z
  .object({ shuffle: z.boolean().optional(), repeat: z.enum(MUSIC_REPEAT_MODES).optional() })
  .strict()
  .refine((v) => v.shuffle !== undefined || v.repeat !== undefined, "shuffle or repeat is required");
export type MusicModeRequest = z.output<typeof musicModeRequestSchema>;

export const MUSIC_MAX_FAVORITES = 100;
export const MUSIC_MAX_RECENT = 20;
/** `list`: playlist, album or mix. */
export const MUSIC_KINDS = ["song", "list"] as const;

const entry = {
  kind: z.enum(MUSIC_KINDS),
  id: z.string().regex(/^[A-Za-z0-9_-]{2,128}$/),
  title: z.string().trim().min(1).max(200),
};
/** Something that can be started; saved as a favourite as it is. */
export const musicEntrySchema = z.object({ ...entry, subtitle: z.string().max(200).nullable().default(null) }).strict();
export type MusicEntry = z.output<typeof musicEntrySchema>;

/** `POST /api/v1/music/play`, REQUEST `music.play`. Without `title` the entry does not appear under "recent". */
export const musicPlayRequestSchema = z
  .object({
    kind: entry.kind,
    id: entry.id,
    title: entry.title.optional(),
    subtitle: z.string().max(200).nullable().optional(),
  })
  .strict();
export type MusicPlayRequest = z.output<typeof musicPlayRequestSchema>;

/** `PUT /api/v1/music/favorites`: the whole list in its order. */
export const musicFavoritesRequestSchema = z
  .object({ favorites: z.array(musicEntrySchema).max(MUSIC_MAX_FAVORITES) })
  .strict();

/** An entry for display. */
export const musicItemSchema = z.object({
  ...entry,
  subtitle: nullableText,
  /** Signed and relative. */
  artwork_url: nullableText,
});
export type MusicItem = z.output<typeof musicItemSchema>;

/** `GET /api/v1/music/library`, `PUT /api/v1/music/favorites` */
export const musicLibraryResponseSchema = z.object({
  ok: z.literal(true),
  favorites: z.array(musicEntrySchema),
  recent: z.array(musicEntrySchema),
});
export type MusicLibraryResponse = z.output<typeof musicLibraryResponseSchema>;

/** `GET /api/v1/music/search?q=` */
export const musicSearchQuerySchema = z.object({ q: z.string().trim().min(1).max(200) });
export const musicSearchResponseSchema = z.object({ ok: z.literal(true), items: z.array(musicItemSchema) });
export type MusicSearchResponse = z.output<typeof musicSearchResponseSchema>;

/**
 * `GET /api/v1/music/playlists?q=`: playlists in the library of the account the app is signed in to. YouTube Music
 * only offers this as a search: without `q` the answer is whatever it returns for an empty one.
 */
export const musicPlaylistsQuerySchema = z.object({ q: z.string().trim().max(200).default("") });

/** Answer of every music command. */
export const musicStateResponseSchema = z.object({ ok: z.literal(true), music: musicStateSchema });
export type MusicStateResponse = z.output<typeof musicStateResponseSchema>;

/** Entry of a link that was copied from YouTube Music, `null` for anything else. */
export function parseMusicLink(value: string): Pick<MusicEntry, "kind" | "id"> | null {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  const { hostname, pathname, searchParams } = url;
  if (!/^https?:$/.test(url.protocol) || !/^(?:(?:music|www|m)\.)?youtube\.com$|^youtu\.be$/.test(hostname))
    return null;
  const list = searchParams.get("list");
  if (list && entry.id.safeParse(list).success) return { kind: "list", id: list };
  const song = hostname === "youtu.be" ? pathname.slice(1) : searchParams.get("v");
  return song && /^[A-Za-z0-9_-]{11}$/.test(song) ? { kind: "song", id: song } : null;
}
