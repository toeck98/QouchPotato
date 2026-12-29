import { useState } from "react";
import {
  daemonErrorMessage,
  type DaemonClient,
  hasTrackChoice,
  type PlayerTrack,
  type TrackSelection,
  trackLabel,
} from "@qouchpotato/ui-core";
import { Captions } from "lucide-react";
import { Btn, Section, SELECTED } from "./ui";

const GROUPS = [
  { kind: "audio", title: "Ton" },
  { kind: "sub", title: "Untertitel" },
  { kind: "video", title: "Video" },
] as const;

/** Video, audio and subtitle tracks of what the built-in player plays. */
export function TrackSelect({ client, tracks }: { client: DaemonClient; tracks: readonly PlayerTrack[] }) {
  const [refused, setRefused] = useState<string | null>(null);
  if (!hasTrackChoice(tracks)) return null;

  const select = (selection: TrackSelection) => () => {
    setRefused(null);
    client.http.post("/api/v1/player/tracks", selection).catch((e: unknown) => setRefused(daemonErrorMessage(e)));
  };

  return (
    <Section title="Ton & Untertitel" icon={<Captions className="h-4 w-4" />}>
      {GROUPS.map(({ kind, title }) => {
        const own = tracks.filter((t) => t.kind === kind);
        if (own.length === 0 || (kind === "video" && own.length < 2)) return null;
        const off = !own.some((t) => t.selected);
        return (
          <div key={kind} role="group" aria-label={title} className="mb-3 flex flex-col gap-2 last:mb-0">
            <div className="text-xs font-semibold text-slate-400">{title}</div>
            {kind === "sub" && (
              <Btn onPress={select({ kind, id: "no" })} pressed={off} className={off ? SELECTED : ""}>
                Aus
              </Btn>
            )}
            {own.map((t) => (
              <Btn
                key={t.id}
                onPress={select({ kind, id: t.id })}
                pressed={t.selected}
                className={t.selected ? SELECTED : ""}
              >
                {trackLabel(t)}
              </Btn>
            ))}
          </div>
        );
      })}
      {refused && (
        <div role="alert" className="mt-2 text-sm text-amber-200">
          {refused}
        </div>
      )}
    </Section>
  );
}
