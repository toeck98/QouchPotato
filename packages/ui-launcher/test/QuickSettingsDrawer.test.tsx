import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { POWER_CONFIRM_MS, QuickSettingsDrawer } from "../src/QuickSettingsDrawer";
import { makeState } from "./support/daemon-fakes";

afterEach(() => {
  vi.useRealTimers();
});

function renderDrawer(state = makeState()) {
  const handlers = {
    onClose: vi.fn(),
    onAmbilight: vi.fn(),
    onOpenVpn: vi.fn(),
    onVpnDisconnect: vi.fn(),
    onOpenBluetooth: vi.fn(),
    onOpenPairPhone: vi.fn(),
    onPower: vi.fn(),
    onSystemApp: vi.fn(),
  };
  render(<QuickSettingsDrawer state={state} {...handlers} />);
  return handlers;
}

const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

describe("QuickSettingsDrawer", () => {
  it("changes the Ambilight power, mode and brightness", () => {
    const { onAmbilight } = renderDrawer();
    expect(screen.getByTestId("brightness")).toHaveTextContent("80%");
    press("Ambilight ausschalten");
    press("Heller");
    press("Dunkler");
    press("Cinema Bias Light");
    expect(onAmbilight.mock.calls.map((c) => c[0])).toEqual([
      { enabled: false },
      { brightness: 90 },
      { brightness: 70 },
      { mode: "bias_light" },
    ]);
  });

  it("opens the VPN countries and only offers „Trennen“ while connected", () => {
    const { onOpenVpn } = renderDrawer();
    expect(screen.queryByRole("button", { name: "VPN trennen" })).toBeNull();
    press("VPN verbinden");
    expect(onOpenVpn).toHaveBeenCalledOnce();
  });

  it("disconnects a connected VPN", () => {
    const vpn = { ...makeState().vpn, connected: true, country: "Austria" };
    const { onOpenVpn, onVpnDisconnect } = renderDrawer(makeState({ vpn }));
    press("VPN-Land ändern, verbunden: Austria");
    press("VPN trennen");
    expect(onOpenVpn).toHaveBeenCalledOnce();
    expect(onVpnDisconnect).toHaveBeenCalledOnce();
  });

  it("links to Bluetooth and phone pairing and closes", () => {
    const { onOpenBluetooth, onOpenPairPhone, onClose } = renderDrawer();
    press("Bluetooth");
    press("Handy koppeln");
    press("Schnelleinstellungen schließen");
    for (const handler of [onOpenBluetooth, onOpenPairPhone, onClose]) expect(handler).toHaveBeenCalledOnce();
  });

  it("runs standby and suspend at once, restart and shutdown only after a second press", () => {
    vi.useFakeTimers();
    const { onPower } = renderDrawer();
    press("Fernseher in Standby");
    press("Energie sparen");
    press("Neu starten");
    press("Wirklich neu starten?");
    press("Herunterfahren");
    expect(screen.getByRole("button", { name: "Wirklich herunterfahren?" })).toBeInTheDocument();
    act(() => void vi.advanceTimersByTime(POWER_CONFIRM_MS));
    press("Herunterfahren"); // the confirmation expired: asks again
    expect(onPower.mock.calls.map((c) => c[0])).toEqual(["tv_standby", "suspend", "reboot"]);
    press("Wirklich herunterfahren?");
    expect(onPower).toHaveBeenLastCalledWith("poweroff");
  });

  it("leaves for the Windows desktop at once", () => {
    const { onSystemApp } = renderDrawer();
    press("Zum Windows-Desktop");
    expect(onSystemApp.mock.calls).toEqual([["desktop"]]);
  });

  it("quits only after the dialog was confirmed", () => {
    const { onSystemApp } = renderDrawer();
    press("QouchPotato beenden");
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
    press("Abbrechen");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(onSystemApp).not.toHaveBeenCalled();
    press("QouchPotato beenden");
    press("Beenden");
    expect(onSystemApp.mock.calls).toEqual([["quit"]]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("cannot be quit while an update runs", () => {
    const updates = { state: "installing" } as NonNullable<ReturnType<typeof makeState>["updates"]>;
    const { onSystemApp } = renderDrawer(makeState({ updates }));
    press("QouchPotato beenden");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByRole("button", { name: "QouchPotato beenden" })).toHaveAttribute("aria-disabled", "true");
    expect(onSystemApp).not.toHaveBeenCalled();
  });
});
