using Qp.Common.Security;
using Qp.Common.Updater;

namespace Qp.Native.Tests;

public sealed class HttpsRedirectPolicyTests
{
    [Theory]
    [InlineData("https://github.com/toeck98/QouchPotato/releases/latest")]
    [InlineData("https://github.com/toeck98/QouchPotato/releases/download/v0.2.4/SHA256SUMS.txt")]
    [InlineData("https://objects.githubusercontent.com/github-production-release-asset/123/abc?X-Amz-Signature=1")]
    [InlineData("https://release-assets.githubusercontent.com/github-production-release-asset/1/2?sp=r&sig=x")]
    [InlineData("https://GitHub.com/toeck98/QouchPotato/releases/latest")]
    [InlineData("https://github.com:443/toeck98/QouchPotato")]
    public void Accepts_github_release_urls(string url)
    {
        var result = HttpsRedirectPolicy.Validate(url);

        Assert.True(result.IsAllowed, result.Reason);
    }

    [Theory]
    [InlineData("http://github.com/toeck98/QouchPotato/releases/latest")]
    [InlineData("ftp://github.com/file.zip")]
    [InlineData("file:///C:/Windows/System32/cmd.exe")]
    [InlineData("https://evilgithub.com/toeck98/QouchPotato")]
    [InlineData("https://github.com.evil.example/x")]
    [InlineData("https://evil.objects.githubusercontent.com/x")]
    [InlineData("https://api.github.com/repos/toeck98/QouchPotato/releases/latest")]
    [InlineData("https://raw.githubusercontent.com/toeck98/QouchPotato/main/x")]
    [InlineData("https://example.com/qouchpotato.zip")]
    [InlineData("https://user:pass@github.com/toeck98/QouchPotato")]
    [InlineData("https://token@github.com/toeck98/QouchPotato")]
    [InlineData("https://github.com:8443/toeck98/QouchPotato")]
    [InlineData("https://140.82.121.4/toeck98/QouchPotato")]
    [InlineData("/relative/path")]
    [InlineData("")]
    [InlineData("https://github.com/a b")]
    public void Rejects_non_allowlisted_or_unsafe_urls(string url)
    {
        var result = HttpsRedirectPolicy.Validate(url);

        Assert.False(result.IsAllowed);
        Assert.False(string.IsNullOrEmpty(result.Reason));
    }

    [Fact]
    public void Accepts_redirect_to_release_asset_cdn()
    {
        var from = UpdateEndpoints.ReleaseAsset("v0.2.4", "qouchpotato-v0.2.4.zip");
        var location = new Uri("https://release-assets.githubusercontent.com/github-production-release-asset/1/2?sig=x");

        var result = HttpsRedirectPolicy.ValidateRedirect(from, location, out var target);

        Assert.True(result.IsAllowed, result.Reason);
        Assert.Equal(location, target);
    }

    [Fact]
    public void Resolves_relative_redirects_against_the_source()
    {
        var result = HttpsRedirectPolicy.ValidateRedirect(
            UpdateEndpoints.LatestRelease,
            new Uri("/toeck98/QouchPotato/releases/tag/v0.2.4", UriKind.Relative),
            out var target);

        Assert.True(result.IsAllowed, result.Reason);
        Assert.Equal("https://github.com/toeck98/QouchPotato/releases/tag/v0.2.4", target!.AbsoluteUri);
    }

    [Fact]
    public void Rejects_http_downgrade_redirect()
    {
        var result = HttpsRedirectPolicy.ValidateRedirect(
            UpdateEndpoints.LatestRelease,
            new Uri("http://objects.githubusercontent.com/asset.zip"),
            out var target);

        Assert.False(result.IsAllowed);
        Assert.Null(target);
        Assert.Contains("https only", result.Reason, StringComparison.Ordinal);
    }

    [Fact]
    public void Rejects_redirect_to_foreign_host_and_missing_location()
    {
        Assert.False(HttpsRedirectPolicy.ValidateRedirect(
            UpdateEndpoints.LatestRelease,
            new Uri("https://evilgithub.com/payload.zip"),
            out _).IsAllowed);
        Assert.False(HttpsRedirectPolicy.ValidateRedirect(UpdateEndpoints.LatestRelease, null, out _).IsAllowed);
        Assert.False(HttpsRedirectPolicy.ValidateRedirect(
            new Uri("https://example.com/"),
            new Uri("https://github.com/"),
            out _).IsAllowed);
    }

    [Fact]
    public void Allowlist_is_exactly_the_three_github_hosts()
    {
        Assert.Equal(
            new[] { "github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com" },
            HttpsRedirectPolicy.AllowedHosts);
        Assert.False(HttpsRedirectPolicy.IsAllowedHost("evilgithub.com"));
        Assert.False(HttpsRedirectPolicy.IsAllowedHost("githubusercontent.com"));
        Assert.False(HttpsRedirectPolicy.IsAllowedHost(null));
    }
}
