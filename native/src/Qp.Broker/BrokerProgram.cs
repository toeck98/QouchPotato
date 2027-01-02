using System.Runtime.Versioning;
using System.Security.Principal;
using Qp.Common.Broker;

namespace Qp.Broker;

/// <summary>
/// Entry point of <c>qp-broker</c>. Usage:
/// <code>
/// qp-broker --version
/// qp-broker [--console] [--allow-sid S-1-5-21-…]   named pipe broker in the foreground (Windows)
/// qp-broker --service [--allow-sid S-1-5-21-…]     run under the Service Control Manager (Windows)
/// </code>
/// </summary>
public static class BrokerProgram
{
    public static async Task<int> RunAsync(string[] args)
    {
        ArgumentNullException.ThrowIfNull(args);
        var service = false;
        string? allowSid = null;
        for (var i = 0; i < args.Length; i++)
        {
            switch (args[i])
            {
                case "--version":
                    Console.Out.WriteLine(DefaultBrokerCommandHandler.Version);
                    return 0;
                case "--console":
                    service = false;
                    break;
                case "--service":
                    service = true;
                    break;
                case "--allow-sid" when i + 1 < args.Length:
                    allowSid = args[++i];
                    break;
                default:
                    await Console.Error.WriteLineAsync($"[qp-broker] unknown or incomplete argument: {args[i]}").ConfigureAwait(false);
                    return 2;
            }
        }

        if (OperatingSystem.IsWindows())
        {
            return await RunWindowsAsync(service, allowSid).ConfigureAwait(false);
        }

        await Console.Error.WriteLineAsync("[qp-broker] the named pipe broker requires Windows.").ConfigureAwait(false);
        return 3;
    }

    [SupportedOSPlatform("windows")]
    private static async Task<int> RunWindowsAsync(bool service, string? allowSid)
    {
        SecurityIdentifier clientSid;
        try
        {
            clientSid = allowSid is not null
                ? new SecurityIdentifier(allowSid)
                : service
                    ? NamedPipeBrokerTransport.InteractiveSid()
                    : NamedPipeBrokerTransport.CurrentUserSid();
        }
        catch (ArgumentException ex)
        {
            await Console.Error.WriteLineAsync($"[qp-broker] invalid --allow-sid: {ex.Message}").ConfigureAwait(false);
            return 2;
        }

        // update_apply: {app}\bin\qp-updater.exe is copied into <dataDir>\updates\run\<guid>\ and started detached.
        var updateLayout = UpdateRunLauncher.OptionsForInstalledBroker(AppContext.BaseDirectory);
        var updates = new UpdateRunLauncher(updateLayout, new Win32DetachedProcessStarter(), log: Console.Error);
        // <dataDir>\updates and <dataDir>\vpn: both only writable by SYSTEM and Administrators.
        var dataDirectory = Path.GetDirectoryName(updateLayout.StagingRoot)!;
        var vpn = new WireGuardTunnelService(
            WireGuardTunnelOptions.ForDataDirectory(dataDirectory), new Win32TunnelPlatform(), Console.Error);
        // The daemon runs in the shipped node.exe; only that program is opened for the LAN.
        var firewall = new FirewallRuleService(
            Path.Combine(updateLayout.AppDirectory, "node.exe"), new Win32FirewallPlatform(), Console.Error);
        var dispatcher = new BrokerCommandDispatcher(
            new DefaultBrokerCommandHandler(service ? "service" : "console", updates, vpn, firewall),
            new BrokerValidationOptions { UpdateStagingRoot = updateLayout.StagingRoot },
            Console.Error);
        var host = new PipeBrokerHost(clientSid, dispatcher);

        if (service)
        {
            var code = WindowsServiceHost.Run(BrokerServer.ServiceName, host.RunAsync);
            if (code == WindowsServiceHost.ErrorFailedServiceControllerConnect)
            {
                await Console.Error.WriteLineAsync("[qp-broker] --service must be started by the Service Control Manager.").ConfigureAwait(false);
            }

            return code;
        }

        using var cts = new CancellationTokenSource();
        Console.CancelKeyPress += (_, e) =>
        {
            e.Cancel = true;
            cts.Cancel();
        };
        await host.RunAsync(cts.Token).ConfigureAwait(false);
        return 0;
    }

    [SupportedOSPlatform("windows")]
    private sealed class PipeBrokerHost(SecurityIdentifier clientSid, BrokerCommandDispatcher dispatcher)
    {
        public async Task RunAsync(CancellationToken cancellationToken)
        {
            await using var transport = new NamedPipeBrokerTransport(clientSid);
            var server = new BrokerServer(transport, dispatcher, Console.Error);
            await Console.Error.WriteLineAsync($@"[qp-broker] listening on \\.\pipe\{BrokerServer.PipeName}").ConfigureAwait(false);
            await server.RunAsync(cancellationToken).ConfigureAwait(false);
        }
    }
}
