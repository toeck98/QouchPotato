using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using Microsoft.Win32;
using Qp.Common.Broker;
using Qp.Common.Rpc;
using Qp.Common.Updater;

namespace Qp.Broker;

/// <summary>Handles the <c>vpn_*</c> commands.</summary>
public interface IVpnTunnelService
{
    /// <summary><c>false</c>: WireGuard is not installed, the commands answer <c>not_supported</c>.</summary>
    bool IsSupported { get; }

    BrokerVpnStatus Connect(string profile);

    BrokerVpnStatus Disconnect();

    BrokerVpnStatus Status();
}

/// <summary>A tunnel service of WireGuard for Windows (<c>WireGuardTunnel$&lt;name&gt;</c>).</summary>
public sealed record TunnelServiceInfo(string Name, string ImagePath, bool Running);

/// <summary>What the broker needs from Windows; replaced in tests.</summary>
public interface ITunnelPlatform
{
    IReadOnlyList<TunnelServiceInfo> ListTunnels();

    /// <summary>Runs <c>wireguard.exe</c> without a window; returns its exit code, <c>null</c> after the timeout.</summary>
    int? RunWireGuard(string executable, IReadOnlyList<string> arguments, TimeSpan timeout);

    void Sleep(TimeSpan duration);
}

public sealed class WireGuardTunnelOptions
{
    /// <summary>Fixed path below Program Files, never taken from a request or the user's configuration.</summary>
    public required string WireGuardExecutable { get; init; }

    /// <summary><c>&lt;dataDir&gt;\vpn</c>: only SYSTEM and Administrators may write there.</summary>
    public required string ProfileDirectory { get; init; }

    public TimeSpan CommandTimeout { get; init; } = TimeSpan.FromSeconds(15);

    /// <summary>How long a new tunnel service may take to run.</summary>
    public TimeSpan StartTimeout { get; init; } = TimeSpan.FromSeconds(10);

    public static WireGuardTunnelOptions ForDataDirectory(string dataDirectory) => new()
    {
        WireGuardExecutable = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "WireGuard", "wireguard.exe"),
        ProfileDirectory = Path.Combine(dataDirectory, "vpn"),
    };
}

/// <summary>
/// Installs and removes the tunnel services of the profiles in <see cref="WireGuardTunnelOptions.ProfileDirectory"/>.
/// A request only names a profile; tunnels that were set up elsewhere are neither reported nor touched.
/// </summary>
public sealed class WireGuardTunnelService : IVpnTunnelService
{
    private static readonly TimeSpan PollInterval = TimeSpan.FromMilliseconds(250);

    private readonly WireGuardTunnelOptions _options;
    private readonly ITunnelPlatform _platform;
    private readonly TextWriter _log;
    private readonly Lock _gate = new();

    public WireGuardTunnelService(WireGuardTunnelOptions options, ITunnelPlatform platform, TextWriter? log = null)
    {
        ArgumentNullException.ThrowIfNull(options);
        ArgumentNullException.ThrowIfNull(platform);
        _options = options;
        _platform = platform;
        _log = log ?? TextWriter.Null;
    }

    public bool IsSupported => File.Exists(_options.WireGuardExecutable);

    public BrokerVpnStatus Connect(string profile)
    {
        if (!BrokerRequestValidator.IsValidProfileName(profile))
        {
            throw RpcException.InvalidParams("Invalid VPN profile name.");
        }

        lock (_gate)
        {
            RequireWireGuard();
            var config = Path.Combine(_options.ProfileDirectory, profile + ".conf");
            var file = new FileInfo(config);
            if (!file.Exists || file.Attributes.HasFlag(FileAttributes.ReparsePoint))
            {
                throw new RpcException(RpcErrorCodes.Failed, $"VPN profile {profile}.conf not found in {_options.ProfileDirectory}.");
            }

            var own = OwnTunnels();
            if (own.Any(t => t.Running && IsNamed(t, profile)))
            {
                return Up(profile);
            }

            // Two tunnels at once would compete for the default route.
            foreach (var tunnel in own)
            {
                Remove(tunnel.Name);
            }

            Run("/installtunnelservice", config);
            for (var waited = TimeSpan.Zero; ; waited += PollInterval)
            {
                if (OwnTunnels().Any(t => t.Running && IsNamed(t, profile)))
                {
                    _log.WriteLine($"[qp-broker] VPN tunnel {profile} is up");
                    return Up(profile);
                }

                if (waited >= _options.StartTimeout)
                {
                    break;
                }

                _platform.Sleep(PollInterval);
            }

            // A tunnel that comes up later on its own would contradict the error.
            if (OwnTunnels().Any(t => IsNamed(t, profile)))
            {
                Remove(profile);
            }

            throw new RpcException(RpcErrorCodes.Failed, $"VPN tunnel {profile} did not start; check the profile.");
        }
    }

    public BrokerVpnStatus Disconnect()
    {
        lock (_gate)
        {
            RequireWireGuard();
            foreach (var tunnel in OwnTunnels())
            {
                Remove(tunnel.Name);
            }

            return new BrokerVpnStatus();
        }
    }

    public BrokerVpnStatus Status()
    {
        lock (_gate)
        {
            RequireWireGuard();
            return OwnTunnels().FirstOrDefault(t => t.Running) is { } tunnel ? Up(tunnel.Name) : new BrokerVpnStatus();
        }
    }

    private static BrokerVpnStatus Up(string profile) => new() { Connected = true, Profile = profile };

    private static bool IsNamed(TunnelServiceInfo tunnel, string profile) =>
        tunnel.Name.Equals(profile, StringComparison.OrdinalIgnoreCase);

    /// <summary>The service command line names the profile file it was installed from.</summary>
    private List<TunnelServiceInfo> OwnTunnels() =>
    [
        .. _platform.ListTunnels().Where(t =>
            BrokerRequestValidator.IsValidProfileName(t.Name)
            && t.ImagePath.TrimEnd().TrimEnd('"').EndsWith(
                Path.Combine(_options.ProfileDirectory, t.Name + ".conf"), StringComparison.OrdinalIgnoreCase)),
    ];

    private void RequireWireGuard()
    {
        if (!IsSupported)
        {
            throw RpcException.NotSupported("WireGuard for Windows is not installed.");
        }
    }

    private void Remove(string name)
    {
        Run("/uninstalltunnelservice", name);
        _log.WriteLine($"[qp-broker] VPN tunnel {name} removed");
    }

    private void Run(string command, string argument)
    {
        int? exitCode;
        try
        {
            exitCode = _platform.RunWireGuard(_options.WireGuardExecutable, [command, argument], _options.CommandTimeout);
        }
        catch (Exception ex) when (ex is Win32Exception or InvalidOperationException)
        {
            throw new RpcException(RpcErrorCodes.Failed, $"wireguard.exe could not be started: {ex.Message}");
        }

        if (exitCode != 0)
        {
            var reason = exitCode is null ? "did not finish in time" : $"failed with exit code {exitCode}";
            throw new RpcException(RpcErrorCodes.Failed, $"wireguard.exe {command} {reason}.");
        }
    }
}

[SupportedOSPlatform("windows")]
public sealed unsafe partial class Win32TunnelPlatform : ITunnelPlatform
{
    private const string ServicesKey = @"SYSTEM\CurrentControlSet\Services";
    private const string TunnelPrefix = "WireGuardTunnel$";
    private const uint ScManagerConnect = 0x0001;
    private const uint ServiceQueryStatus = 0x0004;
    private const uint ServiceRunning = 4;

    public IReadOnlyList<TunnelServiceInfo> ListTunnels()
    {
        var tunnels = new List<TunnelServiceInfo>();
        using var services = Registry.LocalMachine.OpenSubKey(ServicesKey);
        foreach (var name in services?.GetSubKeyNames() ?? [])
        {
            if (!name.StartsWith(TunnelPrefix, StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            using var service = services!.OpenSubKey(name);
            if (service?.GetValue("ImagePath") is string imagePath)
            {
                tunnels.Add(new TunnelServiceInfo(name[TunnelPrefix.Length..], imagePath, IsRunning(name)));
            }
        }

        return tunnels;
    }

    public int? RunWireGuard(string executable, IReadOnlyList<string> arguments, TimeSpan timeout)
    {
        var start = new ProcessStartInfo(executable)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            WorkingDirectory = Path.GetDirectoryName(executable) ?? "",
        };
        foreach (var argument in arguments)
        {
            start.ArgumentList.Add(argument);
        }

        using var process = Process.Start(start) ?? throw new InvalidOperationException("no process was started");
        return process.WaitForExit(timeout) ? process.ExitCode : null;
    }

    public void Sleep(TimeSpan duration) => Thread.Sleep(duration);

    /// <summary><c>false</c> as well for a service that does not exist.</summary>
    public static bool IsRunning(string serviceName)
    {
        var manager = OpenSCManagerW(null, null, ScManagerConnect);
        if (manager == 0)
        {
            return false;
        }

        try
        {
            var service = OpenServiceW(manager, serviceName, ServiceQueryStatus);
            if (service == 0)
            {
                return false;
            }

            try
            {
                ServiceStatus status;
                return QueryServiceStatus(service, &status) != 0 && status.CurrentState == ServiceRunning;
            }
            finally
            {
                _ = CloseServiceHandle(service);
            }
        }
        finally
        {
            _ = CloseServiceHandle(manager);
        }
    }

    [LibraryImport("advapi32.dll", StringMarshalling = StringMarshalling.Utf16)]
    private static partial nint OpenSCManagerW(string? machineName, string? databaseName, uint desiredAccess);

    [LibraryImport("advapi32.dll", StringMarshalling = StringMarshalling.Utf16)]
    private static partial nint OpenServiceW(nint manager, string serviceName, uint desiredAccess);

    [LibraryImport("advapi32.dll")]
    private static partial int QueryServiceStatus(nint service, ServiceStatus* status);

    [LibraryImport("advapi32.dll")]
    private static partial int CloseServiceHandle(nint handle);

    [StructLayout(LayoutKind.Sequential)]
    private struct ServiceStatus
    {
        public uint ServiceType;
        public uint CurrentState;
        public uint ControlsAccepted;
        public uint Win32ExitCode;
        public uint ServiceSpecificExitCode;
        public uint CheckPoint;
        public uint WaitHint;
    }
}
