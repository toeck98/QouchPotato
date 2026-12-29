import { describe, expect, it } from "vitest";
import { createKoffiDpapiAdapter } from "../src/core/secret-store.js";
import { createKoffiWin32HotkeyApi, createKoffiWin32InputApi } from "../src/platform/win32-input.js";
import { createKoffiWin32Api } from "../src/platform/win32-window.js";

/** The real bindings against the real Windows: signatures, types and the shipped `koffi` have to fit together. */
describe.runIf(process.platform === "win32")("koffi bindings on Windows", () => {
  it("lists windows with their process, title and class", () => {
    const api = createKoffiWin32Api();
    expect(api.GetCurrentThreadId()).toBeGreaterThan(0);
    const handles: number[] = [];
    api.EnumWindows((hwnd) => {
      handles.push(hwnd);
      return true;
    });
    expect(handles.length).toBeGreaterThan(0);
    // Any window may close in between; one that answers is enough.
    const windows = handles.map((h) => ({ ...api.GetWindowThreadProcessId(h), name: api.GetClassNameW(h) }));
    expect(windows.some((w) => w.pid > 0 && w.threadId > 0 && w.name !== "")).toBe(true);
    expect(api.IsWindow(0)).toBe(false);
    expect(api.GetWindowTextW(0)).toBe("");
    expect(Number.isSafeInteger(api.GetForegroundWindow())).toBe(true);
  });

  it("binds what brings a window to the front and finds a browser profile", () => {
    const api = createKoffiWin32Api();
    // Invalid handles and unknown titles: nothing on screen changes, no key is pressed.
    expect(api.FindMessageWindow("Chrome_MessageWindow", "no-such-profile")).toBe(0);
    expect(() => api.EnsureMessageQueue()).not.toThrow();
    expect(api.BringWindowToTop(0)).toBe(false);
    expect(() => api.SwitchToThisWindow(0, true)).not.toThrow();
  });

  it("binds SendInput", () => {
    // Nothing is sent: it would reach whatever window is in front.
    expect(createKoffiWin32InputApi().SendInput([])).toBe(0);
  });

  it("registers a hotkey and reads the message queue", () => {
    const api = createKoffiWin32HotkeyApi();
    const VK_F24 = 0x87;
    expect(api.RegisterHotKey(1, 0, VK_F24)).toBe(true);
    expect(api.PeekHotkeyMessage()).toBeNull();
    expect(api.UnregisterHotKey(1)).toBe(true);
    expect(api.UnregisterHotKey(1)).toBe(false);
  });

  it.each(["user", "machine"] as const)("encrypts with DPAPI (%s)", (scope) => {
    const reasons: string[] = [];
    const dpapi = createKoffiDpapiAdapter({ scope, onUnavailable: (r) => reasons.push(r) });
    expect(reasons).toEqual([]);
    const secret = Buffer.from("Geheimnis");
    const blob = dpapi?.protect(secret);
    expect(blob?.includes(secret)).toBe(false);
    expect(dpapi?.unprotect(blob as Buffer)).toEqual(secret);
  });
});
