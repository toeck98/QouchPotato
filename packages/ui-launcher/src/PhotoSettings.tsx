import { useState } from "react";
import { type DaemonClient, photoStatusLabel, useImmich, type UseSettings } from "@qouchpotato/ui-core";
import { Focusable } from "./Focusable";
import { PhotoAlbums } from "./PhotoAlbums";
import { Choice, ON_OFF, SettingRow, SettingsMissing, TextField } from "./settings-ui";

const BUTTON = "rounded-[1rem] px-[1.2rem] py-[0.7rem] text-[1.3rem] font-semibold";

/** „Fotos“ tab of the settings: the Immich server and what is shown of it. */
export function PhotoSettings({ client, store }: { client: DaemonClient; store: UseSettings }) {
  const immich = useImmich(client);
  const [url, setUrl] = useState("");
  const [key, setKey] = useState("");
  const [asking, setAsking] = useState(false);
  const { status, busy, error } = immich;
  const settings = store.settings?.immich;
  if (!settings || !status) return <SettingsMissing store={store} />;

  const ready = url.trim() !== "" && key.trim() !== "" && !busy;
  const connect = (): void => {
    if (!ready) return;
    void immich.connect({ server_url: url.trim(), api_key: key.trim() }).then((ok) => {
      if (!ok) return;
      setKey("");
      // The memories switch and the albums belong to the settings as well.
      store.refresh();
    });
  };
  const disconnect = (): void => {
    setAsking(false);
    void immich.disconnect().then(store.refresh);
  };
  const connected = status.state !== "off";
  return (
    <>
      {connected ? (
        <SettingRow title="Immich" description={`${status.server_url} · ${photoStatusLabel(status)}`}>
          <Focusable
            focusKey="SET_PHOTO_DISCONNECT"
            onPress={() => (asking ? disconnect() : setAsking(true))}
            className={`${BUTTON} ${asking ? "bg-red-800/80" : "bg-white/10"}`}
          >
            {asking ? "Wirklich trennen?" : "Trennen"}
          </Focusable>
        </SettingRow>
      ) : (
        <>
          <SettingRow title="Immich-Server" description="Adresse deines Immich-Servers.">
            <TextField
              focusKey="SET_PHOTO_URL"
              label="Server-Adresse"
              value={url}
              onChange={setUrl}
              onSubmit={connect}
              placeholder="http://192.168.1.20:2283"
            />
          </SettingRow>
          <SettingRow
            title="API-Schlüssel"
            description="In Immich unter Kontoeinstellungen → API-Schlüssel. Rechte: album.read, asset.read, asset.view, memory.read."
          >
            <TextField
              focusKey="SET_PHOTO_KEY"
              label="API-Schlüssel"
              value={key}
              onChange={setKey}
              onSubmit={connect}
              secret="key"
            />
            <Focusable
              focusKey="SET_PHOTO_CONNECT"
              onPress={connect}
              disabled={!ready}
              className={`${BUTTON} bg-white/10`}
            >
              {busy ? "Verbinde …" : "Verbinden"}
            </Focusable>
          </SettingRow>
        </>
      )}
      {error && (
        <p role="alert" className="px-[1.8rem] text-[1.4rem] text-rose-300">
          {error}
        </p>
      )}
      {connected && (
        <>
          <SettingRow title="Erinnerungen" description="Fotos, die an diesem Tag vor Jahren entstanden sind.">
            <Choice
              name="SET_PHOTO_MEMORIES"
              value={settings.memories_enabled ? "on" : "off"}
              options={ON_OFF}
              onChange={(value) => {
                void store.save({ immich: { memories_enabled: value === "on" } });
              }}
            />
          </SettingRow>
          <PhotoAlbums albums={immich.albums} onToggle={immich.toggleAlbum} />
        </>
      )}
    </>
  );
}
