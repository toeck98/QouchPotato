using System.Runtime.Versioning;
using Microsoft.Win32;
using Qp.Common.Broker;

namespace Qp.Broker;

/// <summary>Reads the rules the installer adds. Windows stores each one as <c>v2.33|Action=Allow|…|Name=…|</c>.</summary>
public static class FirewallRules
{
    /// <summary>Same names as in <c>packaging/windows/QouchPotato.iss</c>.</summary>
    public const string ApiRule = "QouchPotato Daemon (TCP 8080)";

    public const string DiscoveryRule = "QouchPotato mDNS (UDP 5353)";

    private const string RulesKey =
        @"SYSTEM\CurrentControlSet\Services\SharedAccess\Parameters\FirewallPolicy\FirewallRules";

    public static BrokerFirewallStatus Evaluate(IEnumerable<string> rules)
    {
        ArgumentNullException.ThrowIfNull(rules);
        var active = rules.Select(r => r.Split('|')).Where(f => f.Contains("Active=TRUE") && f.Contains("Action=Allow")).ToList();
        return new BrokerFirewallStatus
        {
            Api = active.Any(f => f.Contains("Name=" + ApiRule)),
            Discovery = active.Any(f => f.Contains("Name=" + DiscoveryRule)),
        };
    }

    [SupportedOSPlatform("windows")]
    public static IReadOnlyList<string> ReadAll()
    {
        using var key = Registry.LocalMachine.OpenSubKey(RulesKey);
        return key is null ? [] : [.. key.GetValueNames().Select(n => key.GetValue(n)).OfType<string>()];
    }
}
