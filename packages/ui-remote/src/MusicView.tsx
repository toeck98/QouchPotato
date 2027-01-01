import { type FormEvent, useEffect, useRef, useState } from "react";
import {
  Heart,
  ListMusic,
  Music,
  Pause,
  Play,
  Repeat,
  Repeat1,
  Search,
  Shuffle,
  SkipBack,
  SkipForward,
  Volume2,
  X,
} from "lucide-react";
import {
  currentSong,
  type DaemonClient,
  MUSIC_VOLUME_LEVELS,
  type MusicEntry,
  type MusicItem,
  musicNotice,
  musicVolumeAt,
  musicVolumeLabel,
  musicVolumeLevel,
  playlistsHint,
  type MusicRepeatMode,
  type MusicState,
  useMusic,
  type UseMusic,
  useMusicPlaylists,
  useMusicPosition,
} from "@qouchpotato/ui-core";
import { Btn, INPUT, Section, SELECTED } from "./ui";

const NEXT_REPEAT: Readonly<Record<MusicRepeatMode, MusicRepeatMode>> = { none: "all", all: "one", one: "none" };
const REPEAT_LABEL: Readonly<Record<MusicRepeatMode, string>> = {
  none: "Wiederholen: aus",
  all: "Wiederholen: alles",
  one: "Wiederholen: diesen Titel",
};
const time = (seconds: number): string =>
  `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

/** „Musik“ page: controls YouTube Music on the TV. */
export function MusicView({ client, music }: { client: DaemonClient; music: MusicState | undefined }) {
  const control = useMusic(client);
  const ready = music?.status === "ready";
  const playlists = useMusicPlaylists(client, ready);
  const [text, setText] = useState("");
  const icon = <Music className="h-4 w-4" aria-hidden="true" />;
  const notice = music && musicNotice(music);
  if (!music || notice) {
    return (
      <Section title="Musik" icon={icon}>
        <p className="font-semibold">{notice?.title ?? "Der Dienst auf dem HTPC kennt noch keine Musik."}</p>
        {notice && <p className="mt-1 text-sm text-slate-300">{notice.text}</p>}
        {notice?.action && (
          <p className="mt-2 text-sm text-slate-300">Einrichten kannst du die Musik am TV unter „Musik“.</p>
        )}
      </Section>
    );
  }
  const submit = (e: FormEvent): void => {
    e.preventDefault();
    control.search(text);
  };
  const error = control.error ?? music.error;
  const { favorites, recent, results, ownResults } = control;
  const hint = playlistsHint(playlists, ready);
  return (
    <>
      <Player music={music} control={control} />
      {error && (
        <p role="alert" className="text-sm text-rose-300">
          {error}
        </p>
      )}
      <form onSubmit={submit} className="flex gap-2">
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          aria-label="Musik suchen"
          placeholder="Suchen oder Link einfügen …"
          enterKeyHint="search"
          className={INPUT}
        />
        {results ? (
          <Btn
            label="Suche schließen"
            onPress={() => {
              setText("");
              control.search("");
            }}
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </Btn>
        ) : (
          <Btn label="Suchen" onPress={() => control.search(text)} disabled={text.trim() === "" || control.searching}>
            <Search className="h-5 w-5" aria-hidden="true" />
          </Btn>
        )}
      </form>
      {results ? (
        <>
          {ownResults.length > 0 && <Entries title="Deine Playlists" entries={ownResults} control={control} />}
          {(results.length > 0 || ownResults.length === 0) && (
            <Entries title="Suchergebnisse" entries={results} control={control} empty="Nichts gefunden." />
          )}
        </>
      ) : (
        <>
          <Entries
            title="Favoriten"
            entries={favorites}
            control={control}
            empty="Was dir gefällt, merkst du dir mit dem Herz."
          />
          <Entries title="Playlists" entries={playlists.items ?? []} control={control} empty={hint ?? ""} />
          {recent.length > 0 && <Entries title="Zuletzt gehört" entries={recent} control={control} />}
        </>
      )}
    </>
  );
}

function Player({ music, control }: { music: MusicState; control: UseMusic }) {
  const position = useMusicPosition(music);
  const loaded = music.state !== "idle";
  const playing = music.state === "playing";
  const song = currentSong(music);
  const liked = song !== null && control.isFavorite(song);
  return (
    <Section title="Musik" icon={<Music className="h-4 w-4" aria-hidden="true" />}>
      <div className="flex flex-col items-center gap-3">
        {music.artwork_url ? (
          <img src={music.artwork_url} alt="" className="h-52 w-52 rounded-3xl object-cover" />
        ) : (
          <span className="flex h-52 w-52 items-center justify-center rounded-3xl bg-white/5">
            <Music className="h-16 w-16 text-slate-500" aria-hidden="true" />
          </span>
        )}
        <div className="w-full text-center">
          <div className="truncate text-lg font-bold">{music.title ?? "Nichts ausgewählt"}</div>
          <div className="truncate text-sm text-slate-300">
            {[music.artist, music.album].filter(Boolean).join(" · ")}
          </div>
        </div>
        {music.duration_sec > 0 && (
          <div className="flex w-full items-center gap-2 text-xs tabular-nums text-slate-400">
            {time(position)}
            <Slider label="Position" value={position} max={music.duration_sec} onChange={control.seek} />
            {time(music.duration_sec)}
          </div>
        )}
      </div>
      <div className="mt-3 grid grid-cols-3 gap-2">
        <Btn onPress={() => control.transport("previous")} label="Voriger Titel" disabled={!loaded}>
          <SkipBack className="h-6 w-6" aria-hidden="true" />
        </Btn>
        <Btn
          onPress={() => control.transport("toggle")}
          label={playing ? "Pause" : "Abspielen"}
          className="!bg-indigo-600"
        >
          {playing ? <Pause className="h-6 w-6" aria-hidden="true" /> : <Play className="h-6 w-6" aria-hidden="true" />}
        </Btn>
        <Btn onPress={() => control.transport("next")} label="Nächster Titel" disabled={!loaded}>
          <SkipForward className="h-6 w-6" aria-hidden="true" />
        </Btn>
        <Btn
          onPress={() => control.mode({ shuffle: !music.shuffle })}
          label="Zufällige Reihenfolge"
          pressed={music.shuffle}
          disabled={!loaded}
          className={music.shuffle ? SELECTED : ""}
        >
          <Shuffle className="h-5 w-5" aria-hidden="true" />
        </Btn>
        <Btn
          onPress={() => control.mode({ repeat: NEXT_REPEAT[music.repeat] })}
          label={REPEAT_LABEL[music.repeat]}
          disabled={!loaded}
          className={music.repeat === "none" ? "" : SELECTED}
        >
          {music.repeat === "one" ? (
            <Repeat1 className="h-5 w-5" aria-hidden="true" />
          ) : (
            <Repeat className="h-5 w-5" aria-hidden="true" />
          )}
        </Btn>
        <Btn
          onPress={() => song && control.toggleFavorite(song)}
          label="Titel als Favorit"
          pressed={liked}
          disabled={song === null}
          className={liked ? SELECTED : ""}
        >
          <Heart className={`h-5 w-5 ${liked ? "fill-current" : ""}`} aria-hidden="true" />
        </Btn>
      </div>
      <div className="mt-3 flex items-center gap-3 text-sm tabular-nums">
        <Volume2 className="h-5 w-5 shrink-0" aria-hidden="true" />
        <Slider
          label="Lautstärke der Musik"
          value={musicVolumeLevel(music)}
          max={MUSIC_VOLUME_LEVELS}
          disabled={!loaded}
          onChange={(level) => control.volume(musicVolumeAt(level))}
        />
        <span className="w-12 text-right">{musicVolumeLabel(music)}</span>
      </div>
    </Section>
  );
}

/** Follows the finger; the value is sent when it rests. */
function Slider({
  label,
  value,
  max,
  disabled,
  onChange,
}: {
  label: string;
  value: number;
  max: number;
  disabled?: boolean;
  onChange: (value: number) => void;
}) {
  const [moved, setMoved] = useState<number | null>(null);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return (
    <input
      type="range"
      aria-label={label}
      min={0}
      max={max}
      step={1}
      disabled={disabled}
      value={Math.round(moved ?? value)}
      onChange={(e) => {
        const next = Number(e.target.value);
        setMoved(next);
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => {
          onChange(next);
          // The new state needs a moment; until then the old value must not show up again.
          timer.current = window.setTimeout(() => setMoved(null), 500);
        }, 250);
      }}
      className="min-w-0 flex-1 accent-indigo-400"
    />
  );
}

function Entries({
  title,
  entries,
  control,
  empty,
}: {
  title: string;
  entries: readonly (MusicEntry | MusicItem)[];
  control: UseMusic;
  empty?: string;
}) {
  return (
    <Section title={title} icon={<ListMusic className="h-4 w-4" aria-hidden="true" />}>
      {entries.length === 0 && <p className="text-sm text-slate-300">{empty}</p>}
      <ul className="flex flex-col gap-1">
        {entries.map((entry) => {
          const liked = control.isFavorite(entry);
          const Icon = entry.kind === "list" ? ListMusic : Music;
          const cover = "artwork_url" in entry ? entry.artwork_url : null;
          return (
            <li key={entry.id} className="flex items-center gap-1">
              <button
                type="button"
                aria-label={[entry.title, entry.subtitle].filter(Boolean).join(", ")}
                onClick={() => control.play(entry)}
                className="flex min-w-0 flex-1 items-center gap-3 rounded-2xl bg-white/5 p-2 text-left text-sm"
              >
                {cover ? (
                  <img src={cover} alt="" loading="lazy" className="h-10 w-10 shrink-0 rounded-lg object-cover" />
                ) : (
                  <Icon className="mx-2.5 h-5 w-5 shrink-0 text-slate-400" aria-hidden="true" />
                )}
                <span className="min-w-0">
                  <span className="block truncate font-semibold">{entry.title}</span>
                  {entry.subtitle && <span className="block truncate text-xs text-slate-400">{entry.subtitle}</span>}
                </span>
              </button>
              <button
                type="button"
                aria-label={`${entry.title} als Favorit`}
                aria-pressed={liked}
                onClick={() => control.toggleFavorite(entry)}
                className="rounded-full p-3"
              >
                <Heart className={`h-5 w-5 ${liked ? "fill-current text-indigo-300" : ""}`} aria-hidden="true" />
              </button>
            </li>
          );
        })}
      </ul>
    </Section>
  );
}
