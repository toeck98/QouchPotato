import { afterEach, describe, expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import {
  BluetoothError,
  BluetoothService,
  DaemonApiServer,
  SimulatedBluetoothAdapter,
  StateStore,
  WindowsBluetoothAdapter,
  classifyBluetoothDevice,
  loadConfig,
  type QouchPotatoConfig,
} from "../src/index.js";

const CONFIG_PATH = fileURLToPath(new URL("../../../config/default.yaml", import.meta.url));

function makeConfig(overrides: Partial<QouchPotatoConfig["bluetooth"]> = {}): QouchPotatoConfig {
  const base = loadConfig({ path: CONFIG_PATH });
  return { ...base, bluetooth: { ...base.bluetooth, ...overrides } };
}

describe("classifyBluetoothDevice", () => {
  it("classifies gamepads, audio, remotes, keyboards, mice, and unknown devices", () => {
    expect(classifyBluetoothDevice("Xbox Wireless Controller")).toBe("gamepad");
    expect(classifyBluetoothDevice("DualSense Wireless Controller")).toBe("gamepad");
    expect(classifyBluetoothDevice("8BitDo Ultimate 2C")).toBe("gamepad");
    expect(classifyBluetoothDevice("WH-1000XM5")).toBe("audio");
    expect(classifyBluetoothDevice("SofaBaton U2 Remote")).toBe("remote");
    expect(classifyBluetoothDevice("Keychron K3 Keyboard")).toBe("keyboard");
    expect(classifyBluetoothDevice("MX Master 3S Mouse")).toBe("mouse");
    expect(classifyBluetoothDevice("Mystery Gadget")).toBe("other");
  });
});

describe("BluetoothService (SimulatedBluetoothAdapter)", () => {
  let service: BluetoothService | null = null;

  afterEach(() => {
    service?.dispose();
    service = null;
  });

  it("populates StateStore on start and sorts connected controllers first", async () => {
    const state = new StateStore();
    const adapter = new SimulatedBluetoothAdapter();
    service = new BluetoothService(makeConfig({ poll_interval_ms: 60_000 }), { state, adapter });

    await service.start();
    const bt = state.getState().bluetooth;
    expect(bt.available).toBe(true);
    expect(bt.powered).toBe(true);
    expect(bt.scanning).toBe(false);
    expect(bt.devices[0]).toMatchObject({
      id: "bt-sim-xbox-01",
      category: "gamepad",
      connected: true,
      battery_percent: 84,
    });
  });

  it("scans, pairs, disconnects, reconnects, and removes devices", async () => {
    const state = new StateStore();
    const adapter = new SimulatedBluetoothAdapter();
    service = new BluetoothService(makeConfig({ poll_interval_ms: 60_000 }), { state, adapter });
    await service.start();

    const scanned = await service.startScan(5000);
    expect(scanned.scanning).toBe(true);
    expect(scanned.devices.some((d) => d.id === "bt-sim-dualsense-01" && !d.paired)).toBe(true);

    const paired = await service.pair("bt-sim-dualsense-01");
    expect(paired.devices.find((d) => d.id === "bt-sim-dualsense-01")).toMatchObject({
      paired: true,
      connected: true,
    });

    const disconnected = await service.disconnect("bt-sim-dualsense-01");
    expect(disconnected.devices.find((d) => d.id === "bt-sim-dualsense-01")?.connected).toBe(false);

    const reconnected = await service.connect("bt-sim-dualsense-01");
    expect(reconnected.devices.find((d) => d.id === "bt-sim-dualsense-01")?.connected).toBe(true);

    const removed = await service.remove("bt-sim-dualsense-01");
    expect(removed.devices.some((d) => d.id === "bt-sim-dualsense-01")).toBe(false);

    const stopped = await service.stopScan();
    expect(stopped.scanning).toBe(false);
  });

  it("validates arguments and handles disabled / not_found errors", async () => {
    const state = new StateStore();
    const adapter = new SimulatedBluetoothAdapter();
    service = new BluetoothService(makeConfig(), { state, adapter });

    await expect(service.pair("   ")).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(service.connect("unknown-id")).rejects.toMatchObject({ code: "not_found" });
    await expect(service.startScan(100)).rejects.toMatchObject({ code: "invalid_argument" });

    service.dispose();
    service = new BluetoothService(makeConfig({ enabled: false }), { state, adapter });
    await service.start();
    expect(state.getState().bluetooth.available).toBe(false);
    await expect(service.startScan()).rejects.toBeInstanceOf(BluetoothError);
  });
});

describe("WindowsBluetoothAdapter", () => {
  it("parses PowerShell JSON output on win32 and returns unavailable on linux", async () => {
    const linuxAdapter = new WindowsBluetoothAdapter({ platform: "linux" });
    expect(await linuxAdapter.getStatus()).toEqual({ available: false, powered: false });
    expect(await linuxAdapter.listDevices()).toEqual([]);
    await expect(linuxAdapter.pair("id")).rejects.toMatchObject({ code: "unavailable" });

    const run = vi.fn(async (script: string) => {
      if (script.includes("powered =")) return JSON.stringify({ available: true, powered: true });
      if (script.includes("Get-PnpDeviceProperty")) {
        return JSON.stringify([
          {
            Id: "BTHLE\\DEV_112233",
            Name: "Xbox Wireless Controller",
            Class: "Bluetooth",
            Paired: true,
            Connected: true,
            Battery: 75,
          },
        ]);
      }
      if (script.includes("FindAllAsync")) {
        return JSON.stringify([
          {
            Id: "BluetoothLE#Dev_99",
            Name: "DualSense Wireless Controller",
            Paired: false,
            Connected: false,
            Rssi: -55,
          },
        ]);
      }
      return "";
    });

    const winAdapter = new WindowsBluetoothAdapter({ platform: "win32", run });
    expect(await winAdapter.getStatus()).toEqual({ available: true, powered: true });
    await winAdapter.startScan(4000);
    const devices = await winAdapter.listDevices();
    expect(devices).toHaveLength(2);
    expect(devices[0]).toMatchObject({
      id: "BTHLE\\DEV_112233",
      category: "gamepad",
      battery_percent: 75,
    });
    expect(devices[1]).toMatchObject({
      id: "BluetoothLE#Dev_99",
      category: "gamepad",
      paired: false,
      rssi: -55,
    });

    await winAdapter.connect("BTHLE\\DEV_112233");
    await winAdapter.disconnect("BTHLE\\DEV_112233");
    await winAdapter.remove("BTHLE\\DEV_112233");
    expect(run).toHaveBeenCalled();
  });
});

describe("DaemonApiServer Bluetooth REST endpoints", () => {
  it("exposes GET /devices and POST /scan, /pair, /connect, /disconnect, /remove", async () => {
    const config = makeConfig({ poll_interval_ms: 60_000 });
    const state = new StateStore();
    const bt = new BluetoothService(config, { state, adapter: new SimulatedBluetoothAdapter() });
    await bt.start();

    const api = new DaemonApiServer(
      { server: { ...config.server, allow_insecure_no_auth: true } },
      {
        state,
        apps: { launch: vi.fn() },
        input: { sendKey: vi.fn(), sendText: vi.fn() },
        vpn: { connect: vi.fn(), disconnect: vi.fn() },
        ambilight: { applyState: vi.fn(), handleTvStandby: vi.fn(), handleTvWake: vi.fn() },
        cec: { powerOnTv: vi.fn(), standbyTv: vi.fn() },
        bluetooth: bt,
      },
    );

    try {
      const list = await api.app.inject({ method: "GET", url: "/api/v1/bluetooth/devices" });
      expect(list.statusCode).toBe(200);
      expect(list.json().bluetooth.devices.length).toBeGreaterThan(0);

      const scan = await api.app.inject({
        method: "POST",
        url: "/api/v1/bluetooth/scan",
        payload: { action: "start" },
      });
      expect(scan.statusCode).toBe(200);
      expect(scan.json().bluetooth.scanning).toBe(true);

      const pair = await api.app.inject({
        method: "POST",
        url: "/api/v1/bluetooth/pair",
        payload: { id: "bt-sim-dualsense-01" },
      });
      expect(pair.statusCode).toBe(200);

      const notFound = await api.app.inject({
        method: "POST",
        url: "/api/v1/bluetooth/connect",
        payload: { id: "missing" },
      });
      expect(notFound.statusCode).toBe(404);

      const bad = await api.app.inject({
        method: "POST",
        url: "/api/v1/bluetooth/pair",
        payload: { id: "" },
      });
      expect(bad.statusCode).toBe(400);
    } finally {
      bt.dispose();
      await api.stop();
    }
  });
});
