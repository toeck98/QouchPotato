import { memo } from "react";
import { Music, Pause, Play } from "lucide-react";
import { type MusicState, useMusicPosition } from "@qouchpotato/ui-core";
import { Focusable } from "./Focusable";

/** What is playing, in the navigation. OK opens the music, or goes on with it after an app. Never takes the focus. */
export const MiniPlayer = memo(function MiniPlayer({
  music,
  onOpen,
  onResume,
}: {
  music: MusicState | undefined;
  onOpen: () => void;
  onResume: () => void;
}) {
  if (!music || music.state === "idle" || !music.title) return null;
  const asks = music.resume_offer;
  const Icon = music.state === "playing" ? Play : Pause;
  return (
    <Focusable
      focusKey="MINI_PLAYER"
      onPress={asks ? onResume : onOpen}
      label={
        asks
          ? `Musik fortsetzen: ${music.title}`
          : `${music.state === "playing" ? "Es läuft" : "Angehalten"}: ${music.title}`
      }
      className={`relative flex w-[20rem] min-w-0 items-center gap-[0.9rem] overflow-hidden rounded-[1.1rem] p-[0.5rem] pr-[1.1rem] ${asks ? "bg-indigo-600/50" : "bg-white/10"}`}
    >
      <Cover url={music.artwork_url} className="h-[3.2rem] w-[3.2rem] rounded-[0.7rem]" />
      <span className="min-w-0 flex-1 leading-tight">
        <span className="block truncate text-[1.25rem] font-bold">{asks ? "Musik fortsetzen?" : music.title}</span>
        <span className="block truncate text-[1.05rem] text-slate-300">{asks ? music.title : music.artist}</span>
      </span>
      <Icon className="h-[1.3rem] w-[1.3rem] shrink-0 text-slate-300" aria-hidden="true" />
      <Progress music={music} />
    </Focusable>
  );
});

/** Ticks on its own, so that the navigation does not render every second. */
function Progress({ music }: { music: MusicState }) {
  const position = useMusicPosition(music);
  if (music.duration_sec <= 0) return null;
  return (
    <span
      className="absolute bottom-0 left-0 h-[0.2rem] bg-indigo-400"
      style={{ width: `${(position / music.duration_sec) * 100}%` }}
    />
  );
}

export function Cover({ url, className }: { url: string | null; className: string }) {
  return url ? (
    <img src={url} alt="" className={`shrink-0 bg-white/10 object-cover ${className}`} />
  ) : (
    <span className={`flex shrink-0 items-center justify-center bg-white/10 ${className}`}>
      <Music className="h-1/2 w-1/2 text-slate-400" aria-hidden="true" />
    </span>
  );
}
