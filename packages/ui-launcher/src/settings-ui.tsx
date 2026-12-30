import { type ReactNode, useRef } from "react";
import { Minus, Plus } from "lucide-react";
import type { UseSettings } from "@qouchpotato/ui-core";
import { Focusable } from "./Focusable";

/** Controls of the settings pages. */

export function SettingRow({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <section
      aria-label={title}
      className="flex items-center justify-between gap-[2rem] rounded-[1.4rem] bg-white/5 px-[1.8rem] py-[1.1rem] ring-1 ring-white/10"
    >
      <div className="min-w-0">
        <h3 className="text-[1.5rem] font-bold">{title}</h3>
        {description && <p className="text-[1.15rem] leading-snug text-slate-400">{description}</p>}
      </div>
      <div className="flex shrink-0 items-center gap-[0.8rem]">{children}</div>
    </section>
  );
}

export function Choice<T extends string>({
  name,
  value,
  selected,
  options,
  onChange,
}: {
  /** Prefix of the focus keys. */
  name: string;
  value?: T;
  /** Instead of `value`: any number of options can be on, `onChange` gets the one that was pressed. */
  selected?: readonly T[];
  options: readonly { id: T; label: string }[];
  onChange: (value: T) => void;
}) {
  return options.map(({ id, label }) => {
    const on = selected ? selected.includes(id) : id === value;
    return (
      <Focusable
        key={id}
        focusKey={`${name}_${id}`}
        onPress={() => {
          if (selected || !on) onChange(id);
        }}
        pressed={on}
        className={`rounded-[1rem] px-[1.2rem] py-[0.7rem] text-[1.3rem] font-semibold ${on ? "bg-indigo-600/60" : "bg-white/10"}`}
      >
        {label}
      </Focusable>
    );
  });
}

export function Stepper({
  name,
  label,
  value,
  unit,
  min,
  max,
  step = 1,
  onChange,
}: {
  name: string;
  label: string;
  value: number;
  unit: string;
  min: number;
  max: number;
  step?: number;
  onChange: (value: number) => void;
}) {
  const change = (delta: number): void => {
    const next = Math.min(max, Math.max(min, value + delta));
    if (next !== value) onChange(next);
  };
  const button = "rounded-[1rem] bg-white/10 p-[0.7rem]";
  return (
    <>
      <Focusable
        focusKey={`${name}_DOWN`}
        onPress={() => change(-step)}
        label={`${label} verringern`}
        className={button}
      >
        <Minus className="h-[1.6rem] w-[1.6rem]" />
      </Focusable>
      <output aria-label={label} className="w-[7rem] text-center text-[1.5rem] font-bold tabular-nums">
        {value} {unit}
      </output>
      <Focusable focusKey={`${name}_UP`} onPress={() => change(step)} label={`${label} erhöhen`} className={button}>
        <Plus className="h-[1.6rem] w-[1.6rem]" />
      </Focusable>
    </>
  );
}

export const ON_OFF = [
  { id: "on", label: "An" },
  { id: "off", label: "Aus" },
] as const;

/**
 * A text input reachable with the D-pad: OK moves the cursor into it. Keys typed there must not steer the launcher;
 * up / down leave the field.
 */
export function TextField({
  focusKey,
  label,
  value,
  onChange,
  onSubmit,
  secret,
  placeholder,
}: {
  focusKey: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  /** Hidden text: a PIN or a key. */
  secret?: "pin" | "key";
  placeholder?: string;
}) {
  const ref = useRef<HTMLInputElement>(null);
  return (
    <Focusable focusKey={focusKey} onPress={() => ref.current?.focus()} label={`${label} bearbeiten`}>
      <input
        ref={ref}
        aria-label={label}
        type={secret ? "password" : "text"}
        inputMode={secret === "pin" ? "numeric" : "url"}
        autoComplete="off"
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "ArrowUp" || e.key === "ArrowDown") {
            e.currentTarget.blur();
            return;
          }
          e.stopPropagation();
          if (e.key === "Enter") onSubmit();
          // Also BACK of the TV remote, so that it does not get stuck in the field.
          if (["Enter", "Escape", "BrowserBack", "GoBack"].includes(e.key)) e.currentTarget.blur();
        }}
        className="w-[30rem] rounded-[1rem] bg-black/40 px-[1.2rem] py-[0.7rem] text-[1.3rem]"
      />
    </Focusable>
  );
}

/** Instead of the rows until the settings are there. */
export function SettingsMissing({ store }: { store: UseSettings }) {
  return (
    <p className="text-[1.5rem] text-slate-400">
      {store.loading ? "Einstellungen werden geladen …" : "Einstellungen konnten nicht geladen werden."}
    </p>
  );
}
