import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { GAMING_APPS } from "@qouchpotato/protocol";
import type { QouchPotatoConfig } from "../config/index.js";
import type { StateStore } from "../state/state-store.js";
import type { BluetoothDevice, BluetoothDeviceCategory, BluetoothState } from "../state/types.js";

/**
 * Bluetooth & Controller Management Service.
 *
 * Uses a clean adapter interface (`BluetoothAdapter`) so Windows 11 WinRT/PnP integration
 * (`WindowsBluetoothAdapter`) and deterministic testing / Linux simulation
 * (`SimulatedBluetoothAdapter`) share the exact same service lifecycle, state store sync,
 * and REST/WebSocket API.
 */

// ---------------------------------------------------------------------------
// Errors & helpers
// ---------------------------------------------------------------------------

export type BluetoothErrorCode = "disabled" | "unavailable" | "not_found" | "invalid_argument" | "operation_failed";

export class BluetoothError extends Error {
  constructor(
    readonly code: BluetoothErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "BluetoothError";
  }
}

const GAMEPAD_RE =
  /xbox|dualsense|dualshock|wireless controller|pro controller|joy-con|8bitdo|gamepad|stadia|switch controller|gulikit|flydigi|scuf|gamesir|controller/i;
const AUDIO_RE =
  /headphone|headset|earbud|airpod|galaxy buds|wh-1000|wf-1000|bose|jbl|speaker|soundbar|audio|beats|sennheiser|sonos|marshall/i;
const REMOTE_RE = /remote|fernbedienung|sofabaton|fire tv|shield|apple tv|harmony|air mouse/i;
const KEYBOARD_RE = /keyboard|tastatur|keychron|mx keys|k400|k380/i;
const MOUSE_RE = /mouse|maus|trackpad|mx master|mx anywhere/i;

/** Infers a UI-friendly device category from device name and optional Windows PnP class/icon hint. */
export function classifyBluetoothDevice(name: string, hint = ""): BluetoothDeviceCategory {
  const combined = `${name} ${hint}`;
  if (GAMEPAD_RE.test(combined)) return "gamepad";
  if (REMOTE_RE.test(combined)) return "remote";
  if (AUDIO_RE.test(combined)) return "audio";
  if (KEYBOARD_RE.test(combined)) return "keyboard";
  if (MOUSE_RE.test(combined)) return "mouse";
  return "other";
}

function normalizeDeviceId(id: string): string {
  const trimmed = id.trim();
  if (!trimmed || trimmed.length > 256) {
    throw new BluetoothError("invalid_argument", "device id must be a non-empty string (max 256 chars)");
  }
  return trimmed;
}

function sortDevices(devices: readonly BluetoothDevice[]): BluetoothDevice[] {
  const catRank: Record<BluetoothDeviceCategory, number> = {
    gamepad: 0,
    remote: 1,
    audio: 2,
    keyboard: 3,
    mouse: 4,
    other: 5,
  };
  return [...devices]
    .map((d) => ({ ...d }))
    .sort((a, b) => {
      if (a.connected !== b.connected) return a.connected ? -1 : 1;
      if (a.paired !== b.paired) return a.paired ? -1 : 1;
      if (catRank[a.category] !== catRank[b.category]) return catRank[a.category] - catRank[b.category];
      return a.name.localeCompare(b.name, "de");
    });
}

// ---------------------------------------------------------------------------
// Adapter interface
// ---------------------------------------------------------------------------

export interface BluetoothAdapterStatus {
  available: boolean;
  powered: boolean;
}

export interface BluetoothAdapter {
  getStatus(): Promise<BluetoothAdapterStatus>;
  listDevices(): Promise<BluetoothDevice[]>;
  startScan(durationMs: number): Promise<void>;
  stopScan(): Promise<void>;
  pair(deviceId: string): Promise<void>;
  connect(deviceId: string): Promise<void>;
  disconnect(deviceId: string): Promise<void>;
  remove(deviceId: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Simulated adapter (Linux dev / CI / QOUCHPOTATO_SIMULATE=1)
// ---------------------------------------------------------------------------

export interface SimulatedBluetoothOptions {
  available?: boolean;
  powered?: boolean;
  initialDevices?: BluetoothDevice[];
  discoverableDevices?: BluetoothDevice[];
}

const DEFAULT_SIMULATED_DEVICES: BluetoothDevice[] = [
  {
    id: "bt-sim-xbox-01",
    name: "Xbox Wireless Controller",
    category: "gamepad",
    paired: true,
    connected: true,
    battery_percent: 84,
    rssi: -46,
  },
  {
    id: "bt-sim-sony-01",
    name: "WH-1000XM5",
    category: "audio",
    paired: true,
    connected: false,
    battery_percent: 65,
    rssi: null,
  },
];

const DEFAULT_DISCOVERABLE_DEVICES: BluetoothDevice[] = [
  {
    id: "bt-sim-dualsense-01",
    name: "DualSense Wireless Controller",
    category: "gamepad",
    paired: false,
    connected: false,
    battery_percent: null,
    rssi: -52,
  },
  {
    id: "bt-sim-8bitdo-01",
    name: "8BitDo Ultimate 2C Controller",
    category: "gamepad",
    paired: false,
    connected: false,
    battery_percent: null,
    rssi: -61,
  },
];

export class SimulatedBluetoothAdapter implements BluetoothAdapter {
  available: boolean;
  powered: boolean;
  scanning = false;
  private readonly devices = new Map<string, BluetoothDevice>();
  private readonly discoverable: BluetoothDevice[];

  constructor(options: SimulatedBluetoothOptions = {}) {
    this.available = options.available ?? true;
    this.powered = options.powered ?? true;
    for (const d of options.initialDevices ?? DEFAULT_SIMULATED_DEVICES) {
      this.devices.set(d.id, { ...d });
    }
    this.discoverable = (options.discoverableDevices ?? DEFAULT_DISCOVERABLE_DEVICES).map((d) => ({
      ...d,
    }));
  }

  async getStatus(): Promise<BluetoothAdapterStatus> {
    return { available: this.available, powered: this.available && this.powered };
  }

  async listDevices(): Promise<BluetoothDevice[]> {
    if (!this.available) return [];
    return [...this.devices.values()].map((d) => ({ ...d }));
  }

  async startScan(_durationMs: number): Promise<void> {
    this.requireReady();
    this.scanning = true;
    for (const d of this.discoverable) {
      if (!this.devices.has(d.id)) this.devices.set(d.id, { ...d });
    }
  }

  async stopScan(): Promise<void> {
    this.scanning = false;
  }

  async pair(deviceId: string): Promise<void> {
    const d = this.requireDevice(deviceId);
    d.paired = true;
    d.connected = true;
    d.battery_percent ??= 90;
  }

  async connect(deviceId: string): Promise<void> {
    const d = this.requireDevice(deviceId);
    if (!d.paired) d.paired = true;
    d.connected = true;
    d.battery_percent ??= 80;
  }

  async disconnect(deviceId: string): Promise<void> {
    const d = this.requireDevice(deviceId);
    d.connected = false;
  }

  async remove(deviceId: string): Promise<void> {
    this.requireDevice(deviceId);
    this.devices.delete(deviceId);
  }

  private requireReady(): void {
    if (!this.available || !this.powered) {
      throw new BluetoothError("unavailable", "Bluetooth adapter is not available or powered off");
    }
  }

  private requireDevice(id: string): BluetoothDevice {
    this.requireReady();
    const d = this.devices.get(id);
    if (!d) throw new BluetoothError("not_found", `Bluetooth device "${id}" not found`);
    return d;
  }
}

// ---------------------------------------------------------------------------
// Windows 11 adapter (PowerShell + WinRT / PnP)
// ---------------------------------------------------------------------------

export type PowerShellRunner = (script: string, timeoutMs?: number) => Promise<string>;

const defaultPowerShellRunner: PowerShellRunner = (script, timeoutMs = 15_000) =>
  new Promise((resolve, reject) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const detail = stderr.trim() || err.message;
          reject(new BluetoothError("operation_failed", `PowerShell Bluetooth command failed: ${detail}`));
          return;
        }
        resolve(stdout.trim());
      },
    );
  });

/** Escapes a string safely for single-quoted PowerShell literals. */
function psQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

interface RawWinDevice {
  Id?: string;
  Name?: string;
  Class?: string;
  Paired?: boolean;
  Connected?: boolean;
  Battery?: number | null;
  Rssi?: number | null;
}

/**
 * Windows 11 Bluetooth adapter backed by PowerShell PnP & WinRT APIs.
 * Lists paired/connected devices (including Bluetooth battery level via DEVPKEY_Bluetooth_Battery)
 * and supports scanning, pairing, connecting, disconnecting, and removing devices.
 */
export class WindowsBluetoothAdapter implements BluetoothAdapter {
  private readonly platform: NodeJS.Platform;
  private readonly run: PowerShellRunner;
  private discovered: BluetoothDevice[] = [];

  constructor(options: { platform?: NodeJS.Platform; run?: PowerShellRunner } = {}) {
    this.platform = options.platform ?? process.platform;
    this.run = options.run ?? defaultPowerShellRunner;
  }

  async getStatus(): Promise<BluetoothAdapterStatus> {
    if (this.platform !== "win32") return { available: false, powered: false };
    try {
      const script = `
$radios = Get-PnpDevice -Class Bluetooth -ErrorAction SilentlyContinue | Where-Object { $_.InstanceId -match 'USB|PCI|ACPI' }
$ok = $radios | Where-Object { $_.Status -eq 'OK' }
@{ available = ($null -ne $radios -and @($radios).Count -gt 0); powered = ($null -ne $ok -and @($ok).Count -gt 0) } | ConvertTo-Json -Compress
`;
      const out = await this.run(script, 8000);
      const parsed = JSON.parse(out || "{}") as { available?: boolean; powered?: boolean };
      return { available: Boolean(parsed.available), powered: Boolean(parsed.powered) };
    } catch {
      return { available: false, powered: false };
    }
  }

  async listDevices(): Promise<BluetoothDevice[]> {
    if (this.platform !== "win32") return [];
    const script = `
$battKey = '{104EA319-6EE2-4701-BD47-8DDBF425BBE5} 2'
$connKey = '{83DA6326-97A6-4088-9453-A1923F573B29} 15'
$devs = Get-PnpDevice -Class Bluetooth -ErrorAction SilentlyContinue | Where-Object {
  $_.InstanceId -match '^BTHENUM\\\\DEV_|^BTHLE\\\\DEV_'
}
$result = foreach ($d in $devs) {
  $battProp = Get-PnpDeviceProperty -InstanceId $d.InstanceId -KeyName $battKey -ErrorAction SilentlyContinue
  $connProp = Get-PnpDeviceProperty -InstanceId $d.InstanceId -KeyName $connKey -ErrorAction SilentlyContinue
  $connected = if ($null -ne $connProp -and $null -ne $connProp.Data) { [bool]$connProp.Data } else { $d.Status -eq 'OK' -and $d.Present }
  $battery = if ($null -ne $battProp -and $null -ne $battProp.Data) { [int]$battProp.Data } else { $null }
  [PSCustomObject]@{
    Id = $d.InstanceId
    Name = if ($d.FriendlyName) { $d.FriendlyName } else { $d.Name }
    Class = $d.Class
    Paired = $true
    Connected = $connected
    Battery = $battery
    Rssi = $null
  }
}
@($result) | ConvertTo-Json -Compress
`;
    const out = await this.run(script, 10_000);
    const raw = parseJsonArray<RawWinDevice>(out);
    const byId = new Map<string, BluetoothDevice>();
    for (const r of raw) {
      if (!r.Id || !r.Name) continue;
      byId.set(r.Id, {
        id: r.Id,
        name: r.Name,
        category: classifyBluetoothDevice(r.Name, r.Class ?? ""),
        paired: Boolean(r.Paired ?? true),
        connected: Boolean(r.Connected),
        battery_percent:
          typeof r.Battery === "number" && r.Battery >= 0 && r.Battery <= 100 ? Math.round(r.Battery) : null,
        rssi: typeof r.Rssi === "number" ? r.Rssi : null,
      });
    }
    for (const d of this.discovered) {
      if (!byId.has(d.id)) byId.set(d.id, d);
    }
    return [...byId.values()];
  }

  async startScan(durationMs: number): Promise<void> {
    this.requireWin32();
    const waitSec = Math.max(2, Math.min(10, Math.round(durationMs / 1000)));
    const script = `
Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null
[Windows.Devices.Enumeration.DeviceInformation, Windows.Devices.Enumeration, ContentType=WindowsRuntime] | Out-Null
$aqs = 'System.Devices.Aep.ProtocolId:="{e0cbf06c-cd8b-4647-bb8a-263b43f0f974}" OR System.Devices.Aep.ProtocolId:="{bb7bb05e-5972-42b5-94fc-76eaa7084d49}"'
$props = @('System.Devices.Aep.IsPaired','System.Devices.Aep.IsConnected','System.Devices.Aep.SignalStrength')
$task = [Windows.Devices.Enumeration.DeviceInformation]::FindAllAsync($aqs, $props)
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetGenericArguments().Count -eq 1 })[0]
$netTask = $asTask.MakeGenericMethod([Windows.Devices.Enumeration.DeviceInformationCollection]).Invoke($null, @($task))
$netTask.Wait(${waitSec * 1000}) | Out-Null
$list = foreach ($d in $netTask.Result) {
  if ([string]::IsNullOrWhiteSpace($d.Name)) { continue }
  [PSCustomObject]@{
    Id = $d.Id
    Name = $d.Name
    Paired = [bool]$d.Properties['System.Devices.Aep.IsPaired']
    Connected = [bool]$d.Properties['System.Devices.Aep.IsConnected']
    Rssi = $d.Properties['System.Devices.Aep.SignalStrength']
  }
}
@($list) | ConvertTo-Json -Compress
`;
    const out = await this.run(script, (waitSec + 5) * 1000);
    const raw = parseJsonArray<RawWinDevice>(out);
    this.discovered = raw
      .filter((r): r is RawWinDevice & { Id: string; Name: string } => Boolean(r.Id && r.Name))
      .map((r) => ({
        id: r.Id,
        name: r.Name,
        category: classifyBluetoothDevice(r.Name),
        paired: Boolean(r.Paired),
        connected: Boolean(r.Connected),
        battery_percent: null,
        rssi: typeof r.Rssi === "number" ? r.Rssi : null,
      }));
  }

  async stopScan(): Promise<void> {
    // WinRT FindAllAsync finishes per scan batch; nothing persistent to tear down.
  }

  async pair(deviceId: string): Promise<void> {
    this.requireWin32();
    const id = psQuote(deviceId);
    const script = `
Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null
[Windows.Devices.Enumeration.DeviceInformation, Windows.Devices.Enumeration, ContentType=WindowsRuntime] | Out-Null
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetGenericArguments().Count -eq 1 })[0]
$devTask = $asTask.MakeGenericMethod([Windows.Devices.Enumeration.DeviceInformation]).Invoke($null, @([Windows.Devices.Enumeration.DeviceInformation]::CreateFromIdAsync(${id})))
$devTask.Wait(10000) | Out-Null
$dev = $devTask.Result
if ($null -eq $dev) { throw 'Device not found' }
$pairTask = $asTask.MakeGenericMethod([Windows.Devices.Enumeration.DevicePairingResult]).Invoke($null, @($dev.Pairing.PairAsync()))
$pairTask.Wait(15000) | Out-Null
$status = $pairTask.Result.Status.ToString()
if ($status -ne 'Paired' -and $status -ne 'AlreadyPaired') { throw "Pairing failed: $status" }
`;
    await this.run(script, 25_000);
    this.discovered = this.discovered.filter((d) => d.id !== deviceId);
  }

  async connect(deviceId: string): Promise<void> {
    this.requireWin32();
    const id = psQuote(deviceId);
    await this.run(`Enable-PnpDevice -InstanceId ${id} -Confirm:$false -ErrorAction Stop`, 10_000);
  }

  async disconnect(deviceId: string): Promise<void> {
    this.requireWin32();
    const id = psQuote(deviceId);
    await this.run(`Disable-PnpDevice -InstanceId ${id} -Confirm:$false -ErrorAction Stop`, 10_000);
  }

  async remove(deviceId: string): Promise<void> {
    this.requireWin32();
    const id = psQuote(deviceId);
    await this.run(`pnputil /remove-device ${id} | Out-Null`, 15_000);
    this.discovered = this.discovered.filter((d) => d.id !== deviceId);
  }

  private requireWin32(): void {
    if (this.platform !== "win32") {
      throw new BluetoothError("unavailable", "Windows Bluetooth management is only supported on Windows 11");
    }
  }
}

function parseJsonArray<T>(raw: string): T[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const parsed: unknown = JSON.parse(trimmed);
  if (Array.isArray(parsed)) return parsed as T[];
  if (typeof parsed === "object" && parsed !== null) return [parsed as T];
  return [];
}

// ---------------------------------------------------------------------------
// BluetoothService
// ---------------------------------------------------------------------------

export interface BluetoothEvents {
  status: [state: BluetoothState];
  bluetooth_error: [error: Error];
}

export interface BluetoothServiceDeps {
  state: StateStore;
  adapter: BluetoothAdapter;
}

/** Relaxed interval while nothing needs fresh Bluetooth data (never faster than the configured interval). */
export const BLUETOOTH_IDLE_POLL_MS = 30_000;
/** A UI-requested boost expires on its own unless renewed, so a crashed UI cannot pin the fast interval. */
export const BLUETOOTH_BOOST_TTL_MS = 120_000;
/** Foreground apps during which background Bluetooth polling is suspended (no stutter while gaming). */
const BLUETOOTH_PAUSE_APPS: ReadonlySet<string> = new Set(GAMING_APPS);

export class BluetoothService extends EventEmitter<BluetoothEvents> {
  private readonly cfg: QouchPotatoConfig["bluetooth"];
  private readonly state: StateStore;
  private readonly adapter: BluetoothAdapter;

  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private scanTimer: ReturnType<typeof setTimeout> | null = null;
  private polling = false;
  private scanning = false;
  private disposed = false;
  private boost = false;
  private boostTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubscribeState: (() => void) | null = null;
  private pollInFlight = false;

  constructor(config: Pick<QouchPotatoConfig, "bluetooth">, deps: BluetoothServiceDeps) {
    super();
    this.cfg = config.bluetooth;
    this.state = deps.state;
    this.adapter = deps.adapter;
  }

  get enabled(): boolean {
    return this.cfg.enabled;
  }

  async start(): Promise<void> {
    if (!this.cfg.enabled) {
      this.state.updateBluetooth({
        available: false,
        powered: false,
        scanning: false,
        devices: [],
      });
      return;
    }
    if (this.disposed || this.polling) return;
    this.polling = true;
    this.unsubscribeState = this.state.subscribe((event) => {
      const d = event.diff;
      // Re-evaluate the schedule only when an input of `pollDelayMs()` changed.
      if (d.active_app !== undefined || d.media?.state !== undefined) this.reschedule();
    });
    await this.pollOnce();
  }

  /**
   * A UI that shows Bluetooth data registers/unregisters here: while boosted the fast interval
   * (`bluetooth.poll_interval_ms`) is used, even during gaming/playback. Expires after
   * `BLUETOOTH_BOOST_TTL_MS` unless renewed.
   */
  setBoostMode(on: boolean): void {
    if (this.boostTimer) clearTimeout(this.boostTimer);
    this.boostTimer = null;
    const changed = this.boost !== on;
    this.boost = on;
    if (on) {
      this.boostTimer = setTimeout(() => this.setBoostMode(false), BLUETOOTH_BOOST_TTL_MS);
      this.boostTimer.unref?.();
    }
    if (changed) this.reschedule();
  }

  get boosted(): boolean {
    return this.boost;
  }

  /** Delay until the next poll, or `null` while polling is paused (gaming / playback, no scan, no boost). */
  pollDelayMs(): number | null {
    const fast = this.cfg.poll_interval_ms;
    if (this.scanning || this.boost) return fast;
    const s = this.state.getState();
    if (BLUETOOTH_PAUSE_APPS.has(s.active_app) || s.media.state === "playing") return null;
    return Math.max(fast, BLUETOOTH_IDLE_POLL_MS);
  }

  private reschedule(): void {
    if (!this.polling || this.disposed || this.pollInFlight) return;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    const delay = this.pollDelayMs();
    if (delay === null) return;
    this.pollTimer = setTimeout(() => void this.pollOnce(), delay);
    this.pollTimer.unref?.();
  }

  stop(): void {
    this.polling = false;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    if (this.scanTimer) clearTimeout(this.scanTimer);
    this.scanTimer = null;
    if (this.boostTimer) clearTimeout(this.boostTimer);
    this.boostTimer = null;
    this.boost = false;
    this.unsubscribeState?.();
    this.unsubscribeState = null;
    if (this.scanning) {
      this.scanning = false;
      this.state.updateBluetooth({ scanning: false });
      void this.adapter.stopScan().catch(() => undefined);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    this.removeAllListeners();
  }

  private async pollOnce(): Promise<void> {
    this.pollInFlight = true;
    try {
      await this.refresh();
    } finally {
      this.pollInFlight = false;
    }
    this.reschedule();
  }

  /** Polls adapter status + device list and updates StateStore. Never throws. */
  async refresh(): Promise<BluetoothState> {
    if (!this.cfg.enabled) {
      this.state.updateBluetooth({
        available: false,
        powered: false,
        scanning: false,
        devices: [],
      });
      return this.state.getState().bluetooth;
    }
    try {
      const status = await this.adapter.getStatus();
      const devices = status.available ? sortDevices(await this.adapter.listDevices()) : [];
      this.state.updateBluetooth({
        available: status.available,
        powered: status.powered,
        scanning: status.available && status.powered ? this.scanning : false,
        devices,
      });
      const snapshot = this.state.getState().bluetooth;
      this.emit("status", snapshot);
      return snapshot;
    } catch (err) {
      this.emit("bluetooth_error", err as Error);
      return this.state.getState().bluetooth;
    }
  }

  async startScan(durationMs: number = this.cfg.scan_duration_ms): Promise<BluetoothState> {
    this.requireEnabled();
    if (!Number.isFinite(durationMs) || durationMs < 1000 || durationMs > 120_000) {
      throw new BluetoothError("invalid_argument", "scan duration_ms must be between 1000 and 120000");
    }
    if (this.scanTimer) clearTimeout(this.scanTimer);
    this.scanning = true;
    this.state.updateBluetooth({ scanning: true });
    try {
      await this.adapter.startScan(durationMs);
    } catch (err) {
      this.scanning = false;
      this.state.updateBluetooth({ scanning: false });
      throw err;
    }
    this.reschedule();
    this.scanTimer = setTimeout(() => {
      void this.stopScan().catch((e) => this.emit("bluetooth_error", e as Error));
    }, durationMs);
    this.scanTimer.unref?.();
    return this.refresh();
  }

  async stopScan(): Promise<BluetoothState> {
    this.requireEnabled();
    if (this.scanTimer) clearTimeout(this.scanTimer);
    this.scanTimer = null;
    this.scanning = false;
    await this.adapter.stopScan();
    this.state.updateBluetooth({ scanning: false });
    this.reschedule();
    return this.refresh();
  }

  async pair(deviceId: string): Promise<BluetoothState> {
    this.requireEnabled();
    const id = normalizeDeviceId(deviceId);
    await this.adapter.pair(id);
    return this.refresh();
  }

  async connect(deviceId: string): Promise<BluetoothState> {
    this.requireEnabled();
    const id = normalizeDeviceId(deviceId);
    await this.adapter.connect(id);
    return this.refresh();
  }

  async disconnect(deviceId: string): Promise<BluetoothState> {
    this.requireEnabled();
    const id = normalizeDeviceId(deviceId);
    await this.adapter.disconnect(id);
    return this.refresh();
  }

  async remove(deviceId: string): Promise<BluetoothState> {
    this.requireEnabled();
    const id = normalizeDeviceId(deviceId);
    await this.adapter.remove(id);
    return this.refresh();
  }

  private requireEnabled(): void {
    if (!this.cfg.enabled) throw new BluetoothError("disabled", "Bluetooth service is disabled in config");
    if (this.disposed) throw new BluetoothError("unavailable", "Bluetooth service is disposed");
  }
}
