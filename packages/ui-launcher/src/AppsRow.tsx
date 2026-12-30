import { memo } from "react";
import { FocusRow } from "./CatalogRow";
import { Focusable } from "./Focusable";
import type { AppId } from "./types";

export type LaunchableApp = Exclude<AppId, "launcher" | "steam_game" | "desktop">;

interface AppTile {
  id: LaunchableApp;
  name: string;
  sub: string;
  gradient: string;
  key: string;
}

const APP_TILES: readonly AppTile[] = [
  {
    id: "youtube",
    name: "YouTube TV",
    sub: "Rot · F2",
    gradient: "from-red-600 to-rose-900",
    key: "TILE_YOUTUBE",
  },
  {
    id: "jellyfin",
    name: "Jellyfin",
    sub: "Grün · F3",
    gradient: "from-fuchsia-600 to-indigo-900",
    key: "TILE_JELLYFIN",
  },
  {
    id: "steam",
    name: "Steam",
    sub: "Big Picture",
    gradient: "from-sky-700 to-slate-900",
    key: "TILE_STEAM",
  },
  {
    id: "emulationstation",
    name: "EmulationStation",
    sub: "ES-DE · Retro Gaming",
    gradient: "from-emerald-600 to-teal-950",
    key: "TILE_EMULATIONSTATION",
  },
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
          className={`relative shrink-0 rounded-[1.6rem] bg-gradient-to-br ${tile.gradient}`}
        >
          <div
            className="flex flex-col justify-end p-[1.6rem]"
            style={{ width: `${TILE_WIDTH}rem`, height: `${height}rem` }}
          >
            {(activeApp === tile.id || (activeApp === "steam_game" && tile.id === "steam")) && (
              <span className="absolute right-[1.2rem] top-[1.2rem] flex items-center gap-[0.6rem] rounded-full bg-black/50 px-[1.1rem] py-[0.4rem] text-[1.1rem] font-bold">
                <span className="h-[0.8rem] w-[0.8rem] rounded-full bg-emerald-400" /> AKTIV
              </span>
            )}
            <div className="text-[2.6rem] font-black leading-none">{tile.name}</div>
            <div className="mt-[0.5rem] text-[1.3rem] text-white/80">{tile.sub}</div>
          </div>
        </Focusable>
      )}
    />
  );
});
