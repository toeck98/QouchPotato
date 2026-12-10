import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FocusGuard,
  HWND_TOP,
  SW,
  SWP,
  SimulatedWindowController,
  Win32WindowController,
  createKoffiWin32Api,
  createWindowController,
  type Win32Api,
} from "../src/index.js";

describe("SimulatedWindowController", () => {
  it("finds windows by class/title and pid and tracks focus", () => {
    const w = new SimulatedWindowController();
    const a = w.addWindow({ pid: 1, title: "A", className: "X" });
    const b = w.addWindow({ pid: 2, title: "B", className: "Y" });
    w.addWindow({ pid: 3, title: "hidden", visible: false });
    expect(w.findWindow({ className: "Y" })).toBe(b);
    expect(w.findWindow({ title: "A" })).toBe(a);
    expect(w.findWindow({ title: "nope" })).toBeNull();
    expect(w.findWindowByPid(2)).toBe(b);
    expect(w.findWindowByPid(3)).toBeNull();
    expect(w.listWindows()).toHaveLength(2);
    expect(w.getForegroundWindow()).toBeNull();
    expect(w.setForegroundWindow(a)).toBe(true);
    expect(w.getForegroundWindow()).toBe(a);
    w.removeWindow(a);
    expect(w.isWindowValid(a)).toBe(false);
    expect(w.getForegroundWindow()).toBeNull();
    expect(w.setForegroundWindow(a)).toBe(false);
  });

  it("restores minimized windows and honours denyForeground", () => {
    const w = new SimulatedWindowController();
    const a = w.addWindow({ pid: 1 });
    w.showWindow(a, SW.MINIMIZE);
    expect(w.isMinimized(a)).toBe(true);
    w.denyForeground = true;
    expect(w.setForegroundWindow(a)).toBe(false);
    w.denyForeground = false;
    expect(w.setForegroundWindow(a)).toBe(true);
    expect(w.isMinimized(a)).toBe(false);
  });
});

function fakeApi(overrides: Partial<Win32Api> = {}): Win32Api {
  return {
    FindWindowW: vi.fn(() => 0),
    SetForegroundWindow: vi.fn(() => true),
    ShowWindow: vi.fn(() => true),
    SetWindowPos: vi.fn(() => true),
    GetForegroundWindow: vi.fn(() => 0),
    GetWindowThreadProcessId: vi.fn(() => ({ threadId: 7, pid: 42 })),
    EnumWindows: vi.fn((cb: (h: number) => boolean) => {
      for (const h of [10, 20]) if (!cb(h)) break;
    }),
    IsWindow: vi.fn(() => true),
    IsWindowVisible: vi.fn(() => true),
    IsIconic: vi.fn(() => false),
    GetWindowTextW: vi.fn((h: number) => `win${h}`),
    GetClassNameW: vi.fn(() => "Cls"),
    GetCurrentThreadId: vi.fn(() => 1),
    AttachThreadInput: vi.fn(() => true),
    ...overrides,
  };
}

describe("Win32WindowController (fake binding)", () => {
  it("maps 0 handles to null and lists windows with info", () => {
    const api = fakeApi();
    const c = new Win32WindowController(api);
    expect(c.findWindow({ className: "X" })).toBeNull();
    expect(api.FindWindowW).toHaveBeenCalledWith("X", null);
    expect(c.getForegroundWindow()).toBeNull();
    expect(c.listWindows().map((w) => w.title)).toEqual(["win10", "win20"]);
    expect(c.findWindowByPid(42)).toBe(10);
    expect(c.findWindowByPid(99)).toBeNull();
  });

  it("restores minimized windows before foregrounding", () => {
    const api = fakeApi({ IsIconic: vi.fn(() => true) });
    const c = new Win32WindowController(api);
    expect(c.setForegroundWindow(10)).toBe(true);
    expect(api.ShowWindow).toHaveBeenCalledWith(10, SW.RESTORE);
  });

  it("falls back to AttachThreadInput when SetForegroundWindow is denied", () => {
    const sfw = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    const api = fakeApi({
      SetForegroundWindow: sfw,
      GetForegroundWindow: vi.fn(() => 55),
    });
    const c = new Win32WindowController(api);
    expect(c.setForegroundWindow(10)).toBe(true);
    expect(api.AttachThreadInput).toHaveBeenNthCalledWith(1, 1, 7, true);
    expect(api.AttachThreadInput).toHaveBeenNthCalledWith(2, 1, 7, false);
  });

  it("rejects invalid handles and builds SetWindowPos flags", () => {
    const api = fakeApi({ IsWindow: vi.fn((h: number) => h === 10) });
    const c = new Win32WindowController(api);
    expect(c.setForegroundWindow(99)).toBe(false);
    expect(c.showWindow(99)).toBe(false);
    expect(c.isWindowValid(0)).toBe(false);
    expect(c.setWindowPos(10)).toBe(true);
    expect(api.SetWindowPos).toHaveBeenCalledWith(10, HWND_TOP, 0, 0, 0, 0, SWP.NOMOVE | SWP.NOSIZE);
    c.setWindowPos(10, { x: 1, y: 2, width: 3, height: 4 });
    expect(api.SetWindowPos).toHaveBeenLastCalledWith(10, HWND_TOP, 1, 2, 3, 4, 0);
  });

  it("refuses to load the FFI binding off Windows", () => {
    const loader = vi.fn();
    expect(() => createKoffiWin32Api("linux", loader as never)).toThrow(/only available on Windows/);
    expect(loader).not.toHaveBeenCalled();
    expect(() =>
      createKoffiWin32Api("win32", () => {
        throw new Error("missing");
      }),
    ).toThrow(/koffi/);
  });

  it("createWindowController returns the simulated backend off Windows", () => {
    expect(createWindowController("linux")).toBeInstanceOf(SimulatedWindowController);
  });
});

describe("FocusGuard", () => {
  let w: SimulatedWindowController;
  let target: number;
  let other: number;
  beforeEach(() => {
    vi.useFakeTimers();
    w = new SimulatedWindowController();
    target = w.addWindow({ pid: 1, title: "TV" });
    other = w.addWindow({ pid: 2, title: "Popup" });
  });
  afterEach(() => vi.useRealTimers());

  it("skips without target, reports focused, restores stolen focus", () => {
    const onRestored = vi.fn();
    const g = new FocusGuard(w, {}, { onRestored });
    expect(g.enforceOnce()).toBe("skipped");
    g.setTarget(target);
    w.stealFocus(target);
    expect(g.enforceOnce()).toBe("focused");
    w.stealFocus(other);
    expect(g.enforceOnce()).toBe("restored");
    expect(w.getForegroundWindow()).toBe(target);
    expect(onRestored).toHaveBeenCalledWith({ from: other, to: target });
  });

  it("reports failure when Windows refuses and skips destroyed targets", () => {
    const onFailed = vi.fn();
    const g = new FocusGuard(w, {}, { onFailed });
    g.setTarget(target);
    w.stealFocus(other);
    w.denyForeground = true;
    expect(g.enforceOnce()).toBe("failed");
    expect(onFailed).toHaveBeenCalled();
    w.removeWindow(target);
    expect(g.enforceOnce()).toBe("skipped");
  });

  it("polls while running and stops", () => {
    const g = new FocusGuard(w, { intervalMs: 100 });
    g.setTarget(() => target);
    g.start();
    g.start();
    expect(g.running).toBe(true);
    w.stealFocus(other);
    vi.advanceTimersByTime(100);
    expect(w.getForegroundWindow()).toBe(target);
    g.stop();
    expect(g.running).toBe(false);
    w.stealFocus(other);
    vi.advanceTimersByTime(500);
    expect(w.getForegroundWindow()).toBe(other);
  });

  it("honours suspend/resume and allowed foreground windows", () => {
    const g = new FocusGuard(w, { isAllowedForeground: (h) => h === other });
    g.setTarget(target);
    w.stealFocus(other);
    expect(g.enforceOnce()).toBe("skipped");
    const g2 = new FocusGuard(w);
    g2.setTarget(target);
    g2.suspend();
    expect(g2.enforceOnce()).toBe("skipped");
    g2.resume();
    expect(g2.enforceOnce()).toBe("restored");
    g2.setTarget(null);
    expect(g2.getTarget()).toBeNull();
  });
});
