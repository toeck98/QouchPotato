using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.Versioning;
using System.Text.Json;
using System.Text.Json.Serialization.Metadata;
using Qp.Common.Json;
using Qp.Common.Updater;

namespace Qp.Updater;

/// <summary>
/// File-based <see cref="IUpdateStateFiles"/> in <c>&lt;dataDir&gt;\updates</c>: every write goes to a temp file in
/// the same directory (flushed to disk) and is then renamed over the target, so readers (the daemon) only ever
/// see complete documents.
/// </summary>
public sealed class FileUpdateStateFiles : IUpdateStateFiles
{
    public FileUpdateStateFiles(string updatesDirectory)
    {
        ArgumentException.ThrowIfNullOrEmpty(updatesDirectory);
        UpdatesDirectory = updatesDirectory;
    }

    public string UpdatesDirectory { get; }

    public string StatusPath => Path.Combine(UpdatesDirectory, UpdateFiles.StatusFileName);

    public string LastResultPath => Path.Combine(UpdatesDirectory, UpdateFiles.LastResultFileName);

    public string BlocklistPath => Path.Combine(UpdatesDirectory, UpdateFiles.BlocklistFileName);

    public void WriteStatus(UpdateStatusFile status) => WriteAtomic(StatusPath, status, QpJsonContext.Default.UpdateStatusFile);

    public void WriteLastResult(UpdateLastResultFile result) =>
        WriteAtomic(LastResultPath, result, QpJsonContext.Default.UpdateLastResultFile);

    public IReadOnlyList<UpdateBlocklistEntry> ReadBlocklist()
    {
        try
        {
            var info = new FileInfo(BlocklistPath);
            if (!info.Exists || info.Length > 1024 * 1024)
            {
                return [];
            }

            var doc = JsonSerializer.Deserialize(File.ReadAllBytes(BlocklistPath), QpJsonContext.Default.UpdateBlocklistFile);
            return doc?.Versions?
                .Where(e => e is not null && UpdateVersionFormat.IsValid(e.Version))
                .ToList() ?? [];
        }
        catch (Exception ex) when (ex is JsonException or IOException or UnauthorizedAccessException)
        {
            // A corrupt or unreadable blocklist is treated as empty (and replaced by the next write).
            return [];
        }
    }

    public void AddToBlocklist(string version, string reason, DateTimeOffset at)
    {
        if (!UpdateVersionFormat.IsValid(version))
        {
            throw new ArgumentException($"Invalid version '{version}'.", nameof(version));
        }

        var entries = ReadBlocklist()
            .Where(e => !string.Equals(e.Version, version, StringComparison.Ordinal))
            .ToList();
        entries.Add(new UpdateBlocklistEntry { Version = version, Reason = reason, AddedAt = FormatTimestamp(at) });
        if (entries.Count > UpdateFiles.MaxBlocklistEntries)
        {
            entries = entries.Skip(entries.Count - UpdateFiles.MaxBlocklistEntries).ToList();
        }

        WriteAtomic(BlocklistPath, new UpdateBlocklistFile { Versions = entries }, QpJsonContext.Default.UpdateBlocklistFile);
    }

    public static string FormatTimestamp(DateTimeOffset at) =>
        at.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);

    private void WriteAtomic<T>(string target, T value, JsonTypeInfo<T> typeInfo)
    {
        Directory.CreateDirectory(UpdatesDirectory);
        var bytes = JsonSerializer.SerializeToUtf8Bytes(value, typeInfo);
        var temp = Path.Combine(UpdatesDirectory, $".{Path.GetFileName(target)}.{Guid.NewGuid():N}.tmp");
        try
        {
            using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                stream.Write(bytes);
                stream.Flush(flushToDisk: true);
            }

            Replace(temp, target);
        }
        catch
        {
            ReleaseDownloader.TryDeleteFile(temp);
            throw;
        }
    }

    /// <summary>
    /// Replacing a file can fail on Windows while a reader has it open. The daemon polls <c>status.json</c> and only
    /// shuts down when it sees <c>waiting_for_exit</c>, so that write must not get lost to such a collision.
    /// </summary>
    private static void Replace(string source, string target)
    {
        for (var attempt = 1; ; attempt++)
        {
            try
            {
                File.Move(source, target, overwrite: true);
                return;
            }
            catch (Exception ex) when (attempt < 20 && ex is IOException or UnauthorizedAccessException)
            {
                Thread.Sleep(50);
            }
        }
    }
}

/// <summary>
/// Starts the installer with <see cref="ProcessStartInfo.ArgumentList"/> (no shell, no command string) and waits
/// for it. On timeout the installer keeps running – it is never terminated.
/// </summary>
public sealed class ProcessInstallerRunner : IInstallerRunner
{
    private readonly TextWriter _log;

    public ProcessInstallerRunner(TextWriter? log = null)
    {
        _log = log ?? TextWriter.Null;
    }

    public async Task<InstallerRunResult> RunAsync(
        string installerPath,
        IReadOnlyList<string> arguments,
        TimeSpan timeout,
        CancellationToken cancellationToken)
    {
        ArgumentException.ThrowIfNullOrEmpty(installerPath);
        ArgumentNullException.ThrowIfNull(arguments);
        var info = new ProcessStartInfo(installerPath)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            WorkingDirectory = Path.GetDirectoryName(installerPath) ?? "",
        };
        foreach (var argument in arguments)
        {
            info.ArgumentList.Add(argument);
        }

        Process? process;
        try
        {
            process = Process.Start(info);
        }
        catch (Exception ex) when (ex is Win32Exception or InvalidOperationException or IOException)
        {
            _log.WriteLine($"[qp-updater] installer could not be started: {ex.Message}");
            return new InstallerRunResult(Started: false, Exited: false, ExitCode: -1);
        }

        if (process is null)
        {
            return new InstallerRunResult(Started: false, Exited: false, ExitCode: -1);
        }

        using (process)
        {
            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            timeoutCts.CancelAfter(timeout);
            try
            {
                await process.WaitForExitAsync(timeoutCts.Token).ConfigureAwait(false);
                return new InstallerRunResult(Started: true, Exited: true, ExitCode: process.ExitCode);
            }
            catch (OperationCanceledException)
            {
                _log.WriteLine($"[qp-updater] installer (PID {process.Id}) still running after {timeout.TotalMinutes:0} min; left running.");
                return new InstallerRunResult(Started: true, Exited: false, ExitCode: -1);
            }
        }
    }
}

/// <summary>
/// <c>%SystemRoot%\System32\schtasks.exe /Run /TN \QouchPotato\Daemon</c> (argv only): the task runs the daemon
/// as the interactive user again after the install.
/// </summary>
[SupportedOSPlatform("windows")]
public sealed class ScheduledTaskDaemonStarter : IDaemonStarter
{
    private readonly TextWriter _log;

    public ScheduledTaskDaemonStarter(TextWriter? log = null)
    {
        _log = log ?? TextWriter.Null;
    }

    public bool Start()
    {
        var info = new ProcessStartInfo(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "schtasks.exe"))
        {
            UseShellExecute = false,
            CreateNoWindow = true,
        };
        info.ArgumentList.Add("/Run");
        info.ArgumentList.Add("/TN");
        info.ArgumentList.Add(UpdateFiles.DaemonTaskName);
        try
        {
            using var process = Process.Start(info);
            if (process is null)
            {
                return false;
            }

            if (!process.WaitForExit(TimeSpan.FromSeconds(30)))
            {
                _log.WriteLine("[qp-updater] schtasks did not finish within 30 s.");
                return false;
            }

            return process.ExitCode == 0;
        }
        catch (Exception ex) when (ex is Win32Exception or InvalidOperationException or IOException)
        {
            _log.WriteLine($"[qp-updater] restarting the daemon task failed: {ex.Message}");
            return false;
        }
    }
}

/// <summary>Non-Windows stand-in: there is no daemon task to start.</summary>
public sealed class NullDaemonStarter : IDaemonStarter
{
    public bool Start() => false;
}
