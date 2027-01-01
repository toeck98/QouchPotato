import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import App from "../src/App";
import type { SystemState } from "../src/types";
import { withBars } from "./support/catalog";
import { FakeWebSocket, flushAsync, installDaemonFakes, makeState } from "./support/daemon-fakes";
import { mockLayout } from "./support/layout";

let fakes: ReturnType<typeof installDaemonFakes>;
let restoreLayout: (() => void) | null = null;

beforeEach(() => {
  fakes = installDaemonFakes();
  fakes.settings = withBars();
});
afterEach(() => {
  restoreLayout?.();
  restoreLayout = null;
});

/** Renders the launcher with an open WebSocket and pushes `state`. */
async function renderLive(state: SystemState = makeState()) {
  const utils = render(<App />);
  await flushAsync();
  FakeWebSocket.last.serverOpen();
  FakeWebSocket.last.serverSend({ type: "STATE_UPDATED", payload: state });
  return utils;
}

const sent = () => FakeWebSocket.last.messages;
const key = (k: string, keyCode?: number) => fireEvent.keyDown(window, { key: k, code: k, keyCode });
/** Status pills carry an aria-label; the ambilight mode buttons are only named by their text. */
const pill = (label: string) => screen.getByLabelText(label);
/** The Ambilight controls are part of the quick settings (yellow key). */
const quickSettings = () => screen.queryByRole("dialog", { name: "Schnelleinstellungen" });
const modeButton = (text: string) => {
  const hit = screen.getAllByRole("button").find((b) => !b.hasAttribute("aria-label") && b.textContent === text);
  if (!hit) throw new Error(`mode button ${text} not found`);
  return hit;
};

describe("Launcher App: UI ready", () => {
  const readyFrames = (ws: FakeWebSocket) => ws.rawSent.filter((s) => s.includes('"UI_READY"')).length;
  const ack = { type: "HELLO_ACK", protocol_version: 2 };

  it("is reported once the page shows the daemon's state, and again after a reconnect", async () => {
    render(<App />);
    await flushAsync();
    const first = FakeWebSocket.last;
    first.serverOpen();
    first.serverSend(ack);
    expect(readyFrames(first)).toBe(0); // connected, but nothing to show yet
    first.serverSend({ type: "SNAPSHOT", seq: 1, state: makeState() });
    await waitFor(() => expect(readyFrames(first)).toBe(1), { timeout: 5000 });

    first.serverClose();
    await waitFor(() => expect(FakeWebSocket.last).not.toBe(first), { timeout: 3000 });
    FakeWebSocket.last.serverOpen();
    FakeWebSocket.last.serverSend(ack);
    expect(readyFrames(FakeWebSocket.last)).toBeGreaterThan(0);
  }, 15_000);
});

describe("Launcher App: status bar", () => {
  it("shows Offline until the WebSocket is open, then Live", async () => {
    render(<App />);
    await flushAsync();
    const status = screen.getByTestId("connection-status"); // („Live“ is also a navigation entry)
    expect(status).toHaveTextContent(/^Offline$/);
    FakeWebSocket.last.serverOpen();
    expect(status).toHaveTextContent(/^Live$/);
    FakeWebSocket.last.serverClose();
    expect(status).toHaveTextContent(/^Offline$/);
  });

  it("renders VPN, CEC and Ambilight status from the daemon state", async () => {
    await renderLive(
      makeState({
        tv_cec_connected: true,
        vpn: { ...makeState().vpn, connected: true, country: "Switzerland", ip: "185.1.2.3" },
        ambilight: { ...makeState().ambilight, enabled: true, brightness: 65, mode: "bias_light" },
      }),
    );
    expect(screen.getByText(/CEC verbunden/)).toBeInTheDocument();
    expect(pill("NordVPN")).toHaveTextContent("Switzerland · 185.1.2.3");
    expect(pill("Ambilight")).toHaveTextContent("An · 65% · Cinema Bias Light");
  });

  it("shows 'Hyperion n/a' when Hyperion is unreachable and 'VPN aus' when disconnected", async () => {
    await renderLive(
      makeState({
        tv_cec_connected: false,
        ambilight: { ...makeState().ambilight, reachable: false },
      }),
    );
    expect(pill("Ambilight")).toHaveTextContent("Hyperion n/a");
    expect(pill("NordVPN")).toHaveTextContent("VPN aus");
    expect(screen.getByText(/CEC getrennt/)).toBeInTheDocument();
  });

  it("marks the active app tile", async () => {
    await renderLive(makeState({ active_app: "jellyfin" }));
    expect(within(screen.getByRole("button", { name: "Jellyfin" })).getByText("AKTIV")).toBeInTheDocument();
    expect(within(screen.getByRole("button", { name: "YouTube TV" })).queryByText("AKTIV")).toBeNull();
  });
});

describe("Launcher App: now playing", () => {
  it("is hidden while idle", async () => {
    await renderLive();
    expect(screen.queryByText("Now Playing")).toBeNull();
  });

  it("shows title, series and formatted progress while playing", async () => {
    const { container } = await renderLive(
      makeState({
        media: {
          state: "playing",
          title: "Ozark",
          artist_or_series: "Staffel 2",
          position_sec: 65.9,
          duration_sec: 2520,
          position_at: null,
          playback_rate: 0,
          source: "smtc",
        },
      }),
    );
    expect(screen.getByText("Now Playing")).toBeInTheDocument();
    expect(screen.getByText("Ozark")).toBeInTheDocument();
    expect(screen.getByText("Staffel 2")).toBeInTheDocument();
    expect(screen.getByText("1:05 / 42:00")).toBeInTheDocument();
    const bar = container.querySelector<HTMLElement>(".bg-indigo-400");
    expect(Number.parseFloat(bar!.style.width)).toBeCloseTo((65.9 / 2520) * 100, 3);
  });

  it("clamps the progress bar and survives unknown durations", async () => {
    const { container } = await renderLive(
      makeState({
        media: {
          state: "paused",
          title: null,
          artist_or_series: null,
          position_sec: 99,
          duration_sec: 0,
          position_at: null,
          playback_rate: 0,
          source: "smtc",
        },
      }),
    );
    expect(screen.getByText("–")).toBeInTheDocument();
    expect(container.querySelector<HTMLElement>(".bg-indigo-400")!.style.width).toBe("0%");
    FakeWebSocket.last.serverSend({
      type: "STATE_UPDATED",
      payload: makeState({
        media: {
          state: "playing",
          title: "x",
          artist_or_series: null,
          position_sec: 500,
          duration_sec: 100,
          position_at: null,
          playback_rate: 0,
          source: "smtc",
        },
      }),
    });
    expect(container.querySelector<HTMLElement>(".bg-indigo-400")!.style.width).toBe("100%");
  });
});

describe("Launcher App: actions", () => {
  it("launches apps from the tiles", async () => {
    await renderLive();
    fireEvent.click(screen.getByRole("button", { name: "YouTube TV" }));
    fireEvent.click(screen.getByRole("button", { name: "Jellyfin" }));
    fireEvent.click(screen.getByRole("button", { name: "Steam" }));
    fireEvent.click(screen.getByRole("button", { name: "EmulationStation" }));
    expect(sent()).toEqual([
      { type: "LAUNCH_APP", payload: { app: "youtube" } },
      { type: "LAUNCH_APP", payload: { app: "jellyfin" } },
      { type: "LAUNCH_APP", payload: { app: "steam" } },
      { type: "LAUNCH_APP", payload: { app: "emulationstation" } },
    ]);
  });

  it("maps the SIMPLINK colour keys F2/F3/F4 (keyboard) to YouTube, Jellyfin and the quick settings", async () => {
    await renderLive(makeState({ ambilight: { ...makeState().ambilight, enabled: true } }));
    key("F2");
    key("F3");
    expect(quickSettings()).toBeNull();
    key("F4");
    expect(quickSettings()).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Ambilight ausschalten" }));
    key("F4");
    expect(quickSettings()).toBeNull();
    expect(sent()).toEqual([
      { type: "LAUNCH_APP", payload: { app: "youtube" } },
      { type: "LAUNCH_APP", payload: { app: "jellyfin" } },
      { type: "AMBILIGHT_ACTION", payload: { enabled: false } },
    ]);
  });

  it("the Ambilight toggle always uses the latest pushed state", async () => {
    await renderLive(makeState({ ambilight: { ...makeState().ambilight, enabled: false } }));
    key("F4");
    fireEvent.click(screen.getByRole("button", { name: "Ambilight einschalten" }));
    FakeWebSocket.last.serverSend({
      type: "STATE_UPDATED",
      payload: makeState({ ambilight: { ...makeState().ambilight, enabled: true } }),
    });
    fireEvent.click(screen.getByRole("button", { name: "Ambilight ausschalten" }));
    fireEvent.click(pill("Ambilight"));
    expect(sent().map((m) => m.payload)).toEqual([{ enabled: true }, { enabled: false }, { enabled: false }]);
  });

  it("switches ambilight modes; 'Effect' keeps the running effect or defaults to Rainbow Swirl", async () => {
    await renderLive(makeState({ ambilight: { ...makeState().ambilight, active_effect: null } }));
    key("F4");
    for (const label of ["Ambilight", "Cinema Bias Light", "Effect", "Off"]) fireEvent.click(modeButton(label));
    FakeWebSocket.last.serverSend({
      type: "STATE_UPDATED",
      payload: makeState({
        ambilight: { ...makeState().ambilight, mode: "effect", active_effect: "Knight Rider" },
      }),
    });
    fireEvent.click(modeButton("Effect"));
    expect(sent().map((m) => m.payload)).toEqual([
      { mode: "ambilight" },
      { mode: "bias_light" },
      { mode: "effect", effect: "Rainbow Swirl" },
      { mode: "off" },
      { mode: "effect", effect: "Knight Rider" },
    ]);
  });

  it.each([
    [80, 90, 70],
    [45, 50, 40],
    [44, 50, 40],
    [47, 50, 40],
    [100, 100, 90],
    [0, 10, 0],
    [5, 10, 0],
    [95, 100, 90],
  ])("brightness %i%%: + steps to %i%%, − steps to %i%% (next multiple of 10)", async (current, up, down) => {
    await renderLive(makeState({ ambilight: { ...makeState().ambilight, brightness: current } }));
    key("F4");
    fireEvent.click(screen.getByRole("button", { name: "Heller" }));
    fireEvent.click(screen.getByRole("button", { name: "Dunkler" }));
    expect(sent().map((m) => m.payload.brightness)).toEqual([up, down]);
  });

  it("puts the TV into standby over REST", async () => {
    await renderLive();
    fireEvent.click(screen.getByRole("button", { name: "TV Standby" }));
    await flushAsync();
    expect(fakes.posts.map((c) => [c.url, c.body])).toEqual([
      ["http://htpc.local:8080/api/v1/system/power", { action: "tv_standby" }],
    ]);
  });
});

describe("Launcher App: NordVPN drawer", () => {
  it("opens with F1 (blue), connects to a country and closes with Escape", async () => {
    await renderLive(
      makeState({
        vpn: {
          ...makeState().vpn,
          connected: true,
          country: "Austria",
          city: "Wien",
          ip: "1.2.3.4",
          isp: "A1",
        },
      }),
    );
    expect(screen.queryByText("Trennen")).toBeNull();
    key("F1");
    const drawer = screen.getByRole("complementary");
    expect(within(drawer).getByText("Verbunden")).toBeInTheDocument();
    expect(within(drawer).getByText("Stadt: Wien")).toBeInTheDocument();
    expect(within(drawer).getByText("aktiv").closest(".focusable")).toHaveTextContent("Austria");

    fireEvent.click(within(drawer).getByText("Switzerland"));
    fireEvent.click(within(drawer).getByText("Trennen"));
    expect(sent()).toEqual([
      { type: "VPN_ACTION", payload: { action: "connect", country: "Switzerland" } },
      { type: "VPN_ACTION", payload: { action: "disconnect" } },
    ]);

    key("Escape");
    expect(screen.queryByRole("complementary")).toBeNull();
  });

  it("F1 toggles the drawer, the close button and Backspace close it", async () => {
    await renderLive();
    key("F1");
    expect(screen.getByRole("complementary")).toBeInTheDocument();
    expect(within(screen.getByRole("complementary")).getByText("Nicht verbunden")).toBeInTheDocument();
    key("F1");
    expect(screen.queryByRole("complementary")).toBeNull();

    fireEvent.click(pill("NordVPN"));
    fireEvent.click(screen.getByRole("button", { name: "Schließen" }));
    expect(screen.queryByRole("complementary")).toBeNull();

    key("F1");
    key("Backspace");
    expect(screen.queryByRole("complementary")).toBeNull();
  });

  it("Escape without an open drawer does nothing", async () => {
    await renderLive();
    key("Escape");
    expect(sent()).toEqual([]);
  });
});

describe("Launcher App: D-pad spatial navigation", () => {
  it("starts on the YouTube tile and moves to Jellyfin with →; OK launches the focused app", async () => {
    // 1920×1080 launcher: header pills top right, tiles in the middle, ambilight controls at the bottom.
    restoreLayout = mockLayout(
      {
        "YouTube TV": { x: 40, y: 200, w: 600, h: 400 },
        Jellyfin: { x: 660, y: 200, w: 600, h: 400 },
        NordVPN: { x: 900, y: 20, w: 200, h: 60 },
        Ambilight: { x: 1120, y: 20, w: 200, h: 60 },
        "TV Standby": { x: 1340, y: 20, w: 200, h: 60 },
      },
      { x: 300, y: 900, w: 80, h: 60 },
    );
    await renderLive();
    const youtube = screen.getByRole("button", { name: "YouTube TV" });
    await waitFor(() => expect(youtube).toHaveClass("is-focused"));

    key("Enter", 13);
    await waitFor(() => expect(sent()).toEqual([{ type: "LAUNCH_APP", payload: { app: "youtube" } }]));

    key("ArrowRight", 39);
    await waitFor(() => expect(screen.getByRole("button", { name: "Jellyfin" })).toHaveClass("is-focused"));
    key("Enter", 13);
    await waitFor(() => expect(sent().at(-1)).toEqual({ type: "LAUNCH_APP", payload: { app: "jellyfin" } }));
  });

  it("returns focus to the VPN pill after closing the drawer", async () => {
    await renderLive();
    key("F1");
    await act(async () => {
      key("Escape");
      await new Promise((r) => setTimeout(r, 10));
    });
    await waitFor(() => expect(pill("NordVPN")).toHaveClass("is-focused"));
  });
});
