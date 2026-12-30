import { type ReactNode, useState } from "react";

export interface AccountAvatarProps {
  url: string | undefined;
  color?: string | undefined;
  /** Shown without a picture, or if it cannot be loaded. */
  children: ReactNode;
  /** Name of the picture; empty where the name is written next to it. */
  alt?: string;
  title?: string;
  /** Size, ring and text style of the circle. */
  className: string;
}

/** Round avatar: the account's picture, else the initials on its colour. */
export function AccountAvatar({ url, color, children, alt = "", title, className }: AccountAvatarProps) {
  // Remembered per URL, so a renewed one is tried again.
  const [failed, setFailed] = useState<string | null>(null);
  return (
    <span
      title={title}
      aria-hidden={alt ? undefined : true}
      className={`flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-slate-700 ${className}`}
      style={color ? { backgroundColor: color } : undefined}
    >
      {url && url !== failed ? (
        <img src={url} alt={alt} className="h-full w-full object-cover" onError={() => setFailed(url)} />
      ) : (
        children
      )}
    </span>
  );
}
