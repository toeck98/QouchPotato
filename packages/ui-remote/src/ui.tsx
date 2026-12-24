import type { ReactNode } from "react";
import { haptic } from "./useDaemon";

/** Building blocks shared by the pages of the remote. */

export function Btn({
  onPress,
  children,
  className = "",
  label,
  disabled,
  pressed,
}: {
  onPress: () => void;
  children: ReactNode;
  className?: string;
  label?: string;
  disabled?: boolean;
  /** Set for toggles and choices. */
  pressed?: boolean;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={() => {
        haptic();
        onPress();
      }}
      className={`flex items-center justify-center gap-2 rounded-2xl bg-white/10 px-3 py-3 text-base font-semibold transition-colors active:bg-white/25 disabled:opacity-40 ${className}`}
    >
      {children}
    </button>
  );
}

export function Section({ title, icon, children }: { title: string; icon: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-3xl bg-white/5 p-4 ring-1 ring-white/10">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-bold uppercase tracking-wider text-slate-300">
        {icon} {title}
      </h2>
      {children}
    </section>
  );
}

export const INPUT =
  "w-full rounded-2xl bg-black/40 px-4 py-3 text-base outline-none ring-1 ring-white/15 focus:ring-indigo-400";
export const SELECTED = "!bg-indigo-600 ring-2 ring-indigo-300";
