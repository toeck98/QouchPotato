import { type ReactNode, useState } from "react";
import { FocusContext, useFocusable } from "@noriginmedia/norigin-spatial-navigation";
import {
  Heart,
  ListMusic,
  Music,
  Pause,
  Play,
  Repeat,
  Repeat1,
  Settings,
  Shuffle,
  SkipBack,
  SkipForward,
  Volume1,
  Volume2,
} from "lucide-react";
import {
  currentSong,
  type DaemonClient,
  type MusicEntry,
  type MusicItem,
  musicNotice,
  playlistsHint,
  type MusicRepeatMode,
  type MusicState,
  useMusic,
  type UseMusic,
  useMusicPlaylists,
  type UseMusicPlaylists,
  useMusicPosition,
} from "@qouchpotato/ui-core";
import { Focusable } from "./Focusable";
import { fmtTime } from "./MediaProgress";
import { Cover } from "./MiniPlayer";
import { TextField } from "./settings-ui";
import type { SettingsTab } from "./SettingsPage";

const VOLUME_STEP = 5;
const NEXT_REPEAT: Readonly<Record<MusicRepeatMode, MusicRepeatMode>> = { none: "all", all: "one", one: "none" };
const REPEAT_LABEL: Readonly<Record<MusicRepeatMode, string>> = {
  none: "Wiederholen: aus",
  all: "Wiederholen: alles",
  one: "Wiederholen: diesen Titel",
};
const ICON = "h-[1.7rem] w-[1.7rem]";

/** „Musik“ section: the player on the left, favourites, history and search on the right. */
export function MusicPage({
  client,
  music,
  onOpenSettings,
}: {
  client: DaemonClient;
  music: MusicState | undefined;
  onOpenSettings: (tab: SettingsTab) => void;
}) {
  const control = useMusic(client);
  const ready = music?.status === "ready";
  const playlists = useMusicPlaylists(client, ready);
  const { ref, focusKey } = useFocusable<object, HTMLElement>({ focusKey: "PAGE" });
  const notice = music && musicNotice(music);
  // The answer to a command comes at once, its result with the state.
  const error = control.error ?? music?.error;
  return (
    <FocusContext.Provider value={focusKey}>
      <main ref={ref} className="qp-page-x relative z-10 flex min-h-0 flex-1 flex-col gap-[1.4rem]">
        <div className="flex items-center gap-[1.2rem]">
          <h1 className="mr-auto text-[2.8rem] font-black">Musik</h1>
          {music && !notice && <SearchField onSearch={control.search} />}
          <Focusable
            focusKey="MUSIC_SETTINGS"
            onPress={() => onOpenSettings("music")}
            label="Musik einstellen"
            className="rounded-full bg-white/10 p-[0.8rem]"
          >
            <Settings className={ICON} aria-hidden="true" />
          </Focusable>
        </div>
        {error && (
          <p role="alert" className="text-[1.4rem] text-rose-300">
            {error}
          </p>
        )}
        {!music ? (
          <p className="text-[1.6rem] text-slate-300">Der Dienst auf dem HTPC kennt noch keine Musik.</p>
        ) : notice ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-[1.6rem] text-center">
            <h2 className="text-[2.2rem] font-black" role="status">
              {notice.title}
            </h2>
            <p className="max-w-[64rem] text-[1.6rem] leading-relaxed text-slate-300">{notice.text}</p>
            {notice.action && (
              <Focusable
                focusKey="MUSIC_SETUP"
                onPress={control.setup}
                className="rounded-full bg-indigo-600/60 px-[1.8rem] py-[0.9rem] text-[1.5rem] font-bold"
              >
                {notice.action}
              </Focusable>
            )}
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 gap-[3rem]">
            <Player music={music} control={control} />
            <div className="min-h-0 flex-1 overflow-y-auto pr-[0.6rem]">
              <Lists control={control} playlists={playlists} ready={ready} />
            </div>
          </div>
        )}
      </main>
    </FocusContext.Provider>
  );
}

function SearchField({ onSearch }: { onSearch: (text: string) => void }) {
  const [text, setText] = useState("");
  return (
    <TextField
      focusKey="MUSIC_SEARCH"
      label="Musik suchen"
      value={text}
      onChange={(value) => {
        setText(value);
        if (value === "") onSearch("");
      }}
      onSubmit={() => onSearch(text)}
      placeholder="Titel, Interpret oder Link"
    />
  );
}

function Player({ music, control }: { music: MusicState; control: UseMusic }) {
  const position = useMusicPosition(music);
  const playing = music.state === "playing";
  const loaded = music.state !== "idle";
  const song = currentSong(music);
  const liked = song !== null && control.isFavorite(song);
  const round = "rounded-full bg-white/10 p-[1rem]";
  const toggle = (on: boolean): string => `rounded-full p-[0.8rem] ${on ? "bg-indigo-600/60" : "bg-white/10"}`;
  return (
    <section aria-label="Wiedergabe" className="flex w-[34rem] shrink-0 flex-col items-center gap-[1.2rem]">
      <Cover url={music.artwork_url} className="h-[22rem] w-[22rem] rounded-[1.6rem]" />
      <div className="w-full text-center">
        <div className="truncate text-[1.9rem] font-bold">{music.title ?? "Nichts ausgewählt"}</div>
        <div className="truncate text-[1.35rem] text-slate-300">
          {[music.artist, music.album].filter(Boolean).join(" · ") || "Such dir rechts etwas aus."}
        </div>
      </div>
      {music.duration_sec > 0 && (
        <div className="flex w-full items-center gap-[0.8rem] text-[1.1rem] tabular-nums text-slate-400">
          {fmtTime(position)}
          <div className="h-[0.5rem] flex-1 overflow-hidden rounded-full bg-white/10">
            <div className="h-full bg-indigo-400" style={{ width: `${(position / music.duration_sec) * 100}%` }} />
          </div>
          {fmtTime(music.duration_sec)}
        </div>
      )}
      <div className="flex items-center gap-[1rem]">
        <Focusable
          focusKey="MUSIC_PREV"
          onPress={() => control.transport("previous")}
          disabled={!loaded}
          label="Voriger Titel"
          className={round}
        >
          <SkipBack className={ICON} aria-hidden="true" />
        </Focusable>
        <Focusable
          focusKey="MUSIC_TOGGLE"
          onPress={() => control.transport("toggle")}
          label={playing ? "Pause" : "Abspielen"}
          className="rounded-full bg-indigo-600/70 p-[1.3rem]"
        >
          {playing ? (
            <Pause className="h-[2.1rem] w-[2.1rem]" aria-hidden="true" />
          ) : (
            <Play className="h-[2.1rem] w-[2.1rem]" aria-hidden="true" />
          )}
        </Focusable>
        <Focusable
          focusKey="MUSIC_NEXT"
          onPress={() => control.transport("next")}
          disabled={!loaded}
          label="Nächster Titel"
          className={round}
        >
          <SkipForward className={ICON} aria-hidden="true" />
        </Focusable>
      </div>
      <div className="flex items-center gap-[0.8rem]">
        <Focusable
          focusKey="MUSIC_SHUFFLE"
          onPress={() => control.mode({ shuffle: !music.shuffle })}
          disabled={!loaded}
          pressed={music.shuffle}
          label="Zufällige Reihenfolge"
          className={toggle(music.shuffle)}
        >
          <Shuffle className={ICON} aria-hidden="true" />
        </Focusable>
        <Focusable
          focusKey="MUSIC_REPEAT"
          onPress={() => control.mode({ repeat: NEXT_REPEAT[music.repeat] })}
          disabled={!loaded}
          label={REPEAT_LABEL[music.repeat]}
          className={toggle(music.repeat !== "none")}
        >
          {music.repeat === "one" ? (
            <Repeat1 className={ICON} aria-hidden="true" />
          ) : (
            <Repeat className={ICON} aria-hidden="true" />
          )}
        </Focusable>
        <Focusable
          focusKey="MUSIC_LIKE"
          onPress={() => song && control.toggleFavorite(song)}
          disabled={song === null}
          pressed={liked}
          label="Titel als Favorit"
          className={toggle(liked)}
        >
          <Heart className={`${ICON} ${liked ? "fill-current" : ""}`} aria-hidden="true" />
        </Focusable>
        <Focusable
          focusKey="MUSIC_VOL_DOWN"
          onPress={() => control.volume({ volume: Math.max(0, music.volume - VOLUME_STEP) })}
          disabled={!loaded}
          label="Musik leiser"
          className={toggle(false)}
        >
          <Volume1 className={ICON} aria-hidden="true" />
        </Focusable>
        <output aria-label="Lautstärke der Musik" className="w-[4.4rem] text-center text-[1.3rem] tabular-nums">
          {music.muted ? "Stumm" : `${music.volume} %`}
        </output>
        <Focusable
          focusKey="MUSIC_VOL_UP"
          onPress={() => control.volume({ volume: Math.min(100, music.volume + VOLUME_STEP), muted: false })}
          disabled={!loaded}
          label="Musik lauter"
          className={toggle(false)}
        >
          <Volume2 className={ICON} aria-hidden="true" />
        </Focusable>
      </div>
    </section>
  );
}

function Lists({ control, playlists, ready }: { control: UseMusic; playlists: UseMusicPlaylists; ready: boolean }) {
  const { favorites, recent, results, ownResults, searching } = control;
  if (searching) return <Empty>Suche läuft …</Empty>;
  if (results) {
    if (results.length === 0 && ownResults.length === 0) return <Empty>Nichts gefunden.</Empty>;
    return (
      <>
        {ownResults.length > 0 && <Entries name="OWN" title="Deine Playlists" entries={ownResults} control={control} />}
        {results.length > 0 && <Entries name="RESULT" title="Suchergebnisse" entries={results} control={control} />}
      </>
    );
  }
  const hint = playlistsHint(playlists, ready);
  return (
    <>
      {favorites.length === 0 && recent.length === 0 && (
        <Empty>Suche nach Musik. Was dir gefällt, merkst du dir mit dem Herz.</Empty>
      )}
      {favorites.length > 0 && <Entries name="FAVORITE" title="Favoriten" entries={favorites} control={control} />}
      {hint ? (
        <section aria-label="Playlists" className="mb-[1.6rem]">
          <h2 className="mb-[0.6rem] text-[1.5rem] font-bold text-slate-300">Playlists</h2>
          <p className="text-[1.3rem] text-slate-400">{hint}</p>
          {ready && (playlists.error || playlists.items) && (
            <Focusable
              focusKey="MUSIC_PLAYLISTS_RELOAD"
              onPress={playlists.reload}
              className="mt-[0.8rem] rounded-full bg-white/10 px-[1.4rem] py-[0.6rem] text-[1.3rem] font-bold"
            >
              Erneut laden
            </Focusable>
          )}
        </section>
      ) : (
        <Entries name="PLAYLIST" title="Playlists" entries={playlists.items ?? []} control={control} />
      )}
      {recent.length > 0 && <Entries name="RECENT" title="Zuletzt gehört" entries={recent} control={control} />}
    </>
  );
}

const Empty = ({ children }: { children: ReactNode }) => (
  <p role="status" className="text-[1.5rem] text-slate-300">
    {children}
  </p>
);

function Entries({
  name,
  title,
  entries,
  control,
}: {
  name: string;
  title: string;
  entries: readonly (MusicEntry | MusicItem)[];
  control: UseMusic;
}) {
  return (
    <section aria-label={title} className="mb-[1.6rem]">
      <h2 className="mb-[0.6rem] text-[1.5rem] font-bold text-slate-300">{title}</h2>
      {entries.map((entry) => {
        const { id, kind } = entry;
        const liked = control.isFavorite(entry);
        const Icon = kind === "list" ? ListMusic : Music;
        const cover = "artwork_url" in entry ? entry.artwork_url : null;
        return (
          <div key={id} className="flex items-center gap-[0.6rem] p-[0.3rem]">
            <Focusable
              focusKey={`${name}_${id}`}
              onPress={() => control.play(entry)}
              label={[entry.title, entry.subtitle].filter(Boolean).join(", ")}
              className="flex min-w-0 flex-1 items-center gap-[1rem] rounded-[1rem] bg-white/5 p-[0.6rem]"
            >
              {cover ? (
                <Cover url={cover} className="h-[3.4rem] w-[3.4rem] rounded-[0.6rem]" />
              ) : (
                <Icon className="mx-[0.85rem] h-[1.7rem] w-[1.7rem] shrink-0 text-slate-400" aria-hidden="true" />
              )}
              <span className="min-w-0 leading-tight">
                <span className="block truncate text-[1.4rem] font-semibold">{entry.title}</span>
                {entry.subtitle && (
                  <span className="block truncate text-[1.15rem] text-slate-400">{entry.subtitle}</span>
                )}
              </span>
            </Focusable>
            <Focusable
              focusKey={`${name}_LIKE_${id}`}
              onPress={() => control.toggleFavorite(entry)}
              pressed={liked}
              label={`${entry.title} als Favorit`}
              className="rounded-full bg-white/5 p-[0.8rem]"
            >
              <Heart className={`h-[1.5rem] w-[1.5rem] ${liked ? "fill-current" : ""}`} aria-hidden="true" />
            </Focusable>
          </div>
        );
      })}
    </section>
  );
}
