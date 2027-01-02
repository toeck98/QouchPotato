using System.Diagnostics;
using System.Reflection;
using System.Text;
using System.Text.Json;
using Qp.Common.Broker;
using Qp.Common.Json;
using Qp.Common.Rpc;

namespace Qp.Broker;

/// <summary>
/// Executes validated broker commands. Implementations receive <see cref="ValidatedBrokerCommand"/> only – the
/// raw request never reaches them – and must not start shells (<c>cmd.exe</c>, <c>powershell.exe</c>, …).
/// </summary>
public interface IBrokerCommandHandler
{
    Task<JsonElement> HandleAsync(ValidatedBrokerCommand command, CancellationToken cancellationToken);
}

/// <summary>
/// Default handler: <c>service_status</c> reports the broker itself, everything else is delegated to one service per
/// privilege. A command without its service answers <c>not_supported</c> and is missing from the reported commands.
/// Nothing here can execute an arbitrary program.
/// </summary>
public sealed class DefaultBrokerCommandHandler : IBrokerCommandHandler
{
    private readonly Stopwatch _uptime = Stopwatch.StartNew();
    private readonly string _mode;
    private readonly IUpdateApplyService? _updates;
    private readonly IVpnTunnelService? _vpn;
    private readonly IFirewallRuleService? _firewall;

    public DefaultBrokerCommandHandler(
        string mode = "console",
        IUpdateApplyService? updates = null,
        IVpnTunnelService? vpn = null,
        IFirewallRuleService? firewall = null)
    {
        _mode = mode;
        _updates = updates;
        _vpn = vpn;
        _firewall = firewall;
    }

    public static string Version { get; } =
        typeof(DefaultBrokerCommandHandler).Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()
            ?.InformationalVersion.Split('+')[0]
        ?? "0.0.0";

    public Task<JsonElement> HandleAsync(ValidatedBrokerCommand command, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(command);
        return Task.FromResult(command.Kind switch
        {
            BrokerCommandKind.ServiceStatus => JsonSerializer.SerializeToElement(
                new BrokerServiceStatus
                {
                    Service = BrokerServer.ServiceName,
                    Version = Version,
                    Mode = _mode,
                    UptimeSeconds = (long)_uptime.Elapsed.TotalSeconds,
                    Commands = SupportedCommands(),
                },
                QpJsonContext.Default.BrokerServiceStatus),
            BrokerCommandKind.UpdateApply when _updates is not null
                && command.Version is { } version && command.Pid is { } pid => JsonSerializer.SerializeToElement(
                    _updates.Apply(version, pid), QpJsonContext.Default.BrokerUpdateApplyResult),
            BrokerCommandKind.VpnConnect when _vpn is not null && command.Profile is { } profile => Vpn(_vpn.Connect(profile)),
            BrokerCommandKind.VpnDisconnect when _vpn is not null => Vpn(_vpn.Disconnect()),
            BrokerCommandKind.VpnStatus when _vpn is not null => Vpn(_vpn.Status()),
            BrokerCommandKind.FirewallStatus when _firewall is not null && command.Ports is { } ports =>
                Firewall(_firewall.Status(ports)),
            BrokerCommandKind.FirewallAllowLan when _firewall is not null && command.Ports is { } ports =>
                Firewall(_firewall.AllowLan(ports)),
            _ => throw RpcException.NotSupported(
                $"Broker command '{BrokerCommands.ToWire(command.Kind)}' is not available."),
        });
    }

    private static JsonElement Vpn(BrokerVpnStatus status) =>
        JsonSerializer.SerializeToElement(status, QpJsonContext.Default.BrokerVpnStatus);

    private static JsonElement Firewall(BrokerFirewallStatus status) =>
        JsonSerializer.SerializeToElement(status, QpJsonContext.Default.BrokerFirewallStatus);

    private List<string> SupportedCommands()
    {
        List<string> commands = [BrokerCommands.ServiceStatus];
        if (_vpn is { IsSupported: true })
        {
            commands.AddRange([BrokerCommands.VpnConnect, BrokerCommands.VpnDisconnect, BrokerCommands.VpnStatus]);
        }

        if (_firewall is not null)
        {
            commands.AddRange([BrokerCommands.FirewallStatus, BrokerCommands.FirewallAllowLan]);
        }

        if (_updates is not null)
        {
            commands.Add(BrokerCommands.UpdateApply);
        }

        return commands;
    }
}

/// <summary>
/// Strict request pipeline: size limit → JSON (unknown properties rejected) → <see cref="BrokerRequestValidator"/>
/// (typed allowlist, per-command fields, profile-name regex, staging-root path checks) → handler.
/// Every request goes through <see cref="DispatchLineAsync"/>; there is no other entry point.
/// </summary>
public sealed class BrokerCommandDispatcher
{
    private readonly IBrokerCommandHandler _handler;
    private readonly BrokerValidationOptions _options;
    private readonly TextWriter _log;

    public BrokerCommandDispatcher(IBrokerCommandHandler handler, BrokerValidationOptions options, TextWriter? log = null)
    {
        ArgumentNullException.ThrowIfNull(handler);
        ArgumentNullException.ThrowIfNull(options);
        _handler = handler;
        _options = options;
        _log = log ?? TextWriter.Null;
    }

    public async Task<BrokerResponse> DispatchLineAsync(string line, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(line);
        if (Encoding.UTF8.GetByteCount(line) > BrokerRequestValidator.MaxRequestBytes)
        {
            return Fail(null, RpcErrorCodes.RequestTooLarge, $"Request exceeds {BrokerRequestValidator.MaxRequestBytes} bytes.");
        }

        BrokerRequest? request;
        try
        {
            request = JsonSerializer.Deserialize(line, QpJsonContext.Default.BrokerRequest);
        }
        catch (JsonException ex)
        {
            return Fail(null, RpcErrorCodes.ParseError, $"Invalid broker request: {ex.Message}");
        }

        var validation = BrokerRequestValidator.Validate(request, _options);
        if (!validation.IsValid)
        {
            var error = validation.Error!;
            _log.WriteLine($"[qp-broker] rejected request id={request?.Id}: {error.Code} {error.Message}");
            return Fail(request?.Id, error.Code, error.Message);
        }

        var command = validation.Command!;
        try
        {
            var result = await _handler.HandleAsync(command, cancellationToken).ConfigureAwait(false);
            return new BrokerResponse { Id = command.Id, Ok = true, Result = result };
        }
        catch (RpcException ex)
        {
            return Fail(command.Id, ex.Code, ex.Message);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            _log.WriteLine($"[qp-broker] handler failed for {BrokerCommands.ToWire(command.Kind)}: {ex}");
            return Fail(command.Id, RpcErrorCodes.InternalError, "Broker command failed.");
        }
    }

    private static BrokerResponse Fail(long? id, string code, string message) =>
        new() { Id = id, Ok = false, Error = new RpcError { Code = code, Message = message } };
}
