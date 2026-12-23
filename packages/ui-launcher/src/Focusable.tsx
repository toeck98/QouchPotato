import type { ReactNode } from "react";
import { useFocusable } from "@noriginmedia/norigin-spatial-navigation";

interface FocusableProps {
  focusKey?: string;
  onPress?: () => void;
  className?: string;
  children: ReactNode;
  label?: string;
  /** Stays focusable (D-pad can still reach and read it) but ignores Enter / click. */
  disabled?: boolean;
}

/** D-Pad focusable element: Enter / click triggers `onPress`, focus draws a large TV-distance ring. */
export function Focusable({ focusKey, onPress, className = "", children, label, disabled = false }: FocusableProps) {
  const { ref, focused } = useFocusable<object, HTMLDivElement>({
    focusKey,
    onEnterPress: () => {
      if (!disabled) onPress?.();
    },
  });
  return (
    // biome-ignore lint/a11y/useSemanticElements lint/a11y/useFocusableInteractive lint/a11y/useKeyWithClickEvents: focus and Enter are driven by norigin spatial navigation (D-pad), not the DOM
    <div
      ref={ref}
      role="button"
      aria-label={label}
      aria-disabled={disabled || undefined}
      onClick={disabled ? undefined : onPress}
      className={`focusable ${focused ? "is-focused" : ""} ${disabled ? "opacity-40" : ""} ${className}`}
    >
      {children}
    </div>
  );
}
