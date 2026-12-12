import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { BluetoothView } from "../src/BluetoothView";
import type { BluetoothState } from "../src/types";

const sampleBt: BluetoothState = {
  available: true,
  powered: true,
  scanning: false,
  devices: [
    {
      id: "xbox-1",
      name: "Xbox Wireless Controller",
      category: "gamepad",
      paired: true,
      connected: true,
      battery_percent: 84,
      rssi: -46,
    },
    {
      id: "dualsense-1",
      name: "DualSense Wireless Controller",
      category: "gamepad",
      paired: false,
      connected: false,
      battery_percent: null,
      rssi: -52,
    },
  ],
};

describe("BluetoothView (Mobile Remote PWA)", () => {
  it("lists devices and triggers scan, pair, disconnect, and confirmed remove", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    const onScan = vi.fn(async () => {});
    const onPair = vi.fn(async () => {});
    const onConnect = vi.fn(async () => {});
    const onDisconnect = vi.fn(async () => {});
    const onRemove = vi.fn(async () => {});

    render(
      <BluetoothView
        bluetooth={sampleBt}
        onScan={onScan}
        onPair={onPair}
        onConnect={onConnect}
        onDisconnect={onDisconnect}
        onRemove={onRemove}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Nach Geräten suchen/ }));
    expect(onScan).toHaveBeenCalledWith("start");

    fireEvent.click(screen.getByRole("button", { name: /Koppeln/ }));
    expect(onPair).toHaveBeenCalledWith("dualsense-1");

    fireEvent.click(screen.getByRole("button", { name: /Trennen/ }));
    expect(onDisconnect).toHaveBeenCalledWith("xbox-1");

    const removeBtn = screen.getByRole("button", { name: "Xbox Wireless Controller entfernen" });
    await waitFor(() => expect(removeBtn).not.toBeDisabled());
    fireEvent.click(removeBtn);
    expect(confirmSpy).toHaveBeenCalled();
    expect(onRemove).toHaveBeenCalledWith("xbox-1");
    confirmSpy.mockRestore();
  });
});
