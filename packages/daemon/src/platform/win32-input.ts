import { EventEmitter } from "node:events";
import { createRequire } from "node:module";

/**
 * Win32 input routing for QouchPotato.
 *
 * - `InputInjector`          – platform-neutral interface (sendKey / sendVirtualKey / sendText)
 * - `Win32InputInjector`     – real implementation on top of a swappable `Win32InputApi` (SendInput)
 * - `createKoffiWin32InputApi()` – lazily loads `koffi` (Windows only, optional dependency)
 * - `SimulatedInputInjector` – deterministic recording backend (Linux CI, tests)
 * - `GlobalHotkeyListener`   – maps configured global intercept keys to actions, passes the rest through
 * - `InputRouter`            – routes logical remote keys (API/MQTT/PWA) to actions or virtual keys
 *
 * Note: the actual `WH_KEYBOARD_LL` hook is not part of this module. A hook procedure only has to
 * feed `GlobalHotkeyListener.handleKeyEvent()` and swallow the event when `intercepted` is true.
 */

// ---------------------------------------------------------------------------
// Logical keys (POST /api/v1/input/key)
// ---------------------------------------------------------------------------

export const REMOTE_KEYS = [
  "UP",
  "DOWN",
  "LEFT",
  "RIGHT",
  "ENTER",
  "BACK",
  "HOME",
  "PLAY_PAUSE",
  "STOP",
  "NEXT",
  "PREV",
  "VOL_UP",
  "VOL_DOWN",
  "MUTE",
  "RED",
  "GREEN",
  "YELLOW",
  "BLUE",
] as const;

export type RemoteKey = (typeof REMOTE_KEYS)[number];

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
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(VK, value);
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

export const GLOBAL_ACTIONS = [
  ACTION_SWITCH_TO_LAUNCHER,
  ACTION_TOGGLE_AMBILIGHT,
  ACTION_TOGGLE_VPN_OVERLAY,
  ACTION_LAUNCH_YOUTUBE,
  ACTION_LAUNCH_JELLYFIN,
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
      throw new Error(
        `SendInput injected ${sent} of ${events.length} events (blocked by UIPI / secure desktop?)`,
      );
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
 * Windows. Install it on the target machine with `pnpm add koffi`.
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
      `Optional dependency "koffi" could not be loaded; install it with "pnpm add koffi": ${(err as Error).message}`,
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
  | { fn: "sendVirtualKey"; vk: number; key?: RemoteKey }
  | { fn: "sendText"; text: string; submit: boolean };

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
}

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
  private readonly actions = new Map<number, GlobalAction>();
  private readonly held = new Set<number>();
  /** Config entries that are not `VK_* → ACTION_*` pairs (e.g. `CEC_*`, handled by the CEC service). */
  readonly ignoredEntries: string[] = [];

  constructor(
    interceptKeys: Readonly<Record<string, string>> = {},
    private readonly options: GlobalHotkeyOptions = {},
  ) {
    super();
    for (const [key, action] of Object.entries(interceptKeys)) {
      if (isVirtualKeyName(key) && isGlobalAction(action)) {
        this.actions.set(VK[key], action);
      } else {
        this.ignoredEntries.push(key);
      }
    }
  }

  actionFor(vk: number): GlobalAction | null {
    return this.actions.get(vk) ?? null;
  }

  isIntercepted(vk: number): boolean {
    return this.actions.has(vk);
  }

  /** Feed key events here (e.g. from a WH_KEYBOARD_LL hook); swallow when `intercepted`. */
  handleKeyEvent(event: HotkeyEvent): HotkeyResult {
    const action = this.actions.get(event.vk);
    if (action === undefined) {
      this.options.onPassthrough?.(event);
      return { intercepted: false, action: null };
    }
    if (!event.down) {
      this.held.delete(event.vk);
      return { intercepted: true, action: null };
    }
    if (this.held.has(event.vk)) return { intercepted: true, action: null }; // auto-repeat
    this.held.add(event.vk);
    this.emit("action", action, event.vk);
    return { intercepted: true, action };
  }
}

// ---------------------------------------------------------------------------
// Input router (API / MQTT / PWA → actions or injected keys)
// ---------------------------------------------------------------------------

export type RouteSource = "remote_key" | "virtual_key" | "hotkey";

export type RouteResult =
  | { kind: "action"; action: GlobalAction }
  | { kind: "key"; vk: number };

export interface InputRouterEvents {
  action: [action: GlobalAction, source: RouteSource];
}

export interface InputRouterOptions {
  injector: InputInjector;
  /** Optional hotkey listener whose actions are forwarded and whose map applies to `routeVirtualKey`. */
  hotkeys?: GlobalHotkeyListener;
  /** Overrides `DEFAULT_REMOTE_KEY_ACTIONS`. */
  keyActions?: Readonly<Partial<Record<RemoteKey, GlobalAction>>>;
}

export class InputRouter extends EventEmitter<InputRouterEvents> {
  private readonly injector: InputInjector;
  private readonly hotkeys: GlobalHotkeyListener | undefined;
  private readonly keyActions: Readonly<Partial<Record<RemoteKey, GlobalAction>>>;
  private readonly onHotkeyAction = (action: GlobalAction): void => {
    this.emit("action", action, "hotkey");
  };

  constructor(options: InputRouterOptions) {
    super();
    this.injector = options.injector;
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
