import { createRequire } from "node:module";

/**
 * Win32 window management for QouchPotato.
 *
 * - `WindowController`          – platform-neutral interface used by the daemon
 * - `Win32WindowController`     – real implementation on top of a `Win32Api` binding
 * - `createKoffiWin32Api()`     – lazily loads `koffi` (Windows only, optional dependency)
 * - `SimulatedWindowController` – deterministic in-memory backend (Linux CI, tests)
 * - `FocusGuard`                – pulls focus back to the target app when a popup steals it
 */

/** Opaque window handle (HWND as number). `0` is never a valid handle. */
export type WindowHandle = number;

export const SW = {
  HIDE: 0,
  SHOWNORMAL: 1,
  SHOWMINIMIZED: 2,
  SHOWMAXIMIZED: 3,
  SHOW: 5,
  MINIMIZE: 6,
  RESTORE: 9,
} as const;

export const SWP = {
  NOSIZE: 0x0001,
  NOMOVE: 0x0002,
  NOZORDER: 0x0004,
  NOACTIVATE: 0x0010,
  SHOWWINDOW: 0x0040,
} as const;

export const HWND_TOP = 0;
export const HWND_TOPMOST = -1;
export const HWND_NOTOPMOST = -2;

export interface WindowInfo {
  handle: WindowHandle;
  pid: number;
  title: string;
  className: string;
  visible: boolean;
}

export interface FindWindowQuery {
  className?: string;
  title?: string;
}

export interface WindowPosOptions {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  /** `HWND_TOP` (default), `HWND_TOPMOST`, `HWND_NOTOPMOST` or a window handle. */
  insertAfter?: number;
  /** Extra SWP_* flags. */
  flags?: number;
}

export interface WindowController {
  /** Exact class/title match (FindWindowW semantics). */
  findWindow(query: FindWindowQuery): WindowHandle | null;
  /** Best visible top-level window of the given process (prefers titled windows). */
  findWindowByPid(pid: number): WindowHandle | null;
  /** All visible top-level windows. */
  listWindows(): WindowInfo[];
  getWindowInfo(handle: WindowHandle): WindowInfo | null;
  /** Restores minimized windows and brings the window to the foreground. */
  setForegroundWindow(handle: WindowHandle): boolean;
  showWindow(handle: WindowHandle, cmd?: number): boolean;
  setWindowPos(handle: WindowHandle, options?: WindowPosOptions): boolean;
  getForegroundWindow(): WindowHandle | null;
  isWindowValid(handle: WindowHandle): boolean;
}

// ---------------------------------------------------------------------------
// Real Win32 implementation
// ---------------------------------------------------------------------------

/** Thin 1:1 binding of the user32/kernel32 functions that are used. */
export interface Win32Api {
  FindWindowW(className: string | null, title: string | null): number;
  SetForegroundWindow(hwnd: number): boolean;
  ShowWindow(hwnd: number, cmd: number): boolean;
  SetWindowPos(
    hwnd: number,
    insertAfter: number,
    x: number,
    y: number,
    cx: number,
    cy: number,
    flags: number,
  ): boolean;
  GetForegroundWindow(): number;
  GetWindowThreadProcessId(hwnd: number): { threadId: number; pid: number };
  /** Calls `cb` for each top-level window until it returns `false`. */
  EnumWindows(cb: (hwnd: number) => boolean): void;
  IsWindow(hwnd: number): boolean;
  IsWindowVisible(hwnd: number): boolean;
  IsIconic(hwnd: number): boolean;
  GetWindowTextW(hwnd: number): string;
  GetClassNameW(hwnd: number): string;
  GetCurrentThreadId(): number;
  AttachThreadInput(idAttach: number, idAttachTo: number, attach: boolean): boolean;
}

export class Win32WindowController implements WindowController {
  constructor(private readonly api: Win32Api = createKoffiWin32Api()) {}

  findWindow(query: FindWindowQuery): WindowHandle | null {
    const h = this.api.FindWindowW(query.className ?? null, query.title ?? null);
    return h ? h : null;
  }

  findWindowByPid(pid: number): WindowHandle | null {
    const own = this.listWindows().filter((w) => w.pid === pid);
    return (own.find((w) => w.title !== "") ?? own[0])?.handle ?? null;
  }

  listWindows(): WindowInfo[] {
    const result: WindowInfo[] = [];
    this.api.EnumWindows((hwnd) => {
      if (this.api.IsWindowVisible(hwnd)) {
        const info = this.getWindowInfo(hwnd);
        if (info) result.push(info);
      }
      return true;
    });
    return result;
  }

  getWindowInfo(handle: WindowHandle): WindowInfo | null {
    if (!this.api.IsWindow(handle)) return null;
    return {
      handle,
      pid: this.api.GetWindowThreadProcessId(handle).pid,
      title: this.api.GetWindowTextW(handle),
      className: this.api.GetClassNameW(handle),
      visible: this.api.IsWindowVisible(handle),
    };
  }

  setForegroundWindow(handle: WindowHandle): boolean {
    const api = this.api;
    if (!api.IsWindow(handle)) return false;
    if (api.IsIconic(handle)) api.ShowWindow(handle, SW.RESTORE);
    if (api.GetForegroundWindow() === handle) return true;
    if (api.SetForegroundWindow(handle)) return true;

    // Windows denies foreground changes for background processes; attaching to
    // the input queue of the current foreground thread lifts that restriction.
    const fg = api.GetForegroundWindow();
    const fgThread = fg ? api.GetWindowThreadProcessId(fg).threadId : 0;
    const self = api.GetCurrentThreadId();
    if (!fgThread || fgThread === self) return false;
    api.AttachThreadInput(self, fgThread, true);
    try {
      return api.SetForegroundWindow(handle);
    } finally {
      api.AttachThreadInput(self, fgThread, false);
    }
  }

  showWindow(handle: WindowHandle, cmd: number = SW.SHOW): boolean {
    if (!this.api.IsWindow(handle)) return false;
    this.api.ShowWindow(handle, cmd);
    return true;
  }

  setWindowPos(handle: WindowHandle, options: WindowPosOptions = {}): boolean {
    if (!this.api.IsWindow(handle)) return false;
    let flags = options.flags ?? 0;
    if (options.x === undefined && options.y === undefined) flags |= SWP.NOMOVE;
    if (options.width === undefined && options.height === undefined) flags |= SWP.NOSIZE;
    return this.api.SetWindowPos(
      handle,
      options.insertAfter ?? HWND_TOP,
      options.x ?? 0,
      options.y ?? 0,
      options.width ?? 0,
      options.height ?? 0,
      flags,
    );
  }

  getForegroundWindow(): WindowHandle | null {
    const h = this.api.GetForegroundWindow();
    return h ? h : null;
  }

  isWindowValid(handle: WindowHandle): boolean {
    return handle !== 0 && this.api.IsWindow(handle);
  }
}

/** Minimal structural subset of koffi that is used (avoids a compile-time dependency). */
interface KoffiLib {
  func(signature: string): (...args: any[]) => any;
}
interface KoffiModule {
  load(name: string): KoffiLib;
  proto(signature: string): unknown;
  pointer(type: unknown): unknown;
  register(fn: (...args: any[]) => any, type: unknown): unknown;
  unregister(registered: unknown): void;
}

/**
 * Creates the real binding via `koffi`. `koffi` is loaded lazily and only on
 * Windows so `pnpm install`, builds and tests never need native modules on
 * Linux/CI. Install it on the target machine with `pnpm add koffi` (prebuilt
 * binaries, no compiler required).
 */
export function createKoffiWin32Api(
  platform: NodeJS.Platform = process.platform,
  loadKoffi: () => KoffiModule = () => createRequire(import.meta.url)("koffi") as KoffiModule,
): Win32Api {
  if (platform !== "win32") {
    throw new Error(`Win32 window API is only available on Windows (current platform: ${platform})`);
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
  const kernel32 = koffi.load("kernel32.dll");
  const EnumProc = koffi.proto("bool __stdcall EnumWindowsProc(intptr hwnd, intptr lparam)");

  const FindWindowW = user32.func("intptr __stdcall FindWindowW(str16 cls, str16 title)");
  const SetForegroundWindow = user32.func("bool __stdcall SetForegroundWindow(intptr hwnd)");
  const ShowWindow = user32.func("bool __stdcall ShowWindow(intptr hwnd, int cmd)");
  const SetWindowPos = user32.func(
    "bool __stdcall SetWindowPos(intptr hwnd, intptr after, int x, int y, int cx, int cy, uint32 flags)",
  );
  const GetForegroundWindow = user32.func("intptr __stdcall GetForegroundWindow()");
  const GetWindowThreadProcessId = user32.func(
    "uint32 __stdcall GetWindowThreadProcessId(intptr hwnd, _Out_ uint32 *pid)",
  );
  const EnumWindows = user32.func("bool __stdcall EnumWindows(EnumWindowsProc *cb, intptr lparam)");
  const IsWindow = user32.func("bool __stdcall IsWindow(intptr hwnd)");
  const IsWindowVisible = user32.func("bool __stdcall IsWindowVisible(intptr hwnd)");
  const IsIconic = user32.func("bool __stdcall IsIconic(intptr hwnd)");
  const GetWindowTextW = user32.func("int __stdcall GetWindowTextW(intptr hwnd, _Out_ uint8 *buf, int max)");
  const GetClassNameW = user32.func("int __stdcall GetClassNameW(intptr hwnd, _Out_ uint8 *buf, int max)");
  const AttachThreadInput = user32.func(
    "bool __stdcall AttachThreadInput(uint32 attach, uint32 attachTo, bool fAttach)",
  );
  const GetCurrentThreadId = kernel32.func("uint32 __stdcall GetCurrentThreadId()");

  const readString = (fn: (...a: any[]) => any, hwnd: number): string => {
    const chars = 512;
    const buf = Buffer.alloc(chars * 2);
    const n = fn(hwnd, buf, chars) as number;
    return n > 0 ? buf.toString("utf16le", 0, n * 2) : "";
  };

  return {
    FindWindowW: (c, t) => Number(FindWindowW(c, t)),
    SetForegroundWindow: (h) => Boolean(SetForegroundWindow(h)),
    ShowWindow: (h, cmd) => Boolean(ShowWindow(h, cmd)),
    SetWindowPos: (h, a, x, y, cx, cy, f) => Boolean(SetWindowPos(h, a, x, y, cx, cy, f)),
    GetForegroundWindow: () => Number(GetForegroundWindow()),
    GetWindowThreadProcessId: (h) => {
      const pid = [0];
      const threadId = Number(GetWindowThreadProcessId(h, pid));
      return { threadId, pid: Number(pid[0]) };
    },
    EnumWindows: (cb) => {
      const registered = koffi.register((hwnd: number | bigint) => cb(Number(hwnd)), koffi.pointer(EnumProc));
      try {
        EnumWindows(registered, 0);
      } finally {
        koffi.unregister(registered);
      }
    },
    IsWindow: (h) => Boolean(IsWindow(h)),
    IsWindowVisible: (h) => Boolean(IsWindowVisible(h)),
    IsIconic: (h) => Boolean(IsIconic(h)),
    GetWindowTextW: (h) => readString(GetWindowTextW, h),
    GetClassNameW: (h) => readString(GetClassNameW, h),
    GetCurrentThreadId: () => Number(GetCurrentThreadId()),
    AttachThreadInput: (a, b, f) => Boolean(AttachThreadInput(a, b, f)),
  };
}

// ---------------------------------------------------------------------------
// Simulated backend
// ---------------------------------------------------------------------------

export type WindowCall =
  | { fn: "setForegroundWindow"; handle: WindowHandle; ok: boolean }
  | { fn: "showWindow"; handle: WindowHandle; cmd: number }
  | { fn: "setWindowPos"; handle: WindowHandle; options: WindowPosOptions };

export interface SimulatedWindowInit {
  pid: number;
  title?: string;
  className?: string;
  visible?: boolean;
  minimized?: boolean;
}

/** Deterministic in-memory window manager for tests and non-Windows hosts. */
export class SimulatedWindowController implements WindowController {
  readonly calls: WindowCall[] = [];
  /** When true, `setForegroundWindow` fails (simulates Windows' foreground lock). */
  denyForeground = false;
  private readonly windows = new Map<WindowHandle, WindowInfo & { minimized: boolean }>();
  private foreground: WindowHandle | null = null;
  private nextHandle = 0x1000;

  /** Test helper: creates a window and returns its handle. Does not change focus. */
  addWindow(init: SimulatedWindowInit): WindowHandle {
    const handle = this.nextHandle;
    this.nextHandle += 0x10;
    this.windows.set(handle, {
      handle,
      pid: init.pid,
      title: init.title ?? "",
      className: init.className ?? "SimulatedWindow",
      visible: init.visible ?? true,
      minimized: init.minimized ?? false,
    });
    return handle;
  }

  /** Test helper: destroys a window (clears focus if it had it). */
  removeWindow(handle: WindowHandle): void {
    this.windows.delete(handle);
    if (this.foreground === handle) this.foreground = null;
  }

  removeWindowsOfPid(pid: number): void {
    for (const w of [...this.windows.values()]) if (w.pid === pid) this.removeWindow(w.handle);
  }

  /** Test helper: a popup (or anything) takes the foreground without any API call. */
  stealFocus(handle: WindowHandle | null): void {
    this.foreground = handle;
  }

  isMinimized(handle: WindowHandle): boolean {
    return this.windows.get(handle)?.minimized ?? false;
  }

  findWindow(query: FindWindowQuery): WindowHandle | null {
    for (const w of this.windows.values()) {
      if (query.className !== undefined && w.className !== query.className) continue;
      if (query.title !== undefined && w.title !== query.title) continue;
      return w.handle;
    }
    return null;
  }

  findWindowByPid(pid: number): WindowHandle | null {
    const own = this.listWindows().filter((w) => w.pid === pid);
    return (own.find((w) => w.title !== "") ?? own[0])?.handle ?? null;
  }

  listWindows(): WindowInfo[] {
    return [...this.windows.values()].filter((w) => w.visible).map(publicInfo);
  }

  getWindowInfo(handle: WindowHandle): WindowInfo | null {
    const w = this.windows.get(handle);
    return w ? publicInfo(w) : null;
  }

  setForegroundWindow(handle: WindowHandle): boolean {
    const w = this.windows.get(handle);
    const ok = !!w && !this.denyForeground;
    if (ok) {
      w.minimized = false;
      this.foreground = handle;
    }
    this.calls.push({ fn: "setForegroundWindow", handle, ok });
    return ok;
  }

  showWindow(handle: WindowHandle, cmd: number = SW.SHOW): boolean {
    const w = this.windows.get(handle);
    if (!w) return false;
    if (cmd === SW.MINIMIZE || cmd === SW.SHOWMINIMIZED) w.minimized = true;
    else if (cmd === SW.HIDE) w.visible = false;
    else {
      w.minimized = false;
      w.visible = true;
    }
    this.calls.push({ fn: "showWindow", handle, cmd });
    return true;
  }

  setWindowPos(handle: WindowHandle, options: WindowPosOptions = {}): boolean {
    if (!this.windows.has(handle)) return false;
    this.calls.push({ fn: "setWindowPos", handle, options });
    return true;
  }

  getForegroundWindow(): WindowHandle | null {
    return this.foreground;
  }

  isWindowValid(handle: WindowHandle): boolean {
    return this.windows.has(handle);
  }
}

/** Alias for tests that prefer the "mock" naming. */
export { SimulatedWindowController as MockWindowController };

function publicInfo(w: WindowInfo & { minimized?: boolean }): WindowInfo {
  return { handle: w.handle, pid: w.pid, title: w.title, className: w.className, visible: w.visible };
}

/** Real controller on Windows, simulated one everywhere else. */
export function createWindowController(platform: NodeJS.Platform = process.platform): WindowController {
  return platform === "win32" ? new Win32WindowController() : new SimulatedWindowController();
}

// ---------------------------------------------------------------------------
// Focus guard
// ---------------------------------------------------------------------------

export type FocusTargetResolver = () => WindowHandle | null;

export type EnforceResult =
  /** Target already had focus. */
  | "focused"
  /** Focus was stolen and has been restored. */
  | "restored"
  /** Focus was stolen but could not be restored. */
  | "failed"
  /** No target, no valid target window, or guard suspended/allowed foreground. */
  | "skipped";

export interface FocusGuardOptions {
  /** Polling interval while running. Default 500 ms. */
  intervalMs?: number;
  /**
   * Foreground windows that may legitimately keep focus (e.g. a VPN overlay).
   * Return `true` to leave focus alone.
   */
  isAllowedForeground?: (handle: WindowHandle | null) => boolean;
}

export interface FocusGuardEvents {
  onRestored?: (info: { from: WindowHandle | null; to: WindowHandle }) => void;
  onFailed?: (info: { from: WindowHandle | null; to: WindowHandle }) => void;
}

export class FocusGuard {
  private resolver: FocusTargetResolver | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private suspended = false;
  private readonly intervalMs: number;

  constructor(
    private readonly windows: WindowController,
    private readonly options: FocusGuardOptions = {},
    private readonly events: FocusGuardEvents = {},
  ) {
    this.intervalMs = options.intervalMs ?? 500;
  }

  get running(): boolean {
    return this.timer !== null;
  }

  /** Sets a fixed handle, a lazy resolver, or `null` to clear the target. */
  setTarget(target: WindowHandle | FocusTargetResolver | null): void {
    this.resolver = target === null ? null : typeof target === "function" ? target : () => target;
  }

  getTarget(): WindowHandle | null {
    return this.resolver?.() ?? null;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      try {
        this.enforceOnce();
      } catch (err) {
        console.error("[FocusGuard] enforce failed:", err);
      }
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Temporarily disables enforcement (e.g. while a legitimate dialog is shown). */
  suspend(): void {
    this.suspended = true;
  }

  resume(): void {
    this.suspended = false;
  }

  /** Checks the foreground window once and restores the target if needed. */
  enforceOnce(): EnforceResult {
    if (this.suspended) return "skipped";
    const target = this.resolver?.() ?? null;
    if (target === null || !this.windows.isWindowValid(target)) return "skipped";
    const current = this.windows.getForegroundWindow();
    if (current === target) return "focused";
    if (this.options.isAllowedForeground?.(current)) return "skipped";
    if (this.windows.setForegroundWindow(target)) {
      this.events.onRestored?.({ from: current, to: target });
      return "restored";
    }
    this.events.onFailed?.({ from: current, to: target });
    return "failed";
  }
}
