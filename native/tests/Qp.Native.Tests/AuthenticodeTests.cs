using Qp.Common.Security;

namespace Qp.Native.Tests;

public sealed class AuthenticodeTests
{
    [Fact]
    public void Platform_verifier_never_reports_valid_for_an_unsigned_file()
    {
        using var dir = new TempDir();
        var file = dir.Combine("unsigned.exe");
        File.WriteAllText(file, "MZ not really a PE file");

        var result = new PlatformAuthenticodeVerifier().Verify(file);

        Assert.False(result.IsValid);
        if (!OperatingSystem.IsWindows())
        {
            Assert.Equal(AuthenticodeStatus.NotSupported, result.Status);
        }
    }

    [Fact]
    public void Missing_file_is_an_error_and_unimplemented_verifier_is_not_supported()
    {
        using var dir = new TempDir();

        Assert.Equal(AuthenticodeStatus.Error, new PlatformAuthenticodeVerifier().Verify(dir.Combine("missing.exe")).Status);
        Assert.Equal(AuthenticodeStatus.NotSupported, new UnimplementedAuthenticodeVerifier().Verify(dir.Combine("x.exe")).Status);
    }
}
