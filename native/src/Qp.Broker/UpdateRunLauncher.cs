using System.Globalization;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using Qp.Common.Broker;
using Qp.Common.Launch;
using Qp.Common.Rpc;
using Qp.Common.Updater;

namespace Qp.Broker;

/// <summary>Handles <c>update_apply</c>: hands one update run over to a detached <c>qp-updater</c>.</summary>
public interface IUpdateApplyService
{
    /// <summary>Starts the updater for <paramref name="version"/>; <paramref name="pid"/> is the daemon it waits for.</summary>
    BrokerUpdateApplyResult Apply(string version, int pid);
}

/// <summary>CreateProcess creation flags used for the detached updater.</summary>
public static class DetachedProcessFlags
{
    public const uint DetachedProcess = 0x00000008;
    public const uint CreateNewProcessGroup = 0x00000200;
    public const uint CreateUnicodeEnvironment = 0x00000400;
    public const uint CreateBreakawayFromJob = 0x01000000;

    /// <summary>No console, own process group, outside of any job the broker might run in.</summary>
    public const uint Default = DetachedProcess | CreateNewProcessGroup | CreateUnicodeEnvironment | CreateBreakawayFromJob;
}

/// <summary>
/// A detached launch. The updater must outlive the broker (and the daemon), so it is never assigned to a job
/// object – in particular never to one with <c>JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE</c>.
/// </summary>
public sealed record DetachedLaunchSpec(
    string Executable,
    IReadOnlyList<string> Arguments,
    string WorkingDirectory,
    uint CreationFlags)
{
    /// <summary>Always <c>false</c>; starters refuse a spec that asks for it.</summary>
    public bool AssignToKillOnCloseJob { get; init; }
}

/// <summary>Starts a process detached from the caller; returns its PID.</summary>
public interface IDetachedProcessStarter
{
    int Start(DetachedLaunchSpec spec);
}

public sealed class UpdateRunLauncherOptions
{
    /// <summary>Installed app directory (<c>{app}</c>; contains <c>install.json</c> and <c>bin\</c>).</summary>
    public required string AppDirectory { get; init; }

    /// <summary>The shipped <c>{app}\bin\qp-updater.exe</c> (copied, never executed in place).</summary>
    public required string UpdaterSourcePath { get; init; }

    /// <summary>Protected <c>&lt;dataDir&gt;\updates</c> (SYSTEM/Administrators write only).</summary>
    public required string StagingRoot { get; init; }

    /// <summary>A second request within this window is refused (an update is already running).</summary>
    public TimeSpan MinInterval { get; init; } = TimeSpan.FromMinutes(10);
}

/// <summary>
/// <c>update_apply</c> implementation: copies <c>qp-updater.exe</c> into
/// <c>&lt;stagingRoot&gt;\run\&lt;guid&gt;\qp-updater.exe</c> (the updater replaces <c>{app}</c>, so it must never run
/// from there) and starts it detached with <c>install --install-dir &lt;app&gt; --target &lt;version&gt; --pid
/// &lt;pid&gt;</c>. Version and PID are already validated by <see cref="BrokerRequestValidator"/>; everything else
/// (paths, repository, install mode) is fixed by the broker and <c>install.json</c>.
/// </summary>
public sealed class UpdateRunLauncher : IUpdateApplyService
{
    private readonly UpdateRunLauncherOptions _options;
    private readonly IDetachedProcessStarter _starter;
    private readonly Func<Guid> _newId;
    private readonly TimeProvider _time;
    private readonly TextWriter _log;
    private readonly Lock _gate = new();
    private DateTimeOffset? _lastStart;

    public UpdateRunLauncher(
        UpdateRunLauncherOptions options,
        IDetachedProcessStarter starter,
        Func<Guid>? newId = null,
        TimeProvider? time = null,
        TextWriter? log = null)
    {
        ArgumentNullException.ThrowIfNull(options);
        ArgumentNullException.ThrowIfNull(starter);
        _options = options;
        _starter = starter;
        _newId = newId ?? Guid.NewGuid;
        _time = time ?? TimeProvider.System;
        _log = log ?? TextWriter.Null;
    }

    /// <summary>
    /// Layout of an installed broker: <c>{app}\bin\qp-broker.exe</c> → <c>{app}</c>, <c>{app}\bin\qp-updater.exe</c>
    /// and <c>&lt;dataDir&gt;\updates</c> with the data directory from <c>{app}\install.json</c> (fallback:
    /// <c>%ProgramData%\QouchPotato</c>).
    /// </summary>
    public static UpdateRunLauncherOptions OptionsForInstalledBroker(string brokerDirectory)
    {
        ArgumentException.ThrowIfNullOrEmpty(brokerDirectory);
        var binDir = Path.TrimEndingDirectorySeparator(Path.GetFullPath(brokerDirectory));
        var appDir = Path.GetDirectoryName(binDir) ?? binDir;
        var dataDir = InstallMetadataReader.TryRead(appDir, out var install, out _)
            ? install!.DataDirectory
            : InstallMetadataReader.DefaultDataDirectory(InstallMetadata.SystemMode);
        return new UpdateRunLauncherOptions
        {
            AppDirectory = appDir,
            UpdaterSourcePath = Path.Combine(binDir, UpdateFiles.UpdaterExecutableName),
            StagingRoot = UpdateFiles.UpdatesDirectory(dataDir),
        };
    }

    public BrokerUpdateApplyResult Apply(string version, int pid)
    {
        if (!UpdateVersionFormat.IsValid(version) || pid <= 0)
        {
            throw RpcException.InvalidParams("update_apply needs a MAJOR.MINOR.PATCH version and a positive pid.");
        }

        lock (_gate)
        {
            var now = _time.GetUtcNow();
            if (_lastStart is { } last && now - last < _options.MinInterval)
            {
                throw new RpcException(RpcErrorCodes.Failed, "An update run was started moments ago; try again later.");
            }

            if (!File.Exists(_options.UpdaterSourcePath))
            {
                throw new RpcException(RpcErrorCodes.Failed, $"{UpdateFiles.UpdaterExecutableName} is missing next to the broker.");
            }

            var root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(_options.StagingRoot));
            var runId = _newId().ToString("N", CultureInfo.InvariantCulture);
            var runDir = Path.Combine(root, UpdateFiles.RunDirectoryName, runId);
            var exe = Path.Combine(runDir, UpdateFiles.UpdaterExecutableName);
            if (!BrokerRequestValidator.IsSafeStagingPath(exe, root, out var pathError) || IsInside(_options.AppDirectory, exe))
            {
                throw new RpcException(RpcErrorCodes.Failed, $"Unsafe update staging path: {pathError ?? "inside the app directory"}");
            }

            PruneOldRuns(Path.Combine(root, UpdateFiles.RunDirectoryName), now);
            try
            {
                Directory.CreateDirectory(runDir);
                File.Copy(_options.UpdaterSourcePath, exe, overwrite: false);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                TryDeleteDirectory(runDir);
                throw new RpcException(RpcErrorCodes.Failed, $"Staging {UpdateFiles.UpdaterExecutableName} failed: {ex.Message}");
            }

            var spec = new DetachedLaunchSpec(
                exe,
                [
                    "install",
                    "--install-dir", _options.AppDirectory,
                    "--target", version,
                    "--pid", pid.ToString(CultureInfo.InvariantCulture),
                ],
                runDir,
                DetachedProcessFlags.Default);
            int updaterPid;
            try
            {
                updaterPid = _starter.Start(spec);
            }
            catch (Exception ex) when (ex is not RpcException)
            {
                TryDeleteDirectory(runDir);
                throw new RpcException(RpcErrorCodes.Failed, $"Starting {UpdateFiles.UpdaterExecutableName} failed: {ex.Message}");
            }

            _lastStart = now;
            _log.WriteLine($"[qp-broker] update run {runId}: qp-updater (PID {updaterPid}) installs {version}, waiting for PID {pid}");
            return new BrokerUpdateApplyResult { Accepted = true, RunId = runId, UpdaterPid = updaterPid };
        }
    }

    private static bool IsInside(string directory, string path)
    {
        var comparison = OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
        var root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(directory)) + Path.DirectorySeparatorChar;
        return Path.GetFullPath(path).StartsWith(root, comparison);
    }

    /// <summary>Removes run directories older than a day (best effort; a running updater keeps its file locked).</summary>
    private void PruneOldRuns(string runRoot, DateTimeOffset now)
    {
        try
        {
            if (!Directory.Exists(runRoot))
            {
                return;
            }

            foreach (var dir in Directory.EnumerateDirectories(runRoot))
            {
                if (now - Directory.GetCreationTimeUtc(dir) > TimeSpan.FromDays(1))
                {
                    TryDeleteDirectory(dir);
                }
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            _log.WriteLine($"[qp-broker] pruning old update runs failed: {ex.Message}");
        }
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
            _log.WriteLine($"[qp-broker] could not remove {path}: {ex.Message}");
        }
    }
}

/// <summary>
/// <c>CreateProcessW</c> with <see cref="DetachedProcessFlags.Default"/>; if the broker's own job forbids breakaway
/// (<c>ERROR_ACCESS_DENIED</c>) it retries without <c>CREATE_BREAKAWAY_FROM_JOB</c>. No job object is ever created
/// or assigned, so nothing can kill the updater when the broker stops.
/// </summary>
[SupportedOSPlatform("windows")]
public sealed unsafe partial class Win32DetachedProcessStarter : IDetachedProcessStarter
{
    private const int ErrorAccessDenied = 5;

    public int Start(DetachedLaunchSpec spec)
    {
        ArgumentNullException.ThrowIfNull(spec);
        if (spec.AssignToKillOnCloseJob)
        {
            throw new InvalidOperationException("Detached launches must not be bound to a kill-on-close job.");
        }

        var commandLine = CommandLineBuilder.Build(spec.Executable, spec.Arguments);
        if (!TryCreate(spec, commandLine, spec.CreationFlags, out var pid, out var error)
            && error == ErrorAccessDenied
            && (spec.CreationFlags & DetachedProcessFlags.CreateBreakawayFromJob) != 0
            && !TryCreate(spec, commandLine, spec.CreationFlags & ~DetachedProcessFlags.CreateBreakawayFromJob, out pid, out error))
        {
            throw new InvalidOperationException($"CreateProcessW failed (error {error}).");
        }

        if (pid == 0)
        {
            throw new InvalidOperationException($"CreateProcessW failed (error {error}).");
        }

        return pid;
    }

    private static bool TryCreate(DetachedLaunchSpec spec, string commandLine, uint flags, out int pid, out int error)
    {
        pid = 0;
        error = 0;
        var si = new StartupInfo { Cb = (uint)sizeof(StartupInfo) };
        ProcessInformation pi;
        // CreateProcessW may modify lpCommandLine in place: give it a private, NUL-terminated buffer.
        var buffer = new char[commandLine.Length + 1];
        commandLine.CopyTo(buffer);
        int ok;
        fixed (char* app = spec.Executable)
        fixed (char* cmd = buffer)
        fixed (char* cwd = spec.WorkingDirectory)
        {
            ok = CreateProcessW(app, cmd, 0, 0, 0, flags, 0, cwd, &si, &pi);
        }

        if (ok == 0)
        {
            error = Marshal.GetLastPInvokeError();
            return false;
        }

        _ = CloseHandle(pi.Thread);
        _ = CloseHandle(pi.Process);
        pid = (int)pi.ProcessId;
        return true;
    }

    [LibraryImport("kernel32.dll", SetLastError = true)]
    private static partial int CreateProcessW(
        char* lpApplicationName,
        char* lpCommandLine,
        nint lpProcessAttributes,
        nint lpThreadAttributes,
        int bInheritHandles,
        uint dwCreationFlags,
        nint lpEnvironment,
        char* lpCurrentDirectory,
        StartupInfo* lpStartupInfo,
        ProcessInformation* lpProcessInformation);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    private static partial int CloseHandle(nint hObject);

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo
    {
        public uint Cb;
        public nint Reserved;
        public nint Desktop;
        public nint Title;
        public uint X;
        public uint Y;
        public uint XSize;
        public uint YSize;
        public uint XCountChars;
        public uint YCountChars;
        public uint FillAttribute;
        public uint Flags;
        public ushort ShowWindow;
        public ushort CbReserved2;
        public nint Reserved2;
        public nint StdInput;
        public nint StdOutput;
        public nint StdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInformation
    {
        public nint Process;
        public nint Thread;
        public uint ProcessId;
        public uint ThreadId;
    }
}
