import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import App from "../src/App";
import { makeSettings, withBars } from "./support/catalog";
import { FakeWebSocket, flushAsync, installDaemonFakes, makeState } from "./support/daemon-fakes";

/** `experimental.dashboard_bars`: the status bar and the colour key legend at the bottom of „Start“. */

let fakes: ReturnType<typeof installDaemonFakes>;
beforeEach(() => {
  fakes = installDaemonFakes();
});

async function renderLive() {
  render(<App />);
  await flushAsync();
  FakeWebSocket.last.serverOpen();
  FakeWebSocket.last.serverSend({ type: "STATE_UPDATED", payload: makeState() });
  await flushAsync();
}
const key = (k: string) => fireEvent.keyDown(window, { key: k, code: k });
const status = () => screen.queryByTestId("connection-status");
const legend = () => screen.queryByText("Gelb");

describe("bars of „Start“", () => {
  it.each([
    ["by default", () => makeSettings()],
    ["with a daemon that does not know the setting", () => null],
  ])("are hidden %s", async (_name, settings) => {
    fakes.settings = settings();
    await renderLive();
    expect(screen.getByRole("button", { name: "Jellyfin" })).toBeInTheDocument();
    expect(status()).toBeNull();
    expect(legend()).toBeNull();
  });

  it("are both shown if switched on", async () => {
    fakes.settings = withBars();
    await renderLive();
    expect(status()).toHaveTextContent("Live");
    expect(legend()).toBeInTheDocument();
  });

  it("leave nothing behind that cannot be reached: the quick settings have it", async () => {
    fakes.settings = makeSettings();
    await renderLive();
    key("F4");
    const drawer = within(screen.getByRole("dialog", { name: "Schnelleinstellungen" }));
    expect(drawer.getByRole("button", { name: /Handy koppeln/ })).toBeInTheDocument();
    expect(drawer.getByRole("button", { name: /VPN/ })).toBeInTheDocument();
  });

  it("are not needed to get the focus back from the VPN drawer", async () => {
    fakes.settings = makeSettings();
    await renderLive();
    await waitFor(() => expect(screen.getByRole("button", { name: "YouTube TV" })).toHaveClass("is-focused"));
    key("F1");
    expect(screen.getByRole("complementary")).toBeInTheDocument();
    await act(async () => {
      key("Escape");
      await new Promise((r) => setTimeout(r, 10));
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "YouTube TV" })).toHaveClass("is-focused"));
  });
});
