namespace Qp.Splash;

public enum CloseReason
{
    /// <summary>The daemon (or <c>open</c>) reported that the launcher is ready.</summary>
    Signal,

    /// <summary>The started process ended; there is nothing left to wait for.</summary>
    ChildExited,

    /// <summary>Safety net: the window must never stay on the screen.</summary>
    Timeout,
}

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

    /// <summary>Vertical scale of the eyes: a short blink at the end of every 2.4 s.</summary>
    public static double EyeScale(TimeSpan elapsed)
    {
        var phase = elapsed.TotalSeconds % 2.4 / 2.4;
        return phase <= 0.92 ? 1 : 0.1 + (0.9 * Math.Abs(phase - 0.96) / 0.04);
    }
}
