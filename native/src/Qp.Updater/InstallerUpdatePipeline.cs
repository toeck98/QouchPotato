using System.Globalization;
using System.Text;
using Qp.Common.Security;
using Qp.Common.Updater;

namespace Qp.Updater;

public sealed class InstallerUpdateOptions
{
    /// <summary>Absolute path of the installed app (<c>{app}</c>, contains <c>install.json</c>).</summary>
    public required string InstallDirectory { get; init; }

    /// <summary>Release to install (<c>MAJOR.MINOR.PATCH</c>, see <see cref="UpdateVersionFormat"/>).</summary>
    public required string TargetVersion { get; init; }

    /// <summary>PID of the daemon that must exit before the installer runs (it is never terminated).</summary>
    public required int TargetPid { get; init; }

    public TimeSpan ExitTimeout { get; init; } = TimeSpan.FromSeconds(60);

    /// <summary>How long to wait for the installer; it is never terminated afterwards.</summary>
    public TimeSpan InstallerTimeout { get; init; } = TimeSpan.FromMinutes(30);

    public long MaxInstallerBytes { get; init; } = 1024L * 1024 * 1024;
}

/// <summary>
/// <c>qp-updater install</c>: installs one specific release with its signed Inno Setup installer.
/// <code>
/// install.json (mode, data dir, current version) → [NotNewer | BlockedVersion] → DownloadingChecksums →
/// DownloadingInstaller → VerifyingChecksum → VerifyingSignature → SignalingShutdown → WaitingForExit →
/// Installing → VerifyingInstall → Completed | InstalledUnverified
///                       └─ exit ≠ 0 → RollingBack (last-good installer) → RolledBack | Failed
/// </code>
/// The install mode and the data directory come only from <c>{app}\install.json</c>. Every failure before
/// <c>SignalingShutdown</c> leaves the installation untouched; a daemon that does not exit in time is never
/// terminated. Every transition is mirrored into <c>&lt;dataDir&gt;\updates\status.json</c>, the outcome into
/// <c>last-result.json</c>; a version whose installer failed after the daemon stopped is added to
/// <c>blocklist.json</c> so automatic installs can never loop on it. Once the daemon has exited it is always
/// started again (best effort) through its scheduled task.
/// </summary>
public sealed class InstallerUpdatePipeline
{
    private readonly IAuthenticodeVerifier _verifier;
    private readonly IShutdownSignaler _shutdown;
    private readonly IProcessWaiter _waiter;
    private readonly IInstallerRunner _installer;
    private readonly IDaemonStarter _daemon;
    private readonly Func<string, IUpdateStateFiles> _stateFiles;
    private readonly TimeProvider _time;
    private readonly TextWriter _log;
    private readonly ReleaseDownloader _downloader;

    public InstallerUpdatePipeline(
        IUpdateTransport transport,
        IAuthenticodeVerifier verifier,
        IShutdownSignaler shutdown,
        IProcessWaiter waiter,
        IInstallerRunner installer,
        IDaemonStarter daemon,
        Func<string, IUpdateStateFiles>? stateFiles = null,
        TimeProvider? time = null,
        TextWriter? log = null)
    {
        ArgumentNullException.ThrowIfNull(transport);
        ArgumentNullException.ThrowIfNull(verifier);
        ArgumentNullException.ThrowIfNull(shutdown);
        ArgumentNullException.ThrowIfNull(waiter);
        ArgumentNullException.ThrowIfNull(installer);
        ArgumentNullException.ThrowIfNull(daemon);
        _downloader = new ReleaseDownloader(transport);
        _verifier = verifier;
        _shutdown = shutdown;
        _waiter = waiter;
        _installer = installer;
        _daemon = daemon;
        _stateFiles = stateFiles ?? (dir => new FileUpdateStateFiles(dir));
        _time = time ?? TimeProvider.System;
        _log = log ?? TextWriter.Null;
    }

    public event Action<UpdateState>? StateChanged;

    /// <summary>
    /// Silent Inno Setup arguments: <c>/VERYSILENT /SUPPRESSMSGBOXES /NORESTART</c>, the install mode of
    /// <c>install.json</c> (<c>/ALLUSERS</c> or <c>/CURRENTUSER</c>), the log file below <c>&lt;dataDir&gt;\logs</c>
    /// and the existing data / app directories (so an upgrade can never move them or switch the mode).
    /// </summary>
    public static IReadOnlyList<string> BuildInstallerArguments(InstallMetadata install, string installDirectory, string logFileName)
    {
        ArgumentNullException.ThrowIfNull(install);
        return
        [
            "/VERYSILENT",
            "/SUPPRESSMSGBOXES",
            "/NORESTART",
            install.IsSystem ? "/ALLUSERS" : "/CURRENTUSER",
            "/LOG=" + Path.Combine(install.DataDirectory, UpdateFiles.LogsDirectoryName, logFileName),
            "/DATADIR=" + install.DataDirectory,
            "/DIR=" + installDirectory,
        ];
    }

    /// <summary><c>status.json</c> <c>state</c> value of a transition.</summary>
    public static string StatusName(UpdateState state) => state switch
    {
        UpdateState.ResolvingLatest => "checking",
        UpdateState.DownloadingChecksums or UpdateState.DownloadingInstaller or UpdateState.DownloadingPackage => "downloading",
        UpdateState.VerifyingChecksum or UpdateState.VerifyingSignature => "verifying",
        UpdateState.SignalingShutdown or UpdateState.WaitingForExit => "waiting_for_exit",
        UpdateState.Installing or UpdateState.Staging or UpdateState.Swapping => "installing",
        UpdateState.VerifyingInstall => "verifying_install",
        UpdateState.RollingBack => "rolling_back",
        UpdateState.Completed => "completed",
        UpdateState.InstalledUnverified => "installed_unverified",
        UpdateState.RolledBack => "rolled_back",
        UpdateState.Failed => "failed",
        _ => ToSnakeCase(state.ToString()),
    };

    /// <summary><c>last-result.json</c> <c>result</c> of a final state.</summary>
    public static string ResultName(UpdateState state) => state switch
    {
        UpdateState.Completed => UpdateResultKinds.Success,
        UpdateState.InstalledUnverified => UpdateResultKinds.InstalledUnverified,
        UpdateState.RolledBack => UpdateResultKinds.RolledBack,
        _ => UpdateResultKinds.Failed,
    };

    public async Task<UpdateOutcome> ApplyAsync(InstallerUpdateOptions options, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(options);
        var session = new Session(this, options.TargetVersion);
        UpdateOutcome outcome;
        try
        {
            outcome = await RunAsync(session, options, cancellationToken).ConfigureAwait(false);
        }
        catch (UpdateAbortedException ex)
        {
            outcome = session.Fail(ex.Failure, ex.Message);
        }
        catch (OperationCanceledException)
        {
            outcome = session.Fail(UpdateFailure.Cancelled, "Update cancelled.");
        }
        finally
        {
            if (session.InstallerPath is { } downloaded)
            {
                ReleaseDownloader.TryDeleteFile(downloaded);
                ReleaseDownloader.TryDeleteFile(downloaded + ".partial");
            }
        }

        WriteLastResult(session, outcome);
        await RestartDaemonAsync(session, options, outcome).ConfigureAwait(false);
        return outcome;
    }

    private async Task<UpdateOutcome> RunAsync(Session session, InstallerUpdateOptions options, CancellationToken cancellationToken)
    {
        var installDir = ValidateOptions(options);
        if (!InstallMetadataReader.TryRead(installDir, out var install, out var installError))
        {
            throw new UpdateAbortedException(UpdateFailure.InvalidOptions, $"Cannot use {InstallMetadataReader.FileName}: {installError}");
        }

        session.Install = install!;
        if (!ReleaseVersion.TryParse(install!.InstallerVersion, out var current))
        {
            throw new UpdateAbortedException(
                UpdateFailure.InvalidOptions,
                $"{InstallMetadataReader.FileName} has no valid installer_version.");
        }

        session.From = install.InstallerVersion;
        var updatesDir = UpdateFiles.UpdatesDirectory(install.DataDirectory);
        session.Files = _stateFiles(updatesDir);

        var target = options.TargetVersion;
        if (ReleaseVersion.Compare(ReleaseVersion.Parse(target), current) <= 0)
        {
            throw new UpdateAbortedException(
                UpdateFailure.NotNewer,
                $"Version {target} is not newer than the installed version {install.InstallerVersion}.");
        }

        if (ReadBlocklist(session).Any(e => string.Equals(e.Version, target, StringComparison.Ordinal)))
        {
            throw new UpdateAbortedException(UpdateFailure.BlockedVersion, $"Version {target} is on the update blocklist.");
        }

        var tag = UpdateEndpoints.TagFor(target);
        session.Tag = tag;

        // 1. Checksums
        session.Transition(UpdateState.DownloadingChecksums);
        var sumsText = await _downloader.DownloadTextAsync(
                UpdateEndpoints.ReleaseAsset(tag, UpdateEndpoints.ChecksumFileName),
                Sha256SumsParser.MaxContentBytes,
                cancellationToken)
            .ConfigureAwait(false);
        if (!Sha256SumsParser.TryParse(sumsText, out var entries, out var sumsError))
        {
            throw new UpdateAbortedException(UpdateFailure.ChecksumFileInvalid, $"Invalid {UpdateEndpoints.ChecksumFileName}: {sumsError}");
        }

        var installerName = UpdateEndpoints.InstallerFileName(target);
        var expected = Sha256SumsParser.Find(entries, installerName)
            ?? throw new UpdateAbortedException(UpdateFailure.ChecksumMissing, $"No checksum for {installerName}.");

        // 2. Installer download (protected updates directory)
        var downloadDir = Path.Combine(updatesDir, UpdateFiles.DownloadDirectoryName);
        Directory.CreateDirectory(downloadDir);
        var installerPath = Path.Combine(downloadDir, installerName);
        ReleaseDownloader.TryDeleteFile(installerPath);
        ReleaseDownloader.TryDeleteFile(installerPath + ".partial");
        session.InstallerPath = installerPath;
        session.Transition(UpdateState.DownloadingInstaller);
        await _downloader.DownloadToFileAsync(
                UpdateEndpoints.ReleaseAsset(tag, installerName),
                installerPath,
                options.MaxInstallerBytes,
                cancellationToken)
            .ConfigureAwait(false);

        // Deny writes/deletes of the verified installer until it has run (no swap between check and use).
        using var installerLock = new FileStream(installerPath, FileMode.Open, FileAccess.Read, FileShare.Read);

        // 3. Integrity + signature
        session.Transition(UpdateState.VerifyingChecksum);
        if (!await Sha256Verifier.VerifyFileSha256Async(installerPath, expected.Sha256Hex, cancellationToken).ConfigureAwait(false))
        {
            throw new UpdateAbortedException(UpdateFailure.ChecksumMismatch, $"SHA-256 mismatch for {installerName}.");
        }

        session.Transition(UpdateState.VerifyingSignature);
        var signature = _verifier.Verify(installerPath);
        if (!signature.IsValid)
        {
            throw new UpdateAbortedException(
                UpdateFailure.SignatureInvalid,
                $"Authenticode check failed for {installerName}: {signature.Status} {signature.Detail}".TrimEnd());
        }

        // 4. Graceful shutdown of the daemon – never forced.
        session.Transition(UpdateState.SignalingShutdown);
        if (!_shutdown.Signal())
        {
            _log.WriteLine("[qp-updater] shutdown event has no listener; waiting for the process to exit on its own.");
        }

        session.Transition(UpdateState.WaitingForExit);
        session.WaitedForExit = true;
        if (!await _waiter.WaitForExitAsync(options.TargetPid, options.ExitTimeout, cancellationToken).ConfigureAwait(false))
        {
            throw new UpdateAbortedException(
                UpdateFailure.ShutdownTimeout,
                $"Process {options.TargetPid} did not exit within {options.ExitTimeout.TotalSeconds:0}s; it is left running and nothing was changed.");
        }

        session.DaemonExited = true;

        // 5. Install (from here on nothing is cancelled half-way).
        session.Transition(UpdateState.Installing);
        var run = await _installer.RunAsync(
                installerPath,
                BuildInstallerArguments(install, installDir, UpdateFiles.InstallerLogFileName),
                options.InstallerTimeout,
                CancellationToken.None)
            .ConfigureAwait(false);
        if (!run.Started)
        {
            return session.Fail(UpdateFailure.InstallerFailed, $"The installer {installerName} could not be started; nothing was changed.");
        }

        if (!run.Exited)
        {
            Block(session, target, UpdateBlockReasons.InstallFailed);
            return session.Fail(
                UpdateFailure.InstallerFailed,
                $"The installer did not finish within {options.InstallerTimeout.TotalMinutes:0} min; it was left running.");
        }

        if (run.ExitCode == 0)
        {
            session.Transition(UpdateState.VerifyingInstall);
            var confirmed = InstallMetadataReader.TryRead(installDir, out var after, out _)
                && string.Equals(after!.InstallerVersion, target, StringComparison.Ordinal);
            return confirmed
                ? session.Finish(UpdateState.Completed, UpdateFailure.None, $"Updated to {tag}.")
                : session.Finish(
                    UpdateState.InstalledUnverified,
                    UpdateFailure.None,
                    $"The installer for {tag} finished, but the installed version could not be confirmed.");
        }

        return await RollbackAsync(session, install, installDir, target, run.ExitCode, options.InstallerTimeout).ConfigureAwait(false);
    }

    private async Task<UpdateOutcome> RollbackAsync(
        Session session,
        InstallMetadata install,
        string installDir,
        string target,
        int exitCode,
        TimeSpan timeout)
    {
        var failed = $"The installer for v{target} exited with code {exitCode.ToString(CultureInfo.InvariantCulture)}.";
        session.Transition(UpdateState.RollingBack);
        var lastGood = UpdateFiles.LastGoodInstallerPath(install.DataDirectory);
        if (!File.Exists(lastGood))
        {
            Block(session, target, UpdateBlockReasons.InstallFailed);
            return session.Fail(UpdateFailure.InstallerFailed, $"{failed} No last-good installer available for a rollback.");
        }

        InstallerRunResult rollback;
        try
        {
            using var rollbackLock = new FileStream(lastGood, FileMode.Open, FileAccess.Read, FileShare.Read);
            var signature = _verifier.Verify(lastGood);
            if (!signature.IsValid)
            {
                Block(session, target, UpdateBlockReasons.InstallFailed);
                return session.Fail(
                    UpdateFailure.RollbackFailed,
                    $"{failed} The last-good installer failed the Authenticode check: {signature.Status}.");
            }

            rollback = await _installer.RunAsync(
                    lastGood,
                    BuildInstallerArguments(install, installDir, UpdateFiles.RollbackLogFileName),
                    timeout,
                    CancellationToken.None)
                .ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            Block(session, target, UpdateBlockReasons.InstallFailed);
            return session.Fail(UpdateFailure.RollbackFailed, $"{failed} The last-good installer cannot be used: {ex.Message}");
        }

        if (!rollback.Succeeded)
        {
            Block(session, target, UpdateBlockReasons.InstallFailed);
            return session.Fail(UpdateFailure.RollbackFailed, $"{failed} The rollback installer failed as well.");
        }

        Block(session, target, UpdateBlockReasons.RolledBack);
        return session.Finish(UpdateState.RolledBack, UpdateFailure.InstallerFailed, $"{failed} Restored the last-good version.");
    }

    private static string ValidateOptions(InstallerUpdateOptions options)
    {
        if (!UpdateVersionFormat.IsValid(options.TargetVersion))
        {
            throw new UpdateAbortedException(UpdateFailure.InvalidOptions, "Target version must be MAJOR.MINOR.PATCH.");
        }

        if (options.TargetPid <= 0)
        {
            throw new UpdateAbortedException(UpdateFailure.InvalidOptions, "Target PID must be positive.");
        }

        if (options.ExitTimeout <= TimeSpan.Zero || options.ExitTimeout > TimeSpan.FromMinutes(30)
            || options.InstallerTimeout <= TimeSpan.Zero || options.InstallerTimeout > TimeSpan.FromHours(4)
            || options.MaxInstallerBytes <= 0)
        {
            throw new UpdateAbortedException(UpdateFailure.InvalidOptions, "Invalid timeout or size limit.");
        }

        if (string.IsNullOrWhiteSpace(options.InstallDirectory) || !Path.IsPathFullyQualified(options.InstallDirectory))
        {
            throw new UpdateAbortedException(UpdateFailure.InvalidOptions, "Install directory must be an absolute path.");
        }

        var full = Path.TrimEndingDirectorySeparator(Path.GetFullPath(options.InstallDirectory));
        if (string.Equals(full, Path.TrimEndingDirectorySeparator(Path.GetPathRoot(full) ?? ""), StringComparison.OrdinalIgnoreCase))
        {
            throw new UpdateAbortedException(UpdateFailure.InvalidOptions, "Install directory must not be a filesystem root.");
        }

        if (!Directory.Exists(full))
        {
            throw new UpdateAbortedException(UpdateFailure.InvalidOptions, "Install directory does not exist.");
        }

        return full;
    }

    private IReadOnlyList<UpdateBlocklistEntry> ReadBlocklist(Session session)
    {
        try
        {
            return session.Files?.ReadBlocklist() ?? [];
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            _log.WriteLine($"[qp-updater] reading the blocklist failed: {ex.Message}");
            return [];
        }
    }

    private void Block(Session session, string version, string reason)
    {
        try
        {
            session.Files?.AddToBlocklist(version, reason, _time.GetUtcNow());
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException)
        {
            _log.WriteLine($"[qp-updater] updating the blocklist failed: {ex.Message}");
        }
    }

    private void WriteStatus(Session session, UpdateState state, string? message)
    {
        if (session.Files is not { } files)
        {
            return;
        }

        try
        {
            files.WriteStatus(new UpdateStatusFile
            {
                State = StatusName(state),
                TargetVersion = session.Target,
                UpdatedAt = FileUpdateStateFiles.FormatTimestamp(_time.GetUtcNow()),
                Message = message,
            });
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            _log.WriteLine($"[qp-updater] writing {UpdateFiles.StatusFileName} failed: {ex.Message}");
        }
    }

    private void WriteLastResult(Session session, UpdateOutcome outcome)
    {
        if (session.Files is not { } files)
        {
            return;
        }

        try
        {
            files.WriteLastResult(new UpdateLastResultFile
            {
                Result = ResultName(outcome.State),
                FromVersion = session.From,
                ToVersion = UpdateVersionFormat.IsValid(session.Target) ? session.Target : null,
                FinishedAt = FileUpdateStateFiles.FormatTimestamp(_time.GetUtcNow()),
                Failure = outcome.Failure == UpdateFailure.None ? null : outcome.Failure.ToString(),
                Message = outcome.Message,
            });
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            _log.WriteLine($"[qp-updater] writing {UpdateFiles.LastResultFileName} failed: {ex.Message}");
        }
    }

    /// <summary>
    /// The daemon shuts itself down right after handing the update off, so it is started again whenever it is
    /// gone – after the install, and after a failure before the shutdown step (once it has exited). A daemon that
    /// is still running is left alone (no second instance).
    /// </summary>
    private async Task RestartDaemonAsync(Session session, InstallerUpdateOptions options, UpdateOutcome outcome)
    {
        var exited = session.DaemonExited;
        if (!exited && !session.WaitedForExit && outcome.Failure != UpdateFailure.Cancelled && options.TargetPid > 0
            && options.ExitTimeout > TimeSpan.Zero && options.ExitTimeout <= TimeSpan.FromMinutes(30))
        {
            try
            {
                exited = await _waiter.WaitForExitAsync(options.TargetPid, options.ExitTimeout, CancellationToken.None).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is InvalidOperationException or System.ComponentModel.Win32Exception)
            {
                _log.WriteLine($"[qp-updater] waiting for the daemon failed: {ex.Message}");
            }
        }

        if (!exited)
        {
            return;
        }

        if (!_daemon.Start())
        {
            _log.WriteLine("[qp-updater] the daemon task could not be started; start QouchPotato manually.");
        }
    }

    private void OnStateChanged(UpdateState state) => StateChanged?.Invoke(state);

    private static string ToSnakeCase(string name)
    {
        var sb = new StringBuilder(name.Length + 8);
        for (var i = 0; i < name.Length; i++)
        {
            var c = name[i];
            if (char.IsUpper(c))
            {
                if (i > 0)
                {
                    sb.Append('_');
                }

                sb.Append(char.ToLowerInvariant(c));
            }
            else
            {
                sb.Append(c);
            }
        }

        return sb.ToString();
    }

    /// <summary>State of one install run.</summary>
    private sealed class Session(InstallerUpdatePipeline owner, string target)
    {
        private readonly List<UpdateState> _transitions = [];

        public string Target { get; } = target;

        public string? Tag { get; set; }

        public string? From { get; set; }

        public InstallMetadata? Install { get; set; }

        public IUpdateStateFiles? Files { get; set; }

        public string? InstallerPath { get; set; }

        public bool WaitedForExit { get; set; }

        public bool DaemonExited { get; set; }

        public void Transition(UpdateState state, string? message = null)
        {
            _transitions.Add(state);
            owner.WriteStatus(this, state, message);
            owner.OnStateChanged(state);
        }

        public UpdateOutcome Finish(UpdateState state, UpdateFailure failure, string? message)
        {
            Transition(state, message);
            return new UpdateOutcome
            {
                State = state,
                Failure = failure,
                LatestTag = Tag,
                Message = message,
                Transitions = _transitions.ToArray(),
                FromVersion = From,
            };
        }

        public UpdateOutcome Fail(UpdateFailure failure, string message)
        {
            owner._log.WriteLine($"[qp-updater] install failed ({failure}): {message}");
            return Finish(UpdateState.Failed, failure, message);
        }
    }
}
