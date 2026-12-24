import type { ReactNode } from "react";
import { useFocusable } from "@noriginmedia/norigin-spatial-navigation";

interface FocusableProps {
  focusKey?: string;
  onPress?: () => void;
  /** The element received the D-pad focus. */
  onFocus?: () => void;
  className?: string;
  children: ReactNode;
  label?: string;
  /** Stays focusable (D-pad can still reach and read it) but ignores Enter / click. */
  disabled?: boolean;
  /** Entry of the page that is currently shown (`aria-current`). */
  current?: boolean;
  /** State of a toggle / the selected choice (`aria-pressed`). */
  pressed?: boolean;
}

/** D-Pad focusable element: Enter / click triggers `onPress`, focus draws a large TV-distance ring. */
export function Focusable({
  focusKey,
  onPress,
  onFocus,
  className = "",
  children,
  label,
  disabled = false,
  current,
  pressed,
}: FocusableProps) {
  const { ref, focused } = useFocusable<object, HTMLDivElement>({
    focusKey,
    onEnterPress: () => {
      if (!disabled) onPress?.();
    },
    onFocus: () => {
      // Long pages (settings, system) scroll with the focus; clipped rows move by transform and are not affected.
      ref.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      onFocus?.();
    },
  });
  return (
    // biome-ignore lint/a11y/useSemanticElements lint/a11y/useFocusableInteractive lint/a11y/useKeyWithClickEvents: focus and Enter are driven by norigin spatial navigation (D-pad), not the DOM
    <div
      ref={ref}
      role="button"
      aria-label={label}
      aria-disabled={disabled || undefined}
      aria-current={current ? "page" : undefined}
      aria-pressed={pressed}
      onClick={disabled ? undefined : onPress}
      className={`focusable ${focused ? "is-focused" : ""} ${disabled ? "opacity-40" : ""} ${className}`}
    >
      {children}
    </div>
  );
}
