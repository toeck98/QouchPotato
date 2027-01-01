import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { REMOTE_KEYS, type RemoteKey } from "@qouchpotato/protocol";

/**
 * Win32 input routing for QouchPotato.
 *
 * - `InputInjector`          – platform-neutral interface (sendKey / sendVirtualKey / sendText)
 * - `Win32InputInjector`     – real implementation on top of a swappable `Win32InputApi` (SendInput)
 * - `createKoffiWin32InputApi()` – lazily loads `koffi` (Windows only, optional dependency)
 * - `SimulatedInputInjector` – deterministic recording backend (Linux CI, tests)
 * - `GlobalHotkeyListener`   – maps configured global intercept keys to actions, passes the rest through
 * - `Win32GlobalHotkeyAdapter` – registers the intercepted VK_* keys via RegisterHotKey and feeds WM_HOTKEY
 *                              (polled with PeekMessageW over lazy `koffi`) into `GlobalHotkeyListener`
 * - `InputRouter`            – routes logical remote keys (API/MQTT/PWA) to actions or virtual keys
 *
 * Note: a `WH_KEYBOARD_LL` hook is not part of this module. RegisterHotKey already swallows the registered
 * keys system-wide; any other key source only has to feed `GlobalHotkeyListener.handleKeyEvent()`.
 */

// ---------------------------------------------------------------------------
// Logical keys (POST /api/v1/input/key) – defined by the wire protocol
// ---------------------------------------------------------------------------

export { REMOTE_KEYS, type RemoteKey };

export function isRemoteKey(value: unknown): value is RemoteKey {
  return typeof value === "string" && (REMOTE_KEYS as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// Win32 constants
// ---------------------------------------------------------------------------

/** Win32 virtual-key codes (subset). */
export const VK = {
  VK_BACK: 0x08,
  VK_TAB: 0x09,
  VK_RETURN: 0x0d,
  VK_SHIFT: 0x10,
  VK_CONTROL: 0x11,
  VK_MENU: 0x12,
  VK_ESCAPE: 0x1b,
  VK_SPACE: 0x20,
  VK_PRIOR: 0x21,
  VK_NEXT: 0x22,
  VK_END: 0x23,
  VK_HOME: 0x24,
  VK_LEFT: 0x25,
  VK_UP: 0x26,
  VK_RIGHT: 0x27,
  VK_DOWN: 0x28,
  VK_INSERT: 0x2d,
  VK_DELETE: 0x2e,
  VK_H: 0x48,
  VK_F1: 0x70,
  VK_F2: 0x71,
  VK_F3: 0x72,
  VK_F4: 0x73,
  VK_F5: 0x74,
  VK_F6: 0x75,
  VK_F7: 0x76,
  VK_F8: 0x77,
  VK_F9: 0x78,
  VK_F10: 0x79,
  VK_F11: 0x7a,
  VK_F12: 0x7b,
  VK_BROWSER_BACK: 0xa6,
  VK_BROWSER_FORWARD: 0xa7,
  VK_BROWSER_REFRESH: 0xa8,
  VK_BROWSER_STOP: 0xa9,
  VK_BROWSER_SEARCH: 0xaa,
  VK_BROWSER_FAVORITES: 0xab,
  VK_BROWSER_HOME: 0xac,
  VK_VOLUME_MUTE: 0xad,
  VK_VOLUME_DOWN: 0xae,
  VK_VOLUME_UP: 0xaf,
  VK_MEDIA_NEXT_TRACK: 0xb0,
  VK_MEDIA_PREV_TRACK: 0xb1,
  VK_MEDIA_STOP: 0xb2,
  VK_MEDIA_PLAY_PAUSE: 0xb3,
} as const;

export type VirtualKeyName = keyof typeof VK;

export const KEYEVENTF = {
  EXTENDEDKEY: 0x0001,
  KEYUP: 0x0002,
  UNICODE: 0x0004,
  SCANCODE: 0x0008,
} as const;

export const INPUT_KEYBOARD = 1;

/** Keys that need KEYEVENTF_EXTENDEDKEY to be interpreted as the dedicated (non-numpad) key. */
const EXTENDED_VKS: ReadonlySet<number> = new Set([
  VK.VK_PRIOR,
  VK.VK_NEXT,
  VK.VK_END,
  VK.VK_HOME,
  VK.VK_LEFT,
  VK.VK_UP,
  VK.VK_RIGHT,
  VK.VK_DOWN,
  VK.VK_INSERT,
  VK.VK_DELETE,
]);

export function isVirtualKeyName(value: unknown): value is VirtualKeyName {
  return typeof value === "string" && Object.hasOwn(VK, value);
}

/** Resolves a `VK_*` name or a numeric key code (1..254) to a numeric virtual-key code. */
export function resolveVirtualKey(key: number | string): number {
  if (typeof key === "number") {
    if (!Number.isInteger(key) || key < 1 || key > 254) {
      throw new RangeError(`Invalid virtual-key code: ${key}`);
    }
    return key;
  }
  if (isVirtualKeyName(key)) return VK[key];
  throw new RangeError(`Unknown virtual key: ${key}`);
}

/** Logical key → Win32 virtual key. Colour keys have no virtual key (they are actions). */
export const REMOTE_KEY_TO_VK: Readonly<Partial<Record<RemoteKey, number>>> = {
  UP: VK.VK_UP,
  DOWN: VK.VK_DOWN,
  LEFT: VK.VK_LEFT,
  RIGHT: VK.VK_RIGHT,
  ENTER: VK.VK_RETURN,
  BACK: VK.VK_ESCAPE,
  HOME: VK.VK_BROWSER_HOME,
  PLAY_PAUSE: VK.VK_MEDIA_PLAY_PAUSE,
  STOP: VK.VK_MEDIA_STOP,
  NEXT: VK.VK_MEDIA_NEXT_TRACK,
  PREV: VK.VK_MEDIA_PREV_TRACK,
  VOL_UP: VK.VK_VOLUME_UP,
  VOL_DOWN: VK.VK_VOLUME_DOWN,
  MUTE: VK.VK_VOLUME_MUTE,
};

export function logicalKeyToVirtualKey(key: RemoteKey): number {
  const vk = REMOTE_KEY_TO_VK[key];
  if (vk === undefined) throw new Error(`Logical key ${key} has no virtual-key mapping`);
  return vk;
}

// ---------------------------------------------------------------------------
// Global intercept actions
// ---------------------------------------------------------------------------

export const ACTION_SWITCH_TO_LAUNCHER = "ACTION_SWITCH_TO_LAUNCHER";
export const ACTION_TOGGLE_AMBILIGHT = "ACTION_TOGGLE_AMBILIGHT";
export const ACTION_TOGGLE_VPN_OVERLAY = "ACTION_TOGGLE_VPN_OVERLAY";
export const ACTION_LAUNCH_YOUTUBE = "ACTION_LAUNCH_YOUTUBE";
export const ACTION_LAUNCH_JELLYFIN = "ACTION_LAUNCH_JELLYFIN";
export const ACTION_LAUNCH_TWITCH = "ACTION_LAUNCH_TWITCH";

export const GLOBAL_ACTIONS = [
  ACTION_SWITCH_TO_LAUNCHER,
  ACTION_TOGGLE_AMBILIGHT,
  ACTION_TOGGLE_VPN_OVERLAY,
  ACTION_LAUNCH_YOUTUBE,
  ACTION_LAUNCH_JELLYFIN,
  ACTION_LAUNCH_TWITCH,
] as const;

export type GlobalAction = (typeof GLOBAL_ACTIONS)[number];

export function isGlobalAction(value: unknown): value is GlobalAction {
  return typeof value === "string" && (GLOBAL_ACTIONS as readonly string[]).includes(value);
}

/** Logical keys that are routed to actions instead of being injected. */
export const DEFAULT_REMOTE_KEY_ACTIONS: Readonly<Partial<Record<RemoteKey, GlobalAction>>> = {
  RED: ACTION_LAUNCH_YOUTUBE,
  GREEN: ACTION_LAUNCH_JELLYFIN,
  YELLOW: ACTION_TOGGLE_AMBILIGHT,
  BLUE: ACTION_TOGGLE_VPN_OVERLAY,
  HOME: ACTION_SWITCH_TO_LAUNCHER,
};

// ---------------------------------------------------------------------------
// Injector interface
// ---------------------------------------------------------------------------

export interface InputInjector {
  /** Injects a logical remote key (throws for colour keys, which have no virtual key). */
  sendKey(key: RemoteKey): void;
  /** Injects a key press (down + up) for a `VK_*` name or numeric virtual-key code. */
  sendVirtualKey(key: number | string): void;
  /** Types Unicode text; `submit` finishes with Enter. `\n` / `\r\n` are typed as Enter. */
  sendText(text: string, submit?: boolean): void;
}

// ---------------------------------------------------------------------------
// Win32 SendInput binding
// ---------------------------------------------------------------------------

/** One KEYBDINPUT record. */
export interface KeyboardInputEvent {
  vk: number;
  scan: number;
  flags: number;
}

/** Thin, swappable binding to `user32!SendInput` (keyboard events only). */
export interface Win32InputApi {
  /** Returns the number of events that were successfully injected. */
  SendInput(events: readonly KeyboardInputEvent[]): number;
}

function virtualKeyEvents(vk: number): KeyboardInputEvent[] {
  const ext = EXTENDED_VKS.has(vk) ? KEYEVENTF.EXTENDEDKEY : 0;
  return [
    { vk, scan: 0, flags: ext },
    { vk, scan: 0, flags: ext | KEYEVENTF.KEYUP },
  ];
}

/** Builds the SendInput events for a text (one down/up pair per UTF-16 code unit). */
export function buildTextEvents(text: string, submit = false): KeyboardInputEvent[] {
  const events: KeyboardInputEvent[] = [];
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit === 0x0d || unit === 0x0a) {
      if (unit === 0x0d && text.charCodeAt(i + 1) === 0x0a) i++;
      events.push(...virtualKeyEvents(VK.VK_RETURN));
      continue;
    }
    // Surrogate pairs (emojis, …) are sent as two consecutive UTF-16 units.
    events.push(
      { vk: 0, scan: unit, flags: KEYEVENTF.UNICODE },
      { vk: 0, scan: unit, flags: KEYEVENTF.UNICODE | KEYEVENTF.KEYUP },
    );
  }
  if (submit) events.push(...virtualKeyEvents(VK.VK_RETURN));
  return events;
}

export class Win32InputInjector implements InputInjector {
  constructor(private readonly api: Win32InputApi = createKoffiWin32InputApi()) {}

  sendKey(key: RemoteKey): void {
    this.sendVirtualKey(logicalKeyToVirtualKey(key));
  }

  sendVirtualKey(key: number | string): void {
    this.dispatch(virtualKeyEvents(resolveVirtualKey(key)));
  }

  sendText(text: string, submit = false): void {
    const events = buildTextEvents(text, submit);
    if (events.length > 0) this.dispatch(events);
  }

  private dispatch(events: readonly KeyboardInputEvent[]): void {
    const sent = this.api.SendInput(events);
    if (sent !== events.length) {
      throw new Error(`SendInput injected ${sent} of ${events.length} events (blocked by UIPI / secure desktop?)`);
    }
  }
}

/**
 * Serialises events into an array of Win32 `INPUT` structures (type = INPUT_KEYBOARD).
 * x64: sizeof(INPUT) = 40, union at offset 8; x86: 28 / offset 4.
 */
export function encodeInputBuffer(events: readonly KeyboardInputEvent[], pointerSize: 4 | 8 = 8): Buffer {
  const unionOffset = pointerSize === 8 ? 8 : 4;
  const inputSize = pointerSize === 8 ? 40 : 28;
  const buf = Buffer.alloc(inputSize * events.length);
  events.forEach((e, i) => {
    const o = i * inputSize;
    buf.writeUInt32LE(INPUT_KEYBOARD, o);
    const u = o + unionOffset;
    buf.writeUInt16LE(e.vk, u); // wVk
    buf.writeUInt16LE(e.scan, u + 2); // wScan
    buf.writeUInt32LE(e.flags, u + 4); // dwFlags
    // time (u+8) and dwExtraInfo stay 0
  });
  return buf;
}

/** Minimal structural subset of koffi that is used (avoids a compile-time dependency). */
interface KoffiLib {
  func(signature: string): (...args: any[]) => any;
}
interface KoffiModule {
  load(name: string): KoffiLib;
}

/**
 * Creates the real `SendInput` binding via `koffi`. `koffi` is loaded lazily and only on
 * Windows.
 */
export function createKoffiWin32InputApi(
  platform: NodeJS.Platform = process.platform,
  loadKoffi: () => KoffiModule = () => createRequire(import.meta.url)("koffi") as KoffiModule,
  pointerSize: 4 | 8 = process.arch === "ia32" ? 4 : 8,
): Win32InputApi {
  if (platform !== "win32") {
    throw new Error(`Win32 input API is only available on Windows (current platform: ${platform})`);
  }
  let koffi: KoffiModule;
  try {
    koffi = loadKoffi();
  } catch (err) {
    throw new Error(
      `"koffi" could not be loaded; reinstall QouchPotato or run "pnpm install": ${(err as Error).message}`,
    );
  }
  const user32 = koffi.load("user32.dll");
  const SendInput = user32.func("uint32 __stdcall SendInput(uint32 count, uint8 *inputs, int size)");
  const inputSize = pointerSize === 8 ? 40 : 28;
  return {
    SendInput: (events) => {
      if (events.length === 0) return 0;
      return Number(SendInput(events.length, encodeInputBuffer(events, pointerSize), inputSize));
    },
  };
}

// ---------------------------------------------------------------------------
// Simulated backend
// ---------------------------------------------------------------------------

export type InputCall =
  { fn: "sendVirtualKey"; vk: number; key?: RemoteKey } | { fn: "sendText"; text: string; submit: boolean };

export class SimulatedInputInjector implements InputInjector {
  readonly calls: InputCall[] = [];

  sendKey(key: RemoteKey): void {
    this.calls.push({ fn: "sendVirtualKey", vk: logicalKeyToVirtualKey(key), key });
  }

  sendVirtualKey(key: number | string): void {
    this.calls.push({ fn: "sendVirtualKey", vk: resolveVirtualKey(key) });
  }

  sendText(text: string, submit = false): void {
    this.calls.push({ fn: "sendText", text, submit });
  }

  /** Virtual-key codes in the order they were injected. */
  get virtualKeys(): number[] {
    return this.calls.flatMap((c) => (c.fn === "sendVirtualKey" ? [c.vk] : []));
  }

  reset(): void {
    this.calls.length = 0;
  }
}

export { SimulatedInputInjector as MockInputInjector };

/** Real injector on Windows, simulated one elsewhere. */
export function createInputInjector(platform: NodeJS.Platform = process.platform): InputInjector {
  return platform === "win32" ? new Win32InputInjector() : new SimulatedInputInjector();
}

// ---------------------------------------------------------------------------
// Global hotkey interception (Bluetooth HID remote)
// ---------------------------------------------------------------------------

export interface HotkeyEvent {
  vk: number;
  down: boolean;
  /** Held modifiers (`MOD.ALT` | `MOD.CONTROL` | …); absent = none. */
  modifiers?: number;
}

/** A virtual key, optionally together with modifiers. */
export interface Hotkey {
  vk: number;
  /** `MOD.ALT` | `MOD.CONTROL` | `MOD.SHIFT` | `MOD.WIN`, 0 = the key alone. */
  modifiers: number;
}

const MODIFIER_NAMES = ["CTRL", "ALT", "SHIFT", "WIN"] as const;
type ModifierName = (typeof MODIFIER_NAMES)[number];

/** `VK_F10`, or with modifiers in front: `CTRL+SHIFT+VK_H`. `null`: not a hotkey (e.g. a `CEC_*` entry). */
export function parseHotkey(spec: string): Hotkey | null {
  const parts = spec.split("+").map((p) => p.trim());
  const key = parts.pop();
  if (!isVirtualKeyName(key)) return null;
  const bits: Readonly<Record<ModifierName, number>> = {
    CTRL: MOD.CONTROL,
    ALT: MOD.ALT,
    SHIFT: MOD.SHIFT,
    WIN: MOD.WIN,
  };
  let modifiers = 0;
  for (const part of parts) {
    const name = MODIFIER_NAMES.find((m) => m === part.toUpperCase());
    if (name === undefined) return null;
    modifiers |= bits[name];
  }
  return { vk: VK[key], modifiers };
}

/** Lookup key of a hotkey: virtual-key codes end at 0xfe. */
const hotkeyId = (vk: number, modifiers = 0): number => (modifiers << 8) | vk;

export interface HotkeyResult {
  /** True if the event must be swallowed (not delivered to the foreground app). */
  intercepted: boolean;
  /** Set only for the first key-down of an intercepted key (no repeats, no key-up). */
  action: GlobalAction | null;
}

export interface GlobalHotkeyEvents {
  action: [action: GlobalAction, vk: number];
}

export interface GlobalHotkeyOptions {
  /** Called for every event that is not intercepted. */
  onPassthrough?: (event: HotkeyEvent) => void;
}

export class GlobalHotkeyListener extends EventEmitter<GlobalHotkeyEvents> {
  private readonly actions = new Map<number, Hotkey & { action: GlobalAction }>();
  private readonly held = new Set<number>();
  /** Config entries that are not `[modifiers+]VK_* → ACTION_*` pairs (e.g. `CEC_*`, handled by the CEC service). */
  readonly ignoredEntries: string[] = [];

  constructor(
    interceptKeys: Readonly<Record<string, string>> = {},
    private readonly options: GlobalHotkeyOptions = {},
  ) {
    super();
    for (const [key, action] of Object.entries(interceptKeys)) {
      const hotkey = parseHotkey(key);
      if (hotkey && isGlobalAction(action)) {
        this.actions.set(hotkeyId(hotkey.vk, hotkey.modifiers), { ...hotkey, action });
      } else {
        this.ignoredEntries.push(key);
      }
    }
  }

  actionFor(vk: number, modifiers = 0): GlobalAction | null {
    return this.actions.get(hotkeyId(vk, modifiers))?.action ?? null;
  }

  /** All configured hotkeys (registration order of the config). */
  get hotkeys(): Hotkey[] {
    return [...this.actions.values()].map(({ vk, modifiers }) => ({ vk, modifiers }));
  }

  /** Virtual-key codes of {@link hotkeys}. */
  get interceptedKeys(): number[] {
    return this.hotkeys.map((h) => h.vk);
  }

  isIntercepted(vk: number, modifiers = 0): boolean {
    return this.actions.has(hotkeyId(vk, modifiers));
  }

  /** Feed key events here (e.g. from a WH_KEYBOARD_LL hook); swallow when `intercepted`. */
  handleKeyEvent(event: HotkeyEvent): HotkeyResult {
    const id = hotkeyId(event.vk, event.modifiers);
    const action = this.actions.get(id)?.action;
    if (action === undefined) {
      this.options.onPassthrough?.(event);
      return { intercepted: false, action: null };
    }
    if (!event.down) {
      this.held.delete(id);
      return { intercepted: true, action: null };
    }
    if (this.held.has(id)) return { intercepted: true, action: null }; // auto-repeat
    this.held.add(id);
    this.emit("action", action, event.vk);
    return { intercepted: true, action };
  }
}

// ---------------------------------------------------------------------------
// Native global hotkeys (RegisterHotKey + PeekMessageW polling)
// ---------------------------------------------------------------------------

export const WM_HOTKEY = 0x0312;
export const PM_REMOVE = 0x0001;
/** RegisterHotKey modifier flags. */
export const MOD = {
  ALT: 0x0001,
  CONTROL: 0x0002,
  SHIFT: 0x0004,
  WIN: 0x0008,
  /** Holding the key does not produce repeated WM_HOTKEY messages. */
  NOREPEAT: 0x4000,
} as const;
/** First hotkey id used by the adapter (application range is 0x0000–0xBFFF). */
export const HOTKEY_ID_BASE = 0x5150;

/** One WM_HOTKEY message: `wParam` = hotkey id, `lParam` = modifiers (low word) | vk (high word). */
export interface HotkeyMessage {
  id: number;
  vk: number;
  modifiers: number;
}

/**
 * Thin, swappable binding to `user32!RegisterHotKey` / `UnregisterHotKey` / `PeekMessageW`.
 * Hotkeys are registered for the calling thread (hWnd = NULL), so WM_HOTKEY lands in the message queue of
 * Node's main thread and is drained there without a window or a blocking message loop.
 */
export interface Win32HotkeyApi {
  RegisterHotKey(id: number, modifiers: number, vk: number): boolean;
  UnregisterHotKey(id: number): boolean;
  /** Removes and returns the next pending WM_HOTKEY of the calling thread, or `null` (never blocks). */
  PeekHotkeyMessage(): HotkeyMessage | null;
}

/** Byte offsets of `MSG.message`, `MSG.wParam`, `MSG.lParam` (x64: 48-byte struct, x86: 28). */
function msgLayout(pointerSize: 4 | 8): {
  size: number;
  message: number;
  wParam: number;
  lParam: number;
} {
  return pointerSize === 8
    ? { size: 48, message: 8, wParam: 16, lParam: 24 }
    : { size: 28, message: 4, wParam: 8, lParam: 12 };
}

/** Decodes a raw Win32 `MSG` structure; returns `null` if it is not a WM_HOTKEY. */
export function decodeHotkeyMessage(buf: Buffer, pointerSize: 4 | 8 = 8): HotkeyMessage | null {
  const l = msgLayout(pointerSize);
  if (buf.length < l.size || buf.readUInt32LE(l.message) !== WM_HOTKEY) return null;
  const id = buf.readUInt32LE(l.wParam); // hotkey ids fit into 32 bits
  const lParam = buf.readUInt32LE(l.lParam);
  return { id, modifiers: lParam & 0xffff, vk: (lParam >>> 16) & 0xffff };
}

/** Encodes a WM_HOTKEY `MSG` (counterpart of {@link decodeHotkeyMessage}, used by tests and fakes). */
export function encodeHotkeyMessage(msg: HotkeyMessage, pointerSize: 4 | 8 = 8): Buffer {
  const l = msgLayout(pointerSize);
  const buf = Buffer.alloc(l.size);
  buf.writeUInt32LE(WM_HOTKEY, l.message);
  buf.writeUInt32LE(msg.id >>> 0, l.wParam);
  buf.writeUInt32LE((((msg.vk & 0xffff) << 16) | (msg.modifiers & 0xffff)) >>> 0, l.lParam);
  return buf;
}

/**
 * Creates the real hotkey binding via `koffi` (lazily loaded, Windows only).
 */
export function createKoffiWin32HotkeyApi(
  platform: NodeJS.Platform = process.platform,
  loadKoffi: () => KoffiModule = () => createRequire(import.meta.url)("koffi") as KoffiModule,
  pointerSize: 4 | 8 = process.arch === "ia32" ? 4 : 8,
): Win32HotkeyApi {
  if (platform !== "win32") {
    throw new Error(`Win32 hotkey API is only available on Windows (current platform: ${platform})`);
  }
  let koffi: KoffiModule;
  try {
    koffi = loadKoffi();
  } catch (err) {
    throw new Error(
      `"koffi" could not be loaded; reinstall QouchPotato or run "pnpm install": ${(err as Error).message}`,
    );
  }
  const user32 = koffi.load("user32.dll");
  // BOOL is a 32-bit int in Win32; a Buffer passed to `void *` is handed over by address (PeekMessageW writes into it).
  const RegisterHotKey = user32.func("int __stdcall RegisterHotKey(void *hWnd, int id, uint32 fsModifiers, uint32 vk)");
  const UnregisterHotKey = user32.func("int __stdcall UnregisterHotKey(void *hWnd, int id)");
  const PeekMessageW = user32.func(
    "int __stdcall PeekMessageW(void *lpMsg, void *hWnd, uint32 wMsgFilterMin, uint32 wMsgFilterMax, uint32 wRemoveMsg)",
  );
  const msg = Buffer.alloc(64); // >= sizeof(MSG) on x86 and x64
  return {
    RegisterHotKey: (id, modifiers, vk) => Number(RegisterHotKey(null, id, modifiers, vk)) !== 0,
    UnregisterHotKey: (id) => Number(UnregisterHotKey(null, id)) !== 0,
    PeekHotkeyMessage: () => {
      msg.fill(0);
      if (Number(PeekMessageW(msg, null, WM_HOTKEY, WM_HOTKEY, PM_REMOVE)) === 0) return null;
      return decodeHotkeyMessage(msg, pointerSize);
    },
  };
}

export interface HotkeyRegistration {
  id: number;
  vk: number;
  /** `MOD.*` flags of the hotkey itself, 0 = none. */
  modifiers: number;
  /** `VK_*` name if known (else the hex code), with modifiers in front: `CTRL+SHIFT+VK_H`. */
  name: string;
}

export interface HotkeyStartResult {
  registered: HotkeyRegistration[];
  /** Keys Windows refused (already taken by another app, or reserved such as F12 for debuggers). */
  failed: { vk: number; name: string }[];
}

export interface Win32HotkeyAdapterEvents {
  /** A registered hotkey was pressed and forwarded to the listener. */
  hotkey: [info: { vk: number; name: string; action: GlobalAction | null }];
  hotkey_error: [error: Error];
}

export interface Win32HotkeyAdapterOptions {
  /** Backend or lazy factory (only invoked by `start()`). Default: {@link createKoffiWin32HotkeyApi}. */
  api?: Win32HotkeyApi | (() => Win32HotkeyApi);
  /** Message-queue polling interval. Default 25 ms. */
  pollIntervalMs?: number;
  /** Upper bound of messages drained per tick (protects against a misbehaving backend). Default 64. */
  maxMessagesPerPoll?: number;
  /** Extra modifiers for every hotkey. Default `MOD.NOREPEAT` (no auto-repeat while held). */
  modifiers?: number;
}

const VK_NAMES: ReadonlyMap<number, string> = new Map(Object.entries(VK).map(([name, code]) => [code, name]));
const vkName = (vk: number): string => VK_NAMES.get(vk) ?? `0x${vk.toString(16).padStart(2, "0")}`;
const hotkeyName = ({ vk, modifiers }: Hotkey): string =>
  [
    modifiers & MOD.CONTROL ? "CTRL" : "",
    modifiers & MOD.ALT ? "ALT" : "",
    modifiers & MOD.SHIFT ? "SHIFT" : "",
    modifiers & MOD.WIN ? "WIN" : "",
    vkName(vk),
  ]
    .filter(Boolean)
    .join("+");

/**
 * Registers every intercepted `VK_*` key of a {@link GlobalHotkeyListener} as a system-wide hotkey (e.g. the HOME
 * button of a Bluetooth remote = VK_BROWSER_HOME) and feeds incoming WM_HOTKEY messages into
 * `listener.handleKeyEvent()`. WM_HOTKEY only reports key presses, so each message becomes a down + up pair.
 */
export class Win32GlobalHotkeyAdapter extends EventEmitter<Win32HotkeyAdapterEvents> {
  private readonly pollIntervalMs: number;
  private readonly maxMessagesPerPoll: number;
  private readonly modifiers: number;
  private readonly byId = new Map<number, HotkeyRegistration>();
  private api: Win32HotkeyApi | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private pollFailing = false;

  constructor(
    private readonly listener: GlobalHotkeyListener,
    private readonly options: Win32HotkeyAdapterOptions = {},
  ) {
    super();
    this.pollIntervalMs = Math.max(1, options.pollIntervalMs ?? 25);
    this.maxMessagesPerPoll = Math.max(1, options.maxMessagesPerPoll ?? 64);
    this.modifiers = options.modifiers ?? MOD.NOREPEAT;
  }

  get running(): boolean {
    return this.timer !== null;
  }

  get registrations(): HotkeyRegistration[] {
    return [...this.byId.values()];
  }

  /**
   * Registers the hotkeys and starts polling. Idempotent. Throws if the backend cannot be created
   * (e.g. koffi missing); individual keys Windows refuses are reported in `failed`, not thrown.
   */
  start(): HotkeyStartResult {
    if (this.running) return { registered: this.registrations, failed: [] };
    const api = this.resolveApi();
    const result: HotkeyStartResult = { registered: [], failed: [] };
    this.listener.hotkeys.forEach((hotkey, i) => {
      const reg: HotkeyRegistration = { id: HOTKEY_ID_BASE + i, ...hotkey, name: hotkeyName(hotkey) };
      const { vk } = reg;
      let ok = false;
      try {
        ok = api.RegisterHotKey(reg.id, this.modifiers | reg.modifiers, vk);
      } catch (err) {
        this.emitError(err);
      }
      if (ok) {
        this.byId.set(reg.id, reg);
        result.registered.push(reg);
      } else {
        result.failed.push({ vk, name: reg.name });
      }
    });
    this.timer = setInterval(() => this.poll(), this.pollIntervalMs);
    this.timer.unref?.();
    return result;
  }

  /** Drains pending WM_HOTKEY messages (called by the interval; public for tests). Returns the number handled. */
  poll(): number {
    const api = this.api;
    if (!api) return 0;
    let handled = 0;
    for (let i = 0; i < this.maxMessagesPerPoll; i++) {
      let msg: HotkeyMessage | null;
      try {
        msg = api.PeekHotkeyMessage();
      } catch (err) {
        // Report once per failure streak instead of every tick.
        if (!this.pollFailing) this.emitError(err);
        this.pollFailing = true;
        return handled;
      }
      this.pollFailing = false;
      if (msg === null) break;
      const reg = this.byId.get(msg.id);
      if (!reg) continue; // not ours (e.g. stale id after a restart)
      handled++;
      this.dispatch(reg);
    }
    return handled;
  }

  /** Unregisters all hotkeys and stops polling. Idempotent. */
  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    const api = this.api;
    for (const reg of this.byId.values()) {
      try {
        api?.UnregisterHotKey(reg.id);
      } catch (err) {
        this.emitError(err);
      }
    }
    this.byId.clear();
    this.pollFailing = false;
  }

  private resolveApi(): Win32HotkeyApi {
    if (this.api) return this.api;
    const source = this.options.api ?? (() => createKoffiWin32HotkeyApi());
    this.api = typeof source === "function" ? source() : source;
    return this.api;
  }

  private dispatch(reg: HotkeyRegistration): void {
    try {
      const key = { vk: reg.vk, ...(reg.modifiers ? { modifiers: reg.modifiers } : {}) };
      const { action } = this.listener.handleKeyEvent({ ...key, down: true });
      this.listener.handleKeyEvent({ ...key, down: false });
      this.emit("hotkey", { vk: reg.vk, name: reg.name, action });
    } catch (err) {
      this.emitError(err); // a throwing action handler must not kill the polling loop
    }
  }

  private emitError(err: unknown): void {
    const error = err instanceof Error ? err : new Error(String(err));
    if (this.listenerCount("hotkey_error") > 0) this.emit("hotkey_error", error);
  }
}

// ---------------------------------------------------------------------------
// Input router (API / MQTT / PWA → actions or injected keys)
// ---------------------------------------------------------------------------

export type RouteSource = "remote_key" | "virtual_key" | "hotkey";

export type RouteResult =
  { kind: "action"; action: GlobalAction } | { kind: "key"; vk: number } | { kind: "media" } | { kind: "app" };

export interface InputRouterEvents {
  action: [action: GlobalAction, source: RouteSource];
}

export interface InputRouterOptions {
  injector: InputInjector;
  /** Optional hotkey listener whose actions are forwarded and whose map applies to `routeVirtualKey`. */
  hotkeys?: GlobalHotkeyListener;
  /** `true`: the key was handled and is not pressed on this computer. */
  onMediaKey?: (key: "toggle" | "stop" | "next" | "previous") => boolean;
  /** The app on the screen takes its keys from the daemon. `true`: as above. */
  onAppKey?: (key: RemoteKey) => boolean;
  /** Overrides `DEFAULT_REMOTE_KEY_ACTIONS`. */
  keyActions?: Readonly<Partial<Record<RemoteKey, GlobalAction>>>;
}

const MEDIA_KEYS: Readonly<Partial<Record<RemoteKey, "toggle" | "stop" | "next" | "previous">>> = {
  PLAY_PAUSE: "toggle",
  STOP: "stop",
  NEXT: "next",
  PREV: "previous",
};

export class InputRouter extends EventEmitter<InputRouterEvents> {
  private readonly injector: InputInjector;
  private readonly hotkeys: GlobalHotkeyListener | undefined;
  private readonly onMediaKey: InputRouterOptions["onMediaKey"];
  private readonly onAppKey: InputRouterOptions["onAppKey"];
  private readonly keyActions: Readonly<Partial<Record<RemoteKey, GlobalAction>>>;
  private readonly onHotkeyAction = (action: GlobalAction): void => {
    this.emit("action", action, "hotkey");
  };

  constructor(options: InputRouterOptions) {
    super();
    this.injector = options.injector;
    this.onMediaKey = options.onMediaKey;
    this.onAppKey = options.onAppKey;
    this.hotkeys = options.hotkeys;
    this.keyActions = options.keyActions ?? DEFAULT_REMOTE_KEY_ACTIONS;
    this.hotkeys?.on("action", this.onHotkeyAction);
  }

  /** Colour keys / HOME → action event; everything else → virtual key injection. */
  routeKey(key: RemoteKey): RouteResult {
    const action = this.keyActions[key];
    if (action !== undefined) {
      this.emit("action", action, "remote_key");
      return { kind: "action", action };
    }
    const media = MEDIA_KEYS[key];
    if (media && this.onMediaKey?.(media)) return { kind: "media" };
    if (this.onAppKey?.(key)) return { kind: "app" };
    const vk = logicalKeyToVirtualKey(key);
    this.injector.sendVirtualKey(vk);
    return { kind: "key", vk };
  }

  /** Intercepted virtual keys become actions, all others are injected. */
  routeVirtualKey(key: number | string): RouteResult {
    const vk = resolveVirtualKey(key);
    const action = this.hotkeys?.actionFor(vk) ?? null;
    if (action !== null) {
      this.emit("action", action, "virtual_key");
      return { kind: "action", action };
    }
    this.injector.sendVirtualKey(vk);
    return { kind: "key", vk };
  }

  sendText(text: string, submit = false): void {
    this.injector.sendText(text, submit);
  }

  dispose(): void {
    this.hotkeys?.off("action", this.onHotkeyAction);
    this.removeAllListeners();
  }
}
