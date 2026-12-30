import { type Ref, useEffect } from "react";
import { FocusContext, useFocusable } from "@noriginmedia/norigin-spatial-navigation";
import {
  CACHE_CATEGORY_LABELS,
  type CacheCategory,
  type DaemonClient,
  DOWNLOAD_KINDS,
  type JellyfinAccountSummary,
  TRAILER_DOWNLOAD_KINDS,
} from "@qouchpotato/ui-core";
import { CacheBrowser, type CacheControls } from "./CacheBrowser";
import { DownloadList } from "./DownloadProgress";
import { Focusable } from "./Focusable";
import { TrailerQueue } from "./TrailerQueue";

export type CacheView = { kind: "downloads" } | { kind: "category"; category: CacheCategory };

/** Trailer downloads are part of the queue below, with their progress and „Wiederholen“. */
const OTHER_DOWNLOADS = DOWNLOAD_KINDS.filter((kind) => !TRAILER_DOWNLOAD_KINDS.includes(kind));

export interface CachePageProps {
  client: DaemonClient;
  view: CacheView;
  /** For the names of the accounts an entry belongs to. */
  accounts?: readonly JellyfinAccountSummary[] | undefined;
  /** One step back: inside the submenu first, then out of it. */
  onClose: () => void;
  ref?: Ref<CacheControls>;
}

/** A submenu of „Einstellungen → Cache“ over the whole screen: the downloads or one category. */
export function CachePage({ client, view, accounts, onClose, ref: controls }: CachePageProps) {
  const { ref, focusKey, focusSelf } = useFocusable<object, HTMLDivElement>({
    focusKey: "CACHE_PAGE",
    isFocusBoundary: true,
    preferredChildFocusKey: "CACHE_CLOSE",
  });
  useEffect(() => {
    focusSelf();
  }, [focusSelf]);
  const title = view.kind === "downloads" ? "Downloads / Warteschlange" : CACHE_CATEGORY_LABELS[view.category];
  return (
    <FocusContext.Provider value={focusKey}>
      <div
        ref={ref}
        role="dialog"
        aria-label={title}
        className="qp-page-x qp-page-y fixed inset-0 z-[40] flex flex-col gap-[0.8rem] bg-[#05060a]"
      >
        <header className="qp-hud flex items-center justify-between gap-[1.4rem]">
          <h1 className="text-[2.4rem] font-black">{title}</h1>
          <Focusable
            focusKey="CACHE_CLOSE"
            onPress={onClose}
            className="rounded-[1rem] bg-white/10 px-[1.2rem] py-[0.6rem] text-[1.3rem] font-semibold"
          >
            Zurück
          </Focusable>
        </header>
        {view.kind === "downloads" ? (
          <div className="-mx-[1rem] flex min-h-0 flex-1 flex-col gap-[0.9rem] overflow-y-auto px-[1rem] py-[0.8rem]">
            <DownloadList client={client} kinds={OTHER_DOWNLOADS} name="CACHE" />
            <TrailerQueue client={client} />
          </div>
        ) : (
          <CacheBrowser
            key={view.category}
            ref={controls}
            client={client}
            category={view.category}
            accounts={accounts}
          />
        )}
      </div>
    </FocusContext.Provider>
  );
}
