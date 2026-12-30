namespace Qp.Splash;

/// <summary>The hidden process behind the window.</summary>
/// <param name="SignalFile">Where the child reports "ready"; <c>null</c> if there is no window to close.</param>
/// <param name="EndWithParent">End the child when this process ends (the scheduled task was stopped).</param>
public sealed record ChildCommand(
    string FileName,
    IReadOnlyList<string> Arguments,
    string WorkingDirectory,
    string? SignalFile,
    bool EndWithParent)
{
    /// <summary>Read by the daemon (<c>packages/daemon/src/core/splash-signal.ts</c>).</summary>
    public const string SignalVariable = "QOUCHPOTATO_SPLASH_SIGNAL";

    public static ChildCommand For(SplashOptions options, string? signalFile)
    {
        var arguments = new List<string> { Path.Combine(options.AppDir, "packages", "daemon", "dist", "main.js") };
        if (!options.Daemon)
        {
            arguments.Add("open");
        }

        arguments.AddRange(options.DaemonArgs);
        return new ChildCommand(
            Path.Combine(options.AppDir, "node.exe"), arguments, options.AppDir, signalFile, options.Daemon);
    }
}

public interface IChildProcess : IDisposable
{
    bool HasExited { get; }

    int ExitCode { get; }

    void WaitForExit();
}

public interface ISplashWindow : IDisposable
{
    /// <summary>Animates until <paramref name="frame"/> returns <c>null</c>.</summary>
    void Run(Func<SplashFrame?> frame);
}

public interface ISplashHost
{
    /// <summary><c>null</c> while another splash is on the screen.</summary>
    IDisposable? TryAcquireScreen();

    /// <summary>Puts the window on the screen and paints it before returning.</summary>
    ISplashWindow OpenWindow();

    IChildProcess Start(ChildCommand command);

    /// <summary>A file path that does not exist yet.</summary>
    string NewSignalFile();

    /// <summary>Why a window closed, for looking into reports from real machines. Never throws.</summary>
    void Trace(string message);
}

/// <summary>
/// Window first, then the child. A window that cannot be shown never keeps the child from running: in daemon mode
/// this process is what runs the appliance.
/// </summary>
public static class SplashRunner
{
    public static int Run(SplashOptions options, ISplashHost host, TimeProvider time)
    {
        var started = time.GetTimestamp();
        var screen = host.TryAcquireScreen();
        ISplashWindow? window = null;
        string? signal = null;
        try
        {
            if (screen is not null)
            {
                try
                {
                    window = host.OpenWindow();
                    signal = host.NewSignalFile();
                }
                catch (Exception)
                {
                    // Without a window the child simply runs as before.
                }
            }

            using var child = host.Start(ChildCommand.For(options, signal));
            if (window is not null)
            {
                var timeline = new SplashTimeline(options.Timeout, SplashTimeline.DefaultFade);
                Show(window, child, signal!, timeline, () => time.GetElapsedTime(started));
                host.Trace($"launch screen closed: {timeline.Reason} after {time.GetElapsedTime(started).TotalSeconds:0.0} s");
            }

            // Released now, not at process end: the daemon runs for weeks and the next start wants a window again.
            window?.Dispose();
            window = null;
            screen?.Dispose();
            screen = null;

            if (options.Daemon)
            {
                // The task restarts a failed daemon, so its exit code has to come through.
                child.WaitForExit();
                return child.ExitCode;
            }

            return child.HasExited ? child.ExitCode : 0;
        }
        finally
        {
            window?.Dispose();
            screen?.Dispose();
            if (signal is not null)
            {
                TryDelete(signal);
            }
        }
    }

    private static void Show(
        ISplashWindow window, IChildProcess child, string signal, SplashTimeline timeline, Func<TimeSpan> elapsed)
    {
        try
        {
            window.Run(() => timeline.Opacity(elapsed(), File.Exists(signal), child.HasExited) is { } opacity
                ? new SplashFrame(opacity)
                : null);
        }
        catch (Exception)
        {
            // A broken window must not take the child with it.
        }
    }

    private static void TryDelete(string file)
    {
        try
        {
            File.Delete(file);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // A leftover in the temp directory is harmless.
        }
    }
}
