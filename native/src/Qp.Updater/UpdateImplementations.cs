using System.Diagnostics;
using System.IO.Compression;
using System.Net;
using System.Runtime.Versioning;
using Qp.Common.Security;
using Qp.Common.Updater;

namespace Qp.Updater;

/// <summary>
/// <see cref="HttpClient"/> transport with <c>AllowAutoRedirect = false</c>: every hop is returned to the
/// pipeline, which validates it with <see cref="HttpsRedirectPolicy"/>. Refuses non-allowlisted URLs itself too.
/// </summary>
public sealed class HttpClientUpdateTransport : IUpdateTransport, IDisposable
{
    private readonly HttpClient _client;

    public HttpClientUpdateTransport(string userAgentVersion)
    {
        var handler = new SocketsHttpHandler
        {
            AllowAutoRedirect = false,
            AutomaticDecompression = DecompressionMethods.None,
            UseCookies = false,
            ConnectTimeout = TimeSpan.FromSeconds(20),
        };
        _client = new HttpClient(handler, disposeHandler: true) { Timeout = TimeSpan.FromMinutes(15) };
        _client.DefaultRequestHeaders.UserAgent.ParseAdd($"QouchPotato-Updater/{userAgentVersion}");
    }

    public async Task<TransportResponse> SendAsync(Uri uri, CancellationToken cancellationToken)
    {
        var check = HttpsRedirectPolicy.Validate(uri);
        if (!check.IsAllowed)
        {
            throw new InvalidOperationException($"Refusing request: {check.Reason}");
        }

        var request = new HttpRequestMessage(HttpMethod.Get, uri);
        HttpResponseMessage? response = null;
        try
        {
            response = await _client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken).ConfigureAwait(false);
            var content = await response.Content.ReadAsStreamAsync(cancellationToken).ConfigureAwait(false);
            return new TransportResponse((int)response.StatusCode, response.Headers.Location, content, new Owner(request, response));
        }
        catch
        {
            response?.Dispose();
            request.Dispose();
            throw;
        }
    }

    public void Dispose() => _client.Dispose();

    private sealed class Owner(HttpRequestMessage request, HttpResponseMessage response) : IDisposable
    {
        public void Dispose()
        {
            response.Dispose();
            request.Dispose();
        }
    }
}

/// <summary>
/// Extracts a zip with zip-slip, absolute-path, backslash and size/entry-count guards. A single top-level folder
/// (the release layout <c>qouchpotato-vX.Y.Z/</c>) becomes the payload root.
/// </summary>
public sealed class ZipPackageStager : IPackageStager
{
    public long MaxTotalBytes { get; init; } = 2L * 1024 * 1024 * 1024;

    public int MaxEntries { get; init; } = 100_000;

    public Task<string> StageAsync(string archivePath, string stagingDirectory, CancellationToken cancellationToken)
    {
        var root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(stagingDirectory));
        var rootPrefix = root + Path.DirectorySeparatorChar;
        Directory.CreateDirectory(root);

        using var archive = ZipFile.OpenRead(archivePath);
        if (archive.Entries.Count > MaxEntries)
        {
            throw new InvalidDataException($"Package has more than {MaxEntries} entries.");
        }

        long total = 0;
        foreach (var entry in archive.Entries)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var name = entry.FullName;
            if (name.Length == 0 || name.Contains('\\', StringComparison.Ordinal) || name.Contains(':', StringComparison.Ordinal)
                || name.Contains('\0', StringComparison.Ordinal) || name.StartsWith('/'))
            {
                throw new InvalidDataException($"Unsafe entry name in package: '{name}'.");
            }

            var destination = Path.GetFullPath(Path.Combine(root, name));
            if (!destination.StartsWith(rootPrefix, StringComparison.Ordinal))
            {
                throw new InvalidDataException($"Entry escapes the staging directory: '{name}'.");
            }

            if (name.EndsWith('/'))
            {
                Directory.CreateDirectory(destination);
                continue;
            }

            total += entry.Length;
            if (entry.Length < 0 || total > MaxTotalBytes)
            {
                throw new InvalidDataException("Package exceeds the uncompressed size limit.");
            }

            Directory.CreateDirectory(Path.GetDirectoryName(destination)!);
            entry.ExtractToFile(destination, overwrite: false);
        }

        var directories = Directory.GetDirectories(root);
        var files = Directory.GetFiles(root);
        return Task.FromResult(directories.Length == 1 && files.Length == 0 ? directories[0] : root);
    }
}

/// <summary>
/// Directory swap: <c>install</c> → <c>install.last-good</c>, payload → <c>install</c>. Rollback moves the failed
/// version to <c>install.failed</c> and restores <c>install.last-good</c>. Staging is a sibling directory, so
/// every move stays on one volume.
/// </summary>
public sealed class DirectorySwapper : IFileSwapper
{
    public static string LastGoodPath(string installDirectory) =>
        Path.TrimEndingDirectorySeparator(installDirectory) + ".last-good";

    public static string FailedPath(string installDirectory) =>
        Path.TrimEndingDirectorySeparator(installDirectory) + ".failed";

    public Task SwapAsync(string installDirectory, string stagedPayloadDirectory, CancellationToken cancellationToken)
    {
        var lastGood = LastGoodPath(installDirectory);
        if (Directory.Exists(lastGood))
        {
            Directory.Delete(lastGood, recursive: true);
        }

        Directory.Move(installDirectory, lastGood);
        try
        {
            Directory.Move(stagedPayloadDirectory, installDirectory);
        }
        catch
        {
            if (!Directory.Exists(installDirectory) && Directory.Exists(lastGood))
            {
                Directory.Move(lastGood, installDirectory);
            }

            throw;
        }

        return Task.CompletedTask;
    }

    public Task RollbackAsync(string installDirectory, CancellationToken cancellationToken)
    {
        var lastGood = LastGoodPath(installDirectory);
        if (!Directory.Exists(lastGood))
        {
            // SwapAsync already restored the previous version, or there is nothing to restore.
            return Directory.Exists(installDirectory)
                ? Task.CompletedTask
                : Task.FromException(new IOException("No last-good copy to restore."));
        }

        if (Directory.Exists(installDirectory))
        {
            var failed = FailedPath(installDirectory);
            if (Directory.Exists(failed))
            {
                Directory.Delete(failed, recursive: true);
            }

            Directory.Move(installDirectory, failed);
        }

        Directory.Move(lastGood, installDirectory);
        return Task.CompletedTask;
    }
}

/// <summary>Sets <c>Global\QouchPotato.Shutdown</c> if a listener (the helper/daemon) created it.</summary>
[SupportedOSPlatform("windows")]
public sealed class NamedEventShutdownSignaler : IShutdownSignaler
{
    public bool Signal()
    {
        try
        {
            if (!EventWaitHandle.TryOpenExisting(UpdateEndpoints.ShutdownEventName, out var handle))
            {
                return false;
            }

            using (handle)
            {
                return handle.Set();
            }
        }
        catch (Exception ex) when (ex is UnauthorizedAccessException or IOException or WaitHandleCannotBeOpenedException)
        {
            return false;
        }
    }
}

/// <summary>Non-Windows stand-in: there is no named event to signal.</summary>
public sealed class NullShutdownSignaler : IShutdownSignaler
{
    public bool Signal() => false;
}

/// <summary>
/// Waits for a PID to exit. It only ever <b>waits</b>: on timeout it returns <c>false</c> and the process is left
/// running – there is no kill fallback of any kind.
/// </summary>
public sealed class ProcessExitWaiter : IProcessWaiter
{
    public async Task<bool> WaitForExitAsync(int pid, TimeSpan timeout, CancellationToken cancellationToken)
    {
        Process process;
        try
        {
            process = Process.GetProcessById(pid);
        }
        catch (ArgumentException)
        {
            return true; // not running
        }

        using (process)
        {
            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            timeoutCts.CancelAfter(timeout);
            try
            {
                await process.WaitForExitAsync(timeoutCts.Token).ConfigureAwait(false);
                return true;
            }
            catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
            {
                return false;
            }
        }
    }
}
