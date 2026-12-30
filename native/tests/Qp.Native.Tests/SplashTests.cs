using Qp.Splash;

namespace Qp.Native.Tests;

public sealed class SplashTests
{
    private static readonly string AppDir = Path.Combine(Path.GetTempPath(), "qp app");

    private static TimeSpan Ms(int milliseconds) => TimeSpan.FromMilliseconds(milliseconds);

    // ---- arguments -----------------------------------------------------------------------------------------

    [Fact]
    public void Without_arguments_it_runs_open_with_a_45_second_limit()
    {
        var options = SplashOptions.Parse([], AppDir)!;

        Assert.False(options.Daemon);
        Assert.Null(options.Update);
        Assert.Equal(TimeSpan.FromSeconds(45), options.Timeout);
        Assert.Equal(AppDir, options.AppDir);
        Assert.Empty(options.DaemonArgs);
    }

    [Fact]
    public void Reads_all_options_and_passes_the_rest_to_the_daemon()
    {
        var options = SplashOptions.Parse(
            ["--daemon", "--timeout", "15", "--app-dir", "other", "--", "--data-dir", "d", "--daemon"], AppDir)!;

        Assert.True(options.Daemon);
        Assert.Equal(TimeSpan.FromSeconds(15), options.Timeout);
        Assert.Equal("other", options.AppDir);
        Assert.Equal(["--data-dir", "d", "--daemon"], options.DaemonArgs);
    }

    [Theory]
    [InlineData("--nope")]
    [InlineData("--timeout")]
    [InlineData("--timeout", "0")]
    [InlineData("--timeout", "61")]
    [InlineData("--timeout", "-1")]
    [InlineData("--timeout", "soon")]
    [InlineData("--app-dir")]
    public void Rejects_arguments_it_does_not_understand(params string[] args) =>
        Assert.Null(SplashOptions.Parse(args, AppDir));

    [Fact]
    public void The_app_directory_is_the_parent_of_bin()
    {
        var bin = Path.Combine(AppDir, "bin") + Path.DirectorySeparatorChar;

        Assert.Equal(AppDir, SplashOptions.AppDirOf(bin));
    }

    [Fact]
    public void Builds_the_node_command_for_the_shortcut_and_for_the_task()
    {
        var main = Path.Combine(AppDir, "packages", "daemon", "dist", "main.js");

        var open = ChildCommand.For(SplashOptions.Parse([], AppDir)!, "signal");
        var daemon = ChildCommand.For(SplashOptions.Parse(["--daemon", "--", "--simulate"], AppDir)!, null);

        Assert.Equal(Path.Combine(AppDir, "node.exe"), open.FileName);
        Assert.Equal([main, "open"], open.Arguments);
        Assert.Equal("signal", open.SignalFile);
        Assert.False(open.EndWithParent);
        Assert.Equal([main, "--simulate"], daemon.Arguments);
        Assert.Null(daemon.SignalFile);
        Assert.True(daemon.EndWithParent);
    }

    // ---- timeline ------------------------------------------------------------------------------------------

    [Fact]
    public void Stays_opaque_until_something_happens()
    {
        var timeline = new SplashTimeline(TimeSpan.FromSeconds(20), Ms(400));

        Assert.Equal(1, timeline.Opacity(Ms(19_999), signalled: false, childExited: false));
        Assert.Null(timeline.Reason);
    }

    [Theory]
    [InlineData(true, false, 100, CloseReason.Signal)]
    [InlineData(false, true, 100, CloseReason.ChildExited)]
    [InlineData(false, false, 20_000, CloseReason.Timeout)]
    public void Fades_out_and_then_closes(bool signalled, bool exited, int at, CloseReason reason)
    {
        var timeline = new SplashTimeline(TimeSpan.FromSeconds(20), Ms(400));

        Assert.Equal(1, timeline.Opacity(Ms(at), signalled, exited));
        Assert.Equal(reason, timeline.Reason);
        // Once closing, nothing brings the window back.
        Assert.Equal(0.5, timeline.Opacity(Ms(at + 200), signalled: false, childExited: false)!.Value, 3);
        Assert.Null(timeline.Opacity(Ms(at + 400), signalled: false, childExited: false));
    }

    [Fact]
    public void Animation_matches_the_web_launch_screen()
    {
        Assert.Equal(0, SplashAnimation.Hop(TimeSpan.Zero), 6);
        Assert.Equal(-6, SplashAnimation.Hop(Ms(600)), 6);
        Assert.Equal(1, SplashAnimation.EyeScale(Ms(1000)), 6);
        Assert.Equal(0.1, SplashAnimation.EyeScale(Ms(2304)), 6);
    }

    // ---- runner --------------------------------------------------------------------------------------------

    [Fact]
    public void Shows_the_window_before_the_child_starts_and_closes_it_on_the_signal()
    {
        using var temp = new TempDir();
        var host = new FakeHost(temp) { OnFrame = (h, frame) => File.WriteAllText(h.Signal, "ready") };

        var code = SplashRunner.Run(SplashOptions.Parse([], AppDir)!, host, host.Time);

        Assert.Equal(0, code);
        Assert.Equal(["acquire", "window", "start", "run", "close-window", "release"], host.Log);
        Assert.Equal(host.Signal, host.Command!.SignalFile);
        Assert.False(File.Exists(host.Signal));
        Assert.True(host.Frames < 30);
        Assert.StartsWith("launch screen closed: Signal after ", Assert.Single(host.Traces));
    }

    [Fact]
    public void Closes_after_the_timeout_without_a_signal()
    {
        using var temp = new TempDir();
        var host = new FakeHost(temp);

        SplashRunner.Run(SplashOptions.Parse(["--timeout", "2"], AppDir)!, host, host.Time);

        Assert.InRange(host.Time.Elapsed, TimeSpan.FromSeconds(2), TimeSpan.FromSeconds(3));
    }

    [Fact]
    public void Passes_the_exit_code_of_a_failed_child_on()
    {
        using var temp = new TempDir();
        var host = new FakeHost(temp) { OnFrame = (h, _) => h.Child.Exit(7) };

        Assert.Equal(7, SplashRunner.Run(SplashOptions.Parse([], AppDir)!, host, host.Time));
        Assert.True(host.Time.Elapsed < TimeSpan.FromSeconds(1));
    }

    [Fact]
    public void The_daemon_supervisor_frees_the_screen_and_then_waits_for_the_daemon()
    {
        using var temp = new TempDir();
        var host = new FakeHost(temp) { OnFrame = (h, _) => File.WriteAllText(h.Signal, "ready") };
        host.Child.ExitCodeOnWait = 3;

        var code = SplashRunner.Run(SplashOptions.Parse(["--daemon"], AppDir)!, host, host.Time);

        Assert.Equal(3, code);
        Assert.Equal(["acquire", "window", "start", "run", "close-window", "release", "wait"], host.Log);
    }

    [Fact]
    public void A_second_instance_shows_no_window_but_still_runs_the_child()
    {
        using var temp = new TempDir();
        var host = new FakeHost(temp) { ScreenTaken = true };

        SplashRunner.Run(SplashOptions.Parse(["--daemon"], AppDir)!, host, host.Time);

        Assert.Equal(["acquire", "start", "wait"], host.Log);
        Assert.Null(host.Command!.SignalFile);
    }

    [Fact]
    public void A_window_that_cannot_be_shown_does_not_stop_the_daemon()
    {
        using var temp = new TempDir();
        var host = new FakeHost(temp) { WindowFails = true };

        SplashRunner.Run(SplashOptions.Parse(["--daemon"], AppDir)!, host, host.Time);

        Assert.Equal(["acquire", "window", "start", "release", "wait"], host.Log);
    }

    [Fact]
    public void Releases_the_screen_if_the_child_cannot_be_started()
    {
        using var temp = new TempDir();
        var host = new FakeHost(temp) { StartFails = true };

        Assert.Throws<InvalidOperationException>(() =>
            SplashRunner.Run(SplashOptions.Parse([], AppDir)!, host, host.Time));
        Assert.Equal(["acquire", "window", "start", "close-window", "release"], host.Log);
    }

    private sealed class FakeTime : TimeProvider
    {
        public TimeSpan Elapsed { get; set; }

        public override long TimestampFrequency => TimeSpan.TicksPerSecond;

        public override long GetTimestamp() => Elapsed.Ticks;
    }

    private sealed class FakeChild(List<string> log) : IChildProcess
    {
        public bool HasExited { get; private set; }

        public int ExitCode { get; private set; }

        public int ExitCodeOnWait { get; set; }

        public void Exit(int code) => (HasExited, ExitCode) = (true, code);

        public void WaitForExit()
        {
            log.Add("wait");
            Exit(ExitCodeOnWait);
        }

        public void Dispose()
        {
        }
    }

    private sealed class FakeHost : ISplashHost
    {
        public FakeHost(TempDir temp)
        {
            Signal = temp.Combine("splash.ready");
            Child = new FakeChild(Log);
        }

        public List<string> Log { get; } = [];

        public string Signal { get; }

        public FakeChild Child { get; }

        public FakeTime Time { get; } = new();

        public ChildCommand? Command { get; private set; }

        public int Frames { get; private set; }

        public bool ScreenTaken { get; init; }

        public bool WindowFails { get; init; }

        public bool StartFails { get; init; }

        /// <summary>Called after every frame the window asked for.</summary>
        public Action<FakeHost, int>? OnFrame { get; init; }

        public IDisposable? TryAcquireScreen()
        {
            Log.Add("acquire");
            return ScreenTaken ? null : new Disposer(() => Log.Add("release"));
        }

        public ISplashWindow OpenWindow()
        {
            Log.Add("window");
            return WindowFails ? throw new InvalidOperationException("no desktop") : new FakeWindow(this);
        }

        public IChildProcess Start(ChildCommand command)
        {
            Log.Add("start");
            Command = command;
            return StartFails ? throw new InvalidOperationException("no node.exe") : Child;
        }

        public string NewSignalFile() => Signal;

        public List<string> Traces { get; } = [];

        public void Trace(string message) => Traces.Add(message);

        private sealed class FakeWindow(FakeHost host) : ISplashWindow
        {
            public void Run(Func<SplashFrame?> frame)
            {
                host.Log.Add("run");
                while (frame() is not null)
                {
                    host.OnFrame?.Invoke(host, ++host.Frames);
                    host.Time.Elapsed += Ms(30);
                    Assert.True(host.Time.Elapsed < TimeSpan.FromMinutes(2), "the window never closes");
                }
            }

            public void Dispose() => host.Log.Add("close-window");
        }

        private sealed class Disposer(Action dispose) : IDisposable
        {
            public void Dispose() => dispose();
        }
    }
}
