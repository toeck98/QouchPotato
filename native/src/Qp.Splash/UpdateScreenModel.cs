namespace Qp.Splash;

/// <summary>
/// Decides what the update screen says and when it goes. It follows the updater's steps, lives through the time
/// without any daemon, and closes once the new daemon reports its launcher ready. It never stays for good: without
/// progress it closes after <paramref name="stallTimeout"/> (twice that while installing, which is silent), and after
/// <see cref="MaxDuration"/> in any case.
/// </summary>
/// <param name="targetVersion">Updater records of another version are ignored.</param>
public sealed class UpdateScreenModel(string targetVersion, TimeSpan stallTimeout)
{
    /// <summary>A failure stays readable for at least this long.</summary>
    public static readonly TimeSpan ErrorHold = TimeSpan.FromSeconds(8);

    /// <summary>How long a failed install may take to bring the daemon back before the screen gives up.</summary>
    public static readonly TimeSpan RestartAfterErrorLimit = TimeSpan.FromSeconds(40);

    /// <summary>The daemon waits up to an hour for a slow download.</summary>
    public static readonly TimeSpan MaxDuration = TimeSpan.FromMinutes(75);

    private static readonly TimeSpan ClockTolerance = TimeSpan.FromSeconds(2);

    private ScreenFile? _screen;
    private UpdaterStatus? _status;
    private (DateTimeOffset?, string?, DateTimeOffset?, string?) _stamp;
    private TimeSpan _lastProgress;
    private TimeSpan? _errorSince;
    private TimeSpan? _closingSince;
    private SplashStatus _shown = new("Update wird gestartet…", false);

    public CloseReason? Reason { get; private set; }

    /// <summary>The frame at <paramref name="elapsed"/>, or <c>null</c> once the window has to go.</summary>
    /// <param name="elapsed">Since the screen was opened.</param>
    /// <param name="screen"><c>null</c> if it cannot be read right now: the last one counts.</param>
    /// <param name="status">Likewise.</param>
    /// <param name="ready">The new daemon's launcher is there to be seen.</param>
    public SplashFrame? Frame(TimeSpan elapsed, ScreenFile? screen, UpdaterStatus? status, bool ready)
    {
        if (_closingSince is null)
        {
            Follow(elapsed, screen, status);
            Reason = ReasonToClose(elapsed, ready);
            if (Reason is null)
            {
                return new SplashFrame(1, _shown);
            }

            _closingSince = elapsed;
        }

        var progress = (elapsed - _closingSince.Value) / SplashTimeline.DefaultFade;
        return progress >= 1 ? null : new SplashFrame(1 - progress, _shown);
    }

    /// <summary>What a state of <c>status.json</c> means to the person in front of the screen.</summary>
    public static SplashStatus Describe(string? state) => state switch
    {
        null or "checking" => new("Update wird gestartet…", false),
        "downloading" => new("Update wird heruntergeladen…", false),
        "verifying" => new("Signatur wird geprüft…", false),
        "verifying_install" => new("Installation wird geprüft…", false),
        "completed" or "installed_unverified" => new("Wird neu gestartet…", false),
        "rolling_back" => new("Vorherige Version wird wiederhergestellt…", false),
        "rolled_back" => new("Update fehlgeschlagen – vorherige Version wiederhergestellt", true),
        "failed" => new("Update fehlgeschlagen", true),
        _ => new("QouchPotato wird aktualisiert…", false),
    };

    private void Follow(TimeSpan elapsed, ScreenFile? screen, UpdaterStatus? status)
    {
        _screen = screen ?? _screen;
        if (status is not null && BelongsToThisRun(status))
        {
            _status = status;
        }

        var stamp = (_screen?.UpdatedAt, _screen?.State, _status?.UpdatedAt, _status?.State);
        if (stamp != _stamp)
        {
            _stamp = stamp;
            _lastProgress = elapsed;
        }

        _shown = _screen?.State == "failed"
            ? new SplashStatus(string.IsNullOrWhiteSpace(_screen.Message) ? "Update fehlgeschlagen" : _screen.Message, true)
            : Describe(_status?.State);
        if (_shown.IsError)
        {
            _errorSince ??= elapsed;
        }
        else
        {
            _errorSince = null;
        }
    }

    /// <summary>The file of an earlier run is still there when a new one starts.</summary>
    private bool BelongsToThisRun(UpdaterStatus status) =>
        string.Equals(status.TargetVersion, targetVersion, StringComparison.Ordinal)
        && _screen?.StartedAt is { } started
        && status.UpdatedAt >= started - ClockTolerance;

    private CloseReason? ReasonToClose(TimeSpan elapsed, bool ready)
    {
        if (_screen?.State == "closed")
        {
            return CloseReason.Dismissed;
        }

        if (_errorSince is { } since)
        {
            var shownFor = elapsed - since;
            // The daemon that reports a failure is still running: there is no restart to wait for.
            var over = _screen?.State == "failed"
                ? shownFor >= ErrorHold
                : (ready && shownFor >= ErrorHold) || shownFor >= RestartAfterErrorLimit;
            return over ? CloseReason.Failed : null;
        }

        if (ready)
        {
            return CloseReason.Signal;
        }

        var silent = _status?.State is "installing" or "verifying_install" or "rolling_back";
        var limit = silent ? 2 * stallTimeout : stallTimeout;
        return elapsed - _lastProgress >= limit || elapsed >= MaxDuration ? CloseReason.Timeout : null;
    }
}
