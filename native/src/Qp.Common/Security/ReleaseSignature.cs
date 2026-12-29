using System.Security.Cryptography;
using System.Text;

namespace Qp.Common.Security;

/// <summary>
/// Verifies the detached signature of <c>SHA256SUMS.txt</c> (<c>SHA256SUMS.sig</c>: ECDSA P-256 over SHA-256, DER
/// encoded, as written by <c>openssl dgst -sha256 -sign</c>). This is the trust anchor of the self-updater: the
/// signed checksum list covers the installer, and the installer's file name carries its version, so an older signed
/// list cannot be passed off as a newer release. Everything fails closed, including a build without a key.
/// </summary>
public sealed class ReleaseSignatureVerifier
{
    /// <summary>A DER encoded P-256 signature has at most 72 bytes.</summary>
    public const int MaxSignatureBytes = 256;

    private const string PublicKeyHeader = "-----BEGIN PUBLIC KEY-----";
    private const string ResourceName = "Qp.Common.Security.release-signing-key.pub.pem";

    private readonly string _publicKeyPem;

    /// <param name="publicKeyPem">SubjectPublicKeyInfo PEM; text without such a block means "not configured".</param>
    public ReleaseSignatureVerifier(string publicKeyPem)
    {
        ArgumentNullException.ThrowIfNull(publicKeyPem);
        _publicKeyPem = publicKeyPem;
    }

    public bool IsConfigured => _publicKeyPem.Contains(PublicKeyHeader, StringComparison.Ordinal);

    /// <summary>The key compiled into this build (<c>release-signing-key.pub.pem</c>); there is no override.</summary>
    public static ReleaseSignatureVerifier Embedded()
    {
        using var stream = typeof(ReleaseSignatureVerifier).Assembly.GetManifestResourceStream(ResourceName)
            ?? throw new InvalidOperationException($"Embedded resource {ResourceName} is missing.");
        using var reader = new StreamReader(stream, Encoding.UTF8);
        return new ReleaseSignatureVerifier(reader.ReadToEnd());
    }

    public bool Verify(ReadOnlySpan<byte> data, ReadOnlySpan<byte> signature, out string? error)
    {
        if (!IsConfigured)
        {
            error = "no release signing key is embedded in this build.";
            return false;
        }

        try
        {
            using var key = ECDsa.Create();
            key.ImportFromPem(_publicKeyPem);
            if (key.KeySize != 256)
            {
                error = "the embedded release signing key is not a P-256 key.";
                return false;
            }

            if (!key.VerifyData(data, signature, HashAlgorithmName.SHA256, DSASignatureFormat.Rfc3279DerSequence))
            {
                error = "the signature does not match (modified file or wrong key).";
                return false;
            }
        }
        catch (Exception ex) when (ex is CryptographicException or ArgumentException)
        {
            error = $"the signature cannot be checked: {ex.Message}";
            return false;
        }

        error = null;
        return true;
    }
}
