import { useState } from "react";
import { setFocus } from "@noriginmedia/norigin-spatial-navigation";
import { ChevronDown } from "lucide-react";
import type { CatalogMediaStream } from "@qouchpotato/ui-core";
import { Focusable } from "./Focusable";
import { streamText } from "./catalog-ui";

/** `subtitle_track_index` of „Aus“. */
const OFF = -1;

/** Explicit picks only; what is left out follows the account's defaults. */
export interface TrackPicks {
  audio?: number;
  subtitle?: number;
}

type Kind = keyof TrackPicks;

const KINDS: readonly { kind: Kind; label: string }[] = [
  { kind: "audio", label: "Ton" },
  { kind: "subtitle", label: "Untertitel" },
];

interface Choice {
  index: number;
  text: string;
  isDefault: boolean;
}

function choicesOf(streams: readonly CatalogMediaStream[], kind: Kind): Choice[] {
  const choices = streams.flatMap((s) =>
    s.type.toLowerCase() === kind && s.index !== undefined
      ? [{ index: s.index, text: streamText(s), isDefault: s.is_default === true }]
      : [],
  );
  // Subtitles can always be switched off, so a single one is a choice already.
  if (kind === "audio" || choices.length === 0) return choices.length > 1 ? choices : [];
  return [{ index: OFF, text: "Aus", isDefault: !choices.some((c) => c.isDefault) }, ...choices];
}

const pill = "flex items-center gap-[0.8rem] rounded-full px-[1.6rem] py-[0.8rem] text-[1.4rem] font-bold";

/** „Ton ▾“ / „Untertitel ▾“: one list is open at a time; picking an entry closes it again. */
export function TrackPicker({
  streams,
  picks,
  onPick,
}: {
  streams: readonly CatalogMediaStream[];
  picks: TrackPicks;
  onPick: (picks: TrackPicks) => void;
}) {
  const [open, setOpen] = useState<Kind | null>(null);
  const pickers = KINDS.map((k) => ({ ...k, choices: choicesOf(streams, k.kind) })).filter((k) => k.choices.length > 0);
  if (pickers.length === 0) return null;
  const selectedOf = (kind: Kind, choices: readonly Choice[]): Choice | undefined =>
    choices.find((c) => c.index === picks[kind]) ?? choices.find((c) => c.isDefault) ?? choices[0];
  const opened = pickers.find((p) => p.kind === open);
  return (
    <div className="flex flex-col gap-[0.8rem]">
      <div className="flex flex-wrap items-center gap-[1.2rem]">
        {pickers.map(({ kind, label, choices }) => {
          const text = `${label}: ${selectedOf(kind, choices)?.text ?? "–"}`;
          return (
            <Focusable
              key={kind}
              focusKey={`DETAILS_TRACK_${kind}`}
              onPress={() => setOpen((v) => (v === kind ? null : kind))}
              label={text}
              className={`${pill} bg-white/10`}
            >
              <span className="max-w-[32rem] truncate">{text}</span>
              <ChevronDown className="h-[1.5rem] w-[1.5rem]" aria-hidden="true" />
            </Focusable>
          );
        })}
      </div>
      {opened && (
        <div className="flex max-h-[18vh] flex-wrap gap-[0.8rem] overflow-y-auto p-[0.4rem]">
          {opened.choices.map((choice) => {
            const active = choice.index === selectedOf(opened.kind, opened.choices)?.index;
            return (
              <Focusable
                key={`${opened.kind}_${choice.index}`}
                focusKey={`DETAILS_TRACK_${opened.kind}_${choice.index}`}
                onPress={() => {
                  onPick({ ...picks, [opened.kind]: choice.index });
                  setOpen(null);
                  // The focused entry disappears with the list.
                  setFocus(`DETAILS_TRACK_${opened.kind}`);
                }}
                pressed={active}
                className={`${pill} ${active ? "bg-indigo-600/60" : "bg-white/10"}`}
              >
                {choice.text}
              </Focusable>
            );
          })}
        </div>
      )}
    </div>
  );
}
