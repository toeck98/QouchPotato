using System.IO.Compression;
using System.Text;
using Qp.Common.Security;
using Qp.Common.Updater;
using Qp.Updater;

namespace Qp.Native.Tests;

public sealed class UpdatePipelineTests : IDisposable
{
    private const string Tag = "v9.9.9";
    private const string CurrentVersion = "0.2.4";
    private const int DaemonPid = 4242;

    private readonly TempDir _root = new();
    private readonly FakeTransport _transport = new();
    private readonly FakeVerifier _verifier = new();
    private readonly FakeShutdown _shutdown = new();
    private readonly FakeWaiter _waiter = new();
    private readonly string _installDir;
    private readonly byte[] _package;

    public UpdatePipelineTests()
    {
        _installDir = _root.Combine("app");
        Directory.CreateDirectory(_installDir);
        File.WriteAllText(Path.Combine(_installDir, "version.txt"), "old");

        _package = BuildZip(
            ($"qouchpotato-{Tag}/version.txt", "new"),
            ($"qouchpotato-{Tag}/native/qp-winhelper.exe", "MZ-new"));
        PublishRelease(Tag, _package, TestSupport.Sha256Hex(_package));
    }

    public void Dispose() => _root.Dispose();

    private string PackageName => UpdateEndpoints.PackageFileName(Tag);

    private UpdatePipelineOptions Options(IPostSwapCheck? check = null) => new()
    {
        CurrentVersion = CurrentVersion,
        InstallDirectory = _installDir,
        TargetPid = DaemonPid,
        ExitTimeout = TimeSpan.FromSeconds(5),
        PostSwapCheck = check,
    };

    private UpdatePipeline Pipeline(IFileSwapper? swapper = null, IAuthenticodeVerifier? verifier = null) =>
        new(_transport, verifier ?? _verifier, _shutdown, _waiter, swapper ?? new DirectorySwapper(), new ZipPackageStager());

    [Fact]
    public async Task Happy_path_verifies_signals_waits_and_swaps()
    {
        var outcome = await Pipeline().ApplyAsync(Options());

        Assert.Equal(UpdateState.Completed, outcome.State);
        Assert.Equal(UpdateFailure.None, outcome.Failure);
        Assert.Equal(Tag, outcome.LatestTag);
        Assert.Equal(
            new[]
            {
                UpdateState.ResolvingLatest, UpdateState.DownloadingChecksums, UpdateState.DownloadingPackage,
                UpdateState.VerifyingChecksum, UpdateState.Staging, UpdateState.VerifyingSignature,
                UpdateState.SignalingShutdown, UpdateState.WaitingForExit, UpdateState.Swapping, UpdateState.Completed,
            },
            outcome.Transitions);
        Assert.Equal(1, _shutdown.Signals);
        Assert.Equal((DaemonPid, TimeSpan.FromSeconds(5)), Assert.Single(_waiter.Calls));
        Assert.Equal("qp-winhelper.exe", Path.GetFileName(Assert.Single(_verifier.Files)));
        Assert.Equal("new", File.ReadAllText(Path.Combine(_installDir, "version.txt")));
        Assert.Equal("old", File.ReadAllText(Path.Combine(DirectorySwapper.LastGoodPath(_installDir), "version.txt")));
        Assert.False(Directory.Exists(UpdatePipeline.StagingDirectoryFor(_installDir)));
        Assert.All(_transport.Requests, u => Assert.True(HttpsRedirectPolicy.Validate(u).IsAllowed));
        Assert.Contains(_transport.Requests, u => u.Host == "release-assets.githubusercontent.com");
    }

    [Fact]
    public async Task Bad_sha256_aborts_before_shutdown_and_swap()
    {
        PublishRelease(Tag, _package, TestSupport.RandomSha256Hex());

        var outcome = await Pipeline().ApplyAsync(Options());

        AssertFailedBeforeShutdown(outcome, UpdateFailure.ChecksumMismatch);
        Assert.DoesNotContain(UpdateState.Staging, outcome.Transitions);
        Assert.Empty(_verifier.Files);
    }

    [Fact]
    public async Task Missing_checksum_entry_aborts()
    {
        _transport.Content(
            "https://release-assets.githubusercontent.com/sums",
            Encoding.UTF8.GetBytes($"{TestSupport.RandomSha256Hex()}  something-else.zip\n"));

        var outcome = await Pipeline().ApplyAsync(Options());

        AssertFailedBeforeShutdown(outcome, UpdateFailure.ChecksumMissing);
    }

    [Theory]
    [InlineData("http://objects.githubusercontent.com/package.zip")]
    [InlineData("https://evilgithub.com/package.zip")]
    [InlineData("https://user@objects.githubusercontent.com/package.zip")]
    [InlineData("https://objects.githubusercontent.com:8443/package.zip")]
    public async Task Bad_redirect_aborts_without_requesting_the_target(string location)
    {
        _transport.Redirect(UpdateEndpoints.ReleaseAsset(Tag, PackageName), location);

        var outcome = await Pipeline().ApplyAsync(Options());

        AssertFailedBeforeShutdown(outcome, UpdateFailure.RedirectRejected);
        Assert.DoesNotContain(_transport.Requests, u => u.AbsoluteUri.StartsWith(location, StringComparison.OrdinalIgnoreCase));
    }

    [Fact]
    public async Task Redirect_loop_is_bounded()
    {
        var loop = "https://objects.githubusercontent.com/loop";
        _transport.Redirect(UpdateEndpoints.ReleaseAsset(Tag, PackageName), loop);
        _transport.Redirect(new Uri(loop), loop);

        var outcome = await Pipeline().ApplyAsync(Options());

        AssertFailedBeforeShutdown(outcome, UpdateFailure.DownloadFailed);
        Assert.True(_transport.Requests.Count <= 3 + HttpsRedirectPolicy.MaxRedirects + 1);
    }

    [Theory]
    [InlineData(AuthenticodeStatus.NotSigned)]
    [InlineData(AuthenticodeStatus.Invalid)]
    [InlineData(AuthenticodeStatus.Untrusted)]
    [InlineData(AuthenticodeStatus.NotSupported)]
    [InlineData(AuthenticodeStatus.Error)]
    public async Task Bad_authenticode_aborts_before_shutdown(AuthenticodeStatus status)
    {
        _verifier.Status = status;

        var outcome = await Pipeline().ApplyAsync(Options());

        AssertFailedBeforeShutdown(outcome, UpdateFailure.SignatureInvalid);
        Assert.Contains(UpdateState.VerifyingSignature, outcome.Transitions);
    }

    [Fact]
    public async Task Unimplemented_verifier_never_passes()
    {
        var outcome = await Pipeline(verifier: new UnimplementedAuthenticodeVerifier()).ApplyAsync(Options());

        AssertFailedBeforeShutdown(outcome, UpdateFailure.SignatureInvalid);
    }

    [Fact]
    public async Task Package_without_signed_binaries_is_rejected()
    {
        var unsigned = BuildZip(($"qouchpotato-{Tag}/version.txt", "new"));
        PublishRelease(Tag, unsigned, TestSupport.Sha256Hex(unsigned));

        var outcome = await Pipeline().ApplyAsync(Options());

        AssertFailedBeforeShutdown(outcome, UpdateFailure.SignatureInvalid);
    }

    [Fact]
    public async Task Zip_slip_package_is_rejected()
    {
        var evil = BuildZip(("../escape.exe", "MZ"), ($"qouchpotato-{Tag}/version.txt", "new"));
        PublishRelease(Tag, evil, TestSupport.Sha256Hex(evil));

        var outcome = await Pipeline().ApplyAsync(Options());

        AssertFailedBeforeShutdown(outcome, UpdateFailure.PackageInvalid);
        Assert.False(File.Exists(_root.Combine("escape.exe")));
        Assert.False(File.Exists(Path.Combine(UpdatePipeline.StagingDirectoryFor(_installDir), "..", "escape.exe")));
    }

    [Fact]
    public async Task Exit_timeout_fails_safely_without_swapping()
    {
        _waiter.Result = false;
        var swapper = new RecordingSwapper();

        var outcome = await Pipeline(swapper).ApplyAsync(Options());

        Assert.Equal(UpdateState.Failed, outcome.State);
        Assert.Equal(UpdateFailure.ShutdownTimeout, outcome.Failure);
        Assert.Equal(UpdateState.WaitingForExit, outcome.Transitions[^2]);
        Assert.Equal(1, _shutdown.Signals);
        Assert.Single(_waiter.Calls);
        Assert.Equal(0, swapper.Swaps);
        Assert.Equal(0, swapper.Rollbacks);
        Assert.Contains("left running", outcome.Message, StringComparison.Ordinal);
        Assert.Equal("old", File.ReadAllText(Path.Combine(_installDir, "version.txt")));
    }

    [Fact]
    public async Task Process_waiter_times_out_without_terminating_the_process()
    {
        var waiter = new ProcessExitWaiter();

        // Waiting on ourselves must time out – and we are evidently still alive afterwards.
        Assert.False(await waiter.WaitForExitAsync(Environment.ProcessId, TimeSpan.FromMilliseconds(100), CancellationToken.None));
        Assert.True(await waiter.WaitForExitAsync(int.MaxValue, TimeSpan.FromMilliseconds(100), CancellationToken.None));
    }

    [Fact]
    public async Task Swap_failure_triggers_rollback()
    {
        var swapper = new RecordingSwapper { FailSwap = true };

        var outcome = await Pipeline(swapper).ApplyAsync(Options());

        Assert.Equal(UpdateState.RolledBack, outcome.State);
        Assert.Equal(UpdateFailure.SwapFailed, outcome.Failure);
        Assert.Equal(1, swapper.Swaps);
        Assert.Equal(1, swapper.Rollbacks);
        Assert.Equal(new[] { UpdateState.Swapping, UpdateState.RollingBack, UpdateState.RolledBack }, outcome.Transitions.TakeLast(3));
    }

    [Fact]
    public async Task Failed_post_swap_check_restores_last_good()
    {
        var outcome = await Pipeline().ApplyAsync(Options(new FixedCheck(false)));

        Assert.Equal(UpdateState.RolledBack, outcome.State);
        Assert.Equal(UpdateFailure.PostSwapCheckFailed, outcome.Failure);
        Assert.Equal("old", File.ReadAllText(Path.Combine(_installDir, "version.txt")));
        Assert.Equal("new", File.ReadAllText(Path.Combine(DirectorySwapper.FailedPath(_installDir), "version.txt")));
    }

    [Fact]
    public async Task Passing_post_swap_check_completes()
    {
        var outcome = await Pipeline().ApplyAsync(Options(new FixedCheck(true)));

        Assert.Equal(UpdateState.Completed, outcome.State);
        Assert.Contains(UpdateState.VerifyingInstall, outcome.Transitions);
    }

    [Fact]
    public async Task Up_to_date_does_nothing()
    {
        _transport.Redirect(UpdateEndpoints.LatestRelease, "https://github.com/toeck98/QouchPotato/releases/tag/v0.2.4");

        var outcome = await Pipeline().ApplyAsync(Options());

        Assert.Equal(UpdateState.UpToDate, outcome.State);
        Assert.Single(_transport.Requests);
        Assert.Equal(0, _shutdown.Signals);
    }

    [Fact]
    public async Task Check_reports_available_update_without_side_effects()
    {
        var outcome = await Pipeline().CheckAsync(CurrentVersion);

        Assert.Equal(UpdateState.UpdateAvailable, outcome.State);
        Assert.Equal(Tag, outcome.LatestTag);
        Assert.Single(_transport.Requests);
        Assert.Equal(0, _shutdown.Signals);
        Assert.Equal("UpdateAvailable", outcome.ToReport(CurrentVersion).State);
    }

    [Theory]
    [InlineData("https://github.com/someone-else/QouchPotato/releases/tag/v9.9.9", UpdateFailure.LatestReleaseUnavailable)]
    [InlineData("https://github.com/toeck98/QouchPotato/releases/tag/v9.9.9;rm", UpdateFailure.LatestReleaseUnavailable)]
    [InlineData("https://objects.githubusercontent.com/toeck98/QouchPotato/releases/tag/v9.9.9", UpdateFailure.LatestReleaseUnavailable)]
    [InlineData("https://evilgithub.com/toeck98/QouchPotato/releases/tag/v9.9.9", UpdateFailure.RedirectRejected)]
    [InlineData("http://github.com/toeck98/QouchPotato/releases/tag/v9.9.9", UpdateFailure.RedirectRejected)]
    public async Task Latest_release_location_is_strictly_validated(string location, UpdateFailure expected)
    {
        _transport.Redirect(UpdateEndpoints.LatestRelease, location);

        var outcome = await Pipeline().CheckAsync(CurrentVersion);

        Assert.Equal(UpdateState.Failed, outcome.State);
        Assert.Equal(expected, outcome.Failure);
    }

    [Theory]
    [InlineData("")]
    [InlineData("relative/app")]
    public async Task Invalid_options_are_rejected_up_front(string installDir)
    {
        var options = new UpdatePipelineOptions { CurrentVersion = CurrentVersion, InstallDirectory = installDir, TargetPid = DaemonPid };

        var outcome = await Pipeline().ApplyAsync(options);

        Assert.Equal(UpdateFailure.InvalidOptions, outcome.Failure);
        Assert.Empty(_transport.Requests);
    }

    [Fact]
    public async Task Invalid_pid_and_version_are_rejected()
    {
        var badPid = await Pipeline().ApplyAsync(new UpdatePipelineOptions { CurrentVersion = CurrentVersion, InstallDirectory = _installDir, TargetPid = 0 });
        var badVersion = await Pipeline().CheckAsync("latest");

        Assert.Equal(UpdateFailure.InvalidOptions, badPid.Failure);
        Assert.Equal(UpdateFailure.InvalidOptions, badVersion.Failure);
        Assert.Empty(_transport.Requests);
    }

    [Theory]
    [InlineData("v1.2.3", "1.2.2", 1)]
    [InlineData("1.10.0", "1.9.9", 1)]
    [InlineData("v1.2.3", "1.2.3", 0)]
    [InlineData("1.2.3-beta.1", "1.2.3", -1)]
    [InlineData("2.0.0", "10.0.0", -1)]
    public void Release_versions_compare_numerically(string a, string b, int expectedSign)
    {
        Assert.Equal(expectedSign, Math.Sign(ReleaseVersion.Compare(ReleaseVersion.Parse(a), ReleaseVersion.Parse(b))));
    }

    [Theory]
    [InlineData("1.2")]
    [InlineData("1.2.3.4")]
    [InlineData("v1.x.3")]
    [InlineData("1.2.3-")]
    [InlineData("-1.2.3")]
    public void Malformed_versions_are_rejected(string value)
    {
        Assert.False(ReleaseVersion.TryParse(value, out _));
    }

    private void AssertFailedBeforeShutdown(UpdateOutcome outcome, UpdateFailure expected)
    {
        Assert.Equal(UpdateState.Failed, outcome.State);
        Assert.Equal(expected, outcome.Failure);
        Assert.DoesNotContain(UpdateState.SignalingShutdown, outcome.Transitions);
        Assert.DoesNotContain(UpdateState.Swapping, outcome.Transitions);
        Assert.Equal(0, _shutdown.Signals);
        Assert.Empty(_waiter.Calls);
        Assert.Equal("old", File.ReadAllText(Path.Combine(_installDir, "version.txt")));
        Assert.False(Directory.Exists(UpdatePipeline.StagingDirectoryFor(_installDir)));
    }

    private void PublishRelease(string tag, byte[] package, string packageSha)
    {
        var name = UpdateEndpoints.PackageFileName(tag);
        _transport.Redirect(UpdateEndpoints.LatestRelease, $"https://github.com/toeck98/QouchPotato/releases/tag/{tag}");
        _transport.Redirect(UpdateEndpoints.ReleaseAsset(tag, UpdateEndpoints.ChecksumFileName), "https://release-assets.githubusercontent.com/sums");
        _transport.Content(
            "https://release-assets.githubusercontent.com/sums",
            Encoding.UTF8.GetBytes($"{TestSupport.RandomSha256Hex()}  other-file.txt\n{packageSha}  {name}\n"));
        // Relative redirect first (github.com), then off to the asset CDN.
        _transport.Redirect(UpdateEndpoints.ReleaseAsset(tag, name), $"/toeck98/QouchPotato/releases/download/{tag}/cdn-hop");
        _transport.Redirect(
            new Uri($"https://github.com/toeck98/QouchPotato/releases/download/{tag}/cdn-hop"),
            "https://objects.githubusercontent.com/package.zip");
        _transport.Content("https://objects.githubusercontent.com/package.zip", package);
    }

    private static byte[] BuildZip(params (string Name, string Content)[] entries)
    {
        using var buffer = new MemoryStream();
        using (var zip = new ZipArchive(buffer, ZipArchiveMode.Create, leaveOpen: true))
        {
            foreach (var (name, content) in entries)
            {
                using var stream = zip.CreateEntry(name).Open();
                stream.Write(Encoding.UTF8.GetBytes(content));
            }
        }

        return buffer.ToArray();
    }

    private sealed class FakeTransport : IUpdateTransport
    {
        private readonly Dictionary<string, Func<TransportResponse>> _routes = new(StringComparer.Ordinal);

        public List<Uri> Requests { get; } = [];

        public void Redirect(Uri from, string location) =>
            _routes[from.AbsoluteUri] = () => new TransportResponse(302, new Uri(location, UriKind.RelativeOrAbsolute), Stream.Null);

        public void Content(string url, byte[] body) =>
            _routes[new Uri(url).AbsoluteUri] = () => new TransportResponse(200, null, new MemoryStream(body));

        public Task<TransportResponse> SendAsync(Uri uri, CancellationToken cancellationToken)
        {
            Requests.Add(uri);
            return Task.FromResult(
                _routes.TryGetValue(uri.AbsoluteUri, out var route) ? route() : new TransportResponse(404, null, Stream.Null));
        }
    }

    private sealed class FakeVerifier : IAuthenticodeVerifier
    {
        public AuthenticodeStatus Status { get; set; } = AuthenticodeStatus.Valid;

        public List<string> Files { get; } = [];

        public AuthenticodeResult Verify(string filePath)
        {
            Files.Add(filePath);
            return new AuthenticodeResult(Status, "test double");
        }
    }

    private sealed class FakeShutdown : IShutdownSignaler
    {
        public int Signals { get; private set; }

        public bool Signal()
        {
            Signals++;
            return true;
        }
    }

    private sealed class FakeWaiter : IProcessWaiter
    {
        public bool Result { get; set; } = true;

        public List<(int Pid, TimeSpan Timeout)> Calls { get; } = [];

        public Task<bool> WaitForExitAsync(int pid, TimeSpan timeout, CancellationToken cancellationToken)
        {
            Calls.Add((pid, timeout));
            return Task.FromResult(Result);
        }
    }

    private sealed class RecordingSwapper : IFileSwapper
    {
        public bool FailSwap { get; init; }

        public int Swaps { get; private set; }

        public int Rollbacks { get; private set; }

        public Task SwapAsync(string installDirectory, string stagedPayloadDirectory, CancellationToken cancellationToken)
        {
            Swaps++;
            return FailSwap ? Task.FromException(new IOException("disk full")) : Task.CompletedTask;
        }

        public Task RollbackAsync(string installDirectory, CancellationToken cancellationToken)
        {
            Rollbacks++;
            return Task.CompletedTask;
        }
    }

    private sealed class FixedCheck(bool healthy) : IPostSwapCheck
    {
        public Task<bool> VerifyAsync(string installDirectory, CancellationToken cancellationToken) => Task.FromResult(healthy);
    }
}
