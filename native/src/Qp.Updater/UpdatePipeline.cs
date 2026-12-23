using System.Text;
using System.Text.RegularExpressions;
using Qp.Common.Security;
using Qp.Common.Updater;

namespace Qp.Updater;

public enum UpdateState
{
    Idle,
    ResolvingLatest,
    UpToDate,
    UpdateAvailable,
    DownloadingChecksums,
    DownloadingPackage,
    VerifyingChecksum,
    Staging,
    VerifyingSignature,
    SignalingShutdown,
    WaitingForExit,
    Swapping,
    VerifyingInstall,
    Completed,
    RollingBack,
    RolledBack,
    Failed,
}

public enum UpdateFailure
{
    None,
    InvalidOptions,
    RedirectRejected,
    LatestReleaseUnavailable,
    DownloadFailed,
    ChecksumFileInvalid,
    ChecksumMissing,
    ChecksumMismatch,
    PackageInvalid,
    SignatureInvalid,
    ShutdownTimeout,
    SwapFailed,
    PostSwapCheckFailed,
    RollbackFailed,
    Cancelled,
}

public sealed class UpdateOutcome
{
    public required UpdateState State { get; init; }

    public UpdateFailure Failure { get; init; }

    public string? LatestTag { get; init; }

    public string? Message { get; init; }

    public required IReadOnlyList<UpdateState> Transitions { get; init; }

    public bool Succeeded => State is UpdateState.Completed or UpdateState.UpToDate or UpdateState.UpdateAvailable;

    public UpdateStatusReport ToReport(string? currentVersion) => new()
    {
        State = State.ToString(),
        Failure = Failure.ToString(),
        CurrentVersion = currentVersion,
        LatestTag = LatestTag,
        Message = Message,
        Transitions = Transitions.Select(t => t.ToString()).ToArray(),
    };
}

public sealed class UpdatePipelineOptions
{
    public required string CurrentVersion { get; init; }

    /// <summary>Absolute path of the installed app directory (swapped as a whole).</summary>
    public required string InstallDirectory { get; init; }

    /// <summary>PID of the running daemon that must exit before the swap.</summary>
    public required int TargetPid { get; init; }

    public TimeSpan ExitTimeout { get; init; } = TimeSpan.FromSeconds(60);

    public long MaxPackageBytes { get; init; } = 512L * 1024 * 1024;

    public AuthenticodePolicy Authenticode { get; init; } = AuthenticodePolicy.Production;

    public IPostSwapCheck? PostSwapCheck { get; init; }
}

/// <summary>
/// Update check &amp; apply state machine:
/// <code>
/// ResolvingLatest → (UpToDate | DownloadingChecksums → DownloadingPackage → VerifyingChecksum → Staging →
/// VerifyingSignature → SignalingShutdown → WaitingForExit → Swapping → [VerifyingInstall] → Completed)
/// </code>
/// Any failure before <c>Swapping</c> ends in <c>Failed</c> without touching the installation or the running
/// daemon (a bad checksum, redirect or signature aborts <b>before</b> the shutdown signal). A daemon that does not
/// exit in time is never terminated – the update fails safely. A failed swap or post-swap check restores the
/// last-good copy (<c>RollingBack → RolledBack</c>).
/// </summary>
public sealed partial class UpdatePipeline
{
    private readonly IUpdateTransport _transport;
    private readonly IAuthenticodeVerifier _verifier;
    private readonly IShutdownSignaler _shutdown;
    private readonly IProcessWaiter _waiter;
    private readonly IFileSwapper _swapper;
    private readonly IPackageStager _stager;
    private readonly TextWriter _log;

    public UpdatePipeline(
        IUpdateTransport transport,
        IAuthenticodeVerifier verifier,
        IShutdownSignaler shutdown,
        IProcessWaiter waiter,
        IFileSwapper swapper,
        IPackageStager stager,
        TextWriter? log = null)
    {
        ArgumentNullException.ThrowIfNull(transport);
        ArgumentNullException.ThrowIfNull(verifier);
        ArgumentNullException.ThrowIfNull(shutdown);
        ArgumentNullException.ThrowIfNull(waiter);
        ArgumentNullException.ThrowIfNull(swapper);
        ArgumentNullException.ThrowIfNull(stager);
        _transport = transport;
        _verifier = verifier;
        _shutdown = shutdown;
        _waiter = waiter;
        _swapper = swapper;
        _stager = stager;
        _log = log ?? TextWriter.Null;
    }

    public event Action<UpdateState>? StateChanged;

    [GeneratedRegex(
        @"^/toeck98/QouchPotato/releases/tag/(?<tag>v[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}(?:-[0-9A-Za-z.]{1,32})?)\z",
        RegexOptions.CultureInvariant)]
    private static partial Regex TagPathRegex();

    public static string StagingDirectoryFor(string installDirectory) =>
        Path.TrimEndingDirectorySeparator(installDirectory) + ".staging";

    /// <summary>Resolves the latest release and compares it with <paramref name="currentVersion"/>; no side effects.</summary>
    public async Task<UpdateOutcome> CheckAsync(string currentVersion, CancellationToken cancellationToken = default)
    {
        var run = new Run(this);
        try
        {
            if (!ReleaseVersion.TryParse(currentVersion, out var current))
            {
                throw new UpdateAbortedException(UpdateFailure.InvalidOptions, $"Invalid current version '{currentVersion}'.");
            }

            var tag = await ResolveLatestTagAsync(run, cancellationToken).ConfigureAwait(false);
            var latest = ReleaseVersion.Parse(tag);
            return ReleaseVersion.Compare(latest, current) > 0
                ? run.Finish(UpdateState.UpdateAvailable, UpdateFailure.None, $"Update available: {tag}.")
                : run.Finish(UpdateState.UpToDate, UpdateFailure.None, $"Already up to date ({tag}).");
        }
        catch (UpdateAbortedException ex)
        {
            return run.Fail(ex.Failure, ex.Message);
        }
        catch (OperationCanceledException)
        {
            return run.Fail(UpdateFailure.Cancelled, "Update check cancelled.");
        }
    }

    public async Task<UpdateOutcome> ApplyAsync(UpdatePipelineOptions options, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(options);
        var run = new Run(this);
        string? staging = null;
        var swapStarted = false;
        try
        {
            var current = ValidateOptions(options);
            var installDir = Path.TrimEndingDirectorySeparator(Path.GetFullPath(options.InstallDirectory));

            var tag = await ResolveLatestTagAsync(run, cancellationToken).ConfigureAwait(false);
            if (ReleaseVersion.Compare(ReleaseVersion.Parse(tag), current) <= 0)
            {
                return run.Finish(UpdateState.UpToDate, UpdateFailure.None, $"Already up to date ({tag}).");
            }

            // 1. Checksums
            run.Transition(UpdateState.DownloadingChecksums);
            var sumsText = await DownloadTextAsync(
                    UpdateEndpoints.ReleaseAsset(tag, UpdateEndpoints.ChecksumFileName),
                    Sha256SumsParser.MaxContentBytes,
                    cancellationToken)
                .ConfigureAwait(false);
            if (!Sha256SumsParser.TryParse(sumsText, out var entries, out var sumsError))
            {
                throw new UpdateAbortedException(UpdateFailure.ChecksumFileInvalid, $"Invalid {UpdateEndpoints.ChecksumFileName}: {sumsError}");
            }

            var packageName = UpdateEndpoints.PackageFileName(tag);
            var expected = Sha256SumsParser.Find(entries, packageName)
                ?? throw new UpdateAbortedException(UpdateFailure.ChecksumMissing, $"No checksum for {packageName}.");

            // 2. Package download
            staging = StagingDirectoryFor(installDir);
            PrepareStaging(staging);
            run.Transition(UpdateState.DownloadingPackage);
            var archive = Path.Combine(staging, packageName);
            await DownloadToFileAsync(UpdateEndpoints.ReleaseAsset(tag, packageName), archive, options.MaxPackageBytes, cancellationToken)
                .ConfigureAwait(false);

            // 3. Integrity
            run.Transition(UpdateState.VerifyingChecksum);
            if (!await Sha256Verifier.VerifyFileSha256Async(archive, expected.Sha256Hex, cancellationToken).ConfigureAwait(false))
            {
                throw new UpdateAbortedException(UpdateFailure.ChecksumMismatch, $"SHA-256 mismatch for {packageName}.");
            }

            // 4. Extract + signatures
            run.Transition(UpdateState.Staging);
            string payload;
            try
            {
                payload = await _stager.StageAsync(archive, Path.Combine(staging, "payload"), cancellationToken).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is InvalidDataException or IOException or UnauthorizedAccessException)
            {
                throw new UpdateAbortedException(UpdateFailure.PackageInvalid, $"Package could not be staged: {ex.Message}");
            }

            run.Transition(UpdateState.VerifyingSignature);
            VerifySignatures(payload, options.Authenticode);

            // 5. Graceful shutdown of the daemon – never forced.
            run.Transition(UpdateState.SignalingShutdown);
            if (!_shutdown.Signal())
            {
                _log.WriteLine("[qp-updater] shutdown event has no listener; waiting for the process to exit on its own.");
            }

            run.Transition(UpdateState.WaitingForExit);
            if (!await _waiter.WaitForExitAsync(options.TargetPid, options.ExitTimeout, cancellationToken).ConfigureAwait(false))
            {
                throw new UpdateAbortedException(
                    UpdateFailure.ShutdownTimeout,
                    $"Process {options.TargetPid} did not exit within {options.ExitTimeout.TotalSeconds:0}s; it is left running and nothing was changed.");
            }

            // 6. Swap with last-good rollback.
            run.Transition(UpdateState.Swapping);
            swapStarted = true;
            try
            {
                await _swapper.SwapAsync(installDir, payload, CancellationToken.None).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                return await RollbackAsync(run, installDir, UpdateFailure.SwapFailed, $"Swap failed: {ex.Message}").ConfigureAwait(false);
            }

            if (options.PostSwapCheck is not null)
            {
                run.Transition(UpdateState.VerifyingInstall);
                bool healthy;
                try
                {
                    healthy = await options.PostSwapCheck.VerifyAsync(installDir, CancellationToken.None).ConfigureAwait(false);
                }
                catch (Exception ex)
                {
                    _log.WriteLine($"[qp-updater] post-swap check threw: {ex.Message}");
                    healthy = false;
                }

                if (!healthy)
                {
                    return await RollbackAsync(run, installDir, UpdateFailure.PostSwapCheckFailed, "Post-swap check failed.")
                        .ConfigureAwait(false);
                }
            }

            TryDeleteDirectory(staging);
            return run.Finish(UpdateState.Completed, UpdateFailure.None, $"Updated to {tag}.");
        }
        catch (UpdateAbortedException ex)
        {
            if (staging is not null && !swapStarted)
            {
                TryDeleteDirectory(staging);
            }

            return run.Fail(ex.Failure, ex.Message);
        }
        catch (OperationCanceledException)
        {
            if (staging is not null && !swapStarted)
            {
                TryDeleteDirectory(staging);
            }

            return run.Fail(UpdateFailure.Cancelled, "Update cancelled.");
        }
    }

    private static ReleaseVersion ValidateOptions(UpdatePipelineOptions options)
    {
        if (!ReleaseVersion.TryParse(options.CurrentVersion, out var current))
        {
            throw new UpdateAbortedException(UpdateFailure.InvalidOptions, $"Invalid current version '{options.CurrentVersion}'.");
        }

        if (string.IsNullOrWhiteSpace(options.InstallDirectory) || !Path.IsPathFullyQualified(options.InstallDirectory))
        {
            throw new UpdateAbortedException(UpdateFailure.InvalidOptions, "Install directory must be an absolute path.");
        }

        var full = Path.GetFullPath(options.InstallDirectory);
        if (string.Equals(Path.TrimEndingDirectorySeparator(full), Path.TrimEndingDirectorySeparator(Path.GetPathRoot(full) ?? ""), StringComparison.OrdinalIgnoreCase))
        {
            throw new UpdateAbortedException(UpdateFailure.InvalidOptions, "Install directory must not be a filesystem root.");
        }

        if (!Directory.Exists(full))
        {
            throw new UpdateAbortedException(UpdateFailure.InvalidOptions, "Install directory does not exist.");
        }

        if (options.TargetPid <= 0)
        {
            throw new UpdateAbortedException(UpdateFailure.InvalidOptions, "Target PID must be positive.");
        }

        if (options.ExitTimeout <= TimeSpan.Zero || options.ExitTimeout > TimeSpan.FromMinutes(30))
        {
            throw new UpdateAbortedException(UpdateFailure.InvalidOptions, "Exit timeout must be between 0 and 30 minutes.");
        }

        if (options.MaxPackageBytes <= 0 || options.Authenticode.MinimumSignedFiles < 1 || options.Authenticode.SignedExtensions.Count == 0)
        {
            throw new UpdateAbortedException(UpdateFailure.InvalidOptions, "Invalid package size limit or Authenticode policy.");
        }

        return current;
    }

    private async Task<string> ResolveLatestTagAsync(Run run, CancellationToken cancellationToken)
    {
        run.Transition(UpdateState.ResolvingLatest);
        var start = UpdateEndpoints.LatestRelease;
        await using var response = await SendCheckedAsync(start, cancellationToken).ConfigureAwait(false);
        if (!response.IsRedirect)
        {
            throw new UpdateAbortedException(
                UpdateFailure.LatestReleaseUnavailable,
                $"Expected a redirect from {start} but got HTTP {response.StatusCode}.");
        }

        var check = HttpsRedirectPolicy.ValidateRedirect(start, response.Location, out var target);
        if (!check.IsAllowed)
        {
            throw new UpdateAbortedException(UpdateFailure.RedirectRejected, check.Reason ?? "Redirect rejected.");
        }

        var match = string.Equals(target!.IdnHost, "github.com", StringComparison.OrdinalIgnoreCase)
            ? TagPathRegex().Match(target.AbsolutePath)
            : Match.Empty;
        if (!match.Success)
        {
            throw new UpdateAbortedException(UpdateFailure.LatestReleaseUnavailable, $"Unexpected latest-release location: {target}.");
        }

        var tag = match.Groups["tag"].Value;
        run.SetTag(tag);
        return tag;
    }

    /// <summary>One request after the URL policy check (defence in depth: also checked for the first hop).</summary>
    private async Task<TransportResponse> SendCheckedAsync(Uri uri, CancellationToken cancellationToken)
    {
        var check = HttpsRedirectPolicy.Validate(uri);
        if (!check.IsAllowed)
        {
            throw new UpdateAbortedException(UpdateFailure.RedirectRejected, check.Reason ?? "URL rejected.");
        }

        try
        {
            return await _transport.SendAsync(uri, cancellationToken).ConfigureAwait(false);
        }
        catch (HttpRequestException ex)
        {
            throw new UpdateAbortedException(UpdateFailure.DownloadFailed, $"Request to {uri.Host} failed: {ex.Message}");
        }
    }

    /// <summary>GET with manual redirect handling: <see cref="HttpsRedirectPolicy"/> is enforced on every hop.</summary>
    private async Task<TransportResponse> FetchAsync(Uri start, CancellationToken cancellationToken)
    {
        var current = start;
        for (var hop = 0; ; hop++)
        {
            var response = await SendCheckedAsync(current, cancellationToken).ConfigureAwait(false);
            if (!response.IsRedirect)
            {
                if (response.StatusCode != 200)
                {
                    await response.DisposeAsync().ConfigureAwait(false);
                    throw new UpdateAbortedException(UpdateFailure.DownloadFailed, $"HTTP {response.StatusCode} for {current}.");
                }

                return response;
            }

            var location = response.Location;
            await response.DisposeAsync().ConfigureAwait(false);
            if (hop >= HttpsRedirectPolicy.MaxRedirects)
            {
                throw new UpdateAbortedException(UpdateFailure.DownloadFailed, "Too many redirects.");
            }

            var check = HttpsRedirectPolicy.ValidateRedirect(current, location, out var next);
            if (!check.IsAllowed)
            {
                throw new UpdateAbortedException(UpdateFailure.RedirectRejected, check.Reason ?? "Redirect rejected.");
            }

            current = next!;
        }
    }

    private async Task<string> DownloadTextAsync(Uri uri, int maxBytes, CancellationToken cancellationToken)
    {
        await using var response = await FetchAsync(uri, cancellationToken).ConfigureAwait(false);
        using var buffer = new MemoryStream();
        await CopyBoundedAsync(response.Content, buffer, maxBytes, cancellationToken).ConfigureAwait(false);
        return Encoding.UTF8.GetString(buffer.GetBuffer(), 0, (int)buffer.Length);
    }

    private async Task DownloadToFileAsync(Uri uri, string destination, long maxBytes, CancellationToken cancellationToken)
    {
        var partial = destination + ".partial";
        try
        {
            await using (var response = await FetchAsync(uri, cancellationToken).ConfigureAwait(false))
            await using (var file = new FileStream(partial, FileMode.CreateNew, FileAccess.Write, FileShare.None, 64 * 1024, useAsync: true))
            {
                await CopyBoundedAsync(response.Content, file, maxBytes, cancellationToken).ConfigureAwait(false);
            }

            File.Move(partial, destination);
        }
        catch
        {
            TryDeleteFile(partial);
            throw;
        }
    }

    private static async Task CopyBoundedAsync(Stream source, Stream destination, long maxBytes, CancellationToken cancellationToken)
    {
        var buffer = new byte[81920];
        long total = 0;
        int read;
        while ((read = await source.ReadAsync(buffer, cancellationToken).ConfigureAwait(false)) > 0)
        {
            total += read;
            if (total > maxBytes)
            {
                throw new UpdateAbortedException(UpdateFailure.DownloadFailed, $"Download exceeds the limit of {maxBytes} bytes.");
            }

            await destination.WriteAsync(buffer.AsMemory(0, read), cancellationToken).ConfigureAwait(false);
        }
    }

    private void VerifySignatures(string payload, AuthenticodePolicy policy)
    {
        var candidates = Directory
            .EnumerateFiles(payload, "*", new EnumerationOptions { RecurseSubdirectories = true, AttributesToSkip = 0 })
            .Where(f => policy.SignedExtensions.Contains(Path.GetExtension(f), StringComparer.OrdinalIgnoreCase))
            .Order(StringComparer.Ordinal)
            .ToList();
        if (candidates.Count < policy.MinimumSignedFiles)
        {
            throw new UpdateAbortedException(
                UpdateFailure.SignatureInvalid,
                $"Package contains {candidates.Count} signable binaries; at least {policy.MinimumSignedFiles} validly signed binary is required.");
        }

        foreach (var file in candidates)
        {
            var result = _verifier.Verify(file);
            if (!result.IsValid)
            {
                throw new UpdateAbortedException(
                    UpdateFailure.SignatureInvalid,
                    $"Authenticode check failed for {Path.GetRelativePath(payload, file)}: {result.Status} {result.Detail}".TrimEnd());
            }
        }
    }

    private async Task<UpdateOutcome> RollbackAsync(Run run, string installDir, UpdateFailure failure, string message)
    {
        run.Transition(UpdateState.RollingBack);
        try
        {
            await _swapper.RollbackAsync(installDir, CancellationToken.None).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            return run.Fail(UpdateFailure.RollbackFailed, $"{message} Rollback failed: {ex.Message}");
        }

        return run.Finish(UpdateState.RolledBack, failure, $"{message} Restored the last-good version.");
    }

    private void OnStateChanged(UpdateState state) => StateChanged?.Invoke(state);

    private void Log(string message) => _log.WriteLine(message);

    private static void PrepareStaging(string staging)
    {
        if (Directory.Exists(staging))
        {
            Directory.Delete(staging, recursive: true);
        }

        Directory.CreateDirectory(staging);
    }

    private void TryDeleteDirectory(string path)
    {
        try
        {
            if (Directory.Exists(path))
            {
                Directory.Delete(path, recursive: true);
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            _log.WriteLine($"[qp-updater] could not clean up {path}: {ex.Message}");
        }
    }

    private static void TryDeleteFile(string path)
    {
        try
        {
            File.Delete(path);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // Best effort.
        }
    }

    /// <summary>Tracks the transitions of one pipeline run.</summary>
    private sealed class Run(UpdatePipeline owner)
    {
        private readonly List<UpdateState> _transitions = [];
        private string? _tag;

        public void Transition(UpdateState state)
        {
            _transitions.Add(state);
            owner.OnStateChanged(state);
        }

        public void SetTag(string tag) => _tag = tag;

        public UpdateOutcome Finish(UpdateState state, UpdateFailure failure, string? message)
        {
            Transition(state);
            return new UpdateOutcome
            {
                State = state,
                Failure = failure,
                LatestTag = _tag,
                Message = message,
                Transitions = _transitions.ToArray(),
            };
        }

        public UpdateOutcome Fail(UpdateFailure failure, string message)
        {
            owner.Log($"[qp-updater] failed ({failure}): {message}");
            return Finish(UpdateState.Failed, failure, message);
        }
    }
}

internal sealed class UpdateAbortedException(UpdateFailure failure, string message) : Exception(message)
{
    public UpdateFailure Failure { get; } = failure;
}

/// <summary>Minimal SemVer core (<c>v1.2.3</c> / <c>1.2.3-beta.1</c>); a release sorts after its pre-releases.</summary>
public readonly record struct ReleaseVersion(int Major, int Minor, int Patch, string? PreRelease)
{
    public static ReleaseVersion Parse(string value) =>
        TryParse(value, out var version) ? version : throw new FormatException($"Invalid version '{value}'.");

    public static bool TryParse(string? value, out ReleaseVersion version)
    {
        version = default;
        if (string.IsNullOrWhiteSpace(value) || value.Length > 64)
        {
            return false;
        }

        var text = value.StartsWith('v') ? value[1..] : value;
        string? pre = null;
        var dash = text.IndexOf('-', StringComparison.Ordinal);
        if (dash >= 0)
        {
            pre = text[(dash + 1)..];
            text = text[..dash];
            if (pre.Length == 0)
            {
                return false;
            }
        }

        var parts = text.Split('.');
        if (parts.Length != 3
            || !TryParsePart(parts[0], out var major)
            || !TryParsePart(parts[1], out var minor)
            || !TryParsePart(parts[2], out var patch))
        {
            return false;
        }

        version = new ReleaseVersion(major, minor, patch, pre);
        return true;
    }

    public static int Compare(ReleaseVersion a, ReleaseVersion b)
    {
        var c = a.Major.CompareTo(b.Major);
        if (c == 0)
        {
            c = a.Minor.CompareTo(b.Minor);
        }

        if (c == 0)
        {
            c = a.Patch.CompareTo(b.Patch);
        }

        if (c != 0)
        {
            return c;
        }

        return (a.PreRelease, b.PreRelease) switch
        {
            (null, null) => 0,
            (null, _) => 1,
            (_, null) => -1,
            _ => string.CompareOrdinal(a.PreRelease, b.PreRelease),
        };
    }

    private static bool TryParsePart(string part, out int value)
    {
        value = 0;
        if (part.Length is 0 or > 6)
        {
            return false;
        }

        foreach (var c in part)
        {
            if (!char.IsAsciiDigit(c))
            {
                return false;
            }
        }

        value = int.Parse(part, System.Globalization.CultureInfo.InvariantCulture);
        return true;
    }
}
