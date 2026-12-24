import { useState } from "react";
import { Check, Images, Play, Square } from "lucide-react";
import {
  controlAmbient,
  type DaemonClient,
  daemonErrorMessage,
  photoStatusLabel,
  useImmich,
} from "@qouchpotato/ui-core";
import type { SystemState } from "./types";
import { Btn, Section } from "./ui";

/** „Bildschirmschoner“ card: starts it on the TV and chooses its albums. Older daemons do not have it. */
export function PhotosSection({ client, state }: { client: DaemonClient; state: SystemState | null }) {
  const { status, albums, error: refused, toggleAlbum } = useImmich(client);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ambient = state?.ambient;
  if (!ambient) return null;
  const connected = status !== null && status.state !== "off";
  const message = error ?? refused;
  const control = (): void => {
    setError(null);
    controlAmbient(client, ambient.active ? "stop" : "start").catch((e: unknown) => setError(daemonErrorMessage(e)));
  };
  return (
    <Section title="Bildschirmschoner" icon={<Images className="h-4 w-4" aria-hidden="true" />}>
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm">
          {connected
            ? photoStatusLabel(status)
            : "Zeigt die Uhrzeit. Fotos kommen dazu, sobald Immich am TV verbunden ist."}
        </p>
        <Btn onPress={control} className="shrink-0 !py-2 text-sm">
          {ambient.active ? (
            <Square className="h-4 w-4" aria-hidden="true" />
          ) : (
            <Play className="h-4 w-4" aria-hidden="true" />
          )}
          {ambient.active ? "Beenden" : "Starten"}
        </Btn>
      </div>
      {albums.length > 0 && (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="mt-2 rounded-full py-1 text-sm font-semibold text-indigo-300"
        >
          {open ? "Alben ausblenden" : "Alben wählen"}
        </button>
      )}
      {open && (
        <ul className="mt-2 flex max-h-80 flex-col gap-1 overflow-y-auto">
          {albums.map(({ id, name, count, selected, cover_url }) => (
            <li key={id}>
              <button
                type="button"
                aria-pressed={selected}
                onClick={() => toggleAlbum(id)}
                className={`flex w-full items-center gap-3 rounded-2xl p-2 text-left text-sm ${selected ? "bg-indigo-600/50" : "bg-white/5"}`}
              >
                {cover_url ? (
                  <img src={cover_url} alt="" loading="lazy" className="h-10 w-14 rounded-lg object-cover" />
                ) : (
                  <span className="h-10 w-14 rounded-lg bg-white/10" />
                )}
                <span className="min-w-0 flex-1 truncate font-semibold">{name}</span>
                <span className="text-xs text-slate-400">{count}</span>
                <Check className={`h-4 w-4 ${selected ? "" : "invisible"}`} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}
      {message && (
        <p role="alert" className="mt-2 text-sm text-rose-300">
          {message}
        </p>
      )}
    </Section>
  );
}
