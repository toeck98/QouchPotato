import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../src/App";
import type { SystemState } from "../src/types";
import { FakeWebSocket, flushAsync, installDaemonFakes, makeState } from "./support/daemon-fakes";

let fakes: ReturnType<typeof installDaemonFakes>;
beforeEach(() => {
  fakes = installDaemonFakes();
});
afterEach(() => {
  vi.useRealTimers();
});

async function renderLive(state: SystemState = makeState()) {
  const utils = render(<App />);
  await flushAsync();
  FakeWebSocket.last.serverOpen();
  FakeWebSocket.last.serverSend({ type: "STATE_UPDATED", payload: state });
  return utils;
}

const sent = () => FakeWebSocket.last.messages;
const keys = () =>
  sent()
    .filter((m) => m.type === "INPUT_KEY")
    .map((m) => m.payload.key);
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const section = (title: string) => screen.getByRole("heading", { name: new RegExp(title) }).closest("section")!;

describe("Remote App: header & app switcher", () => {
  it("shows the connection badge", async () => {
    render(<App />);
    expect(screen.getByText("Getrennt")).toBeInTheDocument();
    FakeWebSocket.last.serverOpen();
    expect(screen.getByText("Verbunden")).toBeInTheDocument();
  });

  it("highlights the active app and launches apps", async () => {
    await renderLive(makeState({ active_app: "youtube" }));
    expect(button("YouTube").className).toContain("!bg-indigo-600");
    expect(button("Jellyfin").className).not.toContain("!bg-indigo-600");
    fireEvent.click(button("Launcher"));
    fireEvent.click(button("Jellyfin"));
    fireEvent.click(button("Steam"));
    fireEvent.click(button("ES-DE"));
    expect(sent()).toEqual([
      { type: "LAUNCH_APP", payload: { app: "launcher" } },
      { type: "LAUNCH_APP", payload: { app: "jellyfin" } },
      { type: "LAUNCH_APP", payload: { app: "steam" } },
      { type: "LAUNCH_APP", payload: { app: "emulationstation" } },
    ]);
  });
});

describe("Remote App: remote control", () => {
  it("D-pad, navigation, stop, volume and colour keys send the right remote keys", async () => {
    await renderLive();
    const labels: [string, string][] = [
      ["Hoch", "UP"],
      ["Links", "LEFT"],
      ["OK", "ENTER"],
      ["Rechts", "RIGHT"],
      ["Runter", "DOWN"],
      ["Zurück", "BACK"],
      ["Home", "HOME"],
      ["Stop", "STOP"],
      ["Leiser", "VOL_DOWN"],
      ["Stumm", "MUTE"],
      ["Lauter", "VOL_UP"],
      ["Rot", "RED"],
      ["Grün", "GREEN"],
      ["Gelb", "YELLOW"],
      ["Blau", "BLUE"],
    ];
    // "Rot"/"Grün"/"Blau" also exist as bias-light colour presets → scope to the remote section.
    const remote = within(section("Fernbedienung"));
    for (const [label] of labels) fireEvent.click(remote.getByRole("button", { name: label }));
    expect(keys()).toEqual(labels.map(([, k]) => k));
  });

  describe("transport buttons", () => {
    const TRANSPORT: [string, string, string][] = [
      ["Zurück-Titel", "previous", "PREV"],
      ["Play/Pause", "toggle", "PLAY_PAUSE"],
      ["Nächster Titel", "next", "NEXT"],
    ];
    const answer = (status: number, body: object) =>
      fakes.fetchMock.mockImplementation(
        async () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }),
      );

    it("use the media transport API", async () => {
      await renderLive();
      for (const [label] of TRANSPORT) fireEvent.click(button(label));
      await flushAsync();
      expect(fakes.posts.map((p) => [new URL(p.url).pathname, p.body])).toEqual(
        TRANSPORT.map(([, action]) => ["/api/v1/media/transport", { action }]),
      );
      expect(keys()).toEqual([]);
    });

    it("fall back to the media keys on an older daemon (404)", async () => {
      await renderLive();
      answer(404, { ok: false, error: "not_found", message: "Route not found" });
      for (const [label] of TRANSPORT) {
        fireEvent.click(button(label));
        await flushAsync();
      }
      expect(keys()).toEqual(TRANSPORT.map(([, , key]) => key));
      expect(screen.queryByText("Route not found")).toBeNull();
    });

    it("report other errors instead of pressing a key", async () => {
      await renderLive();
      answer(429, { ok: false, error: "rate_limited", message: "Zu viele Anfragen" });
      fireEvent.click(button("Play/Pause"));
      await flushAsync();
      expect(screen.getByText(/Zu viele Anfragen/)).toBeInTheDocument();
      expect(keys()).toEqual([]);
    });
  });

  it("gives haptic feedback on every press", async () => {
    const vibrate = vi.fn();
    Object.defineProperty(navigator, "vibrate", { configurable: true, value: vibrate });
    await renderLive();
    fireEvent.click(button("OK"));
    fireEvent.click(button("Stumm"));
    expect(vibrate).toHaveBeenCalledTimes(2);
    Object.defineProperty(navigator, "vibrate", { configurable: true, value: undefined });
  });

  describe("touchpad", () => {
    const pad = () => screen.getByText(/Wischen = Pfeiltasten/);
    const swipe = (points: [number, number][]) => {
      const [first, ...rest] = points;
      fireEvent.pointerDown(pad(), { pointerId: 1, clientX: first![0], clientY: first![1] });
      for (const [x, y] of rest) fireEvent.pointerMove(pad(), { pointerId: 1, clientX: x, clientY: y });
      fireEvent.pointerUp(pad(), { pointerId: 1 });
    };

    beforeEach(async () => {
      await renderLive();
      fireEvent.click(button(/Touchpad/));
    });

    it("replaces the D-pad and taps send OK", () => {
      expect(screen.queryByRole("button", { name: "Hoch" })).toBeNull();
      swipe([[100, 100]]);
      swipe([
        [100, 100],
        [110, 90],
      ]); // jitter below the 44 px step is still a tap
      expect(keys()).toEqual(["ENTER", "ENTER"]);
    });

    it("swipes become arrow keys (dominant axis), long drags repeat per 44 px step", () => {
      swipe([
        [100, 100],
        [150, 110],
      ]);
      swipe([
        [100, 100],
        [90, 30],
      ]);
      swipe([
        [100, 100],
        [100, 145],
      ]);
      swipe([
        [100, 100],
        [40, 100],
      ]);
      swipe([
        [0, 0],
        [45, 0],
        [90, 0],
        [135, 0],
      ]);
      expect(keys()).toEqual(["RIGHT", "UP", "DOWN", "LEFT", "RIGHT", "RIGHT", "RIGHT"]);
    });

    it("ignores moves without a pointer down and cancelled gestures", () => {
      fireEvent.pointerMove(pad(), { clientX: 500, clientY: 0 });
      fireEvent.pointerDown(pad(), { pointerId: 1, clientX: 0, clientY: 0 });
      fireEvent.pointerCancel(pad(), { pointerId: 1 });
      fireEvent.pointerUp(pad(), { pointerId: 1 });
      expect(keys()).toEqual([]);
    });

    it("can switch back to the D-pad", () => {
      fireEvent.click(button(/D-Pad/));
      expect(button("Hoch")).toBeInTheDocument();
    });
  });
});

describe("Remote App: keyboard", () => {
  const input = () => screen.getByPlaceholderText("Text für Suchfeld …");
  const textMsgs = () =>
    sent()
      .filter((m) => m.type === "INPUT_TEXT")
      .map((m) => m.payload);

  it("'Tippen' types the text and keeps it, 'Suchen / Enter' submits and clears it", async () => {
    await renderLive();
    fireEvent.change(input(), { target: { value: "Dune" } });
    fireEvent.click(button(/Tippen/));
    expect(input()).toHaveValue("Dune");
    fireEvent.click(button(/Suchen/));
    expect(input()).toHaveValue("");
    expect(textMsgs()).toEqual([
      { text: "Dune", submit: false },
      { text: "Dune", submit: true },
    ]);
  });

  it("Enter in the input submits", async () => {
    await renderLive();
    fireEvent.change(input(), { target: { value: "Tatort" } });
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(textMsgs()).toEqual([{ text: "Tatort", submit: true }]);
  });

  it("empty text: 'Tippen' sends nothing, 'Suchen' only presses Enter", async () => {
    await renderLive();
    fireEvent.click(button(/Tippen/));
    fireEvent.click(button(/Suchen/));
    expect(textMsgs()).toEqual([{ text: "", submit: true }]);
  });
});

describe("Remote App: NordVPN", () => {
  it("shows the connection details and marks the active country", async () => {
    await renderLive(
      makeState({
        vpn: {
          ...makeState().vpn,
          connected: true,
          country: "Germany",
          city: "Berlin",
          ip: "5.6.7.8",
          isp: "M247",
        },
      }),
    );
    const vpn = section("NordVPN");
    expect(within(vpn).getByText("Verbunden")).toBeInTheDocument();
    expect(within(vpn).getByText("IP: 5.6.7.8")).toBeInTheDocument();
    expect(within(vpn).getByRole("button", { name: "Germany" }).className).toContain("ring-emerald-300");
    expect(within(vpn).getByRole("button", { name: "Austria" }).className).not.toContain("ring-emerald-300");
  });

  it("connects to a country and disconnects", async () => {
    await renderLive();
    const vpn = section("NordVPN");
    expect(within(vpn).getByText("Nicht verbunden")).toBeInTheDocument();
    fireEvent.click(within(vpn).getByRole("button", { name: "United Kingdom" }));
    fireEvent.click(within(vpn).getByRole("button", { name: /Trennen/ }));
    expect(sent()).toEqual([
      { type: "VPN_ACTION", payload: { action: "connect", country: "United Kingdom" } },
      { type: "VPN_ACTION", payload: { action: "disconnect" } },
    ]);
  });
});

describe("Remote App: Ambilight", () => {
  const ambi = () => section("Ambilight");
  const ambiMsgs = () =>
    sent()
      .filter((m) => m.type === "AMBILIGHT_ACTION")
      .map((m) => m.payload);

  it("toggles based on the current state and warns when Hyperion is unreachable", async () => {
    await renderLive(makeState({ ambilight: { ...makeState().ambilight, enabled: true, reachable: false } }));
    expect(within(ambi()).getByText("Hyperion nicht erreichbar")).toBeInTheDocument();
    fireEvent.click(within(ambi()).getByRole("button", { name: /Ambilight An/ }));
    expect(ambiMsgs()).toEqual([{ enabled: false }]);
  });

  it("debounces the brightness slider: shows the value immediately, sends only the last one after 250 ms", async () => {
    await renderLive(makeState({ ambilight: { ...makeState().ambilight, brightness: 80 } }));
    vi.useFakeTimers();
    const slider = within(ambi()).getByRole("slider");
    expect(slider).toHaveValue("80");
    for (const v of ["70", "55", "42"]) fireEvent.change(slider, { target: { value: v } });
    expect(within(ambi()).getByText("42%")).toBeInTheDocument();
    expect(ambiMsgs()).toEqual([]);
    act(() => {
      vi.advanceTimersByTime(249);
    });
    expect(ambiMsgs()).toEqual([]);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(ambiMsgs()).toEqual([{ brightness: 42 }]);
    // after sending, the slider follows the daemon state again
    expect(slider).toHaveValue("80");
  });

  it("does not send a pending slider value after unmount", async () => {
    const { unmount } = await renderLive();
    vi.useFakeTimers();
    fireEvent.change(within(ambi()).getByRole("slider"), { target: { value: "10" } });
    const ws = FakeWebSocket.last;
    unmount();
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(ws.messages.filter((m) => m.type === "AMBILIGHT_ACTION")).toEqual([]);
  });

  it("modes, effects and colour presets map to valid daemon patches", async () => {
    await renderLive(
      makeState({
        ambilight: { ...makeState().ambilight, mode: "effect", active_effect: "Knight Rider" },
      }),
    );
    const a = within(ambi());
    fireEvent.click(a.getByRole("button", { name: "Ambilight" }));
    fireEvent.click(a.getByRole("button", { name: "Cinema Bias Light" }));
    fireEvent.click(a.getByRole("button", { name: "Effect" }));
    fireEvent.click(a.getByRole("button", { name: "Off" }));
    fireEvent.click(a.getByRole("button", { name: "Rainbow Swirl" }));
    fireEvent.click(a.getByRole("button", { name: "Warmweiß" }));
    fireEvent.click(a.getByRole("button", { name: "Violett" }));
    expect(ambiMsgs()).toEqual([
      { mode: "ambilight" },
      { mode: "bias_light" },
      { mode: "effect", effect: "Knight Rider" },
      { mode: "off" },
      { mode: "effect", effect: "Rainbow Swirl" },
      { mode: "bias_light", color_rgb: [255, 147, 41] },
      { mode: "bias_light", color_rgb: [140, 0, 255] },
    ]);
    expect(a.getByRole("button", { name: "Knight Rider" }).className).toContain("!bg-indigo-600");
    for (const m of ambiMsgs()) {
      if (m.color_rgb) for (const c of m.color_rgb) expect(Number.isInteger(c) && c >= 0 && c <= 255).toBe(true);
    }
  });

  it("renders the daemon-reported effects (instead of the built-in list) and uses the first as default", async () => {
    await renderLive(
      makeState({
        ambilight: { ...makeState().ambilight, active_effect: null, effects: ["Aurora", "Police Lights"] },
      }),
    );
    const a = within(ambi());
    expect(a.queryByRole("button", { name: "Knight Rider" })).toBeNull();
    fireEvent.click(a.getByRole("button", { name: "Police Lights" }));
    fireEvent.click(a.getByRole("button", { name: "Effect" }));
    expect(ambiMsgs()).toEqual([
      { mode: "effect", effect: "Police Lights" },
      { mode: "effect", effect: "Aurora" },
    ]);
  });

  it("'Effect' without a running effect falls back to the first known effect", async () => {
    await renderLive(makeState({ ambilight: { ...makeState().ambilight, active_effect: null } }));
    fireEvent.click(within(ambi()).getByRole("button", { name: "Effect" }));
    expect(ambiMsgs()).toEqual([{ mode: "effect", effect: "Knight Rider" }]);
  });
});

describe("Remote App: power", () => {
  const powerPosts = () => fakes.posts.filter((c) => c.url.endsWith("/api/v1/system/power")).map((c) => c.body);

  it("TV and suspend actions are sent directly via REST", async () => {
    await renderLive();
    fireEvent.click(button(/TV On/));
    fireEvent.click(button(/TV Standby/));
    fireEvent.click(button(/PC Suspend/));
    await flushAsync();
    expect(powerPosts()).toEqual([{ action: "tv_on" }, { action: "tv_standby" }, { action: "suspend" }]);
  });

  it("offers the Windows desktop but no way to quit", async () => {
    await renderLive();
    fireEvent.click(button(/Zum Windows-Desktop/));
    await flushAsync();
    const posted = fakes.posts.filter((c) => c.url.endsWith("/api/v1/system/app")).map((c) => c.body);
    expect(posted).toEqual([{ action: "desktop" }]);
    expect(screen.queryByRole("button", { name: /beenden/i })).toBeNull();
  });

  it("reboot and poweroff require confirmation", async () => {
    const confirm = vi
      .spyOn(window, "confirm")
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(true);
    await renderLive();
    fireEvent.click(button(/PC Reboot/));
    fireEvent.click(button(/PC Reboot/));
    fireEvent.click(button(/PC Poweroff/));
    await flushAsync();
    expect(confirm.mock.calls.map((c) => c[0])).toEqual([
      "PC Neustart wirklich ausführen?",
      "PC Neustart wirklich ausführen?",
      "PC Herunterfahren wirklich ausführen?",
    ]);
    expect(powerPosts()).toEqual([{ action: "reboot" }, { action: "poweroff" }]);
  });
});
