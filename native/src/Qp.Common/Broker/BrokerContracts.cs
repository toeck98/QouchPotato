using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using Qp.Common.Rpc;
using Qp.Common.Updater;

namespace Qp.Common.Broker;

/// <summary>
/// The complete set of operations the privileged broker accepts. There is deliberately no free-form command,
/// executable or shell string anywhere in the broker protocol.
/// </summary>
public enum BrokerCommandKind
{
    VpnConnect,
    VpnDisconnect,
    VpnStatus,
    FirewallStatus,
    FirewallAllowLan,
    ServiceStatus,
    UpdateApply,
}

/// <summary>Wire names (<c>"vpn_connect"</c>, …) for <see cref="BrokerCommandKind"/>; exact, case-sensitive.</summary>
public static class BrokerCommands
{
    public const string VpnConnect = "vpn_connect";
    public const string VpnDisconnect = "vpn_disconnect";
    public const string VpnStatus = "vpn_status";
    public const string FirewallStatus = "firewall_status";
    public const string FirewallAllowLan = "firewall_allow_lan";
    public const string ServiceStatus = "service_status";
    public const string UpdateApply = "update_apply";

    public static IReadOnlyList<string> All { get; } =
        [VpnConnect, VpnDisconnect, VpnStatus, FirewallStatus, FirewallAllowLan, ServiceStatus, UpdateApply];

    public static bool TryParse(string? wire, out BrokerCommandKind kind)
    {
        switch (wire)
        {
            case VpnConnect:
                kind = BrokerCommandKind.VpnConnect;
                return true;
            case VpnDisconnect:
                kind = BrokerCommandKind.VpnDisconnect;
                return true;
            case VpnStatus:
                kind = BrokerCommandKind.VpnStatus;
                return true;
            case FirewallStatus:
                kind = BrokerCommandKind.FirewallStatus;
                return true;
            case FirewallAllowLan:
                kind = BrokerCommandKind.FirewallAllowLan;
                return true;
            case ServiceStatus:
                kind = BrokerCommandKind.ServiceStatus;
                return true;
            case UpdateApply:
                kind = BrokerCommandKind.UpdateApply;
                return true;
            default:
                kind = default;
                return false;
        }
    }

    public static string ToWire(BrokerCommandKind kind) => kind switch
    {
        BrokerCommandKind.VpnConnect => VpnConnect,
        BrokerCommandKind.VpnDisconnect => VpnDisconnect,
        BrokerCommandKind.VpnStatus => VpnStatus,
        BrokerCommandKind.FirewallStatus => FirewallStatus,
        BrokerCommandKind.FirewallAllowLan => FirewallAllowLan,
        BrokerCommandKind.ServiceStatus => ServiceStatus,
        BrokerCommandKind.UpdateApply => UpdateApply,
        _ => throw new ArgumentOutOfRangeException(nameof(kind)),
    };
}

/// <summary>
/// Broker request line. Unknown JSON properties are rejected during deserialisation, and
/// <see cref="BrokerRequestValidator"/> rejects fields that do not belong to the given command.
/// </summary>
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed class BrokerRequest
{
    public long? Id { get; set; }

    public string? Command { get; set; }

    /// <summary><c>vpn_connect</c> only: tunnel/profile name (see <see cref="BrokerRequestValidator.IsValidProfileName"/>).</summary>
    public string? Profile { get; set; }

    /// <summary>
    /// <c>update_apply</c> only: release version to install (<c>MAJOR.MINOR.PATCH</c>, see
    /// <see cref="Qp.Common.Updater.UpdateVersionFormat"/>). The broker never accepts a path or URL: the updater
    /// resolves the installer from the fixed release repository itself.
    /// </summary>
    public string? Version { get; set; }

    /// <summary><c>update_apply</c> only: PID of the daemon the updater waits for (it is never terminated).</summary>
    public long? Pid { get; set; }

    /// <summary>
    /// <c>firewall_allow_lan</c> (required) and <c>firewall_status</c> (default 8080): TCP port of the daemon.
    /// Names, program, profiles and remote addresses of the rules are fixed in the broker.
    /// </summary>
    public long? Port { get; set; }

    /// <summary><c>firewall_*</c> only: TCP port of the HTTPS listener, if it is enabled.</summary>
    public long? TlsPort { get; set; }
}

/// <summary>Result of <c>update_apply</c>: the updater was copied into protected staging and started detached.</summary>
public sealed class BrokerUpdateApplyResult
{
    public bool Accepted { get; set; }

    /// <summary>Run id (<c>updates\run\&lt;runId&gt;\qp-updater.exe</c>, GUID "N" format).</summary>
    public string RunId { get; set; } = "";

    /// <summary>PID of the detached <c>qp-updater</c> process.</summary>
    public int UpdaterPid { get; set; }
}

/// <summary>Result of <c>vpn_connect</c>, <c>vpn_disconnect</c> and <c>vpn_status</c>.</summary>
public sealed class BrokerVpnStatus
{
    public bool Connected { get; set; }

    /// <summary>Profile of the running tunnel.</summary>
    public string? Profile { get; set; }
}

/// <summary>TCP ports of the daemon for the <c>firewall_*</c> commands, already validated.</summary>
public sealed record BrokerFirewallPorts(int Port, int? TlsPort = null)
{
    public const int DefaultPort = 8080;

    public IReadOnlyList<int> Tcp { get; } = TlsPort is { } tls && tls != Port ? [Port, tls] : [Port];
}

/// <summary>Result of <c>firewall_status</c> and <c>firewall_allow_lan</c>: what other devices in the LAN can reach.</summary>
public sealed class BrokerFirewallStatus
{
    /// <summary>All TCP ports of the daemon: phone and Home Assistant.</summary>
    public bool Api { get; set; }

    /// <summary>UDP 5353: Home Assistant finds the appliance by itself.</summary>
    public bool Discovery { get; set; }

    /// <summary>A block rule for the daemon is active; it wins over every allow rule.</summary>
    public bool Blocked { get; set; }
}

public sealed class BrokerResponse
{
    public long? Id { get; set; }

    public bool Ok { get; set; }

    public JsonElement? Result { get; set; }

    public RpcError? Error { get; set; }
}

/// <summary>Result of <c>service_status</c>.</summary>
public sealed class BrokerServiceStatus
{
    public string Service { get; set; } = "";

    public string Version { get; set; } = "";

    public string Mode { get; set; } = "";

    public long UptimeSeconds { get; set; }

    /// <summary>Commands that work on this computer, not everything the protocol knows.</summary>
    public IReadOnlyList<string> Commands { get; set; } = [];
}

/// <summary>A request that passed <see cref="BrokerRequestValidator"/>; handlers only ever see this type.</summary>
public sealed record ValidatedBrokerCommand(
    long Id,
    BrokerCommandKind Kind,
    string? Profile = null,
    string? Version = null,
    int? Pid = null,
    BrokerFirewallPorts? Ports = null);

public sealed class BrokerValidationOptions
{
    /// <summary>
    /// Protected update directory (<c>&lt;dataDir&gt;\updates</c>, writable by SYSTEM/Administrators only). The
    /// update run launcher copies <c>qp-updater.exe</c> into <c>run\&lt;guid&gt;\</c> below it.
    /// </summary>
    public required string UpdateStagingRoot { get; init; }

    /// <summary>Default: <c>%ProgramData%\QouchPotato\updates</c>.</summary>
    public static BrokerValidationOptions CreateDefault() => new()
    {
        UpdateStagingRoot = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),
            "QouchPotato",
            "updates"),
    };
}

public readonly record struct BrokerValidationResult(ValidatedBrokerCommand? Command, RpcError? Error)
{
    public bool IsValid => Command is not null;

    public static BrokerValidationResult Fail(string code, string message) =>
        new(null, new RpcError { Code = code, Message = message });
}

/// <summary>Strict, allowlist-based validation of <see cref="BrokerRequest"/>s.</summary>
public static partial class BrokerRequestValidator
{
    /// <summary>Maximum size of one request line (16 KiB).</summary>
    public const int MaxRequestBytes = 16 * 1024;

    public const int MaxPathLength = 1024;

    /// <summary>
    /// Letters, digits, <c>_</c> and <c>-</c>; starts with a letter or digit; 1–64 chars. <c>\z</c> (not <c>$</c>)
    /// so a trailing newline can never sneak through.
    /// </summary>
    [GeneratedRegex(@"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\z", RegexOptions.CultureInvariant)]
    private static partial Regex ProfileNameRegex();

    public static bool IsValidProfileName(string? name) => name is not null && ProfileNameRegex().IsMatch(name);

    public static BrokerValidationResult Validate(BrokerRequest? request, BrokerValidationOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        if (request is null)
        {
            return BrokerValidationResult.Fail(RpcErrorCodes.InvalidRequest, "Request must be a JSON object.");
        }

        if (request.Id is not { } id || id < 0)
        {
            return BrokerValidationResult.Fail(RpcErrorCodes.InvalidRequest, "Request needs a non-negative numeric \"id\".");
        }

        if (!BrokerCommands.TryParse(request.Command, out var kind))
        {
            return BrokerValidationResult.Fail(RpcErrorCodes.MethodNotFound, "Unknown or missing broker command.");
        }

        if ((request.Port is not null || request.TlsPort is not null)
            && kind is not (BrokerCommandKind.FirewallStatus or BrokerCommandKind.FirewallAllowLan))
        {
            return UnexpectedFields(kind);
        }

        switch (kind)
        {
            case BrokerCommandKind.VpnConnect:
                if (request.Version is not null || request.Pid is not null)
                {
                    return UnexpectedFields(kind);
                }

                if (!IsValidProfileName(request.Profile))
                {
                    return BrokerValidationResult.Fail(
                        RpcErrorCodes.InvalidParams,
                        "Invalid VPN profile name (allowed: A-Z a-z 0-9 _ -, max 64 chars).");
                }

                return new BrokerValidationResult(new ValidatedBrokerCommand(id, kind, Profile: request.Profile), null);

            case BrokerCommandKind.UpdateApply:
                if (request.Profile is not null)
                {
                    return UnexpectedFields(kind);
                }

                if (!UpdateVersionFormat.IsValid(request.Version))
                {
                    return BrokerValidationResult.Fail(
                        RpcErrorCodes.InvalidParams,
                        "version must be MAJOR.MINOR.PATCH (digits only, no 'v', no pre-release).");
                }

                if (request.Pid is not { } pid || pid < 1 || pid > int.MaxValue)
                {
                    return BrokerValidationResult.Fail(RpcErrorCodes.InvalidParams, "pid must be a positive integer.");
                }

                return new BrokerValidationResult(
                    new ValidatedBrokerCommand(id, kind, Version: request.Version, Pid: (int)pid),
                    null);

            case BrokerCommandKind.FirewallStatus or BrokerCommandKind.FirewallAllowLan:
                if (request.Profile is not null || request.Version is not null || request.Pid is not null)
                {
                    return UnexpectedFields(kind);
                }

                var port = request.Port ?? (kind is BrokerCommandKind.FirewallStatus ? BrokerFirewallPorts.DefaultPort : null);
                if (port is not (>= 1 and <= 65535) || request.TlsPort is not (null or (>= 1 and <= 65535)))
                {
                    return BrokerValidationResult.Fail(RpcErrorCodes.InvalidParams, "port and tlsPort must be between 1 and 65535.");
                }

                return new BrokerValidationResult(
                    new ValidatedBrokerCommand(id, kind, Ports: new BrokerFirewallPorts((int)port, (int?)request.TlsPort)),
                    null);

            default:
                if (request.Profile is not null || request.Version is not null || request.Pid is not null)
                {
                    return UnexpectedFields(kind);
                }

                return new BrokerValidationResult(new ValidatedBrokerCommand(id, kind), null);
        }
    }

    /// <summary>
    /// Absolute, local (no UNC / device paths), already normalised (no <c>.</c>/<c>..</c> segments), no alternate
    /// data streams and located strictly inside <paramref name="stagingRoot"/>. The update run launcher checks the
    /// path it copies <c>qp-updater.exe</c> to with this before anything is written.
    /// </summary>
    public static bool IsSafeStagingPath(string? path, string stagingRoot, out string? error)
    {
        error = null;
        if (string.IsNullOrEmpty(path) || path.Length > MaxPathLength)
        {
            error = "path is empty or too long.";
            return false;
        }

        foreach (var c in path)
        {
            if (char.IsControl(c) || c is '"' or '*' or '?' or '<' or '>' or '|')
            {
                error = "path contains forbidden characters.";
                return false;
            }
        }

        if (path.StartsWith(@"\\", StringComparison.Ordinal) || path.StartsWith("//", StringComparison.Ordinal))
        {
            error = "UNC and device paths are not allowed.";
            return false;
        }

        var colon = path.IndexOf(':', StringComparison.Ordinal);
        var allowedColon = OperatingSystem.IsWindows() && path.Length > 2 && char.IsAsciiLetter(path[0]) && colon == 1
            && (path[2] == '\\' || path[2] == '/');
        if (colon >= 0 && (!allowedColon || path.IndexOf(':', 2) >= 0))
        {
            error = "drive-relative paths and alternate data streams are not allowed.";
            return false;
        }

        if (!Path.IsPathFullyQualified(path))
        {
            error = "path must be absolute.";
            return false;
        }

        var comparison = OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
        if (!string.Equals(Path.GetFullPath(path), path, comparison))
        {
            error = "path must be normalised (no '.' or '..' segments).";
            return false;
        }

        var root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(stagingRoot)) + Path.DirectorySeparatorChar;
        if (!path.StartsWith(root, comparison))
        {
            error = "path is outside the update staging directory.";
            return false;
        }

        return true;
    }

    private static BrokerValidationResult UnexpectedFields(BrokerCommandKind kind) =>
        BrokerValidationResult.Fail(
            RpcErrorCodes.InvalidParams,
            $"Unexpected fields for command '{BrokerCommands.ToWire(kind)}'.");
}
