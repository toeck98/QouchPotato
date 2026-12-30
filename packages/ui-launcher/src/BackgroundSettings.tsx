import { useEffect, useState } from "react";
import {
  type BackgroundsResponse,
  type DaemonClient,
  daemonErrorMessage,
  fetchBackgrounds,
  type UiSettings,
  type UseSettings,
  uiSettingsOf,
} from "@qouchpotato/ui-core";
import { Focusable } from "./Focusable";
import { Choice, SettingRow } from "./settings-ui";

const MODES = [
  { id: "default", label: "Dunkel" },
  { id: "static", label: "Eigenes Bild" },
  { id: "immich", label: "Immich-Diashow" },
] as const;

/** The pictures of the daemon's background folder, to pick one. */
function Pictures({
  client,
  selected,
  onSelect,
}: {
  client: DaemonClient;
  selected: string;
  onSelect: (name: string) => void;
}) {
  const [list, setList] = useState<BackgroundsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    fetchBackgrounds(client).then(
      (answer) => current && setList(answer),
      (e: unknown) => current && setError(daemonErrorMessage(e)),
    );
    return () => {
      current = false;
    };
  }, [client]);

  const images = list?.images ?? [];
  const missing = list !== null && selected !== "" && !images.some((i) => i.name === selected);
  return (
    <section aria-label="Bild" className="rounded-[1.4rem] bg-white/5 px-[1.8rem] py-[1.1rem] ring-1 ring-white/10">
      <div className="flex items-center justify-between gap-[2rem]">
        <div className="min-w-0">
          <h3 className="text-[1.5rem] font-bold">Bild</h3>
          <p className="break-all text-[1.15rem] leading-snug text-slate-400">
            {list?.directory
              ? `JPEG, PNG, WebP oder AVIF (höchstens 10 MB) in diesen Ordner legen: ${list.directory}`
              : "Bilder werden gelesen …"}
          </p>
          {missing && <p className="text-[1.15rem] text-amber-300">„{selected}“ ist nicht mehr da.</p>}
          {error && (
            <p role="alert" className="text-[1.15rem] text-rose-300">
              {error}
            </p>
          )}
        </div>
        {selected && (
          <Focusable
            focusKey="SET_BACKGROUND_RESET"
            onPress={() => onSelect("")}
            className="shrink-0 rounded-[1rem] bg-white/10 px-[1.2rem] py-[0.7rem] text-[1.3rem] font-semibold"
          >
            Zurücksetzen
          </Focusable>
        )}
      </div>
      {images.length > 0 && (
        <div className="mt-[1rem] grid grid-cols-4 gap-[1rem]">
          {images.map(({ name, url }) => (
            <Focusable
              key={name}
              focusKey={`SET_BACKGROUND_${name}`}
              onPress={() => onSelect(name)}
              pressed={name === selected}
              className={`min-w-0 rounded-[1rem] p-[0.5rem] ${name === selected ? "bg-indigo-600/60" : "bg-white/10"}`}
            >
              <img src={url} alt="" loading="lazy" className="aspect-video w-full rounded-[0.6rem] object-cover" />
              <span className="mt-[0.4rem] block truncate text-[1.1rem]">{name}</span>
            </Focusable>
          ))}
        </div>
      )}
    </section>
  );
}

/** What the launcher shows while no title is selected. */
export function BackgroundSettings({ client, store }: { client: DaemonClient; store: UseSettings }) {
  const ui = uiSettingsOf(store.settings);
  const save = (patch: Partial<UiSettings>): void => void store.save({ ui: patch });
  const noImmich = ui.idle_background === "immich" && !store.settings?.immich?.enabled;
  return (
    <>
      <SettingRow
        title="Hintergrund"
        description={
          noImmich
            ? "Immich ist nicht verbunden (Tab „Fotos“). Bis dahin bleibt der Hintergrund dunkel."
            : "Zu sehen, solange kein Titel ausgewählt ist."
        }
      >
        <Choice
          name="SET_BACKGROUND"
          value={ui.idle_background}
          options={MODES}
          onChange={(idle_background) => save({ idle_background })}
        />
      </SettingRow>
      {ui.idle_background === "static" && (
        <Pictures
          client={client}
          selected={ui.idle_background_image}
          onSelect={(idle_background_image) => save({ idle_background_image })}
        />
      )}
    </>
  );
}
