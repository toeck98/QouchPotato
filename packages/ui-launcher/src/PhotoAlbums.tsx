import { Check, Image } from "lucide-react";
import type { PhotoAlbum } from "@qouchpotato/ui-core";
import { Focusable } from "./Focusable";

/** The Immich albums; a press adds one to the slideshow or removes it. */
export function PhotoAlbums({ albums, onToggle }: { albums: readonly PhotoAlbum[]; onToggle: (id: string) => void }) {
  return (
    <section aria-label="Alben" className="grid grid-cols-4 gap-[1.4rem] p-[0.6rem]">
      {albums.map(({ id, name, count, selected, cover_url }) => (
        <Focusable
          key={id}
          focusKey={`ALBUM_${id}`}
          onPress={() => onToggle(id)}
          pressed={selected}
          label={`${name}, ${count} Einträge`}
          className="overflow-hidden rounded-[1.2rem] bg-white/5"
        >
          <div className="relative aspect-[3/2] bg-white/5">
            {cover_url ? (
              <img src={cover_url} alt="" loading="lazy" className="h-full w-full object-cover" />
            ) : (
              <Image className="m-auto h-full w-[3rem] text-slate-500" aria-hidden="true" />
            )}
            {selected && (
              <span className="absolute right-[0.8rem] top-[0.8rem] rounded-full bg-indigo-600 p-[0.4rem]">
                <Check className="h-[1.6rem] w-[1.6rem]" aria-hidden="true" />
              </span>
            )}
          </div>
          <div className="px-[1rem] py-[0.8rem]">
            <div className="truncate text-[1.4rem] font-semibold">{name}</div>
            <div className="text-[1.15rem] text-slate-400">{count}</div>
          </div>
        </Focusable>
      ))}
    </section>
  );
}
