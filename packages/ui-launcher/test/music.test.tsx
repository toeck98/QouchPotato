import { setFocus } from "@noriginmedia/norigin-spatial-navigation";
import type { MusicState } from "@qouchpotato/ui-core";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App from "../src/App";
import type { SystemState } from "../src/types";
import { installCatalogRoutes } from "./support/catalog";
import { FakeWebSocket, flushAsync, installDaemonFakes, makeState } from "./support/daemon-fakes";

const music = (patch: Partial<MusicState> = {}): MusicState => ({
  status: "ready",
  state: "playing",
  song_id: "abcdefghijk",
  title: "Nachtzug",
  artist: "Die Band",
  album: "Unterwegs",
  artwork_url: null,
  position_sec: 10,
  position_at: null,
  duration_sec: 60,
  volume: 50,
  muted: false,
  shuffle: false,
  repeat: "none",
  source_label: null,
  resume_offer: false,
  error: null,
  ...patch,
});
const FAVORITE = { kind: "list", id: "PLabc", title: "Meine Playlist", subtitle: "Playlist" };

const PLAYLIST = { kind: "list", id: "PLown", title: "Roadtrip", subtitle: "Playlist • 12 Titel", artwork_url: null };
let playlists: () => Response;

let fakes: ReturnType<typeof installDaemonFakes>;
const posts = (path: string) => fakes.posts.filter((c) => c.url.endsWith(path)).map((c) => c.body);
const push = (patch: Partial<SystemState>) =>
  act(async () => FakeWebSocket.last.serverSend({ type: "STATE_UPDATED", payload: makeState(patch) }));
const press = async (name: string | RegExp) => {
  fireEvent.click(screen.getByRole("button", { name }));
  await flushAsync();
};
const key = (k: string, keyCode: number) => fireEvent.keyDown(window, { key: k, code: k, keyCode });

beforeEach(() => {
  fakes = installDaemonFakes();
  playlists = () => Response.json({ ok: true, items: [PLAYLIST] });
  installCatalogRoutes(fakes);
  const base = fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), "http://localhost").pathname;
    if (path.endsWith("/music/library")) return Response.json({ ok: true, favorites: [FAVORITE], recent: [] });
    if (path.endsWith("/music/playlists")) return playlists();
    if (path.endsWith("/music/search")) {
      return Response.json({ ok: true, items: [{ ...FAVORITE, id: "PLfound", title: "Gefunden", artwork_url: null }] });
    }
    return base(input, init);
  });
});

async function start(state: MusicState | undefined) {
  render(<App />);
  await flushAsync();
  await push(state ? { music: state } : {});
}

describe("mini player", () => {
  it("only shows up with music and never takes the focus", async () => {
    await start(music({ state: "idle", title: null }));
    expect(screen.queryByText("Nachtzug")).toBeNull();
    const before = document.querySelector(".is-focused")?.textContent;
    await push({ music: music() });
    expect(screen.getByRole("button", { name: "Es läuft: Nachtzug" })).toBeInTheDocument();
    expect(document.querySelector(".is-focused")?.textContent).toBe(before);
  });

  it("opens the music, and goes on after an app", async () => {
    await start(music({ state: "paused", resume_offer: true }));
    await press("Musik fortsetzen: Nachtzug");
    expect(posts("/music/transport")).toEqual([{ command: "play" }]);
    await push({ music: music() });
    await press("Es läuft: Nachtzug");
    expect(screen.getByRole("heading", { name: "Musik" })).toBeInTheDocument();
  });
});

describe("play/pause key", () => {
  it("means the music while there is some", async () => {
    await start(music());
    key("MediaPlayPause", 179);
    await flushAsync();
    expect(posts("/music/transport")).toEqual([{ command: "toggle" }]);
    await push({ music: music({ state: "idle", title: null }) });
    key("MediaPlayPause", 179);
    await flushAsync();
    expect(posts("/music/transport")).toHaveLength(1);
  });
});

describe("music page", () => {
  async function open(state: MusicState | undefined) {
    await start(state);
    await press("Musik");
    await flushAsync();
  }

  it("leads through the setup", async () => {
    await open(music({ status: "off", state: "idle", title: null }));
    expect(screen.getByRole("status")).toHaveTextContent("Musik ist ausgeschaltet");
    await press("Einschalten");
    expect(posts("/music/setup")).toEqual([{}]);
    await push({ music: music({ status: "not_installed", state: "idle", title: null }) });
    expect(screen.getByRole("status")).toHaveTextContent("Die Musik-App fehlt");
    await push({ music: music({ status: "starting", state: "idle", title: null }) });
    expect(screen.queryByRole("button", { name: "Erneut versuchen" })).toBeNull();
  });

  it("controls the player", async () => {
    await open(music());
    await press("Pause");
    await press("Nächster Titel");
    await press("Musik lauter");
    await press("Zufällige Reihenfolge");
    await press("Wiederholen: aus");
    expect(posts("/music/transport")).toEqual([{ command: "toggle" }, { command: "next" }]);
    expect(posts("/music/volume")).toEqual([{ volume: 60, muted: false }]);
    expect(posts("/music/mode")).toEqual([{ shuffle: true }, { repeat: "all" }]);
  });

  it("has ten volume levels and silence, one press apart", async () => {
    await open(music({ volume: 0 }));
    const label = () => screen.getByLabelText("Lautstärke der Musik").textContent;
    const labels = [label()];
    const follow = async (name: string) => {
      await press(name);
      const { volume } = posts("/music/volume").at(-1) as { volume: number };
      await push({ music: music({ volume }) });
      labels.push(label());
      return volume;
    };
    for (let level = 1; level <= 10; level++) expect(await follow("Musik lauter")).toBe(level * 10);
    expect(labels).toEqual(["Stumm", ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((l) => `${l} / 10`)]);
    expect(await follow("Musik lauter")).toBe(100);
    for (let level = 9; level >= 0; level--) expect(await follow("Musik leiser")).toBe(level * 10);
    expect(label()).toBe("Stumm");
    expect(await follow("Musik leiser")).toBe(0);
  });

  it("gets louder with every press, also before the state follows", async () => {
    await open(music({ volume: 20 }));
    for (let i = 0; i < 3; i++) await press("Musik lauter");
    expect(posts("/music/volume").map((b) => (b as { volume: number }).volume)).toEqual([30, 40, 50]);
    expect(screen.getByLabelText("Lautstärke der Musik")).toHaveTextContent("5 / 10");
  });

  it("starts favourites and what was found", async () => {
    await open(music());
    await press("Meine Playlist, Playlist");
    fireEvent.change(screen.getByLabelText("Musik suchen"), { target: { value: "gefunden" } });
    fireEvent.keyDown(screen.getByLabelText("Musik suchen"), { key: "Enter" });
    await flushAsync();
    await press("Gefunden, Playlist");
    expect(posts("/music/play")).toMatchObject([{ id: "PLabc" }, { id: "PLfound", title: "Gefunden" }]);
  });

  it("starts a playlist of the account with OK", async () => {
    await open(music());
    await act(async () => {
      await setFocus("PLAYLIST_PLown");
    });
    key("Enter", 13);
    await flushAsync();
    expect(posts("/music/play")).toMatchObject([{ kind: "list", id: "PLown", title: "Roadtrip" }]);
  });

  it("puts matching playlists of the account above the search results", async () => {
    await open(music());
    fireEvent.change(screen.getByLabelText("Musik suchen"), { target: { value: "road" } });
    fireEvent.keyDown(screen.getByLabelText("Musik suchen"), { key: "Enter" });
    await flushAsync();
    const titles = screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
    expect(titles).toEqual(["Deine Playlists", "Suchergebnisse"]);
  });

  it("says when there are no playlists, and loads them again", async () => {
    playlists = () => Response.json({ ok: true, items: [] });
    await open(music());
    expect(screen.getByRole("region", { name: "Playlists" })).toHaveTextContent("liefert hier keine Playlists");
    playlists = () => Response.json({ ok: true, items: [PLAYLIST] });
    await press("Erneut laden");
    expect(screen.getByRole("button", { name: "Roadtrip, Playlist • 12 Titel" })).toBeInTheDocument();
  });

  it("says why playlists are missing", async () => {
    playlists = () =>
      Response.json({ error: "music_unreachable", message: "Die Musik-App antwortet nicht." }, { status: 502 });
    await open(music());
    expect(screen.getByRole("region", { name: "Playlists" })).toHaveTextContent("Die Musik-App antwortet nicht.");
  });

  it("shows why nothing plays", async () => {
    await open(music({ error: "Die Musik-App antwortet nicht." }));
    expect(screen.getByRole("alert")).toHaveTextContent("Die Musik-App antwortet nicht.");
  });

  it("does not break with an older daemon", async () => {
    await open(undefined);
    expect(screen.getByText(/kennt noch keine Musik/)).toBeInTheDocument();
  });
});
