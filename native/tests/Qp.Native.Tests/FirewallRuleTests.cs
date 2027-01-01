using Qp.Broker;
using Qp.Common.Broker;
using Qp.Common.Rpc;

namespace Qp.Native.Tests;

public sealed class FirewallRuleTests : IDisposable
{
    private static readonly BrokerFirewallPorts Http = new(8080);
    private static readonly BrokerFirewallPorts Https = new(8080, 8443);

    private readonly TempDir _dir = new();
    private readonly string _node;
    private readonly FakePlatform _platform = new();
    private readonly FirewallRuleService _service;

    public FirewallRuleTests()
    {
        _node = _dir.Combine("node.exe");
        File.WriteAllText(_node, "");
        _service = new FirewallRuleService(_node, _platform);
    }

    public void Dispose() => _dir.Dispose();

    private string Rule(string action = "Allow", string fields = "Protocol=6|Profile=Domain|Profile=Private|LPort=8080", string? app = null) =>
        $"v2.33|Action={action}|Active=TRUE|Dir=In|{fields}|RA4=LocalSubnet|App={app ?? _node}|Name=some rule|";

    private bool Open(BrokerFirewallPorts ports, params string[] rules) => FirewallRules.Evaluate(rules, _node, ports).Api;

    [Fact]
    public void Recognises_rules_that_open_the_daemon()
    {
        Assert.True(Open(Http, Rule()));
        Assert.True(Open(Http, Rule(app: _node.ToUpperInvariant())));
        Assert.True(Open(Http, Rule(fields: "Protocol=6|LPort2_10=8000-8100")));
        Assert.True(Open(Http, Rule(fields: "Profile=Private")));
        Assert.True(Open(Https, Rule(fields: "Protocol=6|LPort=8080|LPort=8443")));
        Assert.True(Open(Https, Rule(), Rule(fields: "Protocol=6|LPort=8443")));
        Assert.True(Open(Http, "v2.33|Action=Allow|Active=TRUE|Dir=In|Protocol=6|LPort=8080|Name=by hand|"));
    }

    [Fact]
    public void Ignores_rules_that_do_not_open_it()
    {
        Assert.False(Open(Http));
        Assert.False(Open(Https, Rule()));
        Assert.False(Open(Http, Rule().Replace("Active=TRUE", "Active=FALSE", StringComparison.Ordinal)));
        Assert.False(Open(Http, Rule().Replace("Dir=In", "Dir=Out", StringComparison.Ordinal)));
        Assert.False(Open(Http, Rule(app: @"C:\other\node.exe")));
        Assert.False(Open(Http, Rule(fields: "Protocol=17|LPort=8080")));
        Assert.False(Open(Http, Rule(fields: "Protocol=6|LPort=80")));
        Assert.False(Open(Http, Rule(fields: "Protocol=6|Profile=Public|LPort=8080")));
        Assert.False(Open(Http, Rule(fields: "Protocol=6|LPort=8080|Svc=iphlpsvc")));
    }

    [Fact]
    public void A_block_rule_wins()
    {
        var status = FirewallRules.Evaluate([Rule(), Rule("Block", "Protocol=6|Profile=Private")], _node, Http);

        Assert.False(status.Api);
        Assert.True(status.Blocked);
        Assert.True(Open(Http, Rule(), Rule("Block", "Protocol=6|Profile=Public")));
        Assert.True(Open(Http, Rule(), Rule("Block", "Protocol=6", @"C:\other\node.exe")));
    }

    [Fact]
    public void Adds_both_rules_for_the_local_subnet_only()
    {
        var status = _service.AllowLan(Https);

        Assert.True(status.Api);
        Assert.True(status.Discovery);
        var added = _platform.Commands.Where(c => c.Contains("add")).ToList();
        Assert.Equal(2, added.Count);
        Assert.Contains("name=QouchPotato Daemon (TCP 8080)", added[0]);
        Assert.Contains("localport=8080,8443", added[0]);
        Assert.Contains("name=QouchPotato mDNS (UDP 5353)", added[1]);
        Assert.Contains("localport=5353", added[1]);
        Assert.All(added, a =>
        {
            Assert.Contains("profile=private,domain", a);
            Assert.Contains("remoteip=localsubnet", a);
            Assert.Contains("program=" + _node, a);
        });
    }

    [Fact]
    public void Changes_nothing_if_the_rules_exist()
    {
        _service.AllowLan(Http);
        _platform.Commands.Clear();

        Assert.True(_service.AllowLan(Http).Api);
        Assert.Empty(_platform.Commands);
    }

    [Fact]
    public void Another_port_replaces_the_rule()
    {
        _service.AllowLan(Http);

        Assert.False(_service.Status(new BrokerFirewallPorts(9090)).Api);
        Assert.True(_service.AllowLan(new BrokerFirewallPorts(9090)).Api);
        Assert.Equal(2, _platform.Rules.Count);
    }

    [Fact]
    public void Removes_only_the_block_rules_windows_created_by_itself()
    {
        var auto = Rule("Block", "Protocol=6|Profile=Private").Replace("some rule", "Node.js", StringComparison.Ordinal);
        _platform.Rules.Add(new FirewallRuleEntry(@"TCP Query User{1}C:\app\node.exe", auto));
        _platform.Rules.Add(new FirewallRuleEntry("{2}", Rule("Block", "Protocol=6|Profile=Public")));

        Assert.True(_service.Status(Http).Blocked);
        Assert.True(_service.AllowLan(Http).Api);
        Assert.DoesNotContain(_platform.Rules, r => r.Rule == auto);
        Assert.Contains(_platform.Rules, r => r.Id == "{2}");
        Assert.Contains(_platform.Commands, c => c.Contains("name=Node.js") && c.Contains("program=" + _node));
    }

    [Fact]
    public void A_block_rule_made_on_purpose_stays_and_is_reported()
    {
        _platform.Rules.Add(new FirewallRuleEntry("{2}", Rule("Block", "Protocol=6|Profile=Private")));

        var status = _service.AllowLan(Http);

        Assert.False(status.Api);
        Assert.True(status.Blocked);
        Assert.Contains(_platform.Rules, r => r.Id == "{2}");
    }

    [Theory]
    [InlineData(1)]
    [InlineData(null)]
    public void Reports_a_failing_netsh(int? exitCode)
    {
        _platform.ExitCode = exitCode;

        Assert.Equal(RpcErrorCodes.Failed, Assert.Throws<RpcException>(() => _service.AllowLan(Http)).Code);
    }

    [Fact]
    public void Needs_the_installed_program()
    {
        File.Delete(_node);

        Assert.Equal(RpcErrorCodes.Failed, Assert.Throws<RpcException>(() => _service.AllowLan(Http)).Code);
        Assert.Empty(_platform.Commands);
    }

    [Theory]
    [InlineData("\"command\":\"firewall_allow_lan\",\"port\":8080", true)]
    [InlineData("\"command\":\"firewall_allow_lan\",\"port\":8080,\"tlsPort\":8443", true)]
    [InlineData("\"command\":\"firewall_status\"", true)]
    [InlineData("\"command\":\"firewall_status\",\"port\":9090", true)]
    [InlineData("\"command\":\"firewall_allow_lan\"", false)]
    [InlineData("\"command\":\"firewall_allow_lan\",\"port\":0", false)]
    [InlineData("\"command\":\"firewall_allow_lan\",\"port\":65536", false)]
    [InlineData("\"command\":\"firewall_allow_lan\",\"port\":8080,\"tlsPort\":-1", false)]
    [InlineData("\"command\":\"firewall_allow_lan\",\"port\":\"8080 profile=any\"", false)]
    [InlineData("\"command\":\"firewall_allow_lan\",\"port\":8080,\"profile\":\"any\"", false)]
    [InlineData("\"command\":\"firewall_allow_lan\",\"port\":8080,\"program\":\"C:\\\\x.exe\"", false)]
    [InlineData("\"command\":\"vpn_status\",\"port\":8080", false)]
    [InlineData("\"command\":\"vpn_connect\",\"profile\":\"de\",\"tlsPort\":8443", false)]
    public async Task The_protocol_only_takes_port_numbers(string fields, bool valid)
    {
        using var staging = new TempDir();
        var dispatcher = new BrokerCommandDispatcher(
            new DefaultBrokerCommandHandler("test", firewall: _service),
            new BrokerValidationOptions { UpdateStagingRoot = staging.Path });

        var response = await dispatcher.DispatchLineAsync("{\"id\":1," + fields + "}");

        Assert.Equal(valid, response.Ok);
        if (!valid)
        {
            Assert.Contains(response.Error?.Code, new[] { RpcErrorCodes.InvalidParams, RpcErrorCodes.ParseError });
            Assert.Empty(_platform.Commands);
        }
    }

    [Fact]
    public void Reads_rules_from_windows()
    {
        if (!OperatingSystem.IsWindows())
        {
            return;
        }

        Assert.NotEmpty(new Win32FirewallPlatform().ReadRules());
    }

    /// <summary>Keeps the rules the way Windows stores them.</summary>
    private sealed class FakePlatform : IFirewallPlatform
    {
        public List<FirewallRuleEntry> Rules { get; } = [];

        public List<IReadOnlyList<string>> Commands { get; } = [];

        public int? ExitCode { get; set; } = 0;

        public IReadOnlyList<FirewallRuleEntry> ReadRules() => [.. Rules];

        public int? RunNetsh(IReadOnlyList<string> arguments, TimeSpan timeout)
        {
            Commands.Add(arguments);
            if (ExitCode != 0)
            {
                return ExitCode;
            }

            string? Arg(string key) =>
                arguments.FirstOrDefault(a => a.StartsWith(key + "=", StringComparison.Ordinal))?[(key.Length + 1)..];
            if (arguments[2] == "delete")
            {
                var program = Arg("program");
                var removed = Rules.RemoveAll(r => r.Rule.Contains($"|Name={Arg("name")}|", StringComparison.Ordinal)
                    && (program is null || r.Rule.Contains($"|App={program}|", StringComparison.Ordinal)));
                return removed > 0 ? 0 : 1;
            }

            var ports = string.Concat(Arg("localport")!.Split(',').Select(p => $"LPort={p}|"));
            Rules.Add(new FirewallRuleEntry(
                $"{{{Guid.NewGuid()}}}",
                $"v2.33|Action=Allow|Active=TRUE|Dir=In|Protocol={(Arg("protocol") == "TCP" ? 6 : 17)}|Profile=Domain|Profile=Private|"
                + $"{ports}RA4=LocalSubnet|App={Arg("program")}|Name={Arg("name")}|"));
            return 0;
        }

        public void Sleep(TimeSpan duration)
        {
        }
    }
}
