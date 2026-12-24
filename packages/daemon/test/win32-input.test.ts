import { describe, expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import {
  ACTION_LAUNCH_JELLYFIN,
  ACTION_LAUNCH_YOUTUBE,
  ACTION_SWITCH_TO_LAUNCHER,
  ACTION_TOGGLE_AMBILIGHT,
  ACTION_TOGGLE_VPN_OVERLAY,
  GlobalHotkeyListener,
  InputRouter,
  KEYEVENTF,
  REMOTE_KEYS,
  SimulatedInputInjector,
  MockInputInjector,
  VK,
  Win32InputInjector,
  buildTextEvents,
  createKoffiWin32InputApi,
  encodeInputBuffer,
  isRemoteKey,
  loadConfig,
  resolveVirtualKey,
  type GlobalAction,
  type KeyboardInputEvent,
  type RemoteKey,
  type Win32InputApi,
} from "../src/index.js";

const CONFIG_PATH = fileURLToPath(new URL("../../../config/default.yaml", import.meta.url));

class RecordingApi implements Win32InputApi {
  readonly batches: KeyboardInputEvent[][] = [];
  /** Overrides the returned count (simulates UIPI blocking). */
  returnCount: number | null = null;
  SendInput(events: readonly KeyboardInputEvent[]): number {
    this.batches.push([...events]);
    return this.returnCount ?? events.length;
  }
  get all(): KeyboardInputEvent[] {
    return this.batches.flat();
  }
}

describe("Input: virtual key constants", () => {
  it("uses the official Win32 codes", () => {
    expect(VK.VK_UP).toBe(0x26);
    expect(VK.VK_DOWN).toBe(0x28);
    expect(VK.VK_LEFT).toBe(0x25);
    expect(VK.VK_RIGHT).toBe(0x27);
    expect(VK.VK_RETURN).toBe(0x0d);
    expect(VK.VK_ESCAPE).toBe(0x1b);
    expect(VK.VK_BROWSER_HOME).toBe(0xac);
    expect(VK.VK_F10).toBe(0x79);
    expect(VK.VK_F12).toBe(0x7b);
    expect(VK.VK_MEDIA_PLAY_PAUSE).toBe(0xb3);
    expect(VK.VK_VOLUME_MUTE).toBe(0xad);
  });

  it("resolves names and rejects invalid keys", () => {
    expect(resolveVirtualKey("VK_UP")).toBe(0x26);
    expect(resolveVirtualKey(0x41)).toBe(0x41);
    expect(() => resolveVirtualKey("VK_NOPE")).toThrow(/Unknown virtual key/);
    expect(() => resolveVirtualKey(0)).toThrow(RangeError);
    expect(() => resolveVirtualKey(300)).toThrow(RangeError);
  });

  it("validates logical keys", () => {
    expect(REMOTE_KEYS).toHaveLength(18);
    expect(isRemoteKey("PLAY_PAUSE")).toBe(true);
    expect(isRemoteKey("POWER")).toBe(false);
  });
});

describe("Input: Win32InputInjector virtual keys", () => {
  it("sends key down and key up in one SendInput batch", () => {
    const api = new RecordingApi();
    new Win32InputInjector(api).sendVirtualKey("VK_RETURN");
    expect(api.batches).toEqual([
      [
        { vk: 0x0d, scan: 0, flags: 0 },
        { vk: 0x0d, scan: 0, flags: KEYEVENTF.KEYUP },
      ],
    ]);
  });

  it("flags arrow keys as extended keys", () => {
    const api = new RecordingApi();
    new Win32InputInjector(api).sendVirtualKey("VK_UP");
    expect(api.all.map((e) => e.flags)).toEqual([KEYEVENTF.EXTENDEDKEY, KEYEVENTF.EXTENDEDKEY | KEYEVENTF.KEYUP]);
  });

  it("maps logical keys to virtual keys", () => {
    const api = new RecordingApi();
    const injector = new Win32InputInjector(api);
    const expected: Partial<Record<RemoteKey, number>> = {
      ENTER: VK.VK_RETURN,
      BACK: VK.VK_ESCAPE,
      PLAY_PAUSE: VK.VK_MEDIA_PLAY_PAUSE,
      STOP: VK.VK_MEDIA_STOP,
      NEXT: VK.VK_MEDIA_NEXT_TRACK,
      PREV: VK.VK_MEDIA_PREV_TRACK,
      VOL_UP: VK.VK_VOLUME_UP,
      VOL_DOWN: VK.VK_VOLUME_DOWN,
      MUTE: VK.VK_VOLUME_MUTE,
    };
    for (const [key, vk] of Object.entries(expected) as [RemoteKey, number][]) {
      api.batches.length = 0;
      injector.sendKey(key);
      expect(api.batches[0]![0]!.vk).toBe(vk);
    }
  });

  it("rejects colour keys (they are actions, not virtual keys)", () => {
    const injector = new Win32InputInjector(new RecordingApi());
    expect(() => injector.sendKey("RED")).toThrow(/no virtual-key mapping/);
  });

  it("throws when SendInput injects fewer events than requested", () => {
    const api = new RecordingApi();
    api.returnCount = 0;
    expect(() => new Win32InputInjector(api).sendVirtualKey(VK.VK_UP)).toThrow(/injected 0 of 2/);
  });
});

describe("Input: Win32InputInjector unicode text", () => {
  const unit = (u: number): KeyboardInputEvent[] => [
    { vk: 0, scan: u, flags: KEYEVENTF.UNICODE },
    { vk: 0, scan: u, flags: KEYEVENTF.UNICODE | KEYEVENTF.KEYUP },
  ];

  it("types ASCII with KEYEVENTF_UNICODE down/up pairs", () => {
    const api = new RecordingApi();
    new Win32InputInjector(api).sendText("Hi");
    expect(api.all).toEqual([...unit(0x48), ...unit(0x69)]);
  });

  it("types umlauts and ß as single code units", () => {
    const api = new RecordingApi();
    new Win32InputInjector(api).sendText("äöüß");
    expect(api.all).toEqual([...unit(0xe4), ...unit(0xf6), ...unit(0xfc), ...unit(0xdf)]);
  });

  it("splits emojis into UTF-16 surrogate pairs", () => {
    const api = new RecordingApi();
    new Win32InputInjector(api).sendText("😀"); // U+1F600 → D83D DE00
    expect(api.all).toEqual([...unit(0xd83d), ...unit(0xde00)]);
  });

  it("appends Enter when submit=true", () => {
    const api = new RecordingApi();
    new Win32InputInjector(api).sendText("ok", true);
    expect(api.all).toEqual([
      ...unit(0x6f),
      ...unit(0x6b),
      { vk: VK.VK_RETURN, scan: 0, flags: 0 },
      { vk: VK.VK_RETURN, scan: 0, flags: KEYEVENTF.KEYUP },
    ]);
    expect(api.batches).toHaveLength(1);
  });

  it("only presses Enter for empty text with submit, and nothing without", () => {
    const api = new RecordingApi();
    const injector = new Win32InputInjector(api);
    injector.sendText("");
    expect(api.batches).toHaveLength(0);
    injector.sendText("", true);
    expect(api.all.map((e) => e.vk)).toEqual([VK.VK_RETURN, VK.VK_RETURN]);
  });

  it("types newlines as Enter (CRLF only once)", () => {
    const events = buildTextEvents("a\r\nb\nc");
    const vks = events.map((e) => e.vk);
    expect(vks.filter((v) => v === VK.VK_RETURN)).toHaveLength(4); // 2 × (down+up)
  });
});

describe("Input: koffi SendInput binding", () => {
  it("refuses to load outside Windows", () => {
    expect(() => createKoffiWin32InputApi("linux")).toThrow(/only available on Windows/);
  });

  it("reports a missing koffi module with an install hint", () => {
    expect(() =>
      createKoffiWin32InputApi("win32", () => {
        throw new Error("Cannot find module 'koffi'");
      }),
    ).toThrow(/koffi.*reinstall/);
  });

  it("encodes INPUT structs (x64 layout) and calls SendInput", () => {
    const sendInput = vi.fn((_n: number, _buf: Buffer, _size: number) => 2);
    const koffi = { load: () => ({ func: () => sendInput }) };
    const api = createKoffiWin32InputApi("win32", () => koffi, 8);
    const events = [
      { vk: VK.VK_UP, scan: 0, flags: KEYEVENTF.EXTENDEDKEY },
      { vk: 0, scan: 0x20ac, flags: KEYEVENTF.UNICODE | KEYEVENTF.KEYUP },
    ];
    expect(api.SendInput(events)).toBe(2);
    const [n, buf, size] = sendInput.mock.calls[0]!;
    expect(n).toBe(2);
    expect(size).toBe(40);
    expect(buf.length).toBe(80);
    expect(buf.readUInt32LE(0)).toBe(1); // INPUT_KEYBOARD
    expect(buf.readUInt16LE(8)).toBe(VK.VK_UP);
    expect(buf.readUInt32LE(12)).toBe(KEYEVENTF.EXTENDEDKEY);
    expect(buf.readUInt16LE(40 + 10)).toBe(0x20ac);
    expect(buf.readUInt32LE(40 + 12)).toBe(KEYEVENTF.UNICODE | KEYEVENTF.KEYUP);
  });

  it("encodes the x86 layout with 28-byte structs", () => {
    const buf = encodeInputBuffer([{ vk: 0x41, scan: 0, flags: 0 }], 4);
    expect(buf.length).toBe(28);
    expect(buf.readUInt16LE(4)).toBe(0x41);
  });
});

describe("Input: SimulatedInputInjector", () => {
  it("records calls deterministically (MockInputInjector alias)", () => {
    const injector = new MockInputInjector();
    expect(injector).toBeInstanceOf(SimulatedInputInjector);
    injector.sendKey("UP");
    injector.sendVirtualKey("VK_F10");
    injector.sendText("Grüße 😀", true);
    expect(injector.calls).toEqual([
      { fn: "sendVirtualKey", vk: VK.VK_UP, key: "UP" },
      { fn: "sendVirtualKey", vk: VK.VK_F10 },
      { fn: "sendText", text: "Grüße 😀", submit: true },
    ]);
    expect(injector.virtualKeys).toEqual([VK.VK_UP, VK.VK_F10]);
    injector.reset();
    expect(injector.calls).toEqual([]);
  });
});

describe("Input: GlobalHotkeyListener interception", () => {
  const MAP = loadConfig({ path: CONFIG_PATH }).keymaps.global_intercept_keys;

  it("maps configured VK_* keys to actions and ignores CEC_* entries", () => {
    const l = new GlobalHotkeyListener(MAP);
    expect(l.actionFor(VK.VK_BROWSER_HOME)).toBe(ACTION_SWITCH_TO_LAUNCHER);
    expect(l.actionFor(VK.VK_F12)).toBe(ACTION_SWITCH_TO_LAUNCHER);
    expect(l.actionFor(VK.VK_F10)).toBe(ACTION_TOGGLE_AMBILIGHT);
    expect(l.ignoredEntries).toContain("CEC_USER_CONTROL_F2_RED");
    expect(l.ignoredEntries).toHaveLength(5);
  });

  it("swallows intercepted keys, emits the action once and ignores auto-repeat", () => {
    const l = new GlobalHotkeyListener(MAP);
    const actions: [GlobalAction, number][] = [];
    l.on("action", (a, vk) => actions.push([a, vk]));

    expect(l.handleKeyEvent({ vk: VK.VK_F10, down: true })).toEqual({
      intercepted: true,
      action: ACTION_TOGGLE_AMBILIGHT,
    });
    expect(l.handleKeyEvent({ vk: VK.VK_F10, down: true })).toEqual({
      intercepted: true,
      action: null,
    });
    expect(l.handleKeyEvent({ vk: VK.VK_F10, down: false })).toEqual({
      intercepted: true,
      action: null,
    });
    l.handleKeyEvent({ vk: VK.VK_F10, down: true });
    expect(actions).toEqual([
      [ACTION_TOGGLE_AMBILIGHT, VK.VK_F10],
      [ACTION_TOGGLE_AMBILIGHT, VK.VK_F10],
    ]);
  });

  it("passes normal keys through", () => {
    const passed: number[] = [];
    const l = new GlobalHotkeyListener(MAP, { onPassthrough: (e) => passed.push(e.vk) });
    const onAction = vi.fn();
    l.on("action", onAction);
    expect(l.handleKeyEvent({ vk: VK.VK_UP, down: true })).toEqual({
      intercepted: false,
      action: null,
    });
    expect(passed).toEqual([VK.VK_UP]);
    expect(onAction).not.toHaveBeenCalled();
  });
});

describe("Input: InputRouter", () => {
  function setup() {
    const injector = new SimulatedInputInjector();
    const hotkeys = new GlobalHotkeyListener({
      VK_F10: ACTION_TOGGLE_AMBILIGHT,
      VK_BROWSER_HOME: ACTION_SWITCH_TO_LAUNCHER,
    });
    const router = new InputRouter({ injector, hotkeys });
    const actions: [GlobalAction, string][] = [];
    router.on("action", (a, s) => actions.push([a, s]));
    return { injector, hotkeys, router, actions };
  }

  it("routes colour keys and HOME to actions without injecting", () => {
    const { router, injector, actions } = setup();
    expect(router.routeKey("RED")).toEqual({ kind: "action", action: ACTION_LAUNCH_YOUTUBE });
    router.routeKey("GREEN");
    router.routeKey("YELLOW");
    router.routeKey("BLUE");
    router.routeKey("HOME");
    expect(actions.map(([a]) => a)).toEqual([
      ACTION_LAUNCH_YOUTUBE,
      ACTION_LAUNCH_JELLYFIN,
      ACTION_TOGGLE_AMBILIGHT,
      ACTION_TOGGLE_VPN_OVERLAY,
      ACTION_SWITCH_TO_LAUNCHER,
    ]);
    expect(actions.every(([, s]) => s === "remote_key")).toBe(true);
    expect(injector.calls).toEqual([]);
  });

  it("injects navigation and media keys", () => {
    const { router, injector, actions } = setup();
    const keys: RemoteKey[] = [
      "UP",
      "DOWN",
      "LEFT",
      "RIGHT",
      "ENTER",
      "BACK",
      "PLAY_PAUSE",
      "STOP",
      "NEXT",
      "PREV",
      "VOL_UP",
      "VOL_DOWN",
      "MUTE",
    ];
    for (const k of keys) expect(router.routeKey(k).kind).toBe("key");
    expect(injector.virtualKeys).toEqual([
      VK.VK_UP,
      VK.VK_DOWN,
      VK.VK_LEFT,
      VK.VK_RIGHT,
      VK.VK_RETURN,
      VK.VK_ESCAPE,
      VK.VK_MEDIA_PLAY_PAUSE,
      VK.VK_MEDIA_STOP,
      VK.VK_MEDIA_NEXT_TRACK,
      VK.VK_MEDIA_PREV_TRACK,
      VK.VK_VOLUME_UP,
      VK.VK_VOLUME_DOWN,
      VK.VK_VOLUME_MUTE,
    ]);
    expect(actions).toEqual([]);
  });

  it("intercepts virtual keys that are configured as hotkeys, injects the others", () => {
    const { router, injector, actions } = setup();
    expect(router.routeVirtualKey("VK_F10")).toEqual({
      kind: "action",
      action: ACTION_TOGGLE_AMBILIGHT,
    });
    expect(router.routeVirtualKey(VK.VK_DOWN)).toEqual({ kind: "key", vk: VK.VK_DOWN });
    expect(actions).toEqual([[ACTION_TOGGLE_AMBILIGHT, "virtual_key"]]);
    expect(injector.virtualKeys).toEqual([VK.VK_DOWN]);
  });

  it("forwards hotkey listener actions and stops after dispose", () => {
    const { router, hotkeys, actions } = setup();
    hotkeys.handleKeyEvent({ vk: VK.VK_BROWSER_HOME, down: true });
    expect(actions).toEqual([[ACTION_SWITCH_TO_LAUNCHER, "hotkey"]]);
    router.dispose();
    expect(hotkeys.listenerCount("action")).toBe(0);
  });

  it("forwards text injection", () => {
    const { router, injector } = setup();
    router.sendText("Käse", true);
    expect(injector.calls).toEqual([{ fn: "sendText", text: "Käse", submit: true }]);
  });
});
