import { useEffect, useRef, useState } from "react";
import { FocusContext, useFocusable } from "@noriginmedia/norigin-spatial-navigation";
import { ArrowLeft, ChevronDown } from "lucide-react";
import {
  type CatalogAccountBadge,
  type CatalogItem,
  type CatalogItemDetail,
  type DaemonClient,
  useCatalogDetail,
} from "@qouchpotato/ui-core";
import { BackdropStage } from "./BackdropStage";
import { backdropOf, secondaryTitle, streamText } from "./catalog-ui";
import { Focusable } from "./Focusable";
import { ItemActions, ItemMeta, ItemProgress, ItemTitle, type PlayHandler, type TrailerSound } from "./HeroInfo";
import { AvatarStack } from "./MediaCard";
import { TrackPicker, type TrackPicks } from "./TrackPicker";
import { TrailerLayer, type TrailerSession } from "./TrailerLayer";

const STREAM_LABELS: Readonly<Record<string, string>> = { video: "Video", audio: "Ton", subtitle: "Untertitel" };
const MAX_CAST = 12;

const streamType = (type: string): string => type.toLowerCase();

/** Metadata table: people, genres and streams, only what the provider knows. */
function Facts({ item }: { item: CatalogItemDetail }) {
  const facts: [string, string][] = [];
  if (item.genres?.length) facts.push(["Genres", item.genres.join(", ")]);
  if (item.directors?.length) facts.push(["Regie", item.directors.join(", ")]);
  if (item.cast?.length) {
    const more = item.cast.length > MAX_CAST ? " …" : "";
    facts.push(["Besetzung", item.cast.slice(0, MAX_CAST).join(", ") + more]);
  }
  const streams = item.media_streams ?? [];
  for (const type of new Set(streams.map((s) => streamType(s.type)))) {
    const texts = new Set(streams.filter((s) => streamType(s.type) === type).map(streamText));
    facts.push([Object.hasOwn(STREAM_LABELS, type) ? (STREAM_LABELS[type] as string) : type, [...texts].join(" · ")]);
  }
  if (facts.length === 0) return null;
  return (
    <dl className="grid max-w-[80rem] grid-cols-[10rem_1fr] gap-x-[1.6rem] gap-y-[0.6rem] text-[1.3rem]">
      {facts.map(([name, value]) => (
        <div key={name} className="contents">
          <dt className="font-semibold text-slate-400">{name}</dt>
          <dd className="line-clamp-2 text-slate-300">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export interface DetailsPageProps {
  /** The item as shown in its row; replaced by the full details once they are loaded. */
  item: CatalogItem;
  client: DaemonClient;
  onPlay: PlayHandler;
  onClose: () => void;
  trailers?: TrailerSession | null;
  trailerSound?: TrailerSound | undefined;
}

/** „Abspielen als ▾“: opens the accounts next to the button; picking one closes the list again. */
function PlayAs({
  accounts,
  selected,
  onSelect,
}: {
  accounts: readonly CatalogAccountBadge[];
  selected: CatalogAccountBadge;
  onSelect: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const single = accounts.length < 2;
  const pill = "flex items-center gap-[0.8rem] rounded-full px-[1.6rem] py-[0.8rem] text-[1.4rem] font-bold";
  return (
    <>
      <Focusable
        focusKey="DETAILS_PLAY_AS"
        disabled={single}
        onPress={() => setOpen((v) => !v)}
        label={`Abspielen als ${selected.name}`}
        className={`${pill} bg-white/10`}
      >
        <AvatarStack accounts={[selected]} /> Abspielen als {selected.name}
        {!single && <ChevronDown className="h-[1.5rem] w-[1.5rem]" aria-hidden="true" />}
      </Focusable>
      {open &&
        accounts.map((account) => (
          <Focusable
            key={account.id}
            focusKey={`DETAILS_ACCOUNT_${account.id}`}
            onPress={() => {
              onSelect(account.id);
              setOpen(false);
            }}
            pressed={account.id === selected.id}
            className={`${pill} ${account.id === selected.id ? "bg-indigo-600/60" : "bg-white/10"}`}
          >
            {account.name}
          </Focusable>
        ))}
    </>
  );
}

export function DetailsPage({
  item: preview,
  client,
  onPlay,
  onClose,
  trailers = null,
  trailerSound,
}: DetailsPageProps) {
  // A card of one account starts with that account; shared cards leave the choice to the daemon.
  const [chosen, setChosen] = useState<string | undefined>(() =>
    preview.provider === "jellyfin" && preview.accounts?.length === 1 ? preview.accounts[0]?.id : undefined,
  );
  const { detail, loading, error } = useCatalogDetail(preview.id, {
    client,
    ...(chosen !== undefined ? { profile: chosen } : {}),
  });
  // While another account's details load, the previous ones stay on screen.
  const last = useRef<CatalogItemDetail | null>(null);
  if (detail) last.current = detail;
  const item: CatalogItemDetail = detail ?? last.current ?? preview;
  const accounts = item.accounts ?? [];
  // Without a choice the daemon lists the account that would play first.
  const selected = accounts.find((a) => a.id === chosen) ?? accounts[0];
  // Stream picks belong to one file: a series that moved on to the next episode starts over.
  const mediaId = item.media_item_id ?? item.id;
  const [picked, setPicked] = useState<{ mediaId: string; picks: TrackPicks }>({ mediaId, picks: {} });
  const picks: TrackPicks = picked.mediaId === mediaId ? picked.picks : {};
  const play: PlayHandler = (target, options = {}) =>
    onPlay(target, {
      ...options,
      ...(chosen !== undefined ? { profile: chosen } : {}),
      ...(picks.audio !== undefined ? { audioTrackIndex: picks.audio } : {}),
      ...(picks.subtitle !== undefined ? { subtitleTrackIndex: picks.subtitle } : {}),
      ...(item.media_item_id !== undefined && Object.keys(picks).length > 0 ? { mediaItemId: item.media_item_id } : {}),
    });
  const { ref, focusKey, focusSelf } = useFocusable<object, HTMLDivElement>({
    focusKey: "DETAILS_PAGE",
    isFocusBoundary: true,
    focusBoundaryDirections: ["up", "down", "left", "right"],
    preferredChildFocusKey: "DETAILS_PLAY",
    saveLastFocusedChild: false,
  });
  useEffect(() => {
    focusSelf();
  }, [focusSelf]);
  const secondary = secondaryTitle(item);
  return (
    <FocusContext.Provider value={focusKey}>
      <div
        ref={ref}
        data-testid="details-page"
        aria-busy={loading}
        className="fixed inset-0 z-40 flex flex-col bg-[#05060a]"
      >
        <BackdropStage image={backdropOf(item)}>
          {trailers && <TrailerLayer itemId={item.id} session={trailers} />}
        </BackdropStage>
        <div className="qp-page qp-chrome relative z-10 flex min-h-0 flex-1 flex-col justify-between gap-[2rem]">
          <div className="flex">
            <Focusable
              focusKey="DETAILS_BACK"
              onPress={onClose}
              label="Zurück"
              className="flex items-center gap-[0.7rem] rounded-full bg-white/10 px-[1.5rem] py-[0.8rem] text-[1.4rem] font-bold"
            >
              <ArrowLeft className="h-[1.7rem] w-[1.7rem]" aria-hidden="true" /> Zurück
            </Focusable>
          </div>
          <div className="flex min-h-0 flex-col gap-[1.2rem]">
            <ItemTitle item={item} />
            {secondary && <div className="text-[1.8rem] font-semibold">{secondary}</div>}
            <ItemMeta item={item} />
            {item.overview && (
              <p className="line-clamp-6 max-w-[70rem] text-[1.45rem] leading-relaxed text-slate-300">
                {item.overview}
              </p>
            )}
            <ItemProgress item={item} className="w-[28rem]" />
            <TrackPicker
              key={mediaId}
              streams={item.media_streams ?? []}
              picks={picks}
              onPick={(next) => setPicked({ mediaId, picks: next })}
            />
            <div className="flex items-center gap-[1.2rem] py-[0.6rem]">
              <ItemActions item={item} keyPrefix="DETAILS" onPlay={play} trailerSound={trailerSound} />
              {selected && <PlayAs accounts={accounts} selected={selected} onSelect={setChosen} />}
            </div>
            {error && (
              <div role="status" className="text-[1.3rem] text-amber-200">
                Weitere Details konnten nicht geladen werden: {error}
              </div>
            )}
            <Facts item={item} />
          </div>
        </div>
      </div>
    </FocusContext.Provider>
  );
}
