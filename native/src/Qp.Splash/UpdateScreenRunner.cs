namespace Qp.Splash;

/// <summary>The window of <c>qp-splash --update</c>: it starts nothing, it only follows the files.</summary>
public static class UpdateScreenRunner
{
    private static readonly TimeSpan ReadEvery = TimeSpan.FromMilliseconds(250);

    public static int Run(SplashOptions options, ISplashHost host, TimeProvider time)
    {
        var update = options.Update ?? throw new ArgumentException("not an update screen", nameof(options));
        var started = time.GetTimestamp();
        var screenFile = Path.Combine(update.HandoverDir, UpdateScreenFiles.ScreenFileName);
        var readyFile = Path.Combine(update.HandoverDir, UpdateScreenFiles.ReadyFileName);
        var model = new UpdateScreenModel(update.TargetVersion, options.Timeout);

        // Keeps the launch screen of the new daemon from opening a second window. Shown even if it is taken.
        using var screen = host.TryAcquireScreen();
        using var window = host.OpenWindow();

        ScreenFile? fromDaemon = null;
        UpdaterStatus? fromUpdater = null;
        var ready = false;
        TimeSpan? readAt = null;
        window.Run(() =>
        {
            var elapsed = time.GetElapsedTime(started);
            if (readAt is null || elapsed - readAt >= ReadEvery)
            {
                readAt = elapsed;
                fromDaemon = UpdateScreenFiles.ReadScreen(screenFile);
                fromUpdater = UpdateScreenFiles.ReadStatus(update.StatusFile);
                ready = File.Exists(readyFile);
            }

            return model.Frame(elapsed, fromDaemon, fromUpdater, ready);
        });

        host.Trace($"update screen closed: {model.Reason} after {time.GetElapsedTime(started).TotalSeconds:0.0} s");
        return 0;
    }
}
