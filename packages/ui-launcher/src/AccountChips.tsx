import { FocusContext, useFocusable } from "@noriginmedia/norigin-spatial-navigation";
import type { JellyfinAccountSummary } from "@qouchpotato/ui-core";
import { AccountAvatar } from "./AccountAvatar";
import { Focusable } from "./Focusable";

export interface AccountChipsProps {
  accounts: readonly JellyfinAccountSummary[];
  /** `null`: all accounts. */
  active: string | null;
  onSelect: (id: string | null) => void;
}

/** Jellyfin filter: „Alle · <Name> · <Name> …“ above the rows of the home, movie and series sections. */
export function AccountChips({ accounts, active, onSelect }: AccountChipsProps) {
  const { ref, focusKey } = useFocusable<object, HTMLElement>({ focusKey: "ACCOUNT_CHIPS" });
  const chip = (id: string | null, name: string, account?: JellyfinAccountSummary) => (
    <Focusable
      key={id ?? "all"}
      focusKey={`CHIP_${id ?? "ALL"}`}
      onPress={() => onSelect(id)}
      pressed={id === active}
      className={`flex items-center gap-[0.6rem] rounded-full px-[1.3rem] py-[0.5rem] text-[1.25rem] font-semibold ${id === active ? "bg-indigo-600/60" : "bg-white/10"}`}
    >
      {account && (
        <AccountAvatar url={account.avatar_url} color={account.color} className="h-[1.8rem] w-[1.8rem] text-[0.9rem]">
          {account.name.slice(0, 1).toUpperCase()}
        </AccountAvatar>
      )}
      {name}
    </Focusable>
  );
  return (
    <FocusContext.Provider value={focusKey}>
      <nav ref={ref} aria-label="Jellyfin-Konten" className="qp-page-x flex shrink-0 gap-[0.8rem] py-[0.6rem]">
        {chip(null, "Alle")}
        {accounts.map((a) => chip(a.id, a.name, a))}
      </nav>
    </FocusContext.Provider>
  );
}
