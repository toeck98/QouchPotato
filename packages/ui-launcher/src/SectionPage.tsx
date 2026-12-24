import { memo, type ReactNode, useCallback, useMemo, useState } from "react";
import { FocusContext, useFocusable } from "@noriginmedia/norigin-spatial-navigation";
import { Loader2, RefreshCw, Settings } from "lucide-react";
import {
  type CatalogItem,
  type CatalogSection,
  type DaemonClient,
  type JellyfinAccountSummary,
  useCatalogSection,
} from "@qouchpotato/ui-core";
import { AccountChips } from "./AccountChips";
import { APPS_ROW_KEY, AppsRow, appTileHeight, type LaunchableApp } from "./AppsRow";
import { BackdropStage } from "./BackdropStage";
import { CatalogRow, rowHeight } from "./CatalogRow";
import { backdropOf, CARD_SIZE, rowKeyOf } from "./catalog-ui";
import { Focusable } from "./Focusable";
import { HeroInfo, type PlayHandler, type TrailerSound } from "./HeroInfo";
import type { SettingsTab } from "./SettingsPage";
import { TrailerLayer, type TrailerSession } from "./TrailerLayer";
import type { AppId } from "./types";

/** Distance between two rows (rem). */
const ROW_GAP = 0.6;

/** What an empty section will show and where its source is connected. */
const EMPTY_STATES: Readonly<
  Record<Exclude<CatalogSection, "home">, { title: string; text: string; tab: SettingsTab }>
> = {
  movies: {
    title: "Noch keine Filme",
    text: "Filme erscheinen hier, sobald ein Jellyfin-Server verbunden ist. Die Einrichtung findest du unter Einstellungen → Jellyfin.",
    tab: "jellyfin",
  },
  series: {
    title: "Noch keine Serien",
    text: "Serien erscheinen hier, sobald ein Jellyfin-Server verbunden ist. Die Einrichtung findest du unter Einstellungen → Jellyfin.",
    tab: "jellyfin",
  },
  games: {
    title: "Noch keine Spiele",
    text: "Installierte Spiele erscheinen hier, sobald Steam verbunden ist. Die Einrichtung findest du unter Einstellungen → Steam.",
    tab: "steam",
  },
  live: {
    title: "Noch keine Live-Streams",
    text: "Hier erscheinen Live-Streams deiner Twitch-Kanäle. Die Twitch-Anbindung folgt mit einem kommenden Update in den Einstellungen.",
    tab: "display",
  },
  music: {
    title: "Noch keine Musik",
    text: "Hier erscheinen Playlists aus YouTube Music. Die Anbindung folgt mit einem kommenden Update in den Einstellungen.",
    tab: "display",
  },
  photos: {
    title: "Noch keine Fotos",
    text: "Hier erscheinen Alben und Erinnerungen aus Immich. Die Anbindung folgt mit einem kommenden Update in den Einstellungen.",
    tab: "display",
  },
};

function Notice({
  title,
  text,
  action,
}: {
  title: string;
  text: string;
  action: { focusKey: string; label: string; icon: typeof Settings; onPress: () => void };
}) {
  const Icon = action.icon;
  return (
    <div className="qp-page-x flex flex-1 flex-col items-center justify-center gap-[1.6rem] text-center">
      <h1 className="text-[2.8rem] font-black">{title}</h1>
      <p className="max-w-[64rem] text-[1.6rem] leading-relaxed text-slate-300">{text}</p>
      <Focusable
        focusKey={action.focusKey}
        onPress={action.onPress}
        className="flex items-center gap-[0.8rem] rounded-full bg-white/10 px-[1.8rem] py-[0.9rem] text-[1.5rem] font-bold"
      >
        <Icon className="h-[1.7rem] w-[1.7rem]" aria-hidden="true" /> {action.label}
      </Focusable>
    </div>
  );
}

/** Viewport of the rows; `offset` (rem) scrolls them. A separate component, so that it becomes a child of the page. */
function RowsTrack({ offset, children }: { offset: number; children: ReactNode }) {
  const { ref, focusKey } = useFocusable<object, HTMLDivElement>({ focusKey: "ROWS" });
  return (
    <FocusContext.Provider value={focusKey}>
      <div ref={ref} className="min-h-0 flex-1 overflow-clip">
        <div
          data-testid="rows-track"
          className="qp-scroll flex flex-col"
          style={{ gap: `${ROW_GAP}rem`, transform: `translateY(-${offset}rem)` }}
        >
          {children}
        </div>
      </div>
    </FocusContext.Provider>
  );
}

export interface SectionPageProps {
  section: CatalogSection;
  client: DaemonClient;
  activeApp: AppId | undefined;
  onLaunchApp: (app: LaunchableApp) => void;
  onPlay: PlayHandler;
  onDetails: (item: CatalogItem) => void;
  onOpenSettings: (tab: SettingsTab) => void;
  /** Focused catalog item (`null`: an app tile); used by the global PLAY_PAUSE key. */
  onItemFocus: (item: CatalogItem | null) => void;
  /** Connected Jellyfin accounts; with any, the Jellyfin sections offer filter chips. */
  accounts?: readonly JellyfinAccountSummary[] | undefined;
  /** Account of the active chip (`null`: „Alle“). */
  profile?: string | null;
  onProfileChange?: (id: string | null) => void;
  trailers?: TrailerSession | null;
  trailerSound?: TrailerSound | undefined;
}

/** Sections Jellyfin contributes to. */
const ACCOUNT_SECTIONS: ReadonlySet<CatalogSection> = new Set(["home", "movies", "series"]);

const sameCard = (a: CatalogItem, b: CatalogItem): boolean =>
  a.id === b.id && a.accounts?.[0]?.id === b.accounts?.[0]?.id;

/**
 * One section of the shell: backdrop and hero of the focused item above vertically scrolling rows. The focused row
 * always moves to the same place (`translateY`), so the eyes stay where they are.
 */
export const SectionPage = memo(function SectionPage({
  section,
  client,
  activeApp,
  onLaunchApp,
  onPlay,
  onDetails,
  onOpenSettings,
  onItemFocus,
  accounts,
  profile = null,
  onProfileChange,
  trailers = null,
  trailerSound,
}: SectionPageProps) {
  const chips = ACCOUNT_SECTIONS.has(section) && accounts !== undefined && accounts.length > 0;
  // A removed account must not keep filtering.
  const active = chips && accounts.some((a) => a.id === profile) ? profile : null;
  const {
    rows: allRows,
    loading,
    error,
    refresh,
  } = useCatalogSection(section, {
    client,
    ...(active !== null ? { profile: active } : {}),
  });
  const rows = useMemo(() => allRows.filter((row) => row.items.length > 0), [allRows]);
  const [selected, setSelected] = useState<CatalogItem | null>(null);
  const [activeRow, setActiveRow] = useState<string | null>(null);

  // Progress, badges, … of the selected item may have changed with a refresh.
  const item = useMemo(() => {
    if (!selected) return null;
    const all = rows.flatMap((row) => row.items);
    // Personal rows hold one card per account: prefer the card of the same account.
    return all.find((i) => sameCard(i, selected)) ?? all.find((i) => i.id === selected.id) ?? selected;
  }, [rows, selected]);

  const home = section === "home";
  const hasRows = rows.length > 0;
  const hasContent = home || hasRows || !loading;

  const { ref, focusKey } = useFocusable<object, HTMLElement>({ focusKey: "PAGE", focusable: hasContent });

  const handleItemFocus = useCallback(
    (next: CatalogItem, rowKey: string) => {
      setSelected(next);
      setActiveRow(rowKey);
      onItemFocus(next);
    },
    [onItemFocus],
  );
  const handleAppsFocus = useCallback(() => {
    setSelected(null);
    setActiveRow(APPS_ROW_KEY);
    onItemFocus(null);
  }, [onItemFocus]);

  const layout = [
    ...(home ? [{ key: APPS_ROW_KEY, height: rowHeight(appTileHeight(hasRows)) }] : []),
    ...rows.map((row) => ({ key: rowKeyOf(row), height: rowHeight(CARD_SIZE[row.layout].h) })),
  ];
  const activeIndex = layout.findIndex((row) => row.key === activeRow);
  const offset = layout.slice(0, Math.max(0, activeIndex)).reduce((sum, row) => sum + row.height + ROW_GAP, 0);

  return (
    <FocusContext.Provider value={focusKey}>
      <BackdropStage image={backdropOf(item)}>
        {trailers && <TrailerLayer itemId={item?.id ?? null} session={trailers} />}
      </BackdropStage>
      <main ref={ref} aria-busy={loading} className="qp-chrome relative z-10 flex min-h-0 flex-1 flex-col">
        {chips && (
          <AccountChips
            accounts={accounts}
            active={active}
            onSelect={(id) => {
              setSelected(null);
              onItemFocus(null);
              onProfileChange?.(id);
            }}
          />
        )}
        {hasRows && (
          <div className="qp-page-x flex h-[23rem] shrink-0 flex-col justify-end pb-[1rem]">
            {item && <HeroInfo item={item} onPlay={onPlay} onDetails={onDetails} trailerSound={trailerSound} />}
          </div>
        )}
        {(home || hasRows) && (
          <RowsTrack offset={offset}>
            {home && (
              <AppsRow activeApp={activeApp} compact={hasRows} onLaunch={onLaunchApp} onRowFocus={handleAppsFocus} />
            )}
            {rows.map((row) => (
              <CatalogRow key={rowKeyOf(row)} row={row} onItemFocus={handleItemFocus} onItemPress={onDetails} />
            ))}
          </RowsTrack>
        )}
        {!home && !hasRows && loading && (
          <div className="flex flex-1 items-center justify-center" role="status" aria-label="Inhalte werden geladen">
            <Loader2 className="h-[4rem] w-[4rem] animate-spin text-slate-400" aria-hidden="true" />
          </div>
        )}
        {!home && !hasRows && !loading && error && (
          <Notice
            title="Inhalte konnten nicht geladen werden"
            text={error}
            action={{ focusKey: "SECTION_RETRY", label: "Erneut versuchen", icon: RefreshCw, onPress: refresh }}
          />
        )}
        {!home && !hasRows && !loading && !error && (
          <Notice
            title={EMPTY_STATES[section].title}
            text={EMPTY_STATES[section].text}
            action={{
              focusKey: "SECTION_CONNECT",
              label: "Einstellungen öffnen",
              icon: Settings,
              onPress: () => onOpenSettings(EMPTY_STATES[section].tab),
            }}
          />
        )}
      </main>
    </FocusContext.Provider>
  );
});
