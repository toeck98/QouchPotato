import { FocusContext, useFocusable } from "@noriginmedia/norigin-spatial-navigation";
import { Image, LayoutGrid } from "lucide-react";
import { type DaemonClient, photoStatusLabel, useImmich } from "@qouchpotato/ui-core";
import { Focusable } from "./Focusable";
import { PhotoAlbums } from "./PhotoAlbums";
import type { SettingsTab } from "./SettingsPage";
import { StartAmbientButton } from "./StartAmbientButton";

/** „Fotos“ section: starts the slideshow, opens the gallery and chooses the albums of the slideshow. */
export function PhotosPage({
  client,
  onOpenSettings,
  onOpenGallery,
}: {
  client: DaemonClient;
  onOpenSettings: (tab: SettingsTab) => void;
  onOpenGallery: () => void;
}) {
  const { status, albums, error, toggleAlbum } = useImmich(client);
  const { ref, focusKey } = useFocusable<object, HTMLElement>({ focusKey: "PAGE" });
  const connected = status !== null && status.state !== "off";
  return (
    <FocusContext.Provider value={focusKey}>
      <main ref={ref} className="qp-page-x relative z-10 flex min-h-0 flex-1 flex-col gap-[1.4rem]">
        <div className="flex items-center gap-[1.2rem]">
          <div className="mr-auto">
            <h1 className="text-[2.8rem] font-black">Fotos</h1>
            <p className="text-[1.5rem] text-slate-300" role="status">
              {connected
                ? photoStatusLabel(status)
                : status && "Verbinde deinen Immich-Server, dann erscheinen hier deine Alben."}
            </p>
          </div>
          <StartAmbientButton client={client} focusKey="PHOTOS_START" label="Diashow starten" />
          {connected && (
            <Focusable
              focusKey="PHOTOS_GALLERY"
              onPress={onOpenGallery}
              className="flex items-center gap-[0.6rem] rounded-[1rem] bg-white/10 px-[1.2rem] py-[0.7rem] text-[1.3rem] font-semibold"
            >
              <LayoutGrid className="h-[1.5rem] w-[1.5rem]" aria-hidden="true" /> Galerie
            </Focusable>
          )}
          <Focusable
            focusKey="PHOTOS_SETTINGS"
            onPress={() => onOpenSettings(connected ? "ambient" : "photos")}
            className="flex items-center gap-[0.6rem] rounded-[1rem] bg-white/10 px-[1.2rem] py-[0.7rem] text-[1.3rem] font-semibold"
          >
            <Image className="h-[1.5rem] w-[1.5rem]" aria-hidden="true" />
            {connected ? "Diashow anpassen" : "Immich verbinden"}
          </Focusable>
        </div>
        {error && (
          <p role="alert" className="text-[1.4rem] text-rose-300">
            {error}
          </p>
        )}
        <div className="min-h-0 flex-1 overflow-y-auto">
          <PhotoAlbums albums={albums} onToggle={toggleAlbum} />
        </div>
      </main>
    </FocusContext.Provider>
  );
}
