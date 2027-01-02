import { memo } from "react";
import { FocusRow } from "./CatalogRow";
import { Focusable } from "./Focusable";
import type { AppId } from "./types";

export type LaunchableApp = Exclude<AppId, "launcher" | "steam_game" | "desktop">;

interface AppTile {
  id: LaunchableApp;
  name: string;
  /** A calm colour on which the logo (`public/apps/<id>.svg`) stands out. */
  background: string;
  key: string;
}

const APP_TILES: readonly AppTile[] = [
  { id: "youtube", name: "YouTube TV", background: "bg-[#c4001a]", key: "TILE_YOUTUBE" },
  { id: "jellyfin", name: "Jellyfin", background: "bg-[#141a30]", key: "TILE_JELLYFIN" },
  { id: "steam", name: "Steam", background: "bg-[#1b2838]", key: "TILE_STEAM" },
  { id: "emulationstation", name: "EmulationStation", background: "bg-[#26272f]", key: "TILE_EMULATIONSTATION" },
  { id: "moonlight", name: "Moonlight", background: "bg-[#1f3246]", key: "TILE_MOONLIGHT" },
];

export const APPS_ROW_KEY = "ROW_APPS";
const TILE_WIDTH = 25.5;
/** Lower tiles leave room for the hero and the catalog rows; without a catalog the apps are the main content. */
export const appTileHeight = (compact: boolean): number => (compact ? 11 : 20);

export interface AppsRowProps {
  activeApp: AppId | undefined;
  compact: boolean;
  onLaunch: (app: LaunchableApp) => void;
  onRowFocus: () => void;
}

/** The installed apps as the first row of „Start“. */
export const AppsRow = memo(function AppsRow({ activeApp, compact, onLaunch, onRowFocus }: AppsRowProps) {
  const height = appTileHeight(compact);
  return (
    <FocusRow
      rowKey={APPS_ROW_KEY}
      title="Apps"
      items={APP_TILES}
      idOf={(tile) => tile.id}
      cardWidth={TILE_WIDTH}
      cardHeight={height}
      onItemFocus={onRowFocus}
      renderCard={(tile, onFocus) => (
        <Focusable
          key={tile.id}
          focusKey={tile.key}
          onPress={() => onLaunch(tile.id)}
          onFocus={onFocus}
          label={tile.name}
          className={`relative shrink-0 rounded-[1.6rem] ${tile.background}`}
        >
          <div
            className="flex items-center justify-center"
            style={{ width: `${TILE_WIDTH}rem`, height: `${height}rem` }}
          >
            {(activeApp === tile.id || (activeApp === "steam_game" && tile.id === "steam")) && (
              <span className="absolute right-[1.2rem] top-[1.2rem] flex items-center gap-[0.6rem] rounded-full bg-black/50 px-[1.1rem] py-[0.4rem] text-[1.1rem] font-bold">
                <span className="h-[0.8rem] w-[0.8rem] rounded-full bg-emerald-400" /> AKTIV
              </span>
            )}
            {/* The tile is named by its `label`; the logo is decoration. */}
            <img alt="" src={`/apps/${tile.id}.svg`} className="qp-app-logo h-1/2 w-1/2 object-contain" />
          </div>
        </Focusable>
      )}
    />
  );
});
