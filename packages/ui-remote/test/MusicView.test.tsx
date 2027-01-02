import { DaemonClient, type MusicState } from "@qouchpotato/ui-core";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MusicView } from "../src/MusicView";
import { flushAsync } from "./support/daemon-fakes";

const STATE: MusicState = {
  status: "ready",
  state: "paused",
  song_id: "abcdefghijk",
  title: "Nachtzug",
  artist: "Die Band",
  album: null,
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
};
let calls: { path: string; body: any }[];
beforeEach(() => {
  calls = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname.replace("/api/v1/music/", "");
    if (init?.method && init.method !== "GET") calls.push({ path, body: JSON.parse(String(init.body)) });
    return Response.json({ ok: true, favorites: [], recent: [], items: [] });
  });
});
async function open(music: MusicState | undefined) {
  const client = new DaemonClient({ baseUrl: "http://htpc.local:8080", token: null });
  render(<MusicView client={client} music={music} />);
  await flushAsync();
}
const press = async (name: string) => {
  await act(async () => void fireEvent.click(screen.getByRole("button", { name })));
  await flushAsync();
};

describe("Remote: music", () => {
  it("controls the player and keeps the song", async () => {
    await open(STATE);
    await press("Abspielen");
    await press("Titel als Favorit");
    expect(calls).toMatchObject([
      { path: "transport", body: { command: "toggle" } },
      { path: "favorites", body: { favorites: [{ id: "abcdefghijk", title: "Nachtzug", subtitle: "Die Band" }] } },
    ]);
  });

  it("sends the volume once the finger rests", async () => {
    vi.useFakeTimers();
    try {
      const client = new DaemonClient({ baseUrl: "http://htpc.local:8080", token: null });
      render(<MusicView client={client} music={STATE} />);
      const slider = screen.getByLabelText("Lautstärke der Musik");
      // Ten levels, like at the TV.
      expect([slider.getAttribute("min"), slider.getAttribute("max")]).toEqual(["0", "10"]);
      expect(slider).toHaveValue("5");
      expect(screen.getByText("5 / 10")).toBeInTheDocument();
      for (const value of [4, 6, 7]) fireEvent.change(slider, { target: { value: String(value) } });
      expect(calls).toEqual([]);
      await act(() => vi.advanceTimersByTimeAsync(300));
      expect(calls).toEqual([{ path: "volume", body: { volume: 70, muted: false } }]);
      expect(slider).toHaveValue("7");
      expect(screen.getByText("7 / 10")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("plays a pasted link", async () => {
    await open(STATE);
    fireEvent.change(screen.getByLabelText("Musik suchen"), {
      target: { value: "https://music.youtube.com/watch?v=abcdefghijk" },
    });
    await press("Suchen");
    expect(calls).toEqual([{ path: "play", body: { kind: "song", id: "abcdefghijk" } }]);
  });

  it("points to the TV for the setup", async () => {
    await open({ ...STATE, status: "setup" });
    expect(screen.getByText(/am TV unter „Musik“/)).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });
});
