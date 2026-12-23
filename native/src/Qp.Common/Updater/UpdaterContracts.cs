namespace Qp.Common.Updater;

/// <summary>Fixed, non-configurable update endpoints (there is intentionally no URL override).</summary>
public static class UpdateEndpoints
{
    public const string Repository = "toeck98/QouchPotato";

    public const string ChecksumFileName = "SHA256SUMS.txt";

    /// <summary>Named event the updater sets to ask the daemon/helper to shut down gracefully.</summary>
    public const string ShutdownEventName = @"Global\QouchPotato.Shutdown";

    /// <summary><c>https://github.com/{repo}/releases/latest</c> – answers with a redirect to the latest tag.</summary>
    public static Uri LatestRelease { get; } = new($"https://github.com/{Repository}/releases/latest");

    public static Uri ReleaseAsset(string tag, string fileName) =>
        new($"https://github.com/{Repository}/releases/download/{Uri.EscapeDataString(tag)}/{Uri.EscapeDataString(fileName)}");

    /// <summary>Release bundle name produced by <c>.github/workflows/release.yml</c>.</summary>
    public static string PackageFileName(string tag) => $"qouchpotato-{tag}.zip";
}

/// <summary>Machine-readable updater status written to stdout by <c>qp-updater</c>.</summary>
public sealed class UpdateStatusReport
{
    public string State { get; set; } = "";

    public string Failure { get; set; } = "";

    public string? CurrentVersion { get; set; }

    public string? LatestTag { get; set; }

    public string? Message { get; set; }

    public IReadOnlyList<string> Transitions { get; set; } = [];
}
