import { memo, type ReactNode } from "react";
import { FocusContext, useFocusable } from "@noriginmedia/norigin-spatial-navigation";
import { SlidersHorizontal, UserRound } from "lucide-react";
import { NAV_ITEMS, type NavTarget } from "./catalog-ui";
import { Clock } from "./Clock";
import { Focusable } from "./Focusable";

export const navKeyOf = (target: NavTarget): string => `NAV_${target}`;

export interface TopNavProps {
  active: NavTarget;
  onNavigate: (target: NavTarget) => void;
  onQuickSettings: () => void;
  /** What is playing. */
  player?: ReactNode;
}

/** Main navigation, quick settings, profile and clock. Static on screen, hence part of the pixel-shifted HUD. */
export const TopNav = memo(function TopNav({ active, onNavigate, onQuickSettings, player }: TopNavProps) {
  const { ref, focusKey } = useFocusable<object, HTMLElement>({
    focusKey: "TOPNAV",
    // Coming from below always lands on the current section, not on the entry visited last.
    preferredChildFocusKey: navKeyOf(active),
    saveLastFocusedChild: false,
  });
  return (
    <FocusContext.Provider value={focusKey}>
      <header
        ref={ref}
        className="qp-hud qp-chrome qp-page-x relative z-10 flex items-center justify-between gap-[2rem]"
      >
        <div className="flex shrink-0 items-center gap-[2rem]">
          <div className="flex items-center gap-[0.7rem] text-[2.2rem] font-black tracking-tight text-slate-300">
            <img alt="" src="/logo.svg" className="h-[3.2rem] w-[3.2rem] shrink-0" />
            <span>
              Qouch<span className="text-indigo-400">Potato</span>
            </span>
          </div>
          <nav aria-label="Hauptnavigation" className="flex items-center gap-[0.4rem]">
            {NAV_ITEMS.map(({ id, label }) => (
              <Focusable
                key={id}
                focusKey={navKeyOf(id)}
                onPress={() => onNavigate(id)}
                current={id === active}
                className={`rounded-full px-[0.9rem] py-[0.6rem] text-[1.4rem] font-semibold ${id === active ? "bg-white/15" : "text-slate-400"}`}
              >
                {label}
              </Focusable>
            ))}
          </nav>
        </div>
        <div className="flex min-w-0 items-center gap-[1.4rem] text-slate-300">
          {/* The only thing here that may become narrower. */}
          {player}
          <Focusable
            focusKey="BTN_QUICK_SETTINGS"
            onPress={onQuickSettings}
            label="Schnelleinstellungen"
            className="shrink-0 rounded-full bg-white/10 p-[0.8rem]"
          >
            <SlidersHorizontal className="h-[1.7rem] w-[1.7rem]" aria-hidden="true" />
          </Focusable>
          {/* Placeholder until viewer profiles exist; not focusable because there is nothing to choose yet. */}
          <span
            data-testid="profile-slot"
            aria-hidden="true"
            className="flex h-[3.2rem] w-[3.2rem] shrink-0 items-center justify-center rounded-full bg-white/10"
          >
            <UserRound className="h-[1.8rem] w-[1.8rem]" />
          </span>
          <Clock className="min-w-[6.5rem] shrink-0 text-right text-[2.2rem] font-bold tabular-nums" />
        </div>
      </header>
    </FocusContext.Provider>
  );
});
