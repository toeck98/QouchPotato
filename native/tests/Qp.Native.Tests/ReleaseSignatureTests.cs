using System.Security.Cryptography;
using System.Text;
using Qp.Common.Security;

namespace Qp.Native.Tests;

public sealed class ReleaseSignatureTests
{
    // Test vector signed outside .NET (node:crypto, i.e. OpenSSL: DER encoding). The private key was discarded.
    private const string VectorKey = """
        -----BEGIN PUBLIC KEY-----
        MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEyAn6gqivJWoNp7wodds0tUuFpYPu
        f82B0yY0sig8u8E1hnT7AoDLrUhxo3euJaIls0lLwocBnhplEKXqvb4Ecg==
        -----END PUBLIC KEY-----
        """;

    private const string VectorSignature =
        "MEUCIHmek3xR2QeLE/01XE6ejvvdRJH+WtV5pX6Ufnsq8oQ2AiEAy/EUO0CmsTlDBcUIX/xmrWXKVMfr7dlE+DyWADPz3V0=";

    private static readonly byte[] VectorData =
        Encoding.UTF8.GetBytes(new string('0', 64) + "  QouchPotato-Setup-1.2.3-x64.exe\n");

    [Fact]
    public void Accepts_a_signature_made_with_openssl_encoding()
    {
        var verifier = new ReleaseSignatureVerifier("Comment lines are ignored.\n" + VectorKey);

        Assert.True(verifier.Verify(VectorData, Convert.FromBase64String(VectorSignature), out var error), error);
        Assert.Null(error);
    }

    [Fact]
    public void Rejects_modified_data_and_empty_or_garbage_signatures()
    {
        var verifier = new ReleaseSignatureVerifier(VectorKey);
        var modified = (byte[])VectorData.Clone();
        modified[0] = (byte)'1';

        Assert.False(verifier.Verify(modified, Convert.FromBase64String(VectorSignature), out _));
        Assert.False(verifier.Verify(VectorData, [], out _));
        Assert.False(verifier.Verify(VectorData, "not a signature"u8, out var error));
        Assert.NotNull(error);
    }

    [Theory]
    [InlineData("")]
    [InlineData("PLACEHOLDER")]
    [InlineData("-----BEGIN PUBLIC KEY-----\nbroken\n-----END PUBLIC KEY-----")]
    public void Fails_closed_without_a_usable_key(string pem)
    {
        var verifier = new ReleaseSignatureVerifier(pem);

        Assert.False(verifier.Verify(VectorData, Convert.FromBase64String(VectorSignature), out var error));
        Assert.NotNull(error);
    }

    [Fact]
    public void Rejects_a_key_on_another_curve_size()
    {
        using var key = ECDsa.Create(ECCurve.NamedCurves.nistP384);
        var signature = key.SignData(VectorData, HashAlgorithmName.SHA256, DSASignatureFormat.Rfc3279DerSequence);
        var verifier = new ReleaseSignatureVerifier(key.ExportSubjectPublicKeyInfoPem());

        Assert.False(verifier.Verify(VectorData, signature, out var error));
        Assert.Contains("P-256", error, StringComparison.Ordinal);
    }

    [Fact]
    public void Embedded_key_is_the_placeholder_or_a_p256_public_key()
    {
        // Catches a broken paste when the owner stores the real key.
        var embedded = ReleaseSignatureVerifier.Embedded();
        if (!embedded.IsConfigured)
        {
            return;
        }

        using var stream = typeof(ReleaseSignatureVerifier).Assembly
            .GetManifestResourceStream("Qp.Common.Security.release-signing-key.pub.pem")!;
        using var reader = new StreamReader(stream);
        var pem = reader.ReadToEnd();
        Assert.DoesNotContain("PRIVATE KEY", pem, StringComparison.Ordinal);
        using var key = ECDsa.Create();
        key.ImportFromPem(pem);
        Assert.Equal(256, key.KeySize);
    }
}
