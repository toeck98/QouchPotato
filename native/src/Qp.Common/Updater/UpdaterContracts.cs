using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace Qp.Common.Updater;

/// <summary>Fixed, non-configurable update endpoints (there is intentionally no URL override).</summary>
public static class UpdateEndpoints
{
    public const string Repository = "toeck98/QouchPotato";

    public const string ChecksumFileName = "SHA256SUMS.txt";

    /// <summary>Detached ECDSA P-256 signature of <see cref="ChecksumFileName"/> (<c>release.yml</c>).</summary>
    public const string SignatureFileName = "SHA256SUMS.sig";

    /// <summary>Named event the updater sets to ask the daemon/helper to shut down gracefully.</summary>
    public const string ShutdownEventName = @"Global\QouchPotato.Shutdown";

    /// <summary><c>https://github.com/{repo}/releases/latest</c> – answers with a redirect to the latest tag.</summary>
    public static Uri LatestRelease { get; } = new($"https://github.com/{Repository}/releases/latest");

    public static Uri ReleaseAsset(string tag, string fileName) =>
        new($"https://github.com/{Repository}/releases/download/{Uri.EscapeDataString(tag)}/{Uri.EscapeDataString(fileName)}");

    /// <summary>Release bundle name produced by <c>.github/workflows/release.yml</c>.</summary>
    public static string PackageFileName(string tag) => $"qouchpotato-{tag}.zip";

    /// <summary>Inno Setup installer asset of a release (<c>QouchPotato-Setup-1.2.3-x64.exe</c>, version without <c>v</c>).</summary>
    public static string InstallerFileName(string version) => $"QouchPotato-Setup-{version}-x64.exe";

    /// <summary>Git tag of a release version (<c>1.2.3</c> → <c>v1.2.3</c>).</summary>
    public static string TagFor(string version) => "v" + version;
}

/// <summary>
/// File and directory names below <c>&lt;dataDir&gt;\updates</c> shared by the broker, <c>qp-updater</c> and the
/// daemon (<c>packages/daemon/src/services/update-service.ts</c> reads the same files).
/// </summary>
public static class UpdateFiles
{
    /// <summary>Name of the updates directory inside the data directory.</summary>
    public const string UpdatesDirectoryName = "updates";

    /// <summary>Live state of a running install (rewritten atomically on every transition).</summary>
    public const string StatusFileName = "status.json";

    /// <summary>Outcome of the last install attempt (read by the daemon on startup).</summary>
    public const string LastResultFileName = "last-result.json";

    /// <summary>Versions that must never be installed automatically again (rolled back / failed installs).</summary>
    public const string BlocklistFileName = "blocklist.json";

    /// <summary>Per-run copies of <c>qp-updater.exe</c> (<c>updates\run\&lt;guid&gt;\qp-updater.exe</c>).</summary>
    public const string RunDirectoryName = "run";

    /// <summary>Downloaded installers (<c>updates\download\</c>).</summary>
    public const string DownloadDirectoryName = "download";

    public const string LastGoodDirectoryName = "last-good";

    /// <summary>Copy of the last successfully installed setup, kept by the installer for rollback / repair.</summary>
    public const string LastGoodInstallerFileName = "QouchPotato-Setup-last-good.exe";

    public const string UpdaterExecutableName = "qp-updater.exe";

    /// <summary>Inno Setup log of an update install (<c>&lt;dataDir&gt;\logs\…</c>).</summary>
    public const string InstallerLogFileName = "update-installer.log";

    /// <summary>Inno Setup log of a rollback install (<c>&lt;dataDir&gt;\logs\…</c>).</summary>
    public const string RollbackLogFileName = "update-rollback.log";

    public const string LogsDirectoryName = "logs";

    /// <summary>Scheduled task that runs the daemon (registered by <c>qp-tasks.ps1</c>).</summary>
    public const string DaemonTaskName = @"\QouchPotato\Daemon";

    /// <summary>Maximum number of blocklist entries kept (oldest are dropped).</summary>
    public const int MaxBlocklistEntries = 100;

    public const int SchemaVersion = 1;

    public static string UpdatesDirectory(string dataDirectory) => Path.Combine(dataDirectory, UpdatesDirectoryName);

    public static string LastGoodInstallerPath(string dataDirectory) =>
        Path.Combine(UpdatesDirectory(dataDirectory), LastGoodDirectoryName, LastGoodInstallerFileName);
}

/// <summary>Strict release version accepted by the broker and the installer flow: <c>MAJOR.MINOR.PATCH</c> only.</summary>
public static partial class UpdateVersionFormat
{
    [GeneratedRegex(@"^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}\z", RegexOptions.CultureInvariant)]
    private static partial Regex StrictVersionRegex();

    /// <summary><c>true</c> for <c>1.2.3</c>; <c>false</c> for <c>v1.2.3</c>, pre-releases, build metadata, whitespace.</summary>
    public static bool IsValid(string? version) => version is not null && StrictVersionRegex().IsMatch(version);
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

/// <summary><c>&lt;dataDir&gt;\updates\status.json</c>: live state of the running install.</summary>
public sealed class UpdateStatusFile
{
    [JsonPropertyName("schema_version")]
    public int SchemaVersion { get; set; } = UpdateFiles.SchemaVersion;

    /// <summary><c>downloading</c>, <c>verifying</c>, <c>waiting_for_exit</c>, <c>installing</c>, … (see <c>qp-updater</c>).</summary>
    [JsonPropertyName("state")]
    public string State { get; set; } = "";

    [JsonPropertyName("target_version")]
    [JsonIgnore(Condition = JsonIgnoreCondition.Never)]
    public string? TargetVersion { get; set; }

    /// <summary>ISO-8601 UTC timestamp.</summary>
    [JsonPropertyName("updated_at")]
    public string UpdatedAt { get; set; } = "";

    [JsonPropertyName("message")]
    [JsonIgnore(Condition = JsonIgnoreCondition.Never)]
    public string? Message { get; set; }
}

/// <summary>Result values of <see cref="UpdateLastResultFile.Result"/>.</summary>
public static class UpdateResultKinds
{
    public const string Success = "success";
    public const string Failed = "failed";
    public const string RolledBack = "rolled_back";
    public const string InstalledUnverified = "installed_unverified";
}

/// <summary><c>&lt;dataDir&gt;\updates\last-result.json</c>: outcome of the last install attempt.</summary>
public sealed class UpdateLastResultFile
{
    [JsonPropertyName("schema_version")]
    public int SchemaVersion { get; set; } = UpdateFiles.SchemaVersion;

    /// <summary>One of <see cref="UpdateResultKinds"/>.</summary>
    [JsonPropertyName("result")]
    public string Result { get; set; } = "";

    [JsonPropertyName("from_version")]
    [JsonIgnore(Condition = JsonIgnoreCondition.Never)]
    public string? FromVersion { get; set; }

    [JsonPropertyName("to_version")]
    [JsonIgnore(Condition = JsonIgnoreCondition.Never)]
    public string? ToVersion { get; set; }

    /// <summary>ISO-8601 UTC timestamp.</summary>
    [JsonPropertyName("finished_at")]
    public string FinishedAt { get; set; } = "";

    /// <summary><c>UpdateFailure</c> name, <c>null</c> on success.</summary>
    [JsonPropertyName("failure")]
    [JsonIgnore(Condition = JsonIgnoreCondition.Never)]
    public string? Failure { get; set; }

    [JsonPropertyName("message")]
    [JsonIgnore(Condition = JsonIgnoreCondition.Never)]
    public string? Message { get; set; }
}

/// <summary>Reasons of <see cref="UpdateBlocklistEntry.Reason"/>.</summary>
public static class UpdateBlockReasons
{
    public const string RolledBack = "rolled_back";
    public const string InstallFailed = "install_failed";
}

public sealed class UpdateBlocklistEntry
{
    [JsonPropertyName("version")]
    public string Version { get; set; } = "";

    /// <summary>One of <see cref="UpdateBlockReasons"/>.</summary>
    [JsonPropertyName("reason")]
    public string Reason { get; set; } = "";

    /// <summary>ISO-8601 UTC timestamp.</summary>
    [JsonPropertyName("added_at")]
    public string AddedAt { get; set; } = "";
}

/// <summary><c>&lt;dataDir&gt;\updates\blocklist.json</c>: versions that are never installed automatically again.</summary>
public sealed class UpdateBlocklistFile
{
    [JsonPropertyName("schema_version")]
    public int SchemaVersion { get; set; } = UpdateFiles.SchemaVersion;

    [JsonPropertyName("versions")]
    public List<UpdateBlocklistEntry> Versions { get; set; } = [];
}
