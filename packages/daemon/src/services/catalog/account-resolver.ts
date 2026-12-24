/** Which account plays an item (E9). Pure: all facts are passed in. */

export interface AccountActivity {
  accountId: string;
  /** ISO timestamp; missing sorts oldest. */
  lastPlayedDate?: string | null | undefined;
}

export interface ResolveAccountInput {
  /** Known account ids, in the configured order. */
  accounts: readonly string[];
  /** Accounts of the card that was pressed. */
  cardAccountIds?: readonly string[] | undefined;
  /** Active filter chip / explicitly chosen account. */
  activeChipAccountId?: string | null | undefined;
  /** Accounts with progress on this item. */
  itemProgress?: readonly AccountActivity[] | undefined;
  /** Accounts that watched something of the same series. */
  seriesActivity?: readonly AccountActivity[] | undefined;
  defaultAccountId?: string | null | undefined;
}

const time = (value: string | null | undefined): number => {
  const ms = value ? Date.parse(value) : Number.NaN;
  return Number.isNaN(ms) ? 0 : ms;
};

/** Known account with the newest activity (ties: the first one listed). */
function newest(activity: readonly AccountActivity[] | undefined, known: ReadonlySet<string>): string | null {
  let best: AccountActivity | null = null;
  for (const entry of activity ?? []) {
    if (!known.has(entry.accountId)) continue;
    if (!best || time(entry.lastPlayedDate) > time(best.lastPlayedDate)) best = entry;
  }
  return best?.accountId ?? null;
}

export function resolveAccount(input: ResolveAccountInput): string | null {
  const known = new Set(input.accounts);
  const [only, ...rest] = input.cardAccountIds ?? [];
  if (only !== undefined && rest.length === 0 && known.has(only)) return only;
  const chip = input.activeChipAccountId;
  if (chip && known.has(chip)) return chip;
  return (
    newest(input.itemProgress, known) ??
    newest(input.seriesActivity, known) ??
    (input.defaultAccountId && known.has(input.defaultAccountId) ? input.defaultAccountId : null) ??
    input.accounts[0] ??
    null
  );
}
