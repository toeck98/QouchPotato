using System.Diagnostics.CodeAnalysis;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Qp.Common.Json;

namespace Qp.Common.Updater;

/// <summary>
/// Raw <c>install.json</c> written by the installer next to the installed app (<c>{app}\install.json</c>). Only
/// the fields the native tools need are mapped; unknown keys (newer installers) are ignored.
/// </summary>
public sealed class InstallJsonDocument
{
    [JsonPropertyName("schema_version")]
    public int? SchemaVersion { get; set; }

    [JsonPropertyName("mode")]
    public string? Mode { get; set; }

    [JsonPropertyName("data_dir")]
    public string? DataDir { get; set; }

    [JsonPropertyName("install_dir")]
    public string? InstallDir { get; set; }

    [JsonPropertyName("installer_version")]
    public string? InstallerVersion { get; set; }
}

/// <summary>Validated install metadata: install mode, absolute data directory and the installed version.</summary>
public sealed record InstallMetadata(string Mode, string DataDirectory, string? InstallerVersion)
{
    public const string SystemMode = "system";
    public const string UserMode = "user";

    public bool IsSystem => Mode == SystemMode;
}

/// <summary>
/// Reads <c>{app}\install.json</c>. The install mode and the data directory of an update always come from this
/// file (written by the installer into a directory only the installing account may write) – never from command
/// line arguments of a less trusted caller.
/// </summary>
public static class InstallMetadataReader
{
    public const string FileName = "install.json";

    /// <summary>Upper bound of the file size (the real file is a few hundred bytes).</summary>
    public const int MaxFileBytes = 64 * 1024;

    public static string PathFor(string installDirectory) => Path.Combine(installDirectory, FileName);

    public static bool TryRead(string installDirectory, [NotNullWhen(true)] out InstallMetadata? metadata, out string? error)
    {
        metadata = null;
        error = null;
        if (string.IsNullOrWhiteSpace(installDirectory) || !Path.IsPathFullyQualified(installDirectory))
        {
            error = "install directory must be an absolute path.";
            return false;
        }

        var file = PathFor(installDirectory);
        byte[] bytes;
        try
        {
            var info = new FileInfo(file);
            if (!info.Exists)
            {
                error = $"{FileName} not found in {installDirectory}.";
                return false;
            }

            if (info.Length > MaxFileBytes)
            {
                error = $"{FileName} is larger than {MaxFileBytes} bytes.";
                return false;
            }

            bytes = File.ReadAllBytes(file);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            error = $"{FileName} cannot be read: {ex.Message}";
            return false;
        }

        return TryParse(bytes, installDirectory, out metadata, out error);
    }

    /// <summary>Parses already-read content (UTF-8, optional BOM); relative data dirs resolve against <paramref name="installDirectory"/>.</summary>
    public static bool TryParse(ReadOnlySpan<byte> content, string installDirectory, [NotNullWhen(true)] out InstallMetadata? metadata, out string? error)
    {
        metadata = null;
        error = null;
        var preamble = Encoding.UTF8.Preamble;
        if (content.StartsWith(preamble))
        {
            content = content[preamble.Length..];
        }

        InstallJsonDocument? doc;
        try
        {
            doc = JsonSerializer.Deserialize(content, QpJsonContext.Default.InstallJsonDocument);
        }
        catch (JsonException ex)
        {
            error = $"invalid {FileName}: {ex.Message}";
            return false;
        }

        if (doc is null)
        {
            error = $"{FileName} must be a JSON object.";
            return false;
        }

        if (doc.SchemaVersion is { } schema && schema != 1)
        {
            error = $"unsupported {FileName} schema_version {schema}.";
            return false;
        }

        var mode = doc.Mode switch
        {
            InstallMetadata.SystemMode => InstallMetadata.SystemMode,
            InstallMetadata.UserMode => InstallMetadata.UserMode,
            _ => null,
        };
        if (mode is null)
        {
            error = $"{FileName} mode must be \"system\" or \"user\" (got \"{doc.Mode}\").";
            return false;
        }

        string dataDir;
        if (string.IsNullOrWhiteSpace(doc.DataDir))
        {
            dataDir = DefaultDataDirectory(mode);
        }
        else
        {
            var raw = doc.DataDir.Trim();
            if (raw.Contains('\0', StringComparison.Ordinal))
            {
                error = $"{FileName} data_dir contains NUL characters.";
                return false;
            }

            dataDir = Path.IsPathFullyQualified(raw) ? raw : Path.Combine(installDirectory, raw);
        }

        try
        {
            dataDir = Path.TrimEndingDirectorySeparator(Path.GetFullPath(dataDir));
        }
        catch (Exception ex) when (ex is ArgumentException or NotSupportedException or PathTooLongException)
        {
            error = $"{FileName} data_dir is not a valid path: {ex.Message}";
            return false;
        }

        if (!Path.IsPathFullyQualified(dataDir))
        {
            error = $"{FileName} data_dir must resolve to an absolute path.";
            return false;
        }

        var version = string.IsNullOrWhiteSpace(doc.InstallerVersion) ? null : doc.InstallerVersion.Trim();
        metadata = new InstallMetadata(mode, dataDir, version);
        return true;
    }

    /// <summary>Mode default of the data directory (same as the installer and the daemon).</summary>
    public static string DefaultDataDirectory(string mode) =>
        Path.Combine(
            Environment.GetFolderPath(
                mode == InstallMetadata.SystemMode
                    ? Environment.SpecialFolder.CommonApplicationData
                    : Environment.SpecialFolder.LocalApplicationData),
            "QouchPotato");
}
