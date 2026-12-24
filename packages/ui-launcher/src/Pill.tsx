import type { ReactNode } from "react";

const TONES = {
  ok: "bg-emerald-500/20 text-emerald-200 ring-emerald-400/40",
  warn: "bg-amber-500/20 text-amber-200 ring-amber-400/40",
  off: "bg-white/10 text-slate-300 ring-white/15",
};

export function Pill({ tone, children }: { tone: keyof typeof TONES; children: ReactNode }) {
  return (
    <span
      className={`inline-flex items-center gap-[0.6rem] whitespace-nowrap rounded-full px-[1.2rem] py-[0.55rem] text-[1.25rem] font-semibold ring-2 ${TONES[tone]}`}
    >
      {children}
    </span>
  );
}
