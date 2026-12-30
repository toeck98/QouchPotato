using System.Diagnostics;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;

namespace Qp.Splash.Win32;

/// <summary>
/// Black, borderless, topmost window over all monitors with the artwork on the primary one. It never takes the
/// focus, so the launcher can come to the front behind it. One per process; all calls from the same thread.
/// </summary>
[SupportedOSPlatform("windows")]
internal sealed unsafe class Win32SplashWindow : ISplashWindow
{
    private const string ClassName = "QouchPotatoSplash";

    private const uint WsPopup = 0x80000000;
    private const uint WsExTopmost = 0x00000008;
    private const uint WsExToolWindow = 0x00000080;
    private const uint WsExLayered = 0x00080000;
    private const uint WsExNoActivate = 0x08000000;

    private const uint WmDestroy = 0x0002;
    private const uint WmPaint = 0x000F;
    private const uint WmSetCursor = 0x0020;
    private const uint WmTimer = 0x0113;

    private const uint LwaAlpha = 2;
    private const int SwShowNoActivate = 4;
    private const uint SwpKeep = 0x0001 | 0x0002 | 0x0010; // no size, no move, no activate
    private const nint HwndTopmost = -1;
    private const uint SrcCopy = 0x00CC0020;

    private static Win32SplashWindow? s_current;

    private readonly Stopwatch _clock = Stopwatch.StartNew();
    private nint _window;
    private nint _font;
    private nint _statusFont;
    private float _vmin;
    private Native.Rect _content;
    private Func<SplashFrame?>? _frame;
    private SplashStatus? _status;
    private bool _withStatus;
    private int _ticks;

    /// <param name="withStatus">Leave room for the text and progress bar of the update screen.</param>
    public static Win32SplashWindow Open(bool withStatus)
    {
        _ = Native.SetProcessDpiAwarenessContext(-4); // per monitor v2: physical pixels

        nint token;
        var input = new Native.GdiplusStartupInput { Version = 1 };
        if (Native.GdiplusStartup(&token, &input, 0) != 0)
        {
            throw new InvalidOperationException("GDI+ is not available");
        }

        var self = new Win32SplashWindow { _withStatus = withStatus };
        s_current = self;
        self.Create();
        return self;
    }

    public void Run(Func<SplashFrame?> frame)
    {
        _frame = frame;
        _ = Native.SetTimer(_window, 1, 30, 0);
        Native.Msg message;
        while (Native.GetMessageW(&message, 0, 0, 0) > 0)
        {
            _ = Native.TranslateMessage(&message);
            _ = Native.DispatchMessageW(&message);
        }
    }

    public void Dispose()
    {
        if (_window != 0)
        {
            _ = Native.DestroyWindow(_window);
        }

        if (_font != 0)
        {
            _ = Native.DeleteObject(_font);
            _font = 0;
        }

        if (_statusFont != 0)
        {
            _ = Native.DeleteObject(_statusFont);
            _statusFont = 0;
        }

        s_current = null;
    }

    private void Create()
    {
        var instance = Native.GetModuleHandleW(0);
        fixed (char* name = ClassName)
        {
            var windowClass = new Native.WndClassEx
            {
                Size = (uint)sizeof(Native.WndClassEx),
                WndProc = &WndProc,
                Instance = instance,
                Background = Native.GetStockObject(4), // black brush
                ClassName = name,
            };
            if (Native.RegisterClassExW(&windowClass) == 0)
            {
                throw new InvalidOperationException($"RegisterClassExW failed ({Marshal.GetLastPInvokeError()})");
            }
        }

        // Virtual screen: all monitors. The primary monitor starts at (0, 0).
        var left = Native.GetSystemMetrics(76);
        var top = Native.GetSystemMetrics(77);
        var width = Native.GetSystemMetrics(78);
        var height = Native.GetSystemMetrics(79);
        var primaryWidth = Native.GetSystemMetrics(0);
        var primaryHeight = Native.GetSystemMetrics(1);

        _vmin = Math.Min(primaryWidth, primaryHeight) / 100f;
        // Both sizes are centred, so the artwork stays where the launch screen had it.
        var contentWidth = (int)((_withStatus ? 80 : 60) * _vmin);
        var contentHeight = (int)((_withStatus ? 62 : 36) * _vmin);
        _content.Left = ((primaryWidth - contentWidth) / 2) - left;
        _content.Top = ((primaryHeight - contentHeight) / 2) - top;
        _content.Right = _content.Left + contentWidth;
        _content.Bottom = _content.Top + contentHeight;
        _font = Native.CreateFontW(
            -(int)(7 * _vmin), 0, 0, 0, 800, 0, 0, 0, 1, 0, 0, 4 /* anti-aliased */, 0, "Segoe UI");
        _statusFont = Native.CreateFontW(
            -(int)(3 * _vmin), 0, 0, 0, 400, 0, 0, 0, 1, 0, 0, 4, 0, "Segoe UI");

        _window = Native.CreateWindowExW(
            WsExTopmost | WsExToolWindow | WsExLayered | WsExNoActivate,
            ClassName, "QouchPotato", WsPopup, left, top, width, height, 0, 0, instance, 0);
        if (_window == 0)
        {
            throw new InvalidOperationException($"CreateWindowExW failed ({Marshal.GetLastPInvokeError()})");
        }

        _ = Native.SetLayeredWindowAttributes(_window, 0, 255, LwaAlpha);
        _ = Native.ShowWindow(_window, SwShowNoActivate);
        _ = Native.SetWindowPos(_window, HwndTopmost, 0, 0, 0, 0, SwpKeep);
        _ = Native.UpdateWindow(_window);
    }

    [UnmanagedCallersOnly]
    private static nint WndProc(nint window, uint message, nint wParam, nint lParam)
    {
        // An exception leaving this method would end the process, and with it the daemon.
        try
        {
            var self = s_current;
            if (self is not null)
            {
                switch (message)
                {
                    case WmPaint:
                        self.Paint(window);
                        return 0;
                    case WmTimer:
                        self.Tick(window);
                        return 0;
                    case WmSetCursor:
                        _ = Native.SetCursor(0);
                        return 1;
                    case WmDestroy:
                        self._window = 0;
                        Native.PostQuitMessage(0);
                        return 0;
                }
            }
        }
        catch (Exception)
        {
            _ = Native.DestroyWindow(window);
            return 0;
        }

        return Native.DefWindowProcW(window, message, wParam, lParam);
    }

    private void Tick(nint window)
    {
        var frame = _frame?.Invoke();
        if (frame is null)
        {
            _ = Native.DestroyWindow(window);
            return;
        }

        _status = frame.Status;
        _ = Native.SetLayeredWindowAttributes(window, 0, (byte)Math.Clamp(frame.Opacity * 255, 0, 255), LwaAlpha);

        // The task bar and new windows may put themselves on top.
        if (++_ticks % 16 == 0)
        {
            _ = Native.SetWindowPos(window, HwndTopmost, 0, 0, 0, 0, SwpKeep);
        }

        var content = _content;
        _ = Native.InvalidateRect(window, &content, 0);
    }

    /// <summary>The class brush clears the window; only the middle is redrawn, off screen first (no flicker).</summary>
    private void Paint(nint window)
    {
        Native.PaintStruct paint;
        var screen = Native.BeginPaint(window, &paint);
        var width = _content.Right - _content.Left;
        var height = _content.Bottom - _content.Top;
        var memory = Native.CreateCompatibleDC(screen);
        var bitmap = Native.CreateCompatibleBitmap(screen, width, height);
        var previous = Native.SelectObject(memory, bitmap);

        var all = new Native.Rect { Right = width, Bottom = height };
        _ = Native.FillRect(memory, &all, Native.GetStockObject(4));
        Artwork.Draw(memory, width, height, _vmin, _font, _clock.Elapsed);
        if (_status is { } status)
        {
            Artwork.DrawStatus(memory, width, height, _vmin, _statusFont, status, _clock.Elapsed);
        }

        _ = Native.BitBlt(screen, _content.Left, _content.Top, width, height, memory, 0, 0, SrcCopy);

        _ = Native.SelectObject(memory, previous);
        _ = Native.DeleteObject(bitmap);
        _ = Native.DeleteDC(memory);
        _ = Native.EndPaint(window, &paint);
    }
}
