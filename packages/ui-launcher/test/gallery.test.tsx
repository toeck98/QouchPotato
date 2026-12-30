import { doesFocusableExist, getCurrentFocusKey, setFocus } from "@noriginmedia/norigin-spatial-navigation";
import { DaemonClient, type GalleryPhoto } from "@qouchpotato/ui-core";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../src/App";
import { PhotoGallery } from "../src/PhotoGallery";
import { PhotoViewer, VIEWER_INFO_MS } from "../src/PhotoViewer";
import { GAMEPAD_DIRECTION_EVENT } from "../src/useGamepadNavigation";
import { installCatalogRoutes, makeItem, makeRow } from "./support/catalog";
import { FakeWebSocket, flushAsync, installDaemonFakes, makeState } from "./support/daemon-fakes";
import { mockLayout, type Rect } from "./support/layout";
import { makeSlide } from "./support/photos";

const ALBUM = "00000000-0000-4000-8000-0000000000aa";
const idOf = (n: number): string => `photo-${n}`;
const photo = (n: number, patch: Partial<GalleryPhoto> = {}): GalleryPhoto => ({
  ...makeSlide(idOf(n)),
  thumb_url: `/img/v1/${n}.s`,
  ...patch,
});
const many = (count: number, from = 1): GalleryPhoto[] => Array.from({ length: count }, (_, i) => photo(from + i));

let all: GalleryPhoto[];
let requests: { album: string | null; offset: number }[];
let broken: boolean;
let restoreLayout: () => void;

function stubGallery(): void {
  const base = fetch;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/v1/immich/status") {
      const immich = { state: "ready", server_url: "http://immich.local", version: "2.4.1", photos: 1, error: null };
      return json({ ok: true, immich });
    }
    if (url.pathname === "/api/v1/immich/albums") {
      const album = { id: ALBUM, name: "Urlaub", count: 3, selected: false, cover_url: null };
      return json({ ok: true, albums: [album] });
    }
    if (url.pathname !== "/api/v1/photos/gallery") return base(input, init);
    const album = url.searchParams.get("album");
    const offset = Number(url.searchParams.get("offset"));
    requests.push({ album, offset });
    if (broken)
      return json({ ok: false, error: "unreachable", message: "Der Immich-Server ist nicht erreichbar." }, 502);
    const list = album ? many(3, 501) : all;
    return json({ ok: true, photos: list.slice(offset, offset + 40), offset, total: list.length });
  });
}

beforeEach(() => {
  all = many(100);
  requests = [];
  broken = false;
  // Five tiles in a row.
  const rects: Record<string, Rect> = {};
  for (let i = 0; i < 100; i++) {
    rects[`Foto ${i + 1}`] = { x: (i % 5) * 200, y: 200 + Math.floor(i / 5) * 150, w: 180, h: 130 };
  }
  restoreLayout = mockLayout(rects, { x: 0, y: 0, w: 100, h: 50 });
});
afterEach(() => {
  restoreLayout();
  vi.useRealTimers();
});

const CODES: Record<string, number> = { Enter: 13, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40 };
async function press(key: string) {
  await act(async () => {
    fireEvent.keyDown(window, { key, code: key, keyCode: CODES[key] ?? 0 });
    fireEvent.keyUp(window, { key, code: key, keyCode: CODES[key] ?? 0 });
  });
  await flushAsync();
}
const focusOn = async (key: string) => {
  await waitFor(() => expect(doesFocusableExist(key)).toBe(true));
  await act(async () => {
    await setFocus(key);
  });
};
const tiles = () => within(screen.getByRole("region", { name: "Fotos" })).queryAllByRole("button");
const viewerPhoto = () => within(screen.getByTestId("gallery-viewer")).getByRole("img");

describe("Launcher App: photo gallery", () => {
  async function openGallery() {
    const fakes = installDaemonFakes(makeState());
    const routes = installCatalogRoutes(fakes);
    routes.sections = { home: [makeRow("latest", [makeItem("1")])] };
    stubGallery();
    render(<App />);
    await flushAsync();
    FakeWebSocket.last.serverOpen();
    await screen.findByText("Reihe latest");
    fireEvent.click(screen.getByRole("button", { name: "Fotos" }));
    await screen.findByRole("button", { name: "Galerie" });
    await focusOn("PHOTOS_GALLERY");
    await press("Enter");
    await screen.findByRole("button", { name: "Foto 1" });
  }

  it("moves through the grid, keeping few tiles and reading page by page", async () => {
    await openGallery();
    expect(tiles()).toHaveLength(15);
    expect(requests).toEqual([{ album: null, offset: 0 }]);
    await focusOn(`GALLERY_PHOTO_${idOf(1)}`);
    for (let row = 1; row <= 6; row++) {
      await press("ArrowDown");
      expect(getCurrentFocusKey()).toBe(`GALLERY_PHOTO_${idOf(row * 5 + 1)}`);
      expect(tiles()).toHaveLength(15);
    }
    await press("ArrowRight");
    expect(getCurrentFocusKey()).toBe(`GALLERY_PHOTO_${idOf(32)}`);
    expect(screen.getByRole("dialog", { name: "Galerie" })).toHaveTextContent("32 von 100");
    expect(requests.map((r) => r.offset)).toEqual([0, 40]);
  });

  it("opens a photo, turns the pages and goes back step by step", async () => {
    await openGallery();
    await focusOn(`GALLERY_PHOTO_${idOf(5)}`);
    await press("Enter");
    expect(viewerPhoto()).toHaveAttribute("alt", "Foto 5 von 100");
    await press("ArrowRight");
    await press("ArrowRight");
    expect(viewerPhoto()).toHaveAttribute("src", `/img/v1/${idOf(7)}`);
    await press("ArrowLeft");
    await press("ArrowDown");
    expect(viewerPhoto()).toHaveAttribute("alt", "Foto 6 von 100");
    expect(getCurrentFocusKey()).toBe("GALLERY_VIEWER");

    await press("Escape");
    expect(screen.queryByTestId("gallery-viewer")).toBeNull();
    await waitFor(() => expect(getCurrentFocusKey()).toBe(`GALLERY_PHOTO_${idOf(6)}`));
    await press("Escape");
    expect(screen.queryByRole("dialog", { name: "Galerie" })).toBeNull();
    await waitFor(() => expect(getCurrentFocusKey()).toBe("PHOTOS_GALLERY"));
  });

  it("shows one album instead of all photos", async () => {
    await openGallery();
    await focusOn(`GALLERY_SOURCE_${ALBUM}`);
    await press("Enter");
    await waitFor(() => expect(tiles()).toHaveLength(3));
    expect(requests.at(-1)).toEqual({ album: ALBUM, offset: 0 });
    await focusOn(`GALLERY_PHOTO_${idOf(503)}`);
    await press("Enter");
    // Round and round once everything is there.
    await press("ArrowRight");
    expect(viewerPhoto()).toHaveAttribute("alt", "Foto 1 von 3");
  });
});

describe("PhotoGallery", () => {
  const client = () => new DaemonClient({ baseUrl: "http://htpc.local:8080", token: null });
  async function renderGallery() {
    installDaemonFakes();
    stubGallery();
    render(<PhotoGallery client={client()} slideDurationS={5} onClose={() => {}} />);
    await flushAsync();
    await flushAsync();
  }

  it("says why nothing is shown", async () => {
    broken = true;
    await renderGallery();
    expect(screen.getByRole("alert")).toHaveTextContent("nicht erreichbar");
    expect(tiles()).toHaveLength(0);
  });

  it("says that there are no photos", async () => {
    all = [];
    await renderGallery();
    expect(screen.getByRole("status")).toHaveTextContent("Keine Fotos");
  });

  it("goes from the albums into the grid and back with the D-pad", async () => {
    restoreLayout();
    restoreLayout = mockLayout(
      {
        "Album wählen": { x: 0, y: 100, w: 1000, h: 60 },
        Fotos: { x: 0, y: 200, w: 1000, h: 450 },
        "Foto 1": { x: 0, y: 0, w: 180, h: 130 },
        "Foto 2": { x: 200, y: 0, w: 180, h: 130 },
      },
      { x: 0, y: 0, w: 100, h: 50 },
    );
    all = many(2);
    await renderGallery();
    await waitFor(() => expect(getCurrentFocusKey()).toBe("GALLERY_SOURCE_all"));
    await press("ArrowDown");
    expect(getCurrentFocusKey()).toBe(`GALLERY_PHOTO_${idOf(1)}`);
    await press("ArrowUp");
    expect(getCurrentFocusKey()).toBe("GALLERY_SOURCE_all");
  });

  it("asks again for a thumbnail that was refused", async () => {
    all = many(1);
    await renderGallery();
    const thumbnail = () => tiles()[0]?.querySelector("img");
    const before = thumbnail();
    vi.useFakeTimers();
    fireEvent.error(before as HTMLImageElement);
    act(() => vi.advanceTimersByTime(5000));
    expect(thumbnail()).not.toBe(before);
    expect(thumbnail()).toHaveAttribute("src", "/img/v1/1.s");
  });
});

describe("PhotoViewer", () => {
  const photos = [
    photo(1, { city: "Dresden", country: "Deutschland", taken_at: "2019-07-03T23:30:00.000Z", album: "Urlaub" }),
    photo(2),
  ];
  const onIndex = vi.fn();
  const onMore = vi.fn();
  const view = (index: number, total = 2, covered = false) => (
    <PhotoViewer
      photos={photos}
      index={index}
      total={total}
      slideDurationS={5}
      onIndex={onIndex}
      onMore={onMore}
      covered={covered}
    />
  );
  const direction = (detail: string) =>
    window.dispatchEvent(new CustomEvent(GAMEPAD_DIRECTION_EVENT, { detail, cancelable: true }));

  beforeEach(() => {
    onIndex.mockClear();
    onMore.mockClear();
    vi.useFakeTimers();
  });

  it("describes the photo for a moment", () => {
    render(view(0));
    const info = screen.getByTestId("gallery-info");
    expect(info).toHaveTextContent("3. Juli 2019Dresden, DeutschlandUrlaub");
    expect(info).toHaveAttribute("aria-hidden", "false");
    act(() => vi.advanceTimersByTime(VIEWER_INFO_MS));
    expect(info).toHaveAttribute("aria-hidden", "true");
  });

  it("runs a slideshow from here, counting once the photo is there", async () => {
    const { rerender } = render(view(0));
    fireEvent.click(screen.getByTestId("gallery-viewer"));
    expect(screen.getByTestId("gallery-info")).toHaveTextContent("Diashow läuft");
    act(() => vi.advanceTimersByTime(20_000));
    expect(onIndex).not.toHaveBeenCalled();
    fireEvent.load(viewerPhoto());
    act(() => vi.advanceTimersByTime(5000));
    expect(onIndex).toHaveBeenLastCalledWith(1);
    rerender(view(1));
    fireEvent.load(viewerPhoto());
    act(() => vi.advanceTimersByTime(5000));
    expect(onIndex).toHaveBeenLastCalledWith(0);
    onIndex.mockClear();
    fireEvent.click(screen.getByTestId("gallery-viewer"));
    act(() => vi.advanceTimersByTime(20_000));
    expect(onIndex).not.toHaveBeenCalled();
  });

  it("turns the pages with a gamepad", async () => {
    render(view(0));
    await act(async () => {});
    let kept = true;
    act(() => {
      kept = direction("right");
    });
    expect(kept).toBe(false);
    expect(onIndex).toHaveBeenCalledWith(1);
  });

  it("does not jump past a page that is not there yet", async () => {
    render(view(1, 80));
    await act(async () => {});
    act(() => {
      direction("right");
    });
    expect(onIndex).not.toHaveBeenCalled();
    expect(onMore).toHaveBeenCalledOnce();
  });

  it("keeps trying while the slideshow waits for a page", () => {
    render(view(1, 80));
    fireEvent.click(screen.getByTestId("gallery-viewer"));
    fireEvent.load(viewerPhoto());
    act(() => vi.advanceTimersByTime(5000));
    act(() => vi.advanceTimersByTime(5000));
    expect(onMore).toHaveBeenCalledTimes(2);
    expect(onIndex).not.toHaveBeenCalled();
  });

  it("stops the slideshow under the screensaver", () => {
    const { rerender } = render(view(0));
    fireEvent.click(screen.getByTestId("gallery-viewer"));
    fireEvent.load(viewerPhoto());
    rerender(view(0, 2, true));
    act(() => vi.advanceTimersByTime(20_000));
    expect(onIndex).not.toHaveBeenCalled();
    expect(screen.getByTestId("gallery-info")).toHaveTextContent("Angehalten");
  });
});
