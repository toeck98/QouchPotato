import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACTION_SWITCH_TO_LAUNCHER,
  ACTION_TOGGLE_AMBILIGHT,
  GlobalHotkeyListener,
  HOTKEY_ID_BASE,
  MOD,
  PM_REMOVE,
  VK,
  WM_HOTKEY,
  Win32GlobalHotkeyAdapter,
  createKoffiWin32HotkeyApi,
  decodeHotkeyMessage,
  encodeHotkeyMessage,
  parseHotkey,
  type HotkeyMessage,
  type Win32HotkeyApi,
} from "../src/index.js";
import { defaultConfig } from "./helpers/fakes.js";

/** In-memory RegisterHotKey backend: tests "press" keys by queueing WM_HOTKEY messages. */
class FakeHotkeyApi implements Win32HotkeyApi {
  readonly registered = new Map<number, { modifiers: number; vk: number }>();
  readonly unregistered: number[] = [];
  readonly queue: HotkeyMessage[] = [];
  /** VKs Windows refuses (already registered by another app / reserved). */
  readonly refuse = new Set<number>();
  peekError: Error | null = null;
  peekCalls = 0;

  RegisterHotKey(id: number, modifiers: number, vk: number): boolean {
    if (this.refuse.has(vk) || this.registered.has(id)) return false;
    this.registered.set(id, { modifiers, vk });
    return true;
  }
  UnregisterHotKey(id: number): boolean {
    this.unregistered.push(id);
    return this.registered.delete(id);
  }
  PeekHotkeyMessage(): HotkeyMessage | null {
    this.peekCalls++;
    if (this.peekError) throw this.peekError;
    return this.queue.shift() ?? null;
  }
  /** Simulates the user pressing a registered key. */
  press(vk: number): void {
    const entry = [...this.registered.entries()].find(([, r]) => r.vk === vk);
    if (!entry) throw new Error(`vk 0x${vk.toString(16)} is not registered`);
    this.queue.push({ id: entry[0], vk, modifiers: entry[1].modifiers });
  }
}

const ALL_NAMES = ["VK_BROWSER_HOME", "CTRL+SHIFT+VK_H", "ALT+VK_HOME", "VK_F12", "VK_F10"];

const adapters: Win32GlobalHotkeyAdapter[] = [];
afterEach(() => {
  for (const a of adapters.splice(0)) a.stop();
  vi.useRealTimers();
});

function setup(
  keys: Record<string, string> = defaultConfig().keymaps.global_intercept_keys,
  opts: { pollIntervalMs?: number } = {},
) {
  const listener = new GlobalHotkeyListener(keys);
  const api = new FakeHotkeyApi();
  const adapter = new Win32GlobalHotkeyAdapter(listener, { api, ...opts });
  adapters.push(adapter);
  const actions: string[] = [];
  listener.on("action", (a) => actions.push(a));
  return { listener, api, adapter, actions };
}

describe("WM_HOTKEY MSG encoding", () => {
  it("round-trips id, vk and modifiers for x64 and x86 layouts", () => {
    const msg = { id: HOTKEY_ID_BASE + 3, vk: VK.VK_BROWSER_HOME, modifiers: MOD.NOREPEAT };
    for (const ptr of [8, 4] as const) {
      const buf = encodeHotkeyMessage(msg, ptr);
      expect(buf.length).toBe(ptr === 8 ? 48 : 28);
      expect(buf.readUInt32LE(ptr)).toBe(WM_HOTKEY);
      expect(decodeHotkeyMessage(buf, ptr)).toEqual(msg);
    }
  });

  it("packs lParam as modifiers (low word) | vk (high word) at the right x64 offsets", () => {
    const buf = encodeHotkeyMessage({ id: 7, vk: 0xac, modifiers: 0x4000 }, 8);
    expect(buf.readUInt32LE(16)).toBe(7); // wParam
    expect(buf.readUInt32LE(24)).toBe((0xac << 16) | 0x4000); // lParam
  });

  it("ignores other messages and short buffers", () => {
    const other = Buffer.alloc(48);
    other.writeUInt32LE(0x0100 /* WM_KEYDOWN */, 8);
    expect(decodeHotkeyMessage(other)).toBeNull();
    expect(decodeHotkeyMessage(Buffer.alloc(10))).toBeNull();
    expect(decodeHotkeyMessage(encodeHotkeyMessage({ id: 1, vk: 1, modifiers: 0 }, 8).subarray(0, 40), 8)).toBeNull();
  });
});

describe("GlobalHotkeyListener.interceptedKeys", () => {
  it("lists only VK_* → ACTION_* entries of the config (CEC keys are handled elsewhere)", () => {
    const listener = new GlobalHotkeyListener(defaultConfig().keymaps.global_intercept_keys);
    expect(listener.hotkeys).toEqual([
      { vk: VK.VK_BROWSER_HOME, modifiers: 0 },
      { vk: VK.VK_H, modifiers: MOD.CONTROL | MOD.SHIFT },
      { vk: VK.VK_HOME, modifiers: MOD.ALT },
      { vk: VK.VK_F12, modifiers: 0 },
      { vk: VK.VK_F10, modifiers: 0 },
    ]);
  });
});

describe("hotkeys with modifiers", () => {
  it("parses a key with modifiers in front and refuses anything else", () => {
    expect(parseHotkey("VK_F10")).toEqual({ vk: VK.VK_F10, modifiers: 0 });
    expect(parseHotkey("ctrl + Shift + VK_H")).toEqual({ vk: VK.VK_H, modifiers: MOD.CONTROL | MOD.SHIFT });
    for (const spec of ["CTRL+H", "HYPER+VK_H", "VK_H+CTRL", "CEC_USER_CONTROL_ROOT_MENU", ""]) {
      expect(parseHotkey(spec), spec).toBeNull();
    }
  });

  it.each([
    ["CTRL+SHIFT+VK_H", VK.VK_H, MOD.CONTROL | MOD.SHIFT],
    ["ALT+VK_HOME", VK.VK_HOME, MOD.ALT],
  ])("%s goes back to the launcher", (name, vk, modifiers) => {
    const { api, adapter, actions, listener } = setup();
    expect(adapter.start().registered.map((r) => r.name)).toContain(name);
    expect([...api.registered.values()]).toContainEqual({ modifiers: modifiers | MOD.NOREPEAT, vk });
    api.press(vk);
    api.press(vk);
    adapter.poll();
    expect(actions).toEqual([ACTION_SWITCH_TO_LAUNCHER, ACTION_SWITCH_TO_LAUNCHER]);
    // The key alone stays an ordinary key.
    expect(listener.actionFor(vk)).toBeNull();
  });
});

describe("Win32GlobalHotkeyAdapter", () => {
  it("registers every configured VK_* key with MOD_NOREPEAT and unique ids", () => {
    const { api, adapter } = setup();
    const result = adapter.start();
    expect(result.failed).toEqual([]);
    expect(result.registered.map((r) => r.name)).toEqual(ALL_NAMES);
    expect([...api.registered.values()]).toEqual([
      { modifiers: MOD.NOREPEAT, vk: VK.VK_BROWSER_HOME },
      { modifiers: MOD.NOREPEAT | MOD.CONTROL | MOD.SHIFT, vk: VK.VK_H },
      { modifiers: MOD.NOREPEAT | MOD.ALT, vk: VK.VK_HOME },
      { modifiers: MOD.NOREPEAT, vk: VK.VK_F12 },
      { modifiers: MOD.NOREPEAT, vk: VK.VK_F10 },
    ]);
    expect(new Set(result.registered.map((r) => r.id)).size).toBe(5);
    expect(result.registered.every((r) => r.id >= HOTKEY_ID_BASE && r.id <= 0xbfff)).toBe(true);
    expect(adapter.running).toBe(true);
    expect(adapter.registrations).toHaveLength(5);
  });

  it("forwards WM_HOTKEY to GlobalHotkeyListener.handleKeyEvent as a down/up pair", () => {
    const { listener, api, adapter, actions } = setup();
    const spy = vi.spyOn(listener, "handleKeyEvent");
    const hotkeys: unknown[] = [];
    adapter.on("hotkey", (h) => hotkeys.push(h));
    adapter.start();

    api.press(VK.VK_BROWSER_HOME);
    expect(adapter.poll()).toBe(1);
    expect(spy.mock.calls).toEqual([
      [{ vk: VK.VK_BROWSER_HOME, down: true }],
      [{ vk: VK.VK_BROWSER_HOME, down: false }],
    ]);
    expect(actions).toEqual([ACTION_SWITCH_TO_LAUNCHER]);
    expect(hotkeys).toEqual([{ vk: VK.VK_BROWSER_HOME, name: "VK_BROWSER_HOME", action: ACTION_SWITCH_TO_LAUNCHER }]);
  });

  it("every press triggers its action again (the synthetic key-up resets the repeat guard)", () => {
    const { api, adapter, actions } = setup();
    adapter.start();
    api.press(VK.VK_F10);
    api.press(VK.VK_F10);
    api.press(VK.VK_BROWSER_HOME);
    expect(adapter.poll()).toBe(3);
    expect(actions).toEqual([ACTION_TOGGLE_AMBILIGHT, ACTION_TOGGLE_AMBILIGHT, ACTION_SWITCH_TO_LAUNCHER]);
  });

  it("polls the message queue on a timer without blocking", () => {
    vi.useFakeTimers();
    const { api, adapter, actions } = setup(undefined, { pollIntervalMs: 20 });
    adapter.start();
    api.press(VK.VK_F12);
    expect(actions).toEqual([]); // nothing is processed synchronously
    vi.advanceTimersByTime(20);
    expect(actions).toEqual([ACTION_SWITCH_TO_LAUNCHER]);
    const calls = api.peekCalls;
    vi.advanceTimersByTime(100);
    expect(api.peekCalls).toBe(calls + 5); // one non-blocking peek per idle tick
  });

  it("ignores messages for foreign / stale hotkey ids", () => {
    const { api, adapter, actions } = setup();
    adapter.start();
    api.queue.push({ id: 1, vk: VK.VK_F10, modifiers: 0 });
    expect(adapter.poll()).toBe(0);
    expect(actions).toEqual([]);
  });

  it("drains at most maxMessagesPerPoll messages per tick", () => {
    const listener = new GlobalHotkeyListener({ VK_F10: ACTION_TOGGLE_AMBILIGHT });
    const api = new FakeHotkeyApi();
    const adapter = new Win32GlobalHotkeyAdapter(listener, { api, maxMessagesPerPoll: 2 });
    adapters.push(adapter);
    adapter.start();
    for (let i = 0; i < 5; i++) api.press(VK.VK_F10);
    expect(adapter.poll()).toBe(2);
    expect(adapter.poll()).toBe(2);
    expect(adapter.poll()).toBe(1);
  });

  it("reports keys Windows refuses (e.g. reserved F12) instead of failing", () => {
    const { api, adapter, actions } = setup();
    api.refuse.add(VK.VK_F12);
    const result = adapter.start();
    expect(result.failed).toEqual([{ vk: VK.VK_F12, name: "VK_F12" }]);
    expect(result.registered.map((r) => r.name)).toEqual(ALL_NAMES.filter((n) => n !== "VK_F12"));
    api.press(VK.VK_F10);
    adapter.poll();
    expect(actions).toEqual([ACTION_TOGGLE_AMBILIGHT]);
  });

  it("a throwing RegisterHotKey counts as failed and is reported via hotkey_error", () => {
    const { api, adapter } = setup({ VK_F10: ACTION_TOGGLE_AMBILIGHT });
    const errors: Error[] = [];
    adapter.on("hotkey_error", (e) => errors.push(e));
    vi.spyOn(api, "RegisterHotKey").mockImplementation(() => {
      throw new Error("ffi boom");
    });
    expect(adapter.start().failed).toEqual([{ vk: VK.VK_F10, name: "VK_F10" }]);
    expect(errors.map((e) => e.message)).toEqual(["ffi boom"]);
  });

  it("stop() unregisters every hotkey and stops polling; it is idempotent and restartable", () => {
    vi.useFakeTimers();
    const { api, adapter, actions } = setup();
    const { registered } = adapter.start();
    adapter.stop();
    expect(api.unregistered.sort()).toEqual(registered.map((r) => r.id).sort());
    expect(api.registered.size).toBe(0);
    expect(adapter.running).toBe(false);
    const calls = api.peekCalls;
    vi.advanceTimersByTime(500);
    expect(api.peekCalls).toBe(calls);
    adapter.stop();
    expect(api.unregistered).toHaveLength(5);

    expect(adapter.start().registered).toHaveLength(5);
    api.press(VK.VK_BROWSER_HOME);
    vi.advanceTimersByTime(25);
    expect(actions).toEqual([ACTION_SWITCH_TO_LAUNCHER]);
  });

  it("start() is idempotent while running", () => {
    const { api, adapter } = setup();
    adapter.start();
    const again = adapter.start();
    expect(again.registered).toHaveLength(5);
    expect(api.registered.size).toBe(5);
  });

  it("creates the backend lazily: a factory is only called by start(), and its error propagates", () => {
    const listener = new GlobalHotkeyListener({ VK_F10: ACTION_TOGGLE_AMBILIGHT });
    const factory = vi.fn((): Win32HotkeyApi => {
      throw new Error('Optional dependency "koffi" could not be loaded');
    });
    const adapter = new Win32GlobalHotkeyAdapter(listener, { api: factory });
    adapters.push(adapter);
    expect(factory).not.toHaveBeenCalled();
    expect(() => adapter.start()).toThrow(/koffi/);
    expect(adapter.running).toBe(false);
    expect(adapter.poll()).toBe(0);
  });

  it("keeps polling when an action handler throws, and reports the error", () => {
    const { listener, api, adapter } = setup();
    const errors: string[] = [];
    adapter.on("hotkey_error", (e) => errors.push(e.message));
    listener.on("action", () => {
      throw new Error("handler exploded");
    });
    adapter.start();
    api.press(VK.VK_F10);
    api.press(VK.VK_F12);
    expect(() => adapter.poll()).not.toThrow();
    expect(errors).toEqual(["handler exploded", "handler exploded"]);
  });

  it("reports a failing PeekMessage once per failure streak and recovers", () => {
    const { api, adapter, actions } = setup();
    const errors: string[] = [];
    adapter.on("hotkey_error", (e) => errors.push(e.message));
    adapter.start();
    api.peekError = new Error("peek failed");
    adapter.poll();
    adapter.poll();
    expect(errors).toEqual(["peek failed"]);
    api.peekError = null;
    api.press(VK.VK_F10);
    expect(adapter.poll()).toBe(1);
    expect(actions).toEqual([ACTION_TOGGLE_AMBILIGHT]);
    api.peekError = new Error("again");
    adapter.poll();
    expect(errors).toEqual(["peek failed", "again"]);
  });

  it("errors without a hotkey_error listener are swallowed (the daemon must not crash)", () => {
    const { api, adapter } = setup();
    adapter.start();
    api.peekError = new Error("silent");
    expect(() => adapter.poll()).not.toThrow();
  });

  it("does nothing with an empty keymap", () => {
    const { api, adapter } = setup({ CEC_USER_CONTROL_F1_BLUE: "ACTION_TOGGLE_VPN_OVERLAY" });
    expect(adapter.start()).toEqual({ registered: [], failed: [] });
    expect(api.registered.size).toBe(0);
  });
});

describe("createKoffiWin32HotkeyApi", () => {
  /** Fake koffi: records signatures and emulates user32 with a WM_HOTKEY queue. */
  function fakeKoffi() {
    const signatures: string[] = [];
    const calls: { fn: string; args: unknown[] }[] = [];
    const pending: Buffer[] = [];
    const impls: Record<string, (...args: any[]) => number> = {
      RegisterHotKey: (...args) => (calls.push({ fn: "RegisterHotKey", args }), args[3] === VK.VK_F12 ? 0 : 1),
      UnregisterHotKey: (...args) => (calls.push({ fn: "UnregisterHotKey", args }), 1),
      PeekMessageW: (buf: Buffer, ...rest) => {
        calls.push({ fn: "PeekMessageW", args: rest });
        const next = pending.shift();
        if (!next) return 0;
        next.copy(buf);
        return 1;
      },
    };
    const koffi = {
      load: vi.fn((name: string) => {
        expect(name).toBe("user32.dll");
        return {
          func: (sig: string) => {
            signatures.push(sig);
            const name = /\b(\w+)\(/.exec(sig)![1]!;
            return impls[name]!;
          },
        };
      }),
    };
    return { koffi, signatures, calls, pending };
  }

  it("refuses non-Windows platforms without touching koffi", () => {
    const load = vi.fn();
    expect(() => createKoffiWin32HotkeyApi("linux", load)).toThrow(/only available on Windows/);
    expect(load).not.toHaveBeenCalled();
  });

  it("explains what to do when koffi is missing", () => {
    expect(() =>
      createKoffiWin32HotkeyApi("win32", () => {
        throw new Error("Cannot find module 'koffi'");
      }),
    ).toThrow(/koffi.*reinstall.*Cannot find module/);
  });

  it("binds RegisterHotKey / UnregisterHotKey / PeekMessageW with Win32 BOOL (int) results", () => {
    const { koffi, signatures } = fakeKoffi();
    createKoffiWin32HotkeyApi("win32", () => koffi);
    expect(signatures).toEqual([
      "int __stdcall RegisterHotKey(void *hWnd, int id, uint32 fsModifiers, uint32 vk)",
      "int __stdcall UnregisterHotKey(void *hWnd, int id)",
      "int __stdcall PeekMessageW(void *lpMsg, void *hWnd, uint32 wMsgFilterMin, uint32 wMsgFilterMax, uint32 wRemoveMsg)",
    ]);
  });

  it("registers thread hotkeys (hWnd = NULL) and maps BOOL to boolean", () => {
    const { koffi, calls } = fakeKoffi();
    const api = createKoffiWin32HotkeyApi("win32", () => koffi);
    expect(api.RegisterHotKey(HOTKEY_ID_BASE, MOD.NOREPEAT, VK.VK_BROWSER_HOME)).toBe(true);
    expect(api.RegisterHotKey(HOTKEY_ID_BASE + 1, MOD.NOREPEAT, VK.VK_F12)).toBe(false);
    expect(api.UnregisterHotKey(HOTKEY_ID_BASE)).toBe(true);
    expect(calls[0]).toEqual({
      fn: "RegisterHotKey",
      args: [null, HOTKEY_ID_BASE, MOD.NOREPEAT, VK.VK_BROWSER_HOME],
    });
    expect(calls[2]).toEqual({ fn: "UnregisterHotKey", args: [null, HOTKEY_ID_BASE] });
  });

  it("peeks only WM_HOTKEY with PM_REMOVE and decodes the MSG buffer (x64 and x86)", () => {
    for (const ptr of [8, 4] as const) {
      const { koffi, calls, pending } = fakeKoffi();
      const api = createKoffiWin32HotkeyApi("win32", () => koffi, ptr);
      expect(api.PeekHotkeyMessage()).toBeNull();
      pending.push(encodeHotkeyMessage({ id: HOTKEY_ID_BASE + 2, vk: VK.VK_F10, modifiers: MOD.NOREPEAT }, ptr));
      expect(api.PeekHotkeyMessage()).toEqual({
        id: HOTKEY_ID_BASE + 2,
        vk: VK.VK_F10,
        modifiers: MOD.NOREPEAT,
      });
      expect(calls.at(-1)).toEqual({
        fn: "PeekMessageW",
        args: [null, WM_HOTKEY, WM_HOTKEY, PM_REMOVE],
      });
    }
  });

  it("works end-to-end with the adapter", () => {
    const { koffi, pending } = fakeKoffi();
    const listener = new GlobalHotkeyListener({ VK_BROWSER_HOME: ACTION_SWITCH_TO_LAUNCHER });
    const actions: string[] = [];
    listener.on("action", (a) => actions.push(a));
    const adapter = new Win32GlobalHotkeyAdapter(listener, {
      api: () => createKoffiWin32HotkeyApi("win32", () => koffi),
    });
    adapters.push(adapter);
    const [reg] = adapter.start().registered;
    pending.push(encodeHotkeyMessage({ id: reg!.id, vk: VK.VK_BROWSER_HOME, modifiers: MOD.NOREPEAT }));
    adapter.poll();
    expect(actions).toEqual([ACTION_SWITCH_TO_LAUNCHER]);
  });
});
