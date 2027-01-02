import { getCurrentFocusKey } from "@noriginmedia/norigin-spatial-navigation";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../src/App";
import { ImageLoader } from "../src/imageLoader";
import { LaunchOverlay } from "../src/LaunchOverlay";
import { GAMEPAD_DIRECTION_EVENT } from "../src/useGamepadNavigation";
import { LAUNCH_COVER_MS, LAUNCH_IDLE_MS } from "../src/useLaunchScreen";
import { type CatalogRoutes, installCatalogRoutes, makeItem, makeRow } from "./support/catalog";
import { FakeWebSocket, flushAsync, installDaemonFakes, makeState } from "./support/daemon-fakes";

const BACKDROP = "http://htpc.local:8080/img/backdrop";
const film = makeItem("1", { title: "Nachtfahrt", images: { backdrop: { url: BACKDROP } } });

describe("LaunchOverlay", () => {
  const loaderWith = (image: Partial<HTMLImageElement>) =>
    new ImageLoader({ createImage: () => image as HTMLImageElement });

  it("puts the backdrop in front once it can be painted, with a spinner and the title", async () => {
    const loader = loaderWith({ decode: async () => {} });
    await act(async () => void render(<LaunchOverlay item={film} onBack={() => {}} loader={loader} />));
    expect(screen.getByTestId("launch-backdrop")).toHaveAttribute("src", BACKDROP);
    expect(screen.getByRole("status")).toHaveTextContent("NachtfahrtWird gestartet …");
    expect(document.querySelector(".animate-spin")).toBeInTheDocument();
  });

  it("shows a picture that was loaded before in the very first frame", async () => {
    const loader = loaderWith({ decode: async () => {} });
    await loader.load(BACKDROP);
    render(<LaunchOverlay item={film} onBack={() => {}} loader={loader} />);
    expect(screen.getByTestId("launch-backdrop")).toHaveAttribute("src", BACKDROP);
  });

  it("stays dark without a backdrop, or if it cannot be loaded", async () => {
    const { unmount } = render(<LaunchOverlay item={makeItem("2")} onBack={() => {}} />);
    expect(screen.queryByTestId("launch-backdrop")).toBeNull();
    unmount();
    const broken: Partial<HTMLImageElement> = {
      decode: async () => {
        broken.onerror?.(new Event("error"));
        throw new Error("broken");
      },
    };
    await act(async () => void render(<LaunchOverlay item={film} onBack={() => {}} loader={loaderWith(broken)} />));
    expect(screen.queryByTestId("launch-backdrop")).toBeNull();
    expect(screen.getByText("Wird gestartet …")).toBeInTheDocument();
  });

  it("keeps keys and gamepad away from the menu behind it, Back closes it", () => {
    const onBack = vi.fn();
    const behind = vi.fn();
    window.addEventListener("keydown", behind);
    render(<LaunchOverlay item={film} onBack={onBack} />);
    fireEvent.keyDown(document.body, { key: "ArrowDown" });
    expect(onBack).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onBack).toHaveBeenCalledOnce();
    expect(behind).not.toHaveBeenCalled();
    window.removeEventListener("keydown", behind);
    const direction = new CustomEvent(GAMEPAD_DIRECTION_EVENT, { cancelable: true });
    expect(window.dispatchEvent(direction)).toBe(false);
  });
});

describe("Launcher: loading screen of a title", () => {
  let routes: CatalogRoutes;
  /** Answers the waiting `POST /catalog/play`. */
  let answer: (status: number, body: object) => Promise<void>;

  beforeEach(() => {
    localStorage.clear();
    const fakes = installDaemonFakes();
    routes = installCatalogRoutes(fakes);
    routes.sections.home = [makeRow("films", [film])];
    const base = fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).endsWith("/catalog/play")) return base(input, init);
      return new Promise<Response>((resolve) => {
        answer = async (status, body) => {
          resolve(Response.json(body, { status }));
          await flushAsync();
          await flushAsync();
        };
      });
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  const loading = () => screen.queryByTestId("launch-overlay");
  const app = (active_app: string) =>
    FakeWebSocket.last.serverSend({ type: "STATE_UPDATED", payload: makeState({ active_app } as never) });
  const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  async function start(): Promise<void> {
    render(<App />);
    await flushAsync();
    FakeWebSocket.last.serverOpen();
    FakeWebSocket.last.serverSend({ type: "STATE_UPDATED", payload: makeState() });
    await flushAsync();
    fireEvent.click(await screen.findByRole("button", { name: /^Nachtfahrt/ }));
    await flushAsync();
    expect(loading()).toBeNull();
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: "Abspielen" }));
  }

  it("is there at once, before the daemon has answered", async () => {
    await start();
    expect(loading()).toHaveTextContent("NachtfahrtWird gestartet …");
    await wait(LAUNCH_IDLE_MS * 2);
    expect(loading()).toBeInTheDocument();
  });

  it("stays while the player buffers, and is gone when the launcher is back", async () => {
    await start();
    app("jellyfin");
    await answer(200, { ok: true, started: true });
    await wait(LAUNCH_IDLE_MS * 2);
    expect(loading()).toBeInTheDocument();
    app("launcher");
    expect(loading()).toBeNull();
  });

  it("does not outlast the start of a long film", async () => {
    await start();
    app("jellyfin");
    await answer(200, { ok: true, started: true });
    await wait(LAUNCH_COVER_MS);
    expect(loading()).toBeNull();
  });

  it("goes away by itself if no app takes the screen", async () => {
    await start();
    await answer(200, { ok: true, started: true });
    expect(loading()).toBeInTheDocument();
    await wait(LAUNCH_IDLE_MS);
    expect(loading()).toBeNull();
  });

  it("makes room for an error at once", async () => {
    await start();
    const focus = getCurrentFocusKey();
    await answer(503, { ok: false, error: "player_unavailable", message: "mpv fehlt" });
    expect(loading()).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("Nachtfahrt: mpv fehlt");
    expect(getCurrentFocusKey()).toBe(focus);
  });

  it("makes room for an answer that starts nothing", async () => {
    await start();
    await answer(200, { ok: true, started: false, message: "Jellyfin antwortet nicht." });
    expect(loading()).toBeNull();
    expect(screen.getByTestId("notice-banner")).toHaveTextContent("Jellyfin antwortet nicht.");
  });

  it("closes with Back, which leaves the page behind it alone", async () => {
    await start();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(loading()).toBeNull();
    expect(screen.getByRole("button", { name: "Abspielen" })).toBeInTheDocument();
    await answer(200, { ok: true, started: true });
    expect(loading()).toBeNull();
  });
});
