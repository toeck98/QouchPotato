using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Qp.Common.Security;
using Qp.Common.Updater;
using Qp.Updater;

namespace Qp.Native.Tests;

public sealed class InstallerUpdatePipelineTests : IDisposable
{
    private const string Current = "0.2.7";
    private const string Target = "0.3.0";
    private const string Tag = "v0.3.0";
    private const int DaemonPid = 4242;
    private const string SumsUrl = "https://release-assets.githubusercontent.com/sums";
    private const string InstallerUrl = "https://objects.githubusercontent.com/setup.exe";

    private const string SignatureUrl = "https://release-assets.githubusercontent.com/sig";
    private const string CurrentSumsUrl = "https://release-assets.githubusercontent.com/current-sums";
    private const string CurrentSignatureUrl = "https://release-assets.githubusercontent.com/current-sig";
    private const string LastGoodContent = "MZ-last-good";

    private readonly ECDsa _releaseKey = ECDsa.Create(ECCurve.NamedCurves.nistP256);
    private readonly TempDir _root = new();
    private readonly string _appDir;
    private readonly string _dataDir;
    private readonly byte[] _installer = Encoding.UTF8.GetBytes("MZ-installer-" + Guid.NewGuid().ToString("N"));
    private readonly FakeTransport _transport = new();
    private readonly FakeVerifier _verifier = new();
    private readonly FakeShutdown _shutdown = new();
    private readonly FakeWaiter _waiter = new();
    private readonly FakeRunner _runner = new();
    private readonly FakeDaemonStarter _daemon = new();
    private readonly ManualClock _clock = new();
    private readonly List<string> _statusStates = [];

    public InstallerUpdatePipelineTests()
    {
        _appDir = _root.Combine("app");
        _dataDir = _root.Combine("data");
        Directory.CreateDirectory(_appDir);
        Directory.CreateDirectory(_dataDir);
        WriteInstallJson("system", Current);
        _runner.OnRun = (path, _) =>
        {
            // A successful real installer rewrites install.json with the new version.
            if (_runner.Calls.Count == 1 && _runner.BumpVersion)
            {
                WriteInstallJson(_runner.Mode, Target);
            }
        };
        PublishRelease(TestSupport.Sha256Hex(_installer));
        PublishSignedSums(
            "v" + Current,
            CurrentSumsUrl,
            CurrentSignatureUrl,
            CurrentSums(TestSupport.Sha256Hex(Encoding.UTF8.GetBytes(LastGoodContent))));
    }

    public void Dispose()
    {
        _releaseKey.Dispose();
        _root.Dispose();
    }

    private string UpdatesDir => Path.Combine(_dataDir, UpdateFiles.UpdatesDirectoryName);

    private string LastGood => UpdateFiles.LastGoodInstallerPath(_dataDir);

    private InstallerUpdatePipeline Pipeline(string? publicKeyPem = null) => new(
        _transport,
        new ReleaseSignatureVerifier(publicKeyPem ?? _releaseKey.ExportSubjectPublicKeyInfoPem()),
        _verifier,
        _shutdown,
        _waiter,
        _runner,
        _daemon,
        dir => new RecordingStateFiles(new FileUpdateStateFiles(dir), _statusStates),
        _clock);

    private InstallerUpdateOptions Options(string target = Target) => new()
    {
        InstallDirectory = _appDir,
        TargetVersion = target,
        TargetPid = DaemonPid,
        ExitTimeout = TimeSpan.FromSeconds(5),
    };

    [Fact]
    public async Task Happy_path_system_mode_installs_silently_for_all_users()
    {
        var outcome = await Pipeline().ApplyAsync(Options());

        Assert.Equal(UpdateState.Completed, outcome.State);
        Assert.Equal(UpdateFailure.None, outcome.Failure);
        Assert.Equal(Tag, outcome.LatestTag);
        Assert.Equal(Current, outcome.FromVersion);
        Assert.Equal(
            new[]
            {
                UpdateState.DownloadingChecksums, UpdateState.DownloadingInstaller, UpdateState.VerifyingChecksum,
                UpdateState.VerifyingSignature, UpdateState.SignalingShutdown, UpdateState.WaitingForExit,
                UpdateState.Installing, UpdateState.VerifyingInstall, UpdateState.Completed,
            },
            outcome.Transitions);
        var call = Assert.Single(_runner.Calls);
        Assert.Equal(UpdateEndpoints.InstallerFileName(Target), Path.GetFileName(call.Path));
        Assert.StartsWith(Path.Combine(UpdatesDir, UpdateFiles.DownloadDirectoryName), call.Path, StringComparison.Ordinal);
        Assert.True(_runner.InstallerExistedDuringRun);
        Assert.Equal(ExpectedArgs("/ALLUSERS", UpdateFiles.InstallerLogFileName), call.Args);
        Assert.Equal(1, _shutdown.Signals);
        Assert.Equal((DaemonPid, TimeSpan.FromSeconds(5)), Assert.Single(_waiter.Calls));
        Assert.Equal(1, _daemon.Starts);
        Assert.Equal(UpdateEndpoints.InstallerFileName(Target), Path.GetFileName(Assert.Single(_verifier.Files)));
        Assert.False(File.Exists(call.Path), "downloaded installer is cleaned up");
        Assert.All(_transport.Requests, u => Assert.True(HttpsRedirectPolicy.Validate(u).IsAllowed));

        Assert.Equal(
            new[]
            {
                "downloading", "downloading", "verifying", "verifying", "waiting_for_exit", "waiting_for_exit",
                "installing", "verifying_install", "completed",
            },
            _statusStates);
        using var status = ReadJson(UpdateFiles.StatusFileName);
        Assert.Equal(1, status.RootElement.GetProperty("schema_version").GetInt32());
        Assert.Equal("completed", status.RootElement.GetProperty("state").GetString());
        Assert.Equal(Target, status.RootElement.GetProperty("target_version").GetString());
        Assert.Equal("2026-12-23T12:00:00.000Z", status.RootElement.GetProperty("updated_at").GetString());

        using var last = ReadJson(UpdateFiles.LastResultFileName);
        Assert.Equal(UpdateResultKinds.Success, last.RootElement.GetProperty("result").GetString());
        Assert.Equal(Current, last.RootElement.GetProperty("from_version").GetString());
        Assert.Equal(Target, last.RootElement.GetProperty("to_version").GetString());
        Assert.Equal(JsonValueKind.Null, last.RootElement.GetProperty("failure").ValueKind);
        Assert.False(File.Exists(Path.Combine(UpdatesDir, UpdateFiles.BlocklistFileName)));
    }

    [Fact]
    public async Task User_mode_installs_for_the_current_user_only()
    {
        WriteInstallJson("user", Current);
        _runner.Mode = "user";

        var outcome = await Pipeline().ApplyAsync(Options());

        Assert.Equal(UpdateState.Completed, outcome.State);
        var args = Assert.Single(_runner.Calls).Args;
        Assert.Equal(ExpectedArgs("/CURRENTUSER", UpdateFiles.InstallerLogFileName), args);
        Assert.DoesNotContain("/ALLUSERS", args);
    }

    [Fact]
    public void Installer_arguments_pin_mode_log_data_dir_and_app_dir()
    {
        var system = InstallerUpdatePipeline.BuildInstallerArguments(new InstallMetadata("system", _dataDir, Current), _appDir, "x.log");
        var user = InstallerUpdatePipeline.BuildInstallerArguments(new InstallMetadata("user", _dataDir, Current), _appDir, "x.log");

        Assert.Equal(new[] { "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART" }, system.Take(3));
        Assert.Contains("/ALLUSERS", system);
        Assert.DoesNotContain("/CURRENTUSER", system);
        Assert.Contains("/CURRENTUSER", user);
        Assert.DoesNotContain("/ALLUSERS", user);
        Assert.Contains("/LOG=" + Path.Combine(_dataDir, "logs", "x.log"), system);
        Assert.Contains("/DATADIR=" + _dataDir, system);
        Assert.Contains("/DIR=" + _appDir, system);
    }

    [Fact]
    public async Task Exit_code_zero_without_confirmed_version_is_installed_unverified()
    {
        _runner.BumpVersion = false;

        var outcome = await Pipeline().ApplyAsync(Options());

        Assert.Equal(UpdateState.InstalledUnverified, outcome.State);
        Assert.True(outcome.Succeeded);
        using var last = ReadJson(UpdateFiles.LastResultFileName);
        Assert.Equal(UpdateResultKinds.InstalledUnverified, last.RootElement.GetProperty("result").GetString());
        Assert.Equal(1, _daemon.Starts);
    }

    [Fact]
    public async Task Failed_installer_rolls_back_with_the_last_good_installer_and_blocklists()
    {
        WriteLastGood();
        _runner.Results.Enqueue(new InstallerRunResult(true, true, 1));

        var outcome = await Pipeline().ApplyAsync(Options());

        Assert.Equal(UpdateState.RolledBack, outcome.State);
        Assert.Equal(UpdateFailure.InstallerFailed, outcome.Failure);
        Assert.Equal(new[] { UpdateState.Installing, UpdateState.RollingBack, UpdateState.RolledBack }, outcome.Transitions.TakeLast(3));
        Assert.Equal(2, _runner.Calls.Count);
        Assert.Equal(LastGood, _runner.Calls[1].Path);
        Assert.Equal(ExpectedArgs("/ALLUSERS", UpdateFiles.RollbackLogFileName), _runner.Calls[1].Args);
        Assert.Contains(_transport.Requests, u => u.AbsoluteUri == CurrentSignatureUrl);
        AssertBlocked(UpdateBlockReasons.RolledBack);
        using var last = ReadJson(UpdateFiles.LastResultFileName);
        Assert.Equal(UpdateResultKinds.RolledBack, last.RootElement.GetProperty("result").GetString());
        Assert.Equal("InstallerFailed", last.RootElement.GetProperty("failure").GetString());
        Assert.Equal(1, _daemon.Starts);
    }

    [Fact]
    public async Task Failed_installer_without_last_good_fails_and_blocklists()
    {
        _runner.Results.Enqueue(new InstallerRunResult(true, true, 2));

        var outcome = await Pipeline().ApplyAsync(Options());

        Assert.Equal(UpdateState.Failed, outcome.State);
        Assert.Equal(UpdateFailure.InstallerFailed, outcome.Failure);
        Assert.Single(_runner.Calls);
        AssertBlocked(UpdateBlockReasons.InstallFailed);
        using var last = ReadJson(UpdateFiles.LastResultFileName);
        Assert.Equal(UpdateResultKinds.Failed, last.RootElement.GetProperty("result").GetString());
    }

    [Fact]
    public async Task Failed_rollback_fails_and_blocklists()
    {
        WriteLastGood();
        _runner.Results.Enqueue(new InstallerRunResult(true, true, 1));
        _runner.Results.Enqueue(new InstallerRunResult(true, true, 1));

        var outcome = await Pipeline().ApplyAsync(Options());

        Assert.Equal(UpdateState.Failed, outcome.State);
        Assert.Equal(UpdateFailure.RollbackFailed, outcome.Failure);
        AssertBlocked(UpdateBlockReasons.InstallFailed);
    }

    [Fact]
    public async Task Modified_last_good_installer_is_never_run()
    {
        WriteLastGood("MZ-something-else");
        _runner.Results.Enqueue(new InstallerRunResult(true, true, 1));

        var outcome = await Pipeline().ApplyAsync(Options());

        AssertRollbackRefused(outcome, "does not match the signed checksum");
    }

    [Theory]
    [InlineData("missing")]
    [InlineData("wrong key")]
    [InlineData("modified checksums")]
    public async Task Rollback_needs_a_valid_signature_of_the_installed_release(string problem)
    {
        WriteLastGood();
        _runner.Results.Enqueue(new InstallerRunResult(true, true, 1));
        var sums = CurrentSums(TestSupport.Sha256Hex(Encoding.UTF8.GetBytes(LastGoodContent)));
        using var otherKey = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        switch (problem)
        {
            case "missing":
                _transport.Remove(CurrentSignatureUrl);
                break;
            case "wrong key":
                _transport.Content(CurrentSignatureUrl, Sign(otherKey, sums));
                break;
            default:
                _transport.Content(CurrentSumsUrl, [.. sums, (byte)'\n']);
                break;
        }

        var outcome = await Pipeline().ApplyAsync(Options());

        AssertRollbackRefused(outcome, "cannot be verified");
    }

    [Fact]
    public async Task Missing_signature_aborts_before_the_installer_is_downloaded()
    {
        _transport.Remove(SignatureUrl);

        var outcome = await Pipeline().ApplyAsync(Options());

        AssertFailedBeforeShutdown(outcome, UpdateFailure.DownloadFailed);
        Assert.Contains(UpdateEndpoints.SignatureFileName, outcome.Message, StringComparison.Ordinal);
        Assert.DoesNotContain(_transport.Requests, u => u.AbsoluteUri == InstallerUrl);
        Assert.Equal(0, _daemon.Starts);
    }

    [Fact]
    public async Task Modified_checksum_file_is_rejected()
    {
        // Still parses and lists the right installer hash, but is not what was signed.
        var name = UpdateEndpoints.InstallerFileName(Target);
        _transport.Content(SumsUrl, Encoding.UTF8.GetBytes($"{TestSupport.Sha256Hex(_installer)}  {name}\n"));

        var outcome = await Pipeline().ApplyAsync(Options());

        AssertFailedBeforeShutdown(outcome, UpdateFailure.SignatureInvalid);
        Assert.DoesNotContain(_transport.Requests, u => u.AbsoluteUri == InstallerUrl);
    }

    [Theory]
    [InlineData(0)]
    [InlineData(10)]
    public async Task Modified_signature_is_rejected(int flippedByte)
    {
        var signature = Sign(_releaseKey, TargetSums(TestSupport.Sha256Hex(_installer)));
        signature[flippedByte] ^= 0x01;
        _transport.Content(SignatureUrl, signature);

        var outcome = await Pipeline().ApplyAsync(Options());

        AssertFailedBeforeShutdown(outcome, UpdateFailure.SignatureInvalid);
    }

    [Fact]
    public async Task Signature_of_another_key_is_rejected()
    {
        using var otherKey = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        _transport.Content(SignatureUrl, Sign(otherKey, TargetSums(TestSupport.Sha256Hex(_installer))));

        var outcome = await Pipeline().ApplyAsync(Options());

        AssertFailedBeforeShutdown(outcome, UpdateFailure.SignatureInvalid);
    }

    [Fact]
    public async Task Build_without_a_release_key_refuses_every_update()
    {
        var outcome = await Pipeline("PLACEHOLDER").ApplyAsync(Options());

        AssertFailedBeforeShutdown(outcome, UpdateFailure.SignatureInvalid);
        Assert.Contains("no release signing key", outcome.Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Blocklisted_version_is_refused_before_any_download()
    {
        new FileUpdateStateFiles(UpdatesDir).AddToBlocklist(Target, UpdateBlockReasons.RolledBack, _clock.GetUtcNow());

        var outcome = await Pipeline().ApplyAsync(Options());

        Assert.Equal(UpdateState.Failed, outcome.State);
        Assert.Equal(UpdateFailure.BlockedVersion, outcome.Failure);
        Assert.Empty(_transport.Requests);
        AssertNothingInstalled();
        using var last = ReadJson(UpdateFiles.LastResultFileName);
        Assert.Equal("BlockedVersion", last.RootElement.GetProperty("failure").GetString());
        // The daemon waits for waiting_for_exit: it is still running and must not be started a second time.
        Assert.Empty(_waiter.Calls);
        Assert.Equal(0, _daemon.Starts);
    }

    [Theory]
    [InlineData("0.2.7")]
    [InlineData("0.2.6")]
    [InlineData("0.1.99")]
    public async Task Not_newer_target_is_refused(string target)
    {
        var outcome = await Pipeline().ApplyAsync(Options(target));

        Assert.Equal(UpdateFailure.NotNewer, outcome.Failure);
        Assert.Empty(_transport.Requests);
        AssertNothingInstalled();
    }

    [Fact]
    public async Task Bad_checksum_aborts_before_shutdown_and_installer()
    {
        PublishRelease(TestSupport.RandomSha256Hex());

        var outcome = await Pipeline().ApplyAsync(Options());

        AssertFailedBeforeShutdown(outcome, UpdateFailure.ChecksumMismatch);
        Assert.Empty(_verifier.Files);
    }

    [Fact]
    public async Task Missing_checksum_entry_aborts()
    {
        PublishSignedSums(Tag, SumsUrl, SignatureUrl, Encoding.UTF8.GetBytes($"{TestSupport.RandomSha256Hex()}  something-else.exe\n"));

        var outcome = await Pipeline().ApplyAsync(Options());

        AssertFailedBeforeShutdown(outcome, UpdateFailure.ChecksumMissing);
    }

    [Theory]
    [InlineData(AuthenticodeStatus.NotSigned)]
    [InlineData(AuthenticodeStatus.Untrusted)]
    [InlineData(AuthenticodeStatus.NotSupported)]
    public async Task Authenticode_alone_does_not_block_a_release_with_a_valid_signature(AuthenticodeStatus status)
    {
        _verifier.Status = status;

        var outcome = await Pipeline().ApplyAsync(Options());

        Assert.Equal(UpdateState.Completed, outcome.State);
        Assert.Single(_verifier.Files);
    }

    [Fact]
    public async Task Bad_redirect_aborts_before_shutdown()
    {
        _transport.Redirect(UpdateEndpoints.ReleaseAsset(Tag, UpdateEndpoints.InstallerFileName(Target)), "https://evilgithub.com/setup.exe");

        var outcome = await Pipeline().ApplyAsync(Options());

        AssertFailedBeforeShutdown(outcome, UpdateFailure.RedirectRejected);
        Assert.DoesNotContain(_transport.Requests, u => u.Host == "evilgithub.com");
    }

    [Fact]
    public async Task Shutdown_timeout_leaves_the_daemon_running_and_changes_nothing()
    {
        _waiter.Result = false;

        var outcome = await Pipeline().ApplyAsync(Options());

        Assert.Equal(UpdateFailure.ShutdownTimeout, outcome.Failure);
        Assert.Equal(1, _shutdown.Signals);
        Assert.Single(_waiter.Calls);
        Assert.Empty(_runner.Calls);
        Assert.Equal(0, _daemon.Starts);
        Assert.False(File.Exists(Path.Combine(UpdatesDir, UpdateFiles.BlocklistFileName)));
    }

    [Fact]
    public async Task Installer_that_cannot_start_is_not_blocklisted()
    {
        _runner.Results.Enqueue(new InstallerRunResult(false, false, -1));

        var outcome = await Pipeline().ApplyAsync(Options());

        Assert.Equal(UpdateFailure.InstallerFailed, outcome.Failure);
        Assert.False(File.Exists(Path.Combine(UpdatesDir, UpdateFiles.BlocklistFileName)));
        Assert.Equal(1, _daemon.Starts);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("{\"mode\":\"dev\",\"installer_version\":\"0.2.7\"}")]
    [InlineData("{\"mode\":\"system\"}")]
    [InlineData("{\"mode\":\"system\",\"installer_version\":\"0.2.7\",\"schema_version\":2}")]
    [InlineData("not json")]
    public async Task Missing_or_invalid_install_json_is_rejected(string? content)
    {
        var file = Path.Combine(_appDir, InstallMetadataReader.FileName);
        if (content is null)
        {
            File.Delete(file);
        }
        else
        {
            File.WriteAllText(file, content);
        }

        var outcome = await Pipeline().ApplyAsync(Options());

        Assert.Equal(UpdateFailure.InvalidOptions, outcome.Failure);
        Assert.Empty(_transport.Requests);
        Assert.Empty(_runner.Calls);
        Assert.Empty(_statusStates);
    }

    [Theory]
    [InlineData("v0.3.0")]
    [InlineData("0.3.0-beta.1")]
    [InlineData("latest")]
    public async Task Invalid_target_versions_are_rejected(string target)
    {
        var outcome = await Pipeline().ApplyAsync(Options(target));

        Assert.Equal(UpdateFailure.InvalidOptions, outcome.Failure);
        Assert.Empty(_transport.Requests);
    }

    [Fact]
    public void Blocklist_deduplicates_tolerates_corruption_and_is_capped()
    {
        var files = new FileUpdateStateFiles(UpdatesDir);
        Directory.CreateDirectory(UpdatesDir);
        File.WriteAllText(files.BlocklistPath, "{ corrupt");
        Assert.Empty(files.ReadBlocklist());

        files.AddToBlocklist("1.0.0", UpdateBlockReasons.InstallFailed, _clock.GetUtcNow());
        files.AddToBlocklist("1.0.0", UpdateBlockReasons.RolledBack, _clock.GetUtcNow());
        var entry = Assert.Single(files.ReadBlocklist());
        Assert.Equal(UpdateBlockReasons.RolledBack, entry.Reason);

        for (var i = 0; i < UpdateFiles.MaxBlocklistEntries + 5; i++)
        {
            files.AddToBlocklist($"2.0.{i}", UpdateBlockReasons.InstallFailed, _clock.GetUtcNow());
        }

        var all = files.ReadBlocklist();
        Assert.Equal(UpdateFiles.MaxBlocklistEntries, all.Count);
        Assert.Equal($"2.0.{UpdateFiles.MaxBlocklistEntries + 4}", all[^1].Version);
        Assert.DoesNotContain(all, e => e.Version == "1.0.0");
        Assert.Empty(Directory.GetFiles(UpdatesDir, "*.tmp"));
    }

    [Fact]
    public void Blocklist_ignores_invalid_entries()
    {
        var files = new FileUpdateStateFiles(UpdatesDir);
        Directory.CreateDirectory(UpdatesDir);
        File.WriteAllText(
            files.BlocklistPath,
            "{\"schema_version\":1,\"versions\":[{\"version\":\"v1.0.0\",\"reason\":\"x\",\"added_at\":\"\"},{\"version\":\"1.0.1\",\"reason\":\"rolled_back\",\"added_at\":\"\"}]}");

        Assert.Equal("1.0.1", Assert.Single(files.ReadBlocklist()).Version);
    }

    [Fact]
    public void Install_metadata_tolerates_bom_unknown_keys_and_relative_data_dir()
    {
        var bytes = Encoding.UTF8.GetPreamble()
            .Concat(Encoding.UTF8.GetBytes("{\"schema_version\":1,\"mode\":\"user\",\"data_dir\":\"data\",\"future_key\":true,\"installer_version\":\"1.2.3\"}"))
            .ToArray();

        Assert.True(InstallMetadataReader.TryParse(bytes, _appDir, out var metadata, out var error), error);
        Assert.Equal("user", metadata!.Mode);
        Assert.False(metadata.IsSystem);
        Assert.Equal(Path.Combine(_appDir, "data"), metadata.DataDirectory);
        Assert.Equal("1.2.3", metadata.InstallerVersion);
    }

    [Theory]
    [InlineData("1.2.3", true)]
    [InlineData("0.0.0", true)]
    [InlineData("v1.2.3", false)]
    [InlineData("1.2.3-rc.1", false)]
    [InlineData("1.2.3+build", false)]
    [InlineData("1.2.3\n", false)]
    [InlineData(" 1.2.3", false)]
    [InlineData("1.2", false)]
    [InlineData(null, false)]
    public void Strict_version_format(string? value, bool expected)
    {
        Assert.Equal(expected, UpdateVersionFormat.IsValid(value));
    }

    [Fact]
    public void Installer_file_name_matches_the_release_asset()
    {
        Assert.Equal("QouchPotato-Setup-1.2.3-x64.exe", UpdateEndpoints.InstallerFileName("1.2.3"));
        Assert.Equal("v1.2.3", UpdateEndpoints.TagFor("1.2.3"));
    }

    private string[] ExpectedArgs(string modeSwitch, string logName) =>
    [
        "/VERYSILENT",
        "/SUPPRESSMSGBOXES",
        "/NORESTART",
        modeSwitch,
        "/LOG=" + Path.Combine(_dataDir, "logs", logName),
        "/DATADIR=" + _dataDir,
        "/DIR=" + _appDir,
    ];

    private void AssertFailedBeforeShutdown(UpdateOutcome outcome, UpdateFailure expected)
    {
        Assert.Equal(UpdateState.Failed, outcome.State);
        Assert.Equal(expected, outcome.Failure);
        Assert.DoesNotContain(UpdateState.SignalingShutdown, outcome.Transitions);
        Assert.DoesNotContain(UpdateState.Installing, outcome.Transitions);
        AssertNothingInstalled();
        Assert.False(File.Exists(Path.Combine(UpdatesDir, UpdateFiles.BlocklistFileName)), "transient failures are not blocklisted");
        Assert.Empty(Directory.Exists(Path.Combine(UpdatesDir, UpdateFiles.DownloadDirectoryName))
            ? Directory.GetFiles(Path.Combine(UpdatesDir, UpdateFiles.DownloadDirectoryName))
            : Array.Empty<string>());
        using var status = ReadJson(UpdateFiles.StatusFileName);
        Assert.Equal("failed", status.RootElement.GetProperty("state").GetString());
        using var last = ReadJson(UpdateFiles.LastResultFileName);
        Assert.Equal(UpdateResultKinds.Failed, last.RootElement.GetProperty("result").GetString());
        Assert.Equal(expected.ToString(), last.RootElement.GetProperty("failure").GetString());
    }

    private void AssertNothingInstalled()
    {
        Assert.Equal(0, _shutdown.Signals);
        Assert.Empty(_runner.Calls);
    }

    private void AssertBlocked(string reason)
    {
        var entry = Assert.Single(new FileUpdateStateFiles(UpdatesDir).ReadBlocklist());
        Assert.Equal(Target, entry.Version);
        Assert.Equal(reason, entry.Reason);
        Assert.Equal("2026-12-23T12:00:00.000Z", entry.AddedAt);
    }

    private JsonDocument ReadJson(string fileName) => JsonDocument.Parse(File.ReadAllBytes(Path.Combine(UpdatesDir, fileName)));

    private void WriteInstallJson(string mode, string version) =>
        File.WriteAllText(
            Path.Combine(_appDir, InstallMetadataReader.FileName),
            "{\"schema_version\":1,\"mode\":\"" + mode + "\",\"data_dir\":\"" + _dataDir.Replace("\\", "\\\\", StringComparison.Ordinal)
            + "\",\"installer_version\":\"" + version + "\"}");

    private void WriteLastGood(string content = LastGoodContent)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(LastGood)!);
        File.WriteAllText(LastGood, content);
    }

    private void AssertRollbackRefused(UpdateOutcome outcome, string expectedMessage)
    {
        Assert.Equal(UpdateState.Failed, outcome.State);
        Assert.Equal(UpdateFailure.RollbackFailed, outcome.Failure);
        Assert.Contains(expectedMessage, outcome.Message, StringComparison.Ordinal);
        Assert.Single(_runner.Calls);
        AssertBlocked(UpdateBlockReasons.InstallFailed);
        Assert.Equal(1, _daemon.Starts);
    }

    private static byte[] Sign(ECDsa key, byte[] data) =>
        key.SignData(data, HashAlgorithmName.SHA256, DSASignatureFormat.Rfc3279DerSequence);

    private static byte[] TargetSums(string installerSha) => Encoding.UTF8.GetBytes(
        $"{new string('a', 64)}  other-file.zip\n{installerSha}  {UpdateEndpoints.InstallerFileName(Target)}\n");

    private static byte[] CurrentSums(string installerSha) =>
        Encoding.UTF8.GetBytes($"{installerSha}  {UpdateEndpoints.InstallerFileName(Current)}\n");

    private void PublishSignedSums(string tag, string sumsUrl, string signatureUrl, byte[] sums)
    {
        _transport.Redirect(UpdateEndpoints.ReleaseAsset(tag, UpdateEndpoints.ChecksumFileName), sumsUrl);
        _transport.Content(sumsUrl, sums);
        _transport.Redirect(UpdateEndpoints.ReleaseAsset(tag, UpdateEndpoints.SignatureFileName), signatureUrl);
        _transport.Content(signatureUrl, Sign(_releaseKey, sums));
    }

    private void PublishRelease(string installerSha)
    {
        var name = UpdateEndpoints.InstallerFileName(Target);
        PublishSignedSums(Tag, SumsUrl, SignatureUrl, TargetSums(installerSha));
        _transport.Redirect(UpdateEndpoints.ReleaseAsset(Tag, name), InstallerUrl);
        _transport.Content(InstallerUrl, _installer);
    }

    private sealed class FakeTransport : IUpdateTransport
    {
        private readonly Dictionary<string, Func<TransportResponse>> _routes = new(StringComparer.Ordinal);

        public List<Uri> Requests { get; } = [];

        public void Redirect(Uri from, string location) =>
            _routes[from.AbsoluteUri] = () => new TransportResponse(302, new Uri(location, UriKind.RelativeOrAbsolute), Stream.Null);

        public void Content(string url, byte[] body) =>
            _routes[new Uri(url).AbsoluteUri] = () => new TransportResponse(200, null, new MemoryStream(body));

        public void Remove(string url) => _routes.Remove(new Uri(url).AbsoluteUri);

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

        public HashSet<string> InvalidFiles { get; } = new(StringComparer.Ordinal);

        public List<string> Files { get; } = [];

        public AuthenticodeResult Verify(string filePath)
        {
            Files.Add(filePath);
            return new AuthenticodeResult(InvalidFiles.Contains(filePath) ? AuthenticodeStatus.Invalid : Status, "test double");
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

    private sealed class FakeRunner : IInstallerRunner
    {
        public Queue<InstallerRunResult> Results { get; } = new();

        public List<(string Path, IReadOnlyList<string> Args)> Calls { get; } = [];

        public bool BumpVersion { get; set; } = true;

        public string Mode { get; set; } = "system";

        public bool InstallerExistedDuringRun { get; private set; }

        public Action<string, IReadOnlyList<string>>? OnRun { get; set; }

        public Task<InstallerRunResult> RunAsync(string installerPath, IReadOnlyList<string> arguments, TimeSpan timeout, CancellationToken cancellationToken)
        {
            Calls.Add((installerPath, arguments.ToArray()));
            if (Calls.Count == 1)
            {
                InstallerExistedDuringRun = File.Exists(installerPath);
            }

            var result = Results.Count > 0 ? Results.Dequeue() : new InstallerRunResult(true, true, 0);
            if (result.Succeeded)
            {
                OnRun?.Invoke(installerPath, arguments);
            }

            return Task.FromResult(result);
        }
    }

    private sealed class FakeDaemonStarter : IDaemonStarter
    {
        public int Starts { get; private set; }

        public bool Start()
        {
            Starts++;
            return true;
        }
    }

    private sealed class RecordingStateFiles(IUpdateStateFiles inner, List<string> states) : IUpdateStateFiles
    {
        public void WriteStatus(UpdateStatusFile status)
        {
            states.Add(status.State);
            inner.WriteStatus(status);
        }

        public void WriteLastResult(UpdateLastResultFile result) => inner.WriteLastResult(result);

        public IReadOnlyList<UpdateBlocklistEntry> ReadBlocklist() => inner.ReadBlocklist();

        public void AddToBlocklist(string version, string reason, DateTimeOffset at) => inner.AddToBlocklist(version, reason, at);
    }
}
