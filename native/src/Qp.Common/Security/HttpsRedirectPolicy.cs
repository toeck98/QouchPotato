namespace Qp.Common.Security;

/// <summary>Outcome of a URL policy check.</summary>
public readonly record struct UrlPolicyResult(bool IsAllowed, string? Reason)
{
    public static UrlPolicyResult Allowed { get; } = new(true, null);

    public static UrlPolicyResult Rejected(string reason) => new(false, reason);
}

/// <summary>
/// Download URL policy for the updater. Applied to the initial URL and to <b>every</b> redirect hop:
/// <list type="bullet">
/// <item>absolute <c>https</c> URLs only (no <c>http</c>, no downgrade on redirects, no other schemes)</item>
/// <item>no userinfo (<c>https://user@host/</c>) and only the default port 443</item>
/// <item>host must equal (case-insensitive, exact – no suffix matching) one of <see cref="AllowedHosts"/></item>
/// </list>
/// </summary>
public static class HttpsRedirectPolicy
{
    /// <summary>The only hosts a release download may touch (GitHub release pages and their asset CDN).</summary>
    public static IReadOnlyList<string> AllowedHosts { get; } =
    [
        "github.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com",
    ];

    /// <summary>Upper bound for redirect chains followed by the updater.</summary>
    public const int MaxRedirects = 5;

    public static UrlPolicyResult Validate(string? url)
    {
        if (string.IsNullOrWhiteSpace(url))
        {
            return UrlPolicyResult.Rejected("URL is empty.");
        }

        if (url.Length > 4096)
        {
            return UrlPolicyResult.Rejected("URL is too long.");
        }

        foreach (var c in url)
        {
            if (char.IsControl(c) || char.IsWhiteSpace(c))
            {
                return UrlPolicyResult.Rejected("URL contains whitespace or control characters.");
            }
        }

        return Uri.TryCreate(url, UriKind.Absolute, out var uri)
            ? Validate(uri)
            : UrlPolicyResult.Rejected("URL is not an absolute URI.");
    }

    public static UrlPolicyResult Validate(Uri? uri)
    {
        if (uri is null || !uri.IsAbsoluteUri)
        {
            return UrlPolicyResult.Rejected("URL is not an absolute URI.");
        }

        if (!string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
        {
            return UrlPolicyResult.Rejected($"Scheme '{uri.Scheme}' is not allowed (https only).");
        }

        if (!string.IsNullOrEmpty(uri.UserInfo))
        {
            return UrlPolicyResult.Rejected("URLs with userinfo are not allowed.");
        }

        if (uri.Port != 443)
        {
            return UrlPolicyResult.Rejected($"Port {uri.Port} is not allowed (443 only).");
        }

        if (uri.HostNameType != UriHostNameType.Dns || !IsAllowedHost(uri.IdnHost))
        {
            return UrlPolicyResult.Rejected($"Host '{uri.Host}' is not on the allowlist.");
        }

        return UrlPolicyResult.Allowed;
    }

    /// <summary>
    /// Validates a redirect from <paramref name="from"/> to <paramref name="location"/> (a <c>Location</c> header,
    /// possibly relative). Both ends must satisfy <see cref="Validate(Uri?)"/>; <paramref name="target"/> is the
    /// resolved absolute URL to request next.
    /// </summary>
    public static UrlPolicyResult ValidateRedirect(Uri from, Uri? location, out Uri? target)
    {
        ArgumentNullException.ThrowIfNull(from);
        target = null;
        var source = Validate(from);
        if (!source.IsAllowed)
        {
            return UrlPolicyResult.Rejected($"Redirect source rejected: {source.Reason}");
        }

        if (location is null)
        {
            return UrlPolicyResult.Rejected("Redirect without Location header.");
        }

        var resolved = location.IsAbsoluteUri ? location : new Uri(from, location);
        var next = Validate(resolved);
        if (!next.IsAllowed)
        {
            return UrlPolicyResult.Rejected($"Redirect target rejected: {next.Reason}");
        }

        target = resolved;
        return UrlPolicyResult.Allowed;
    }

    public static bool IsAllowedHost(string? host)
    {
        if (string.IsNullOrEmpty(host))
        {
            return false;
        }

        foreach (var allowed in AllowedHosts)
        {
            if (string.Equals(host, allowed, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }

        return false;
    }
}
