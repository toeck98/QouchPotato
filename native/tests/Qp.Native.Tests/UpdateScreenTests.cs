using Qp.Splash;

namespace Qp.Native.Tests;

public sealed class UpdateScreenTests
{
    private const string Target = "0.3.0";
    private static readonly DateTimeOffset Started = new(2026, 12, 30, 12, 0, 0, TimeSpan.Zero);
    private static readonly string[] Required = ["--update", "--status-file", "s.json", "--handover", "h", "--target", Target];

    private static TimeSpan S(double seconds) => TimeSpan.FromSeconds(seconds);

    private static UpdateScreenModel Model() => new(Target, S(180));

    private static ScreenFile Daemon(string state = "running", int beat = 0, string? message = null) =>
        new(state, message, Started, Started.AddSeconds(beat));

    private static UpdaterStatus Updater(string state, int at = 1, string target = Target) =>
        new(state, target, Started.AddSeconds(at));

    // ---- arguments -----------------------------------------------------------------------------------------

    [Fact]
    public void Reads_the_update_arguments_with_a_180_second_stall_limit()
    {
        var options = SplashOptions.Parse(Required, "app")!;

        Assert.Equal(new UpdateScreenArgs("s.json", "h", Target), options.Update);
        Assert.Equal(S(180), options.Timeout);
        Assert.Equal(S(300), SplashOptions.Parse([.. Required, "--timeout", "300"], "app")!.Timeout);
    }

    [Theory]
    [InlineData("--update")]
    [InlineData("--update", "--status-file", "s", "--handover", "h")]
    [InlineData("--update", "--status-file", "s", "--handover", "h", "--target", "1.0.0", "--daemon")]
    [InlineData("--update", "--status-file", "s", "--handover", "h", "--target", "1.0.0", "--timeout", "601")]
    [InlineData("--status-file", "s")]
    [InlineData("--daemon", "--target", "1.0.0")]
    public void Rejects_incomplete_or_mixed_arguments(params string[] args) =>
        Assert.Null(SplashOptions.Parse(args, "app"));

    // ---- files ---------------------------------------------------------------------------------------------

    [Fact]
    public void Reads_the_files_of_the_daemon_and_the_updater()
    {
        var screen = UpdateScreenFiles.ParseScreen(
            """{"state":"failed","message":"Download fehlgeschlagen","started_at":"2026-12-30T12:00:00.000Z","updated_at":"2026-12-30T12:00:05.000Z","target_version":"0.3.0"}""");
        var status = UpdateScreenFiles.ParseStatus(
            "\uFEFF" + """{"schema_version":1,"state":"installing","target_version":"0.3.0","updated_at":"2026-12-30T12:00:01.000Z","message":null}""");

        Assert.Equal(new ScreenFile("failed", "Download fehlgeschlagen", Started, Started.AddSeconds(5)), screen);
        Assert.Equal(Updater("installing"), status);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("{\"state\":\"runn")]
    [InlineData("[1]")]
    [InlineData("{\"state\":7}")]
    public void Half_written_or_foreign_content_reads_as_nothing(string? json)
    {
        Assert.Null(UpdateScreenFiles.ParseScreen(json));
        Assert.Null(UpdateScreenFiles.ParseStatus(json));
    }

    [Fact]
    public void A_missing_file_reads_as_nothing()
    {
        using var temp = new TempDir();

        Assert.Null(UpdateScreenFiles.ReadScreen(temp.Combine("none.json")));
        Assert.Null(UpdateScreenFiles.ReadStatus(temp.Combine("no", "dir.json")));
    }

    // ---- what it says --------------------------------------------------------------------------------------

    [Theory]
    [InlineData("downloading", "Update wird heruntergeladen…", false)]
    [InlineData("verifying", "Signatur wird geprüft…", false)]
    [InlineData("waiting_for_exit", "QouchPotato wird aktualisiert…", false)]
    [InlineData("installing", "QouchPotato wird aktualisiert…", false)]
    [InlineData("completed", "Wird neu gestartet…", false)]
    [InlineData("rolled_back", "Update fehlgeschlagen – vorherige Version wiederhergestellt", true)]
    public void Follows_the_steps_of_the_updater(string state, string text, bool error)
    {
        var frame = Model().Frame(S(1), Daemon(), Updater(state), ready: false)!;

        Assert.Equal(new SplashStatus(text, error), frame.Status);
        Assert.Equal(1, frame.Opacity);
    }

    [Fact]
    public void Ignores_the_status_of_an_earlier_run_or_another_version()
    {
        var model = Model();

        Assert.Equal("Update wird gestartet…", model.Frame(S(1), Daemon(), Updater("completed", at: -60), false)!.Status!.Text);
        Assert.Equal("Update wird gestartet…", model.Frame(S(2), Daemon(), Updater("failed", target: "0.2.9"), false)!.Status!.Text);
    }

    [Fact]
    public void Lives_through_the_restart_and_fades_once_the_new_launcher_is_ready()
    {
        var model = Model();
        model.Frame(S(1), Daemon(), Updater("installing"), ready: false);
        // The daemon is gone, then the files cannot be read for a moment.
        Assert.Equal(1, model.Frame(S(100), null, null, ready: false)!.Opacity);
        Assert.Equal("Wird neu gestartet…", model.Frame(S(120), Daemon(), Updater("completed", 2), false)!.Status!.Text);

        Assert.Equal(1, model.Frame(S(140), Daemon(), Updater("completed", 2), ready: true)!.Opacity);
        Assert.Equal(CloseReason.Signal, model.Reason);
        Assert.True(model.Frame(S(140.2), Daemon(), null, false)!.Opacity < 1);
        Assert.Null(model.Frame(S(140.4), Daemon(), null, false));
    }

    // ---- never stays for good ------------------------------------------------------------------------------

    [Fact]
    public void A_living_daemon_keeps_it_up_through_a_long_download()
    {
        var model = Model();
        for (var second = 0; second <= 1200; second += 60)
        {
            Assert.Equal(1, model.Frame(S(second), Daemon(beat: second), Updater("downloading"), false)!.Opacity);
        }
    }

    [Fact]
    public void Closes_without_progress()
    {
        var model = Model();
        model.Frame(S(0), Daemon(), Updater("waiting_for_exit"), false);

        Assert.Equal(1, model.Frame(S(179), Daemon(), null, false)!.Opacity);
        Assert.Null(model.Reason);
        model.Frame(S(180), Daemon(), null, false);
        Assert.Equal(CloseReason.Timeout, model.Reason);
    }

    [Fact]
    public void Gives_the_silent_installation_twice_as_long()
    {
        var model = Model();
        model.Frame(S(0), Daemon(), Updater("installing"), false);

        model.Frame(S(359), Daemon(), null, false);
        Assert.Null(model.Reason);
        model.Frame(S(360), Daemon(), null, false);
        Assert.Equal(CloseReason.Timeout, model.Reason);
    }

    [Fact]
    public void Never_outlives_its_maximum_duration()
    {
        var model = Model();
        for (var minute = 0; minute < 75; minute++)
        {
            model.Frame(TimeSpan.FromMinutes(minute), Daemon(beat: minute), null, false);
        }

        Assert.Null(model.Reason);
        model.Frame(UpdateScreenModel.MaxDuration, Daemon(beat: 99), null, false);
        Assert.Equal(CloseReason.Timeout, model.Reason);
    }

    // ---- failures ------------------------------------------------------------------------------------------

    [Fact]
    public void Shows_why_the_daemon_gave_up_and_then_closes()
    {
        var model = Model();
        var failed = Daemon("failed", 5, "Download fehlgeschlagen: HTTP 404");

        Assert.Equal(new SplashStatus("Download fehlgeschlagen: HTTP 404", true), model.Frame(S(5), failed, null, false)!.Status);
        model.Frame(S(12.9), failed, null, false);
        Assert.Null(model.Reason);
        model.Frame(S(13), failed, null, false);
        Assert.Equal(CloseReason.Failed, model.Reason);
    }

    [Fact]
    public void After_a_failed_installation_it_waits_for_the_daemon_to_be_back()
    {
        var model = Model();
        model.Frame(S(10), Daemon(), Updater("rolled_back"), false);
        model.Frame(S(30), Daemon(), Updater("rolled_back"), false);
        Assert.Null(model.Reason);

        model.Frame(S(31), Daemon(), Updater("rolled_back"), ready: true);
        Assert.Equal(CloseReason.Failed, model.Reason);
    }

    [Fact]
    public void After_a_failed_installation_it_gives_up_if_no_daemon_comes_back()
    {
        var model = Model();
        model.Frame(S(10), Daemon(), Updater("failed"), false);

        model.Frame(S(49), Daemon(), null, false);
        Assert.Null(model.Reason);
        model.Frame(S(50), Daemon(), null, false);
        Assert.Equal(CloseReason.Failed, model.Reason);
    }

    [Fact]
    public void Gets_out_of_the_way_when_the_daemon_says_so()
    {
        var model = Model();

        model.Frame(S(1), Daemon("closed"), Updater("downloading"), false);

        Assert.Equal(CloseReason.Dismissed, model.Reason);
    }

    // ---- runner and animation ------------------------------------------------------------------------------

    [Fact]
    public void The_runner_reads_the_files_and_starts_no_process()
    {
        using var temp = new TempDir();
        File.WriteAllText(
            temp.Combine(UpdateScreenFiles.ScreenFileName),
            """{"state":"running","started_at":"2026-12-30T12:00:00Z","updated_at":"2026-12-30T12:00:00Z"}""");
        File.WriteAllText(
            temp.Combine("status.json"),
            """{"state":"completed","target_version":"0.3.0","updated_at":"2026-12-30T12:00:30Z"}""");
        var host = new Host();
        host.OnFrame = frame =>
        {
            if (frame == 20)
            {
                File.WriteAllText(temp.Combine(UpdateScreenFiles.ReadyFileName), "ready");
            }
        };
        var options = SplashOptions.Parse(
            ["--update", "--status-file", temp.Combine("status.json"), "--handover", temp.Path, "--target", Target], "app")!;

        Assert.Equal(0, UpdateScreenRunner.Run(options, host, host.Time));

        Assert.Equal("Wird neu gestartet…", host.LastText);
        Assert.True(host.Time.Elapsed < S(3));
        Assert.StartsWith("update screen closed: Signal after ", Assert.Single(host.Traces));
    }

    [Fact]
    public void The_progress_segment_runs_through_the_track()
    {
        Assert.Equal((0, 0), SplashAnimation.Progress(TimeSpan.Zero));
        var (left, right) = SplashAnimation.Progress(S(0.8));
        Assert.Equal(0.35, left, 3);
        Assert.Equal(0.65, right, 3);
        Assert.Equal(1, SplashAnimation.Progress(S(1.55)).Right);
    }

    private sealed class Clock : TimeProvider
    {
        public TimeSpan Elapsed { get; set; }

        public override long TimestampFrequency => TimeSpan.TicksPerSecond;

        public override long GetTimestamp() => Elapsed.Ticks;
    }

    private sealed class Host : ISplashHost, ISplashWindow
    {
        public Clock Time { get; } = new();

        public List<string> Traces { get; } = [];

        public string? LastText { get; private set; }

        public Action<int>? OnFrame { get; set; }

        public IDisposable? TryAcquireScreen() => null;

        public ISplashWindow OpenWindow() => this;

        public IChildProcess Start(ChildCommand command) => throw new InvalidOperationException("no child");

        public string NewSignalFile() => throw new InvalidOperationException("no signal file");

        public void Trace(string message) => Traces.Add(message);

        public void Run(Func<SplashFrame?> frame)
        {
            for (var count = 1; frame() is { } current; count++)
            {
                LastText = current.Status?.Text;
                OnFrame?.Invoke(count);
                Time.Elapsed += TimeSpan.FromMilliseconds(30);
                Assert.True(Time.Elapsed < TimeSpan.FromMinutes(5), "the window never closes");
            }
        }

        public void Dispose()
        {
        }
    }
}
