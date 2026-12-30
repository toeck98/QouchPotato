import type { AmbientSettings } from "@qouchpotato/ui-core";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { averageColor, captionOf } from "../src/AmbientScreen";
import App from "../src/App";
import type { SystemState } from "../src/types";
import { installCatalogRoutes, makeItem, makeRow } from "./support/catalog";
import { FakeWebSocket, flushAsync, installDaemonFakes, makeState } from "./support/daemon-fakes";
import { makeSlide } from "./support/photos";

/** Example of https://evanw.github.io/thumbhash/ */
const HASH = "1QcSHQRnh493V4dIh4eXh1h4kJUI";
const OVERLAYS = {
  clock: true,
  date: false,
  location: true,
  taken_at: true,
  album: true,
  now_playing: true,
  map: true,
};
const AMBIENT: AmbientSettings = {
  enabled: true,
  idle_start_minutes: 10,
  only_in_launcher: true,
  tv_standby_after_min: 120,
  slide_duration_s: 12,
  transition: "kenburns",
  transition_ms: 1500,
  portrait_mode: "blur",
  order: "shuffle",
  overlays: OVERLAYS,
  ambilight: "palette",
};

describe("ambient caption", () => {
  const slide = makeSlide("a", {
    album: "Urlaub",
    city: "Dresden",
    country: "Deutschland",
    taken_at: "2019-07-03T23:30:00.000Z",
  });

  it("names album, place and the day at that place", () => {
    expect(captionOf(slide, OVERLAYS, 2026)).toEqual(["Urlaub", "Dresden, Deutschland", "3. Juli 2019"]);
    expect(captionOf({ ...slide, city: null }, OVERLAYS, 2026)[1]).toBe("Deutschland");
  });

  it("says how long ago a memory was", () => {
    expect(captionOf({ ...slide, memory_year: 2019 }, OVERLAYS, 2026)[0]).toBe("Heute vor 7 Jahren");
    expect(captionOf({ ...slide, memory_year: 2025 }, OVERLAYS, 2026)[0]).toBe("Heute vor einem Jahr");
  });

  it("leaves out what is switched off or unknown", () => {
    expect(captionOf(slide, { ...OVERLAYS, album: false, location: false, taken_at: false }, 2026)).toEqual([]);
    expect(captionOf(makeSlide("b"), OVERLAYS, 2026)).toEqual([]);
  });

  it("reads the average colour of the photo", () => {
    const color = averageColor(makeSlide("a", { thumbhash: HASH }));
    expect(color).toHaveLength(3);
    for (const v of color ?? []) expect(Number.isInteger(v) && v >= 0 && v <= 255).toBe(true);
    expect(averageColor(makeSlide("a"))).toBeNull();
    expect(averageColor(makeSlide("a", { thumbhash: "%" }))).toBeNull();
  });
});

describe("Launcher App: screensaver", () => {
  let fakes: ReturnType<typeof installDaemonFakes>;
  let slides = [makeSlide("a")];

  const saver = (active: boolean, since = "2026-12-24T10:00:00.000Z"): Partial<SystemState> => ({
    ambient: { active, reason: active ? "idle" : null, since: active ? since : null, inhibited_by: [] },
  });
  const push = (patch: Partial<SystemState>) =>
    act(async () => FakeWebSocket.last.serverSend({ type: "STATE_UPDATED", payload: makeState(patch) }));
  const key = (k: string, keyCode: number, repeat = false) =>
    fireEvent.keyDown(window, { key: k, code: k, keyCode, repeat });
  const posts = (path: string) => fakes.posts.filter((c) => c.url.endsWith(path)).map((c) => c.body);

  beforeEach(() => {
    slides = [makeSlide("a", { album: "Urlaub", thumbhash: HASH })];
    vi.stubGlobal(
      "Image",
      class {
        src = "";
        decode = () => Promise.resolve();
      },
    );
    fakes = installDaemonFakes(makeState(saver(false)));
    const routes = installCatalogRoutes(fakes);
    routes.settings = { ...routes.settings, ambient: AMBIENT };
    routes.sections = { home: [makeRow("latest", [makeItem("1")])] };
    const base = fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes("/api/v1/photos/playlist")
        ? new Response(JSON.stringify({ ok: true, slides, cursor: null, total: slides.length }))
        : base(input, init),
    );
  });

  async function renderLive() {
    render(<App />);
    await flushAsync();
    FakeWebSocket.last.serverOpen();
    await push(saver(false));
    await screen.findByText("Reihe latest");
  }

  it("covers the launcher with photos and reports their colour", async () => {
    await renderLive();
    expect(screen.queryByTestId("ambient")).toBeNull();
    await push(saver(true));
    expect(await screen.findByTestId("ambient-photo")).toHaveAttribute("src", "/img/v1/a");
    expect(screen.getByTestId("ambient-caption")).toHaveTextContent("Urlaub");
    await waitFor(() => expect(posts("/ambient/color")[0]).toEqual({ color_rgb: averageColor(slides[0]!) }));
  });

  it("keeps the text on the screen when the first photo arrives", async () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    await renderLive();
    await push(saver(true));
    await screen.findByTestId("ambient-photo");
    const text = screen.getByTestId("ambient-caption").parentElement;
    expect(text?.style.transform).toBe("translate(-1.5vw, -1.5vh)");
    random.mockRestore();
  });

  it("shows just the clock without photos", async () => {
    slides = [];
    await renderLive();
    await push(saver(true));
    expect(screen.getByTestId("ambient")).toHaveTextContent(/\d{1,2}:\d{2}/);
    expect(screen.queryByTestId("ambient-photo")).toBeNull();
  });

  it("names the song that is playing", async () => {
    const music = {
      status: "ready",
      state: "playing",
      song_id: null,
      title: "Nachtzug",
      artist: "Die Band",
      album: null,
      artwork_url: null,
      position_sec: 0,
      position_at: null,
      duration_sec: 60,
      volume: 50,
      muted: false,
      shuffle: false,
      repeat: "none",
      source_label: null,
      resume_offer: false,
      error: null,
    } as const;
    await renderLive();
    await push({ ...saver(true), music });
    expect(screen.getByTestId("ambient-music")).toHaveTextContent("NachtzugDie Band");
    await push({ ...saver(true), music: { ...music, state: "paused" } });
    expect(screen.queryByTestId("ambient-music")).toBeNull();
  });

  it("puts a blurred background behind a photo in portrait format", async () => {
    slides = [makeSlide("p", { width: 3000, height: 4000, thumbhash: HASH })];
    await renderLive();
    await push(saver(true));
    expect(await screen.findByTestId("ambient-photo")).toHaveClass("object-contain");
    expect(screen.getByTestId("ambient-blur")).toHaveAttribute("src", expect.stringMatching(/^data:image\/png/));
  });

  const DRESDEN = { city: "Dresden", country: "Deutschland", latitude: 51.05, longitude: 13.74 };

  it("shows where the photo was taken on a map, with the place below it", async () => {
    slides = [makeSlide("a", { album: "Urlaub", ...DRESDEN })];
    await renderLive();
    await push(saver(true));
    const map = await screen.findByTestId("ambient-map");
    expect(map).toHaveTextContent("Dresden, Deutschland");
    const pin = screen.getByTestId("ambient-pin");
    expect(Number(pin.getAttribute("cx"))).toBeCloseTo(193.74);
    expect(Number(pin.getAttribute("cy"))).toBeCloseTo(38.95);
    // The place is not named twice.
    expect(screen.getByTestId("ambient-caption")).toHaveTextContent("Urlaub");
    expect(screen.getByTestId("ambient-caption")).not.toHaveTextContent("Dresden");
    // Follows the pixel shift of the display settings.
    expect(map.parentElement).toHaveClass("qp-hud");
  });

  it.each([
    ["a photo without a position", { ...DRESDEN, latitude: null, longitude: null }, OVERLAYS],
    ["the map switched off", DRESDEN, { ...OVERLAYS, map: false }],
  ])("shows no map for %s", async (_name, patch, overlays) => {
    slides = [makeSlide("a", patch)];
    const routes = installCatalogRoutes(fakes);
    routes.settings = { ...routes.settings, ambient: { ...AMBIENT, overlays } };
    routes.sections = { home: [makeRow("latest", [makeItem("1")])] };
    const base = fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes("/api/v1/photos/playlist")
        ? new Response(JSON.stringify({ ok: true, slides, cursor: null, total: 1 }))
        : base(input, init),
    );
    await renderLive();
    await push(saver(true));
    await screen.findByTestId("ambient-photo");
    expect(screen.queryByTestId("ambient-map")).toBeNull();
    expect(screen.getByTestId("ambient-caption")).toHaveTextContent("Dresden, Deutschland");
  });

  it("ends with the first key, which does nothing else", async () => {
    await renderLive();
    await push(saver(true));
    const focused = document.querySelector(".is-focused");
    key("ArrowDown", 40, true); // Still held from before.
    expect(screen.getByTestId("ambient")).toBeInTheDocument();
    key("ArrowDown", 40);
    expect(screen.queryByTestId("ambient")).toBeNull();
    expect(document.querySelector(".is-focused")).toBe(focused);
    await waitFor(() => expect(posts("/api/v1/ambient")).toEqual([{ action: "stop" }]));
    // An older state may still be on its way; the next screensaver shows again.
    await push(saver(true));
    expect(screen.queryByTestId("ambient")).toBeNull();
    await push(saver(false));
    await push(saver(true, "2026-12-24T11:00:00.000Z"));
    expect(screen.getByTestId("ambient")).toBeInTheDocument();
  });

  it("does not cover a running app", async () => {
    await renderLive();
    await push({ ...saver(true), active_app: "youtube" });
    expect(screen.queryByTestId("ambient")).toBeNull();
  });
});
