using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.Versioning;
using Microsoft.Win32;
using Qp.Common.Broker;
using Qp.Common.Rpc;

namespace Qp.Broker;

/// <summary>Handles the <c>firewall_*</c> commands.</summary>
public interface IFirewallRuleService
{
    BrokerFirewallStatus Status(BrokerFirewallPorts ports);

    /// <summary>Creates the two fixed LAN rules unless the daemon can be reached already.</summary>
    BrokerFirewallStatus AllowLan(BrokerFirewallPorts ports);
}

/// <summary>A stored rule: the name of its registry value and its text (<c>v2.33|Action=Allow|…|Name=…|</c>).</summary>
public sealed record FirewallRuleEntry(string Id, string Rule);

/// <summary>What the broker needs from Windows; replaced in tests.</summary>
public interface IFirewallPlatform
{
    IReadOnlyList<FirewallRuleEntry> ReadRules();

    /// <summary>Runs <c>netsh.exe</c> without a window or shell; returns its exit code, <c>null</c> after the timeout.</summary>
    int? RunNetsh(IReadOnlyList<string> arguments, TimeSpan timeout);

    void Sleep(TimeSpan duration);
}

/// <summary>Evaluates the inbound rules for <c>{app}\node.exe</c>.</summary>
public static class FirewallRules
{
    /// <summary>
    /// Same names as in <c>packaging/windows/QouchPotato.iss</c>. They are fixed even for other ports, so that the
    /// uninstaller finds the rules.
    /// </summary>
    public const string ApiRule = "QouchPotato Daemon (TCP 8080)";

    public const string DiscoveryRule = "QouchPotato mDNS (UDP 5353)";

    private const string Tcp = "6";

    /// <summary>A rule with one of these only applies to a service, an app package or authenticated connections.</summary>
    private static readonly string[] Restrictions = ["Svc", "AppPkgId", "PFN", "Security"];

    public static BrokerFirewallStatus Evaluate(
        IEnumerable<string> rules, string program, BrokerFirewallPorts ports)
    {
        ArgumentNullException.ThrowIfNull(rules);
        ArgumentNullException.ThrowIfNull(ports);
        var active = rules.Select(r => r.Split('|'))
            .Where(f => f.Contains("Active=TRUE") && f.Contains("Dir=In")
                && !Restrictions.Any(r => Values(f, r).Any()) && AppliesToProgram(f, program))
            .ToList();
        var allow = active.Where(f => f.Contains("Action=Allow") && AppliesToProfile(f, "Private")).ToList();
        var block = active.Where(f => f.Contains("Action=Block")
            && (AppliesToProfile(f, "Private") || AppliesToProfile(f, "Domain"))).ToList();
        // Windows lets a block rule win over every allow rule.
        var blocked = ports.Tcp.Any(port => block.Any(f => AppliesToPort(f, Tcp, port)));
        return new BrokerFirewallStatus
        {
            Api = !blocked && ports.Tcp.All(port => allow.Any(f => AppliesToPort(f, Tcp, port))),
            Discovery = allow.Any(f => f.Contains("Name=" + DiscoveryRule)),
            Blocked = blocked,
        };
    }

    /// <summary>
    /// The block rules Windows creates by itself when its "allow access?" dialog for our program is dismissed or
    /// answered without administrator rights. Rules somebody wrote on purpose are not among them.
    /// </summary>
    public static IReadOnlyList<string> AutomaticBlockRuleNames(IEnumerable<FirewallRuleEntry> rules, string program)
    {
        ArgumentNullException.ThrowIfNull(rules);
        return
        [
            .. rules.Where(r => r.Id.StartsWith("TCP Query User{", StringComparison.OrdinalIgnoreCase)
                    || r.Id.StartsWith("UDP Query User{", StringComparison.OrdinalIgnoreCase))
                .Select(r => r.Rule.Split('|'))
                .Where(f => f.Contains("Action=Block") && Values(f, "App").Any(a => IsProgram(a, program)))
                .SelectMany(f => Values(f, "Name"))
                // "all" is a keyword of netsh, "@…" refers to a text in a DLL.
                .Where(n => n.Length > 0 && n[0] != '@' && !n.Equals("all", StringComparison.OrdinalIgnoreCase))
                .Distinct(StringComparer.Ordinal),
        ];
    }

    private static IEnumerable<string> Values(string[] fields, string key) =>
        fields.Where(f => f.StartsWith(key + "=", StringComparison.Ordinal)).Select(f => f[(key.Length + 1)..]);

    private static bool AppliesToProgram(string[] fields, string program)
    {
        var apps = Values(fields, "App").ToList();
        return apps.Count == 0 || apps.Any(a => IsProgram(a, program));
    }

    private static bool IsProgram(string app, string program) =>
        string.Equals(Environment.ExpandEnvironmentVariables(app), program, StringComparison.OrdinalIgnoreCase);

    private static bool AppliesToProfile(string[] fields, string profile)
    {
        var profiles = Values(fields, "Profile").ToList();
        return profiles.Count == 0 || profiles.Contains(profile);
    }

    private static bool AppliesToPort(string[] fields, string protocol, int port)
    {
        var protocols = Values(fields, "Protocol").ToList();
        if (protocols.Count > 0 && !protocols.Contains(protocol))
        {
            return false;
        }

        // "LPort=8080" per port, "LPort2_10=8000-8100" for a range, none for every port.
        var ports = fields.Where(f => f.StartsWith("LPort", StringComparison.Ordinal) && f.Contains('=', StringComparison.Ordinal))
            .Select(f => f[(f.IndexOf('=', StringComparison.Ordinal) + 1)..]).ToList();
        return ports.Count == 0 || ports.Any(p => Contains(p, port));
    }

    private static bool Contains(string range, int port)
    {
        var bounds = range.Split('-');
        return int.TryParse(bounds[0], NumberStyles.None, CultureInfo.InvariantCulture, out var first)
            && int.TryParse(bounds[^1], NumberStyles.None, CultureInfo.InvariantCulture, out var last)
            && first <= port && port <= last;
    }
}

/// <summary>
/// Opens the daemon for the local network. Everything but the port numbers is fixed: names, program, profiles
/// (never public) and the remote side (local subnet only).
/// </summary>
public sealed class FirewallRuleService : IFirewallRuleService
{
    private static readonly TimeSpan CommandTimeout = TimeSpan.FromSeconds(10);
    private static readonly TimeSpan PollInterval = TimeSpan.FromMilliseconds(250);
    private const int Polls = 8;

    private readonly string _program;
    private readonly IFirewallPlatform _platform;
    private readonly TextWriter _log;
    private readonly Lock _gate = new();

    /// <param name="program"><c>{app}\node.exe</c>, never taken from a request.</param>
    public FirewallRuleService(string program, IFirewallPlatform platform, TextWriter? log = null)
    {
        ArgumentException.ThrowIfNullOrEmpty(program);
        ArgumentNullException.ThrowIfNull(platform);
        _program = program;
        _platform = platform;
        _log = log ?? TextWriter.Null;
    }

    public BrokerFirewallStatus Status(BrokerFirewallPorts ports) =>
        FirewallRules.Evaluate(_platform.ReadRules().Select(r => r.Rule), _program, ports);

    public BrokerFirewallStatus AllowLan(BrokerFirewallPorts ports)
    {
        ArgumentNullException.ThrowIfNull(ports);
        lock (_gate)
        {
            var status = Status(ports);
            if (status is { Api: true, Discovery: true })
            {
                return status;
            }

            if (!File.Exists(_program))
            {
                throw new RpcException(RpcErrorCodes.Failed, $"{_program} not found.");
            }

            foreach (var name in FirewallRules.AutomaticBlockRuleNames(_platform.ReadRules(), _program))
            {
                Delete(name, "program=" + _program);
            }

            Delete(FirewallRules.ApiRule);
            Delete(FirewallRules.DiscoveryRule);
            var tcp = string.Join(',', ports.Tcp.Select(p => p.ToString(CultureInfo.InvariantCulture)));
            Add(FirewallRules.ApiRule, "TCP", tcp, "QouchPotato daemon API: mobile remote and Home Assistant (LAN only)");
            Add(FirewallRules.DiscoveryRule, "UDP", "5353", "QouchPotato discovery: Home Assistant finds this computer (LAN only)");
            _log.WriteLine($"[qp-broker] firewall: TCP {tcp} and UDP 5353 opened for the local subnet");

            status = Status(ports);
            for (var i = 0; i < Polls && status is { Api: false, Blocked: false }; i++)
            {
                _platform.Sleep(PollInterval);
                status = Status(ports);
            }

            return status;
        }
    }

    private void Delete(string name, params string[] filter) =>
        // Exit code 1: there is no such rule.
        Run(["advfirewall", "firewall", "delete", "rule", "name=" + name, "dir=in", .. filter]);

    private void Add(string name, string protocol, string ports, string description)
    {
        var exitCode = Run(
        [
            "advfirewall", "firewall", "add", "rule", "name=" + name, "dir=in", "action=allow", "protocol=" + protocol,
            "localport=" + ports, "profile=private,domain", "remoteip=localsubnet", "program=" + _program, "enable=yes",
            "description=" + description,
        ]);
        if (exitCode != 0)
        {
            throw new RpcException(RpcErrorCodes.Failed, $"netsh.exe could not add the firewall rule (exit code {exitCode}).");
        }
    }

    private int Run(IReadOnlyList<string> arguments)
    {
        try
        {
            return _platform.RunNetsh(arguments, CommandTimeout)
                ?? throw new RpcException(RpcErrorCodes.Failed, "netsh.exe did not finish in time.");
        }
        catch (Exception ex) when (ex is Win32Exception or InvalidOperationException)
        {
            throw new RpcException(RpcErrorCodes.Failed, $"netsh.exe could not be started: {ex.Message}");
        }
    }
}

[SupportedOSPlatform("windows")]
public sealed class Win32FirewallPlatform : IFirewallPlatform
{
    private const string RulesKey =
        @"SYSTEM\CurrentControlSet\Services\SharedAccess\Parameters\FirewallPolicy\FirewallRules";

    public IReadOnlyList<FirewallRuleEntry> ReadRules()
    {
        using var key = Registry.LocalMachine.OpenSubKey(RulesKey);
        return key is null
            ? []
            : [.. key.GetValueNames().Select(n => (n, key.GetValue(n) as string))
                .Where(v => v.Item2 is not null).Select(v => new FirewallRuleEntry(v.n, v.Item2!))];
    }

    public int? RunNetsh(IReadOnlyList<string> arguments, TimeSpan timeout)
    {
        var system = Environment.GetFolderPath(Environment.SpecialFolder.System);
        var start = new ProcessStartInfo(Path.Combine(system, "netsh.exe"))
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            WorkingDirectory = system,
        };
        foreach (var argument in arguments)
        {
            start.ArgumentList.Add(argument);
        }

        using var process = Process.Start(start) ?? throw new InvalidOperationException("no process was started");
        return process.WaitForExit(timeout) ? process.ExitCode : null;
    }

    public void Sleep(TimeSpan duration) => Thread.Sleep(duration);
}
