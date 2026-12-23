import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BluetoothService,
  DaemonApiServer,
  SimulatedBluetoothAdapter,
  StateStore,
  loadConfig,
  type QouchPotatoConfig,
} from "../src/index.js";

const CONFIG_PATH = fileURLToPath(new URL("../../../config/default.yaml", import.meta.url));

function makeConfig(overrides: Partial<QouchPotatoConfig["bluetooth"]> = {}): QouchPotatoConfig {
  const base = loadConfig({ path: CONFIG_PATH });
  return { ...base, bluetooth: { ...base.bluetooth, ...overrides } };
}

describe("BluetoothService adaptive polling", () => {
  let current: BluetoothService | null = null;

  afterEach(() => {
    current?.dispose();
    current = null;
    vi.useRealTimers();
  });

  function make(state: StateStore) {
    const adapter = new SimulatedBluetoothAdapter();
    const listSpy = vi.spyOn(adapter, "listDevices");
    const svc = new BluetoothService(makeConfig({ poll_interval_ms: 5000 }), { state, adapter });
    current = svc;
    return { svc, listSpy };
  }

  it("polls every 30 s in normal operation", async () => {
    vi.useFakeTimers();
    const { svc, listSpy } = make(new StateStore());
    await svc.start();
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(svc.pollDelayMs()).toBe(30_000);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(listSpy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(listSpy).toHaveBeenCalledTimes(2);
  });

  it("pauses while a gaming app is active or media is playing, and resumes afterwards", async () => {
    vi.useFakeTimers();
    const state = new StateStore();
    const { svc, listSpy } = make(state);
    await svc.start();

    state.setActiveApp("steam");
    expect(svc.pollDelayMs()).toBeNull();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(listSpy).toHaveBeenCalledTimes(1);

    state.setActiveApp("emulationstation");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(listSpy).toHaveBeenCalledTimes(1);

    state.setActiveApp("launcher");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(listSpy).toHaveBeenCalledTimes(2);

    state.updateMedia({ state: "playing" });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(listSpy).toHaveBeenCalledTimes(2);

    state.updateMedia({ state: "idle" });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(listSpy).toHaveBeenCalledTimes(3);
  });

  it("uses the fast 5 s interval during a scan, even while gaming", async () => {
    vi.useFakeTimers();
    const state = new StateStore();
    state.setActiveApp("steam");
    const { svc, listSpy } = make(state);
    await svc.start();
    expect(svc.pollDelayMs()).toBeNull();

    await svc.startScan(20_000);
    const afterScan = listSpy.mock.calls.length;
    expect(svc.pollDelayMs()).toBe(5000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(listSpy.mock.calls.length).toBeGreaterThanOrEqual(afterScan + 2);

    await svc.stopScan();
    expect(svc.pollDelayMs()).toBeNull();
    const n = listSpy.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(listSpy.mock.calls.length).toBe(n);
  });

  it("setBoostMode(true) switches to 5 s (even while gaming) and false returns to normal", async () => {
    vi.useFakeTimers();
    const state = new StateStore();
    const { svc, listSpy } = make(state);
    await svc.start();

    svc.setBoostMode(true);
    expect(svc.boosted).toBe(true);
    expect(svc.pollDelayMs()).toBe(5000);
    await vi.advanceTimersByTimeAsync(5000);
    expect(listSpy).toHaveBeenCalledTimes(2);

    state.setActiveApp("steam");
    expect(svc.pollDelayMs()).toBe(5000);
    await vi.advanceTimersByTimeAsync(5000);
    expect(listSpy).toHaveBeenCalledTimes(3);

    svc.setBoostMode(false);
    expect(svc.pollDelayMs()).toBeNull();
    state.setActiveApp("launcher");
    expect(svc.pollDelayMs()).toBe(30_000);
  });

  it("a boost expires on its own unless renewed", async () => {
    vi.useFakeTimers();
    const { svc } = make(new StateStore());
    await svc.start();
    svc.setBoostMode(true);
    await vi.advanceTimersByTimeAsync(100_000);
    svc.setBoostMode(true); // renewal (UI heartbeat)
    await vi.advanceTimersByTimeAsync(100_000);
    expect(svc.boosted).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(svc.boosted).toBe(false);
  });

  it("POST /api/v1/bluetooth/observe toggles the boost mode", async () => {
    const config = makeConfig({ poll_interval_ms: 60_000 });
    const state = new StateStore();
    const bt = new BluetoothService(config, { state, adapter: new SimulatedBluetoothAdapter() });
    current = bt;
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
      const on = await api.app.inject({ method: "POST", url: "/api/v1/bluetooth/observe", payload: { active: true } });
      expect(on.statusCode).toBe(200);
      expect(bt.boosted).toBe(true);
      await api.app.inject({ method: "POST", url: "/api/v1/bluetooth/observe", payload: { active: false } });
      expect(bt.boosted).toBe(false);
      const bad = await api.app.inject({ method: "POST", url: "/api/v1/bluetooth/observe", payload: { active: "x" } });
      expect(bad.statusCode).toBe(400);
    } finally {
      await api.stop();
    }
  });
});
