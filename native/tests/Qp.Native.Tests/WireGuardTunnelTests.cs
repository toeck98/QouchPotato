using System.Text.Json;
using Qp.Broker;
using Qp.Common.Broker;
using Qp.Common.Rpc;

namespace Qp.Native.Tests;

public sealed class WireGuardTunnelTests : IDisposable
{
    private readonly TempDir _dir = new();
    private readonly FakePlatform _platform = new();
    private readonly WireGuardTunnelOptions _options;
    private readonly WireGuardTunnelService _service;

    public WireGuardTunnelTests()
    {
        _options = new WireGuardTunnelOptions
        {
            WireGuardExecutable = _dir.Combine("wireguard.exe"),
            ProfileDirectory = _dir.Combine("vpn"),
        };
        File.WriteAllText(_options.WireGuardExecutable, "");
        Directory.CreateDirectory(_options.ProfileDirectory);
        File.WriteAllText(Profile("nordlynx-germany"), "");
        File.WriteAllText(Profile("nordlynx-austria"), "");
        _service = new WireGuardTunnelService(_options, _platform);
    }

    public void Dispose() => _dir.Dispose();

    [Fact]
    public void Connects_reports_and_disconnects()
    {
        Assert.False(_service.Status().Connected);

        var up = _service.Connect("nordlynx-germany");

        Assert.True(up.Connected);
        Assert.Equal("nordlynx-germany", up.Profile);
        Assert.Equal("nordlynx-germany", _service.Status().Profile);
        Assert.False(_service.Disconnect().Connected);
        Assert.False(_service.Status().Connected);
        Assert.Equal(
            [$"/installtunnelservice {Profile("nordlynx-germany")}", "/uninstalltunnelservice nordlynx-germany"],
            _platform.Commands);
    }

    [Fact]
    public void Connecting_twice_changes_nothing()
    {
        _service.Connect("nordlynx-germany");
        _service.Connect("nordlynx-germany");

        Assert.Single(_platform.Commands);
    }

    [Fact]
    public void Switching_removes_the_previous_tunnel_first()
    {
        _service.Connect("nordlynx-germany");
        _service.Connect("nordlynx-austria");

        Assert.Equal("/uninstalltunnelservice nordlynx-germany", _platform.Commands[1]);
        Assert.Equal("nordlynx-austria", _service.Status().Profile);
    }

    [Fact]
    public void Tunnels_from_elsewhere_are_left_alone()
    {
        _platform.Tunnels.Add(new TunnelServiceInfo("office", "\"wireguard.exe\" /tunnelservice \"C:\\work\\office.conf\"", true));

        Assert.False(_service.Status().Connected);
        _service.Connect("nordlynx-germany");
        _service.Disconnect();

        Assert.Equal("office", Assert.Single(_platform.Tunnels).Name);
    }

    [Fact]
    public void A_tunnel_that_does_not_start_is_removed_again()
    {
        _platform.Starts = false;

        var error = Assert.Throws<RpcException>(() => _service.Connect("nordlynx-germany"));

        Assert.Equal(RpcErrorCodes.Failed, error.Code);
        Assert.Empty(_platform.Tunnels);
        Assert.True(_platform.Slept >= _options.StartTimeout);
    }

    [Theory]
    [InlineData(5, "exit code 5")]
    [InlineData(null, "in time")]
    public void Reports_a_failing_wireguard(int? exitCode, string expected)
    {
        _platform.ExitCode = exitCode;

        var error = Assert.Throws<RpcException>(() => _service.Connect("nordlynx-germany"));

        Assert.Equal(RpcErrorCodes.Failed, error.Code);
        Assert.Contains(expected, error.Message, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("nordlynx-france", RpcErrorCodes.Failed)]
    [InlineData("..\\secret", RpcErrorCodes.InvalidParams)]
    [InlineData("a b", RpcErrorCodes.InvalidParams)]
    public void Refuses_unknown_and_invalid_profiles(string profile, string code)
    {
        Assert.Equal(code, Assert.Throws<RpcException>(() => _service.Connect(profile)).Code);
        Assert.Empty(_platform.Commands);
    }

    [Fact]
    public async Task Without_wireguard_the_commands_are_not_offered()
    {
        using var staging = new TempDir();
        var dispatcher = new BrokerCommandDispatcher(
            new DefaultBrokerCommandHandler("test", vpn: _service, firewall: () => new BrokerFirewallStatus { Api = true }),
            new BrokerValidationOptions { UpdateStagingRoot = staging.Path });

        Assert.Equal(
            ["service_status", "vpn_connect", "vpn_disconnect", "vpn_status", "firewall_status"], await CommandsOf(dispatcher));
        var status = await dispatcher.DispatchLineAsync("{\"id\":2,\"command\":\"vpn_connect\",\"profile\":\"nordlynx-germany\"}");
        Assert.True(status.Result!.Value.GetProperty("connected").GetBoolean());
        Assert.Equal("nordlynx-germany", status.Result!.Value.GetProperty("profile").GetString());

        File.Delete(_options.WireGuardExecutable);

        Assert.Equal(["service_status", "firewall_status"], await CommandsOf(dispatcher));
        var refused = await dispatcher.DispatchLineAsync("{\"id\":3,\"command\":\"vpn_status\"}");
        Assert.Equal(RpcErrorCodes.NotSupported, refused.Error?.Code);
    }

    [Fact]
    public void Finds_the_active_firewall_rules_of_the_installer()
    {
        const string Rule = "v2.33|Action=Allow|Active=TRUE|Dir=In|Protocol=6|LPort=8080|Name=QouchPotato Daemon (TCP 8080)|";

        var status = FirewallRules.Evaluate(
        [
            Rule,
            "v2.33|Action=Allow|Active=FALSE|Dir=In|Protocol=17|LPort=5353|Name=QouchPotato mDNS (UDP 5353)|",
        ]);

        Assert.True(status.Api);
        Assert.False(status.Discovery);
        Assert.False(FirewallRules.Evaluate([Rule.Replace("Allow", "Block", StringComparison.Ordinal)]).Api);
    }

    [Fact]
    public void Reads_services_and_rules_from_windows()
    {
        if (!OperatingSystem.IsWindows())
        {
            return;
        }

        // The event log always runs.
        Assert.True(Win32TunnelPlatform.IsRunning("EventLog"));
        Assert.False(Win32TunnelPlatform.IsRunning("QouchPotato-does-not-exist"));
        Assert.DoesNotContain(new Win32TunnelPlatform().ListTunnels(), t => t.Name.Length == 0);
        Assert.NotEmpty(FirewallRules.ReadAll());
    }

    private string Profile(string name) => Path.Combine(_options.ProfileDirectory, name + ".conf");

    private static async Task<string[]> CommandsOf(BrokerCommandDispatcher dispatcher)
    {
        var response = await dispatcher.DispatchLineAsync("{\"id\":1,\"command\":\"service_status\"}");
        return [.. response.Result!.Value.GetProperty("commands").EnumerateArray().Select(c => c.GetString()!)];
    }

    private sealed class FakePlatform : ITunnelPlatform
    {
        public List<TunnelServiceInfo> Tunnels { get; } = [];

        public List<string> Commands { get; } = [];

        public bool Starts { get; set; } = true;

        public int? ExitCode { get; set; } = 0;

        public TimeSpan Slept { get; private set; }

        public IReadOnlyList<TunnelServiceInfo> ListTunnels() => [.. Tunnels];

        public int? RunWireGuard(string executable, IReadOnlyList<string> arguments, TimeSpan timeout)
        {
            Commands.Add(string.Join(' ', arguments));
            if (ExitCode != 0)
            {
                return ExitCode;
            }

            if (arguments[0] == "/installtunnelservice")
            {
                var name = Path.GetFileNameWithoutExtension(arguments[1]);
                Tunnels.Add(new TunnelServiceInfo(name, $"\"{executable}\" /tunnelservice \"{arguments[1]}\"", Starts));
            }
            else
            {
                Tunnels.RemoveAll(t => t.Name == arguments[1]);
            }

            return 0;
        }

        public void Sleep(TimeSpan duration) => Slept += duration;
    }
}
