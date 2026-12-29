using System.Text;
using Qp.Common.Security;

namespace Qp.Updater;

/// <summary>
/// HTTPS downloads for both update flows. Redirects are never followed by the transport: every hop (including the
/// first) is checked with <see cref="HttpsRedirectPolicy"/> here, downloads are size-bounded and written to a
/// <c>.partial</c> file that is only renamed once complete.
/// </summary>
internal sealed class ReleaseDownloader(IUpdateTransport transport)
{
    /// <summary>One request after the URL policy check (defence in depth: also checked for the first hop).</summary>
    public async Task<TransportResponse> SendCheckedAsync(Uri uri, CancellationToken cancellationToken)
    {
        var check = HttpsRedirectPolicy.Validate(uri);
        if (!check.IsAllowed)
        {
            throw new UpdateAbortedException(UpdateFailure.RedirectRejected, check.Reason ?? "URL rejected.");
        }

        try
        {
            return await transport.SendAsync(uri, cancellationToken).ConfigureAwait(false);
        }
        catch (HttpRequestException ex)
        {
            throw new UpdateAbortedException(UpdateFailure.DownloadFailed, $"Request to {uri.Host} failed: {ex.Message}");
        }
    }

    /// <summary>GET with manual redirect handling: <see cref="HttpsRedirectPolicy"/> is enforced on every hop.</summary>
    public async Task<TransportResponse> FetchAsync(Uri start, CancellationToken cancellationToken)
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

    public async Task<string> DownloadTextAsync(Uri uri, int maxBytes, CancellationToken cancellationToken) =>
        Encoding.UTF8.GetString(await DownloadBytesAsync(uri, maxBytes, cancellationToken).ConfigureAwait(false));

    /// <summary>The exact bytes (a signature is checked before anything is decoded).</summary>
    public async Task<byte[]> DownloadBytesAsync(Uri uri, int maxBytes, CancellationToken cancellationToken)
    {
        await using var response = await FetchAsync(uri, cancellationToken).ConfigureAwait(false);
        using var buffer = new MemoryStream();
        await CopyBoundedAsync(response.Content, buffer, maxBytes, cancellationToken).ConfigureAwait(false);
        return buffer.ToArray();
    }

    public async Task DownloadToFileAsync(Uri uri, string destination, long maxBytes, CancellationToken cancellationToken)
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

    internal static void TryDeleteFile(string path)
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
}
