namespace Qp.Splash;

public enum CloseReason
{
    /// <summary>The daemon (or <c>open</c>) reported that the launcher is ready.</summary>
    Signal,

    /// <summary>The started process ended; there is nothing left to wait for.</summary>
    ChildExited,

    /// <summary>Safety net: the window must never stay on the screen.</summary>
    Timeout,

    /// <summary>Update screen: the update did not go on, or somebody needs the screen.</summary>
    Dismissed,

    /// <summary>Update screen: the update failed; the reason was shown.</summary>
    Failed,
}

/// <summary>What the update screen says below the artwork.</summary>
public sealed record SplashStatus(string Text, bool IsError);

/// <summary>One frame of the window.</summary>
public sealed record SplashFrame(double Opacity, SplashStatus? Status = null);

/// <summary>Decides when the window starts to close and how opaque it is while it fades out.</summary>
public sealed class SplashTimeline(TimeSpan timeout, TimeSpan fade)
{
    public static readonly TimeSpan DefaultFade = TimeSpan.FromMilliseconds(350);

    private TimeSpan? _closingSince;

    public CloseReason? Reason { get; private set; }

    /// <summary>Opacity (1 = opaque) at <paramref name="elapsed"/>, or <c>null</c> once the window has to go.</summary>
    public double? Opacity(TimeSpan elapsed, bool signalled, bool childExited)
    {
        if (_closingSince is null)
        {
            Reason = signalled ? CloseReason.Signal
                : childExited ? CloseReason.ChildExited
                : elapsed >= timeout ? CloseReason.Timeout
                : null;
            if (Reason is null)
            {
                return 1;
            }

            _closingSince = elapsed;
        }

        var progress = (elapsed - _closingSince.Value) / fade;
        return progress >= 1 ? null : 1 - progress;
    }
}

/// <summary>The same movements as the web launch screen in <c>ui-launcher/index.html</c>.</summary>
public static class SplashAnimation
{
    /// <summary>Vertical offset of the potato (artwork units, negative = up): one hop every 1.2 s.</summary>
    public static double Hop(TimeSpan elapsed) => -3 * (1 - Math.Cos(2 * Math.PI * elapsed.TotalSeconds / 1.2));

    /// <summary>
    /// The indeterminate progress bar: left and right edge (0..1 of the track) of a segment that runs through once
    /// every 1.6 s.
    /// </summary>
    public static (double Left, double Right) Progress(TimeSpan elapsed)
    {
        const double length = 0.3;
        var left = (elapsed.TotalSeconds % 1.6 / 1.6 * (1 + length)) - length;
        return (Math.Max(0, left), Math.Min(1, left + length));
    }

    /// <summary>Vertical scale of the eyes: a short blink at the end of every 2.4 s.</summary>
    public static double EyeScale(TimeSpan elapsed)
    {
        var phase = elapsed.TotalSeconds % 2.4 / 2.4;
        return phase <= 0.92 ? 1 : 0.1 + (0.9 * Math.Abs(phase - 0.96) / 0.04);
    }
}
