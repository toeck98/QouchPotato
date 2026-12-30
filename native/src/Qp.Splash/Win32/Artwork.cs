using System.Runtime.Versioning;

namespace Qp.Splash.Win32;

/// <summary>
/// Potato on the sofa plus name, with the shapes, colours and proportions of the web launch screen
/// (<c>ui-launcher/index.html</c>), so the hand-over to the launcher is hardly visible. Coordinates are the ones of
/// its SVG (view box 120 × 90).
/// </summary>
[SupportedOSPlatform("windows")]
internal static unsafe class Artwork
{
    private const uint Potato = 0xFFA8794A;
    private const uint Sofa = 0xFF3F438C;
    private const uint Black = 0xFF000000;

    /// <summary>COLORREF (0x00BBGGRR) of #c7cbd6 and #6d73d9.</summary>
    private const uint NameColor = 0x00D6CBC7;

    private const uint AccentColor = 0x00D9736D;

    /// <summary>COLORREF of #9aa0ae (status), #f08a8a (failure) and #1b1d2b (track of the progress bar).</summary>
    private const uint StatusColor = 0x00AEA09A;
    private const uint ErrorColor = 0x008A8AF0;
    private const uint TrackColor = 0x002B1D1B;

    private const uint DrawTextFlags = 0x0001 /* center */ | 0x0010 /* word break */ | 0x0800 /* no prefix */
        | 0x2000 /* edit control: no half line */ | 0x8000 /* end ellipsis */;

    /// <summary>The update screen's text below the name, and a running bar while nothing failed.</summary>
    public static void DrawStatus(
        nint dc, int width, int height, float vmin, nint font, SplashStatus status, TimeSpan elapsed)
    {
        var previous = Native.SelectObject(dc, font);
        _ = Native.SetBkMode(dc, 1); // transparent
        _ = Native.SetTextColor(dc, status.IsError ? ErrorColor : StatusColor);
        var area = new Native.Rect
        {
            Left = 0,
            Top = (int)((height / 2) + (18 * vmin)),
            Right = width,
            Bottom = (int)((height / 2) + (27 * vmin)),
        };
        _ = Native.DrawTextW(dc, status.Text, status.Text.Length, &area, DrawTextFlags);
        _ = Native.SelectObject(dc, previous);

        if (status.IsError)
        {
            return;
        }

        var left = (width - (30 * vmin)) / 2;
        var top = (int)((height / 2) + (28 * vmin));
        var bottom = top + Math.Max(2, (int)(0.6f * vmin));
        Fill(dc, TrackColor, (int)left, top, (int)(left + (30 * vmin)), bottom);
        var (from, to) = SplashAnimation.Progress(elapsed);
        Fill(dc, AccentColor, (int)(left + (30 * vmin * from)), top, (int)(left + (30 * vmin * to)), bottom);
    }

    private static void Fill(nint dc, uint color, int left, int top, int right, int bottom)
    {
        var brush = Native.CreateSolidBrush(color);
        var area = new Native.Rect { Left = left, Top = top, Right = right, Bottom = bottom };
        _ = Native.FillRect(dc, &area, brush);
        _ = Native.DeleteObject(brush);
    }

    /// <summary>Draws into <paramref name="dc"/>, a black area of the given size; 1 vmin = <paramref name="vmin"/> px.</summary>
    public static void Draw(nint dc, int width, int height, float vmin, nint font, TimeSpan elapsed)
    {
        DrawLogo(dc, (width - (24 * vmin)) / 2, (height - (27 * vmin)) / 2, 24 * vmin / 120, elapsed);
        DrawName(dc, width, (int)((height - (27 * vmin)) / 2 + (20 * vmin)), font);
    }

    private static void DrawLogo(nint dc, float left, float top, float scale, TimeSpan elapsed)
    {
        nint graphics;
        if (Native.GdipCreateFromHDC(dc, &graphics) != 0)
        {
            return;
        }

        _ = Native.GdipSetSmoothingMode(graphics, 4); // anti-alias
        _ = Native.GdipTranslateWorldTransform(graphics, left, top, 0);
        _ = Native.GdipScaleWorldTransform(graphics, scale, scale, 0);

        uint hop;
        _ = Native.GdipSaveGraphics(graphics, &hop);
        _ = Native.GdipTranslateWorldTransform(graphics, 0, (float)SplashAnimation.Hop(elapsed), 0);

        uint tilt;
        _ = Native.GdipSaveGraphics(graphics, &tilt);
        _ = Native.GdipTranslateWorldTransform(graphics, 60, 42, 0);
        _ = Native.GdipRotateWorldTransform(graphics, 14, 0);
        Ellipse(graphics, Potato, 0, 0, 24, 29);
        _ = Native.GdipRestoreGraphics(graphics, tilt);

        var eye = 3.2f * (float)SplashAnimation.EyeScale(elapsed);
        Ellipse(graphics, Black, 53, 36, 3.2f, eye);
        Ellipse(graphics, Black, 69, 38, 3.2f, eye);

        // Mouth: the quadratic curve (54,49) (61,55) (68,50) as a cubic one.
        var mouth = NewPath();
        _ = Native.GdipAddPathBezier(mouth, 54, 49, 58.67f, 53, 63.33f, 53.33f, 68, 50);
        Stroke(graphics, Black, 2.5f, mouth);
        _ = Native.GdipRestoreGraphics(graphics, hop);

        var sofa = NewPath();
        _ = Native.GdipAddPathBezier(sofa, 14, 46, 20.67f, 46, 24, 49.33f, 24, 56);
        _ = Native.GdipAddPathLine(sofa, 24, 62, 96, 62);
        _ = Native.GdipAddPathBezier(sofa, 96, 56, 96, 49.33f, 99.33f, 46, 106, 46);
        _ = Native.GdipAddPathBezier(sofa, 106, 46, 112.67f, 46, 116, 49.33f, 116, 56);
        _ = Native.GdipAddPathLine(sofa, 116, 78, 4, 78);
        _ = Native.GdipAddPathBezier(sofa, 4, 56, 4, 49.33f, 7.33f, 46, 14, 46);
        _ = Native.GdipClosePathFigure(sofa);
        nint brush;
        _ = Native.GdipCreateSolidFill(Sofa, &brush);
        _ = Native.GdipFillPath(graphics, brush, sofa);
        _ = Native.GdipDeleteBrush(brush);
        _ = Native.GdipDeletePath(sofa);

        foreach (var x in (ReadOnlySpan<float>)[16, 104])
        {
            var leg = NewPath();
            _ = Native.GdipAddPathLine(leg, x, 78, x, 85);
            Stroke(graphics, Sofa, 5, leg);
        }

        _ = Native.GdipDeleteGraphics(graphics);
    }

    private static void DrawName(nint dc, int width, int top, nint font)
    {
        const string first = "Qouch";
        const string second = "Potato";
        var previous = Native.SelectObject(dc, font);
        _ = Native.SetBkMode(dc, 1); // transparent

        Native.Size a;
        Native.Size b;
        _ = Native.GetTextExtentPoint32W(dc, first, first.Length, &a);
        _ = Native.GetTextExtentPoint32W(dc, second, second.Length, &b);
        var left = (width - a.Width - b.Width) / 2;

        _ = Native.SetTextColor(dc, NameColor);
        _ = Native.TextOutW(dc, left, top, first, first.Length);
        _ = Native.SetTextColor(dc, AccentColor);
        _ = Native.TextOutW(dc, left + a.Width, top, second, second.Length);
        _ = Native.SelectObject(dc, previous);
    }

    private static void Ellipse(nint graphics, uint color, float cx, float cy, float rx, float ry)
    {
        nint brush;
        _ = Native.GdipCreateSolidFill(color, &brush);
        _ = Native.GdipFillEllipse(graphics, brush, cx - rx, cy - ry, 2 * rx, 2 * ry);
        _ = Native.GdipDeleteBrush(brush);
    }

    private static nint NewPath()
    {
        nint path;
        _ = Native.GdipCreatePath(0, &path);
        return path;
    }

    /// <summary>Draws <paramref name="path"/> with round caps and deletes it.</summary>
    private static void Stroke(nint graphics, uint color, float width, nint path)
    {
        nint pen;
        _ = Native.GdipCreatePen1(color, width, 0, &pen); // world units
        _ = Native.GdipSetPenStartCap(pen, 2);
        _ = Native.GdipSetPenEndCap(pen, 2);
        _ = Native.GdipDrawPath(graphics, pen, path);
        _ = Native.GdipDeletePen(pen);
        _ = Native.GdipDeletePath(path);
    }
}
