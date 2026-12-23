using Qp.Common.Updater;

namespace Qp.Updater;

/// <summary>Response of a single HTTPS request (redirects are <b>not</b> followed by the transport).</summary>
public sealed class TransportResponse : IAsyncDisposable
{
    private readonly IDisposable? _owner;

    public TransportResponse(int statusCode, Uri? location, Stream content, IDisposable? owner = null)
    {
        ArgumentNullException.ThrowIfNull(content);
        StatusCode = statusCode;
        Location = location;
        Content = content;
        _owner = owner;
    }

    public int StatusCode { get; }

    /// <summary>The <c>Location</c> header (absolute or relative) for 3xx responses.</summary>
    public Uri? Location { get; }

    public Stream Content { get; }

    public bool IsRedirect => StatusCode is 301 or 302 or 303 or 307 or 308;

    public async ValueTask DisposeAsync()
    {
        await Content.DisposeAsync().ConfigureAwait(false);
        _owner?.Dispose();
    }
}

/// <summary>
/// Performs exactly one GET request and returns the raw response without following redirects, so the pipeline
/// can apply <c>HttpsRedirectPolicy</c> to every hop itself.
/// </summary>
public interface IUpdateTransport
{
    Task<TransportResponse> SendAsync(Uri uri, CancellationToken cancellationToken);
}

/// <summary>Asks the running daemon to shut down gracefully (named event <c>Global\QouchPotato.Shutdown</c>).</summary>
public interface IShutdownSignaler
{
    /// <summary>Sets the shutdown event; returns <c>false</c> if it could not be signalled.</summary>
    bool Signal();
}

/// <summary>Waits for a process to exit. Implementations must never terminate the process.</summary>
public interface IProcessWaiter
{
    /// <summary><c>true</c> when <paramref name="pid"/> exited (or was not running) within <paramref name="timeout"/>.</summary>
    Task<bool> WaitForExitAsync(int pid, TimeSpan timeout, CancellationToken cancellationToken);
}

/// <summary>Swaps the staged payload into the install directory, keeping the previous version as last-good.</summary>
public interface IFileSwapper
{
    Task SwapAsync(string installDirectory, string stagedPayloadDirectory, CancellationToken cancellationToken);

    /// <summary>Restores the last-good copy after a failed swap or a failed post-swap check.</summary>
    Task RollbackAsync(string installDirectory, CancellationToken cancellationToken);
}

/// <summary>Extracts a verified package into a staging directory and returns the payload root.</summary>
public interface IPackageStager
{
    Task<string> StageAsync(string archivePath, string stagingDirectory, CancellationToken cancellationToken);
}

/// <summary>Optional health check after the swap; <c>false</c> triggers the last-good rollback.</summary>
public interface IPostSwapCheck
{
    Task<bool> VerifyAsync(string installDirectory, CancellationToken cancellationToken);
}

/// <summary>Outcome of one installer run.</summary>
/// <param name="Started">The process could be started at all.</param>
/// <param name="Exited">The process exited within the timeout (it is never terminated otherwise).</param>
/// <param name="ExitCode">Exit code (only meaningful when <paramref name="Exited"/>).</param>
public sealed record InstallerRunResult(bool Started, bool Exited, int ExitCode)
{
    public bool Succeeded => Started && Exited && ExitCode == 0;
}

/// <summary>
/// Runs the downloaded Inno Setup installer with an explicit argv (no shell) and waits for it. Implementations
/// must never terminate the installer: a timeout only reports <c>Exited = false</c>.
/// </summary>
public interface IInstallerRunner
{
    Task<InstallerRunResult> RunAsync(
        string installerPath,
        IReadOnlyList<string> arguments,
        TimeSpan timeout,
        CancellationToken cancellationToken);
}

/// <summary>Starts the daemon again after the install (scheduled task <c>\QouchPotato\Daemon</c>). Best effort.</summary>
public interface IDaemonStarter
{
    /// <summary><c>true</c> if the start request was accepted.</summary>
    bool Start();
}

/// <summary>
/// Persists the updater's state files below <c>&lt;dataDir&gt;\updates</c> (<c>status.json</c>,
/// <c>last-result.json</c>, <c>blocklist.json</c>). Writes are atomic (temp file + rename).
/// </summary>
public interface IUpdateStateFiles
{
    void WriteStatus(UpdateStatusFile status);

    void WriteLastResult(UpdateLastResultFile result);

    /// <summary>Current blocklist; a missing or corrupt file yields an empty list.</summary>
    IReadOnlyList<UpdateBlocklistEntry> ReadBlocklist();

    /// <summary>Adds (or refreshes) <paramref name="version"/>; read-merge-write, deduplicated, capped.</summary>
    void AddToBlocklist(string version, string reason, DateTimeOffset at);
}

/// <summary>
/// Signature requirements for a staged package. Verification itself cannot be switched off: every file with one of
/// <see cref="SignedExtensions"/> must be <c>Valid</c> according to the injected <c>IAuthenticodeVerifier</c>
/// (tests inject an explicit double), and at least <see cref="MinimumSignedFiles"/> (≥ 1) such files must exist.
/// </summary>
public sealed class AuthenticodePolicy
{
    public static AuthenticodePolicy Production { get; } = new();

    public IReadOnlyList<string> SignedExtensions { get; init; } = [".exe", ".dll", ".msi"];

    public int MinimumSignedFiles { get; init; } = 1;
}
