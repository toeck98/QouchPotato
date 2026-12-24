import { memo, useState } from "react";
import {
  blurHashToDataUrl,
  type CatalogAccountBadge,
  type CatalogItem,
  type CatalogRowLayout,
} from "@qouchpotato/ui-core";
import { badgeLabel, CARD_SIZE, cardImage, itemLabel, primaryTitle, secondaryTitle } from "./catalog-ui";
import { Focusable } from "./Focusable";
import { ItemProgress } from "./HeroInfo";

const MAX_AVATARS = 3;
/** Badges that matter while browsing; the others are shown in the hero and on the details page. */
const CARD_BADGES: ReadonlySet<string> = new Set(["LIVE", "UPDATE_PENDING"]);

function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters = words.length > 1 ? [words[0], words.at(-1)] : words;
  return letters
    .map((w) => Array.from(w ?? "")[0] ?? "")
    .join("")
    .toUpperCase();
}

/** Overlapping avatars of the accounts an item belongs to (`+n` for the rest). */
export function AvatarStack({ accounts }: { accounts: readonly CatalogAccountBadge[] }) {
  if (accounts.length === 0) return null;
  const shown = accounts.slice(0, MAX_AVATARS);
  const more = accounts.length - shown.length;
  const circle =
    "flex h-[2.2rem] w-[2.2rem] items-center justify-center overflow-hidden rounded-full text-[0.9rem] font-bold ring-2 ring-[#05060a]";
  return (
    <span data-testid="avatar-stack" className="flex -space-x-[0.7rem]">
      {shown.map((account) => (
        <span
          key={account.id}
          title={account.name}
          className={`${circle} bg-slate-700`}
          style={account.color ? { backgroundColor: account.color } : undefined}
        >
          {account.avatar_url ? (
            <img src={account.avatar_url} alt={account.name} className="h-full w-full object-cover" />
          ) : (
            initials(account.name)
          )}
        </span>
      ))}
      {more > 0 && <span className={`${circle} bg-slate-800`}>+{more}</span>}
    </span>
  );
}

export interface MediaCardProps {
  item: CatalogItem;
  layout: CatalogRowLayout;
  focusKey: string;
  onFocus: () => void;
  onPress: () => void;
}

export const MediaCard = memo(function MediaCard({ item, layout, focusKey, onFocus, onPress }: MediaCardProps) {
  const [failed, setFailed] = useState<string | null>(null);
  const image = cardImage(item, layout);
  const src = image && image.url !== failed ? image.url : null;
  const { w, h } = CARD_SIZE[layout];
  const placeholder = image ? blurHashToDataUrl(image.blurhash, 16, 16) : null;
  // A poster names itself; everything else needs a caption.
  const caption = layout !== "poster" || !src;
  const secondary = secondaryTitle(item);
  const badges = item.badges.filter((b) => CARD_BADGES.has(b));
  return (
    <Focusable
      focusKey={focusKey}
      onFocus={onFocus}
      onPress={onPress}
      label={itemLabel(item)}
      className="relative shrink-0 rounded-[1rem] bg-slate-900"
    >
      <div
        className="relative overflow-hidden rounded-[1rem] bg-cover bg-center"
        style={{
          width: `${w}rem`,
          height: `${h}rem`,
          ...(placeholder ? { backgroundImage: `url("${placeholder}")` } : {}),
        }}
      >
        {src && (
          <img
            src={src}
            alt=""
            loading="lazy"
            decoding="async"
            onError={() => setFailed(src)}
            className="absolute inset-0 h-full w-full object-cover"
          />
        )}
        {caption && (
          <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-[#05060a]/95 to-transparent p-[0.9rem] pt-[2.4rem]">
            <div className="truncate text-[1.25rem] font-bold leading-tight">{primaryTitle(item)}</div>
            {secondary && <div className="truncate text-[1.05rem] text-slate-300">{secondary}</div>}
          </div>
        )}
        {(badges.length > 0 || item.accounts) && (
          <div className="absolute inset-x-[0.7rem] top-[0.7rem] flex items-start justify-between gap-[0.6rem]">
            <span className="flex flex-wrap gap-[0.4rem]">
              {badges.map((badge) => (
                <span
                  key={badge}
                  className={`rounded-[0.4rem] px-[0.6rem] py-[0.1rem] text-[1rem] font-bold ${badge === "LIVE" ? "bg-red-700" : "bg-black/70"}`}
                >
                  {badgeLabel(badge)}
                </span>
              ))}
            </span>
            {item.accounts && <AvatarStack accounts={item.accounts} />}
          </div>
        )}
        <ItemProgress item={item} className="absolute inset-x-[0.7rem] bottom-[0.4rem]" />
      </div>
    </Focusable>
  );
});
