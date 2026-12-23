import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { init } from "@noriginmedia/norigin-spatial-navigation";
import { BluetoothPage } from "../src/BluetoothPage";
import { readGamepadDirection } from "../src/useGamepadNavigation";
import type { BluetoothState } from "../src/types";

init({ debug: false, visualDebug: false });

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
      id: "sony-1",
      name: "WH-1000XM5",
      category: "audio",
      paired: true,
      connected: false,
      battery_percent: 65,
      rssi: null,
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

describe("BluetoothPage (10-Foot Launcher)", () => {
  it("renders grouped controllers, other paired devices, and nearby devices and triggers actions", () => {
    const onClose = vi.fn();
    const onScan = vi.fn(async () => {});
    const onPair = vi.fn(async () => {});
    const onConnect = vi.fn(async () => {});
    const onDisconnect = vi.fn(async () => {});
    const onRemove = vi.fn(async () => {});

    render(
      <BluetoothPage
        bluetooth={sampleBt}
        onClose={onClose}
        onScan={onScan}
        onPair={onPair}
        onConnect={onConnect}
        onDisconnect={onDisconnect}
        onRemove={onRemove}
      />,
    );

    expect(screen.getByText("Xbox Wireless Controller")).toBeInTheDocument();
    expect(screen.getByText("84%")).toBeInTheDocument();
    expect(screen.getByText("WH-1000XM5")).toBeInTheDocument();
    expect(screen.getByText("DualSense Wireless Controller")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Nach Geräten suchen" }));
    expect(onScan).toHaveBeenCalledWith("start");

    fireEvent.click(screen.getByRole("button", { name: "DualSense Wireless Controller koppeln" }));
    expect(onPair).toHaveBeenCalledWith("dualsense-1");

    fireEvent.click(screen.getByRole("button", { name: "Xbox Wireless Controller trennen" }));
    expect(onDisconnect).toHaveBeenCalledWith("xbox-1");

    fireEvent.click(screen.getByRole("button", { name: "WH-1000XM5 verbinden" }));
    expect(onConnect).toHaveBeenCalledWith("sony-1");

    fireEvent.click(screen.getByRole("button", { name: "WH-1000XM5 entfernen" }));
    expect(onRemove).toHaveBeenCalledWith("sony-1");

    fireEvent.click(screen.getByRole("button", { name: "Zurück" }));
    expect(onClose).toHaveBeenCalled();
  });
});

describe("readGamepadDirection", () => {
  const pad = (pressedButtons: number[], axes: number[] = [0, 0]): Gamepad =>
    ({
      buttons: Array.from({ length: 16 }, (_, i) => ({
        pressed: pressedButtons.includes(i),
        touched: false,
        value: 0,
      })),
      axes,
    }) as unknown as Gamepad;

  it("maps D-Pad buttons and left stick with deadzone", () => {
    expect(readGamepadDirection(pad([12]))).toBe("up");
    expect(readGamepadDirection(pad([13]))).toBe("down");
    expect(readGamepadDirection(pad([14]))).toBe("left");
    expect(readGamepadDirection(pad([15]))).toBe("right");
    expect(readGamepadDirection(pad([], [0.8, 0.1]))).toBe("right");
    expect(readGamepadDirection(pad([], [-0.8, 0.1]))).toBe("left");
    expect(readGamepadDirection(pad([], [0.1, -0.9]))).toBe("up");
    expect(readGamepadDirection(pad([], [0.1, 0.9]))).toBe("down");
    expect(readGamepadDirection(pad([], [0.2, -0.2]))).toBeNull();
  });
});
