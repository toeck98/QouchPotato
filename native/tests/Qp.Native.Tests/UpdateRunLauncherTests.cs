using Qp.Broker;
using Qp.Common.Rpc;
using Qp.Common.Updater;

namespace Qp.Native.Tests;

public sealed class UpdateRunLauncherTests : IDisposable
{
    private readonly TempDir _root = new();
    private readonly string _appDir;
    private readonly string _updaterSource;
    private readonly string _stagingRoot;
    private readonly FakeStarter _starter = new();
    private readonly Guid _runId = Guid.NewGuid();
    private readonly ManualClock _clock = new();

    public UpdateRunLauncherTests()
    {
        _appDir = _root.Combine("app");
        Directory.CreateDirectory(Path.Combine(_appDir, "bin"));
        _updaterSource = Path.Combine(_appDir, "bin", UpdateFiles.UpdaterExecutableName);
        File.WriteAllText(_updaterSource, "MZ-updater");
        _stagingRoot = _root.Combine("data", "updates");
    }

    public void Dispose() => _root.Dispose();

    private UpdateRunLauncher Launcher(Func<Guid>? ids = null) => new(
        new UpdateRunLauncherOptions { AppDirectory = _appDir, UpdaterSourcePath = _updaterSource, StagingRoot = _stagingRoot },
        _starter,
        ids ?? (() => _runId),
        _clock);

    [Fact]
    public void Copies_the_updater_into_a_private_run_directory_and_starts_it_detached()
    {
        var result = Launcher().Apply("1.4.0", 4242);

        var runDir = Path.Combine(_stagingRoot, UpdateFiles.RunDirectoryName, _runId.ToString("N"));
        var staged = Path.Combine(runDir, UpdateFiles.UpdaterExecutableName);
        Assert.True(result.Accepted);
        Assert.Equal(_runId.ToString("N"), result.RunId);
        Assert.Equal(FakeStarter.Pid, result.UpdaterPid);
        Assert.Equal("MZ-updater", File.ReadAllText(staged));

        var spec = Assert.Single(_starter.Specs);
        Assert.Equal(staged, spec.Executable);
        Assert.Equal(runDir, spec.WorkingDirectory);
        Assert.False(spec.Executable.StartsWith(_appDir + Path.DirectorySeparatorChar, StringComparison.Ordinal));
        Assert.Equal(
            new[] { "install", "--install-dir", _appDir, "--target", "1.4.0", "--pid", "4242" },
            spec.Arguments);
    }

    [Fact]
    public void Launch_is_detached_and_never_bound_to_a_kill_on_close_job()
    {
        Launcher().Apply("1.4.0", 4242);

        var spec = Assert.Single(_starter.Specs);
        Assert.False(spec.AssignToKillOnCloseJob);
        Assert.Equal(DetachedProcessFlags.Default, spec.CreationFlags);
        Assert.NotEqual(0u, spec.CreationFlags & DetachedProcessFlags.DetachedProcess);
        Assert.NotEqual(0u, spec.CreationFlags & DetachedProcessFlags.CreateBreakawayFromJob);
        Assert.NotEqual(0u, spec.CreationFlags & DetachedProcessFlags.CreateNewProcessGroup);
    }

    [Theory]
    [InlineData("v1.4.0", 1)]
    [InlineData("1.4.0-rc.1", 1)]
    [InlineData("1.4", 1)]
    [InlineData("1.4.0", 0)]
    [InlineData("1.4.0", -1)]
    public void Rejects_invalid_versions_and_pids(string version, int pid)
    {
        var ex = Assert.Throws<RpcException>(() => Launcher().Apply(version, pid));

        Assert.Equal(RpcErrorCodes.InvalidParams, ex.Code);
        Assert.Empty(_starter.Specs);
        Assert.False(Directory.Exists(Path.Combine(_stagingRoot, UpdateFiles.RunDirectoryName)));
    }

    [Fact]
    public void Missing_updater_fails_without_starting_anything()
    {
        File.Delete(_updaterSource);

        var ex = Assert.Throws<RpcException>(() => Launcher().Apply("1.4.0", 1));

        Assert.Equal(RpcErrorCodes.Failed, ex.Code);
        Assert.Empty(_starter.Specs);
    }

    [Fact]
    public void Staging_inside_the_app_directory_is_refused()
    {
        var launcher = new UpdateRunLauncher(
            new UpdateRunLauncherOptions
            {
                AppDirectory = _appDir,
                UpdaterSourcePath = _updaterSource,
                StagingRoot = Path.Combine(_appDir, "updates"),
            },
            _starter,
            () => _runId,
            _clock);

        var ex = Assert.Throws<RpcException>(() => launcher.Apply("1.4.0", 1));

        Assert.Equal(RpcErrorCodes.Failed, ex.Code);
        Assert.Empty(_starter.Specs);
    }

    [Fact]
    public void Start_failure_removes_the_run_directory()
    {
        _starter.Fail = true;

        var ex = Assert.Throws<RpcException>(() => Launcher().Apply("1.4.0", 1));

        Assert.Equal(RpcErrorCodes.Failed, ex.Code);
        Assert.False(Directory.Exists(Path.Combine(_stagingRoot, UpdateFiles.RunDirectoryName, _runId.ToString("N"))));
    }

    [Fact]
    public void A_second_run_within_the_guard_window_is_refused()
    {
        var launcher = Launcher(Guid.NewGuid);
        launcher.Apply("1.4.0", 1);

        Assert.Equal(RpcErrorCodes.Failed, Assert.Throws<RpcException>(() => launcher.Apply("1.4.0", 1)).Code);

        _clock.Advance(TimeSpan.FromMinutes(11));
        launcher.Apply("1.4.0", 1);
        Assert.Equal(2, _starter.Specs.Count);
    }

    [Fact]
    public void Layout_of_an_installed_broker_uses_install_json_data_dir()
    {
        var dataDir = _root.Combine("custom-data");
        File.WriteAllText(
            Path.Combine(_appDir, InstallMetadataReader.FileName),
            "{\"schema_version\":1,\"mode\":\"system\",\"data_dir\":\"" + dataDir.Replace("\\", "\\\\", StringComparison.Ordinal) + "\"}");

        var options = UpdateRunLauncher.OptionsForInstalledBroker(Path.Combine(_appDir, "bin"));

        Assert.Equal(_appDir, options.AppDirectory);
        Assert.Equal(_updaterSource, options.UpdaterSourcePath);
        Assert.Equal(Path.Combine(dataDir, UpdateFiles.UpdatesDirectoryName), options.StagingRoot);
    }

    private sealed class FakeStarter : IDetachedProcessStarter
    {
        public const int Pid = 9001;

        public bool Fail { get; set; }

        public List<DetachedLaunchSpec> Specs { get; } = [];

        public int Start(DetachedLaunchSpec spec)
        {
            if (Fail)
            {
                throw new InvalidOperationException("CreateProcessW failed (error 2).");
            }

            Specs.Add(spec);
            return Pid;
        }
    }
}

/// <summary>Deterministic <see cref="TimeProvider"/> for tests.</summary>
internal sealed class ManualClock : TimeProvider
{
    private DateTimeOffset _now = new(2026, 12, 23, 12, 0, 0, TimeSpan.Zero);

    public override DateTimeOffset GetUtcNow() => _now;

    public void Advance(TimeSpan by) => _now += by;
}
