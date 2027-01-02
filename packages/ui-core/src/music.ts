import {
  type MusicCommand,
  type MusicEntry,
  type MusicItem,
  type MusicLibraryResponse,
  type MusicModeRequest,
  type MusicSearchResponse,
  type MusicState,
  type MusicVolumeRequest,
  parseMusicLink,
} from "@qouchpotato/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DaemonClient } from "./client.js";
import { daemonErrorMessage } from "./http.js";

/** Background music: what launcher and phone share. */

const MUSIC = "/api/v1/music";

/** Seconds into the song: the daemon only reports changes, clients count on by themselves. */
export function musicPosition(music: MusicState, nowMs: number): number {
  const at = music.state === "playing" && music.position_at ? Date.parse(music.position_at) : Number.NaN;
  const passed = Number.isFinite(at) ? Math.max(0, (nowMs - at) / 1000) : 0;
  const position = music.position_sec + passed;
  return music.duration_sec > 0 ? Math.min(position, music.duration_sec) : position;
}

/** {@link musicPosition}, up to date every second. */
export function useMusicPosition(music: MusicState): number {
  const [now, setNow] = useState(() => Date.now());
  const playing = music.state === "playing";
  useEffect(() => {
    setNow(Date.now());
    if (!playing) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [playing, music.position_at, music.position_sec]);
  return musicPosition(music, now);
}

/** The volume has this many levels, and 0 = silent. People only ever see the level, never a percentage. */
export const MUSIC_VOLUME_LEVELS = 10;
const LEVEL_PCT = 100 / MUSIC_VOLUME_LEVELS;

/** Level 0..10. What can be heard is never 0, also if the app itself was set to something in between. */
export function musicVolumeLevel({ volume }: Pick<MusicState, "volume">): number {
  const level = Math.min(MUSIC_VOLUME_LEVELS, Math.max(0, Math.round(volume / LEVEL_PCT)));
  return volume > 0 ? Math.max(1, level) : 0;
}

/** Sets a level; anything that can be heard also ends the mute. */
export function musicVolumeAt(level: number): MusicVolumeRequest {
  const volume = Math.min(MUSIC_VOLUME_LEVELS, Math.max(0, Math.round(level))) * LEVEL_PCT;
  return volume > 0 ? { volume, muted: false } : { volume };
}

/** One level louder or quieter. Quieter leaves a mute alone. */
export function musicVolumeStep(music: Pick<MusicState, "volume">, step: 1 | -1): MusicVolumeRequest {
  const change = musicVolumeAt(musicVolumeLevel(music) + step);
  return step > 0 ? change : { volume: change.volume };
}

export function musicVolumeLabel(music: Pick<MusicState, "volume" | "muted">): string {
  const level = musicVolumeLevel(music);
  return music.muted || level === 0 ? "Stumm" : `${level} / ${MUSIC_VOLUME_LEVELS}`;
}

/** How long a volume that was just set is shown, whatever the daemon still reports. */
export const MUSIC_VOLUME_HOLD_MS = 2000;

export interface UseMusicVolume {
  /** 0..10 */
  level: number;
  label: string;
  /** One level louder or quieter. */
  step: (by: 1 | -1) => void;
  set: (level: number) => void;
}

/**
 * The volume as it was set last. Several presses in a row come faster than the state of the daemon follows: each one
 * has to count from the one before, not from that state.
 */
export function useMusicVolume(
  music: Pick<MusicState, "volume" | "muted">,
  send: (change: MusicVolumeRequest) => Promise<boolean>,
): UseMusicVolume {
  const [wanted, setWanted] = useState<MusicVolumeRequest | null>(null);
  const live = useRef({ music, wanted, timer: undefined as number | undefined });
  live.current.music = music;
  useEffect(() => () => window.clearTimeout(live.current.timer), []);

  const { step, set } = useMemo(() => {
    const show = (change: MusicVolumeRequest | null): void => {
      // The next press may come before the next render.
      live.current.wanted = change;
      setWanted(change);
    };
    const apply = (change: MusicVolumeRequest): void => {
      const next = { ...live.current.wanted, ...change };
      show(next);
      window.clearTimeout(live.current.timer);
      live.current.timer = window.setTimeout(() => show(null), MUSIC_VOLUME_HOLD_MS);
      void send(change).then((ok) => {
        if (!ok && live.current.wanted === next) show(null);
      });
    };
    return {
      step: (by: 1 | -1) => apply(musicVolumeStep({ ...live.current.music, ...live.current.wanted }, by)),
      set: (level: number) => apply(musicVolumeAt(level)),
    };
  }, [send]);

  const shown = { ...music, ...wanted };
  return { level: musicVolumeLevel(shown), label: musicVolumeLabel(shown), step, set };
}

/** What to do before music can play; `null` = nothing. */
export function musicNotice(music: MusicState): { title: string; text: string; action: string | null } | null {
  switch (music.status) {
    case "off":
      return {
        title: "Musik ist ausgeschaltet",
        text: "QouchPotato spielt YouTube Music im Hintergrund, während du im Launcher bist. Dazu braucht es die App „YouTube Music“ von pear-devs auf dem HTPC.",
        action: "Einschalten",
      };
    case "not_installed":
      return {
        title: "Die Musik-App fehlt",
        text: "Installiere „YouTube Music“ (Pear Desktop, github.com/pear-devs/pear-desktop) auf dem HTPC, starte sie und melde dich einmal bei Google an.",
        action: "Erneut versuchen",
      };
    case "setup":
      return {
        title: "Musik-App verbinden",
        text: "Hast du dich in der App bei Google angemeldet? QouchPotato richtet sie dann ein und startet sie dabei neu.",
        action: "Verbinden",
      };
    case "starting":
      return { title: "Die Musik-App startet …", text: "Das dauert einen Moment.", action: null };
    default:
      return null;
  }
}

const same = (a: Pick<MusicEntry, "id">, b: Pick<MusicEntry, "id">): boolean => a.id === b.id;

export interface UseMusic {
  favorites: readonly MusicEntry[];
  recent: readonly MusicEntry[];
  /** `null`: nothing was searched for. */
  results: readonly MusicItem[] | null;
  searching: boolean;
  /** Playlists of the account that match what was searched for. */
  ownResults: readonly MusicItem[];
  /** Last refused command. */
  error: string | null;
  setup: () => void;
  transport: (command: Exclude<MusicCommand, "seek">) => void;
  seek: (positionSec: number) => void;
  /** Resolves with `false` if it was refused. Shown and changed with {@link useMusicVolume}. */
  volume: (change: MusicVolumeRequest) => Promise<boolean>;
  mode: (change: MusicModeRequest) => void;
  play: (entry: MusicEntry) => void;
  /** A link to YouTube Music is played right away. An empty text closes the results. */
  search: (text: string) => void;
  isFavorite: (entry: Pick<MusicEntry, "id">) => boolean;
  toggleFavorite: (entry: MusicEntry) => void;
}

const entryOf = ({ kind, id, title, subtitle }: MusicEntry | MusicItem): MusicEntry => ({ kind, id, title, subtitle });

export function useMusic(client: DaemonClient): UseMusic {
  const [library, setLibrary] = useState<{ favorites: readonly MusicEntry[]; recent: readonly MusicEntry[] }>({
    favorites: [],
    recent: [],
  });
  const [results, setResults] = useState<readonly MusicItem[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [ownResults, setOwnResults] = useState<readonly MusicItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const live = useRef({ favorites: library.favorites, mounted: true, query: 0 });
  live.current.favorites = library.favorites;
  useEffect(() => {
    const current = live.current;
    current.mounted = true;
    return () => {
      current.mounted = false;
    };
  }, []);

  const read = useCallback(
    () =>
      client.http.get<MusicLibraryResponse>(`${MUSIC}/library`).then(
        ({ favorites, recent }) =>
          live.current.mounted && setLibrary({ favorites: favorites ?? [], recent: recent ?? [] }),
        () => {},
      ),
    [client],
  );
  useEffect(() => void read(), [read]);

  /** Resolves with `true` if the daemon accepted it. */
  const post = useCallback(
    (command: string, body: object): Promise<boolean> =>
      client.http.post(`${MUSIC}/${command}`, body).then(
        () => {
          if (live.current.mounted) setError(null);
          return true;
        },
        (e: unknown) => {
          if (live.current.mounted) setError(daemonErrorMessage(e));
          return false;
        },
      ),
    [client],
  );

  const volume = useCallback((change: MusicVolumeRequest) => post("volume", change), [post]);

  return useMemo(() => {
    const play = (entry: MusicEntry): void => {
      void post("play", entryOf(entry)).then((ok) => ok && read());
    };
    const find = (text: string): void => {
      const query = ++live.current.query;
      setError(null);
      setSearching(true);
      const params = new URLSearchParams({ q: text });
      const current = (): boolean => live.current.mounted && query === live.current.query;
      const found = client.http.get<MusicSearchResponse>(`${MUSIC}/search?${params}`);
      // Only an addition: a failure must not hide what the search found.
      const own = client.http.get<MusicSearchResponse>(`${MUSIC}/playlists?${params}`).then(
        ({ items }) => items ?? [],
        () => [],
      );
      Promise.all([found, own])
        .then(
          ([{ items }, playlists]) => {
            if (!current()) return;
            setOwnResults(playlists);
            setResults((items ?? []).filter((item) => !playlists.some((p) => same(p, item))));
          },
          (e: unknown) => current() && setError(daemonErrorMessage(e)),
        )
        .finally(() => current() && setSearching(false));
    };
    return {
      ...library,
      results,
      ownResults,
      searching,
      error,
      setup: () => void post("setup", {}),
      transport: (command) => void post("transport", { command }),
      seek: (positionSec) => void post("transport", { command: "seek", position_sec: Math.max(0, positionSec) }),
      volume,
      mode: (change) => void post("mode", change),
      play,
      search: (text) => {
        const wanted = text.trim();
        const link = parseMusicLink(wanted);
        if (link) void post("play", link);
        if (wanted !== "" && !link) return find(wanted);
        live.current.query++;
        setSearching(false);
        setResults(null);
      },
      isFavorite: (entry) => library.favorites.some((f) => same(f, entry)),
      toggleFavorite: (entry) => {
        const before = live.current.favorites;
        const favorites = before.some((f) => same(f, entry))
          ? before.filter((f) => !same(f, entry))
          : [entryOf(entry), ...before];
        // The next press may come before the next render.
        live.current.favorites = favorites;
        setLibrary((l) => ({ ...l, favorites }));
        client.http.request("PUT", `${MUSIC}/favorites`, { body: { favorites } }).then(
          () => live.current.mounted && setError(null),
          (e: unknown) => {
            if (!live.current.mounted) return;
            setError(daemonErrorMessage(e));
            void read();
          },
        );
      },
    } satisfies UseMusic;
  }, [client, library, results, ownResults, searching, error, post, volume, read]);
}

export interface UseMusicPlaylists {
  /** `null`: not loaded. */
  items: readonly MusicItem[] | null;
  error: string | null;
  reload: () => void;
}

/** Playlists of the linked account, read each time the music app becomes `ready`. */
export function useMusicPlaylists(client: DaemonClient, ready: boolean): UseMusicPlaylists {
  const [list, setList] = useState<Omit<UseMusicPlaylists, "reload">>({ items: null, error: null });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!ready) return;
    let current = true;
    setList(({ items }) => ({ items, error: null }));
    client.http.get<MusicSearchResponse>(`${MUSIC}/playlists`).then(
      ({ items }) => current && setList({ items: items ?? [], error: null }),
      (e: unknown) => current && setList({ items: null, error: daemonErrorMessage(e) }),
    );
    return () => {
      current = false;
    };
  }, [client, ready, attempt]);
  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  return { ...list, reload };
}

/** What to say instead of playlists; `null` = there are some. */
export function playlistsHint({ items, error }: UseMusicPlaylists, ready: boolean): string | null {
  if (items && items.length > 0) return null;
  const search = "Such nach dem Namen einer Playlist: Passende aus deiner Mediathek stehen dann ganz oben.";
  if (!ready) return "Playlists erscheinen, sobald die Musik-App läuft.";
  if (error) return `Playlists ließen sich nicht laden: ${error} ${search}`;
  return items ? `Die Musik-App liefert hier keine Playlists. ${search}` : "Playlists werden geladen …";
}

/** The song that is playing, to be kept as a favourite. */
export function currentSong(music: MusicState): MusicEntry | null {
  return music.song_id && music.title
    ? { kind: "song", id: music.song_id, title: music.title, subtitle: music.artist }
    : null;
}
