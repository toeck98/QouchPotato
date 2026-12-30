import { memo, useState } from "react";
import { FocusContext, useFocusable } from "@noriginmedia/norigin-spatial-navigation";
import { Info, Play, RotateCcw, Volume2, VolumeX } from "lucide-react";
import type { CatalogItem } from "@qouchpotato/ui-core";
import { badgeLabel, metaParts, primaryAction, primaryTitle, progressOf, secondaryTitle } from "./catalog-ui";
import { Focusable } from "./Focusable";

export interface PlayOptions {
  /** `true`: continue, `false`: from the beginning, absent: the provider decides. */
  resume?: boolean;
  /** Account to play as; absent: the daemon decides. */
  profile?: string;
  /** The user agreed to switch the Steam account. */
  confirm?: boolean;
  /** Streams picked on the details page; see `PlayCatalogItemOptions`. */
  audioTrackIndex?: number;
  subtitleTrackIndex?: number;
  mediaItemId?: string;
}
export type PlayHandler = (item: CatalogItem, options?: PlayOptions) => void;

/** Logo artwork (max. 40 % × 18 vh) or, without one, the title as large text. */
export function ItemTitle({ item }: { item: CatalogItem }) {
  const [failedLogo, setFailedLogo] = useState<string | null>(null);
  const title = primaryTitle(item);
  const logo = item.images.logo?.url;
  return (
    <h1 className="text-[3.6rem] font-black leading-[1.05] tracking-tight">
      {logo && logo !== failedLogo ? (
        <img
          src={logo}
          alt={title}
          onError={() => setFailedLogo(logo)}
          className="max-h-[18vh] max-w-[40vw] object-contain object-left"
        />
      ) : (
        <span className="line-clamp-2">{title}</span>
      )}
    </h1>
  );
}

export function ItemMeta({ item }: { item: CatalogItem }) {
  const parts = metaParts(item);
  if (parts.length === 0 && item.badges.length === 0) return null;
  return (
    <div
      data-testid="item-meta"
      className="flex flex-wrap items-center gap-x-[1.2rem] gap-y-[0.5rem] text-[1.35rem] text-slate-300"
    >
      {parts.map((part) => (
        <span key={part}>{part}</span>
      ))}
      {item.badges.map((badge) => (
        <span key={badge} className="rounded-[0.4rem] px-[0.6rem] py-[0.1rem] text-[1.1rem] ring-1 ring-white/30">
          {badgeLabel(badge)}
        </span>
      ))}
    </div>
  );
}

/** Thin playback progress. Fades out after a few seconds (static bright lines burn in on OLED). */
export function ItemProgress({ item, className = "" }: { item: CatalogItem; className?: string }) {
  const pct = progressOf(item);
  if (pct === null) return null;
  return (
    <div
      key={item.id}
      role="progressbar"
      aria-label="Fortschritt"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(pct)}
      className={`qp-autohide h-[0.25rem] overflow-hidden rounded-full bg-white/20 ${className}`}
    >
      <div className="h-full bg-indigo-500" style={{ width: `${pct}%` }} />
    </div>
  );
}

const BUTTON = "flex items-center gap-[0.7rem] rounded-full px-[1.8rem] py-[0.8rem] text-[1.4rem] font-bold";

export interface ItemActionsProps {
  item: CatalogItem;
  /** Prefix of the focus keys: `<prefix>_PLAY`, `<prefix>_RESTART`, `<prefix>_DETAILS`. */
  keyPrefix: string;
  onPlay: PlayHandler;
  /** Absent on the details page itself. */
  onDetails?: (item: CatalogItem) => void;
  /** Only while a trailer with sound is playing. */
  trailerSound?: TrailerSound | undefined;
}

export interface TrailerSound {
  on: boolean;
  toggle: () => void;
}

/** „Abspielen“ / „Fortsetzen“, „Von vorne“ and „Details“, as far as the item offers them. */
export function ItemActions({ item, keyPrefix, onPlay, onDetails, trailerSound }: ItemActionsProps) {
  const primary = primaryAction(item);
  return (
    <>
      {primary && (
        <Focusable
          focusKey={`${keyPrefix}_PLAY`}
          onPress={() => onPlay(item, primary.resume !== undefined ? { resume: primary.resume } : {})}
          className={`${BUTTON} bg-indigo-600/80`}
        >
          <Play className="h-[1.6rem] w-[1.6rem]" aria-hidden="true" /> {primary.label}
        </Focusable>
      )}
      {item.actions.includes("restart") && (
        <Focusable
          focusKey={`${keyPrefix}_RESTART`}
          onPress={() => onPlay(item, { resume: false })}
          className={`${BUTTON} bg-white/10`}
        >
          <RotateCcw className="h-[1.6rem] w-[1.6rem]" aria-hidden="true" /> Von vorne
        </Focusable>
      )}
      {onDetails && (
        <Focusable
          focusKey={`${keyPrefix}_DETAILS`}
          onPress={() => onDetails(item)}
          className={`${BUTTON} bg-white/10`}
        >
          <Info className="h-[1.6rem] w-[1.6rem]" aria-hidden="true" /> Details
        </Focusable>
      )}
      {trailerSound && (
        <Focusable
          focusKey={`${keyPrefix}_SOUND`}
          onPress={trailerSound.toggle}
          label={trailerSound.on ? "Trailer stummschalten" : "Trailer mit Ton"}
          className="rounded-full bg-white/10 p-[0.9rem]"
        >
          {trailerSound.on ? (
            <Volume2 className="h-[1.8rem] w-[1.8rem]" aria-hidden="true" />
          ) : (
            <VolumeX className="h-[1.8rem] w-[1.8rem]" aria-hidden="true" />
          )}
        </Focusable>
      )}
    </>
  );
}

export interface HeroInfoProps {
  item: CatalogItem;
  onPlay: PlayHandler;
  onDetails: (item: CatalogItem) => void;
  trailerSound?: TrailerSound | undefined;
}

/** Title, metadata and actions of the focused item, to the left above the rows. */
export const HeroInfo = memo(function HeroInfo({ item, onPlay, onDetails, trailerSound }: HeroInfoProps) {
  const { ref, focusKey } = useFocusable<object, HTMLDivElement>({
    focusKey: "HERO",
    preferredChildFocusKey: "HERO_PLAY",
    saveLastFocusedChild: false,
  });
  const secondary = secondaryTitle(item);
  return (
    <FocusContext.Provider value={focusKey}>
      <section
        ref={ref}
        aria-label="Ausgewählter Titel"
        data-testid="hero-info"
        className="flex max-w-[60rem] flex-col gap-[0.9rem]"
      >
        <ItemTitle item={item} />
        {secondary && <div className="text-[1.6rem] font-semibold">{secondary}</div>}
        <ItemMeta item={item} />
        {item.overview && <p className="line-clamp-3 text-[1.35rem] leading-relaxed text-slate-300">{item.overview}</p>}
        <ItemProgress item={item} className="w-[24rem]" />
        <div className="mt-[0.4rem] flex items-center gap-[1.2rem]">
          <ItemActions item={item} keyPrefix="HERO" onPlay={onPlay} onDetails={onDetails} trailerSound={trailerSound} />
        </div>
      </section>
    </FocusContext.Provider>
  );
});
