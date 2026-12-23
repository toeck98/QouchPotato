using System.Runtime.InteropServices;
using System.Runtime.Versioning;

[assembly: DefaultDllImportSearchPaths(DllImportSearchPath.System32)]

namespace Qp.Common.Security;

public enum AuthenticodeStatus
{
    /// <summary>Signature present, digest matches and the chain is trusted.</summary>
    Valid,

    /// <summary>The file carries no Authenticode signature.</summary>
    NotSigned,

    /// <summary>The signature is present but broken (bad digest, expired/revoked certificate, …).</summary>
    Invalid,

    /// <summary>The signature is intact but the chain/publisher is not trusted.</summary>
    Untrusted,

    /// <summary>Verification is not available on this platform/build. Never treat this as valid.</summary>
    NotSupported,

    /// <summary>Verification could not be performed (I/O error, unexpected API failure).</summary>
    Error,
}

public sealed record AuthenticodeResult(AuthenticodeStatus Status, string? Detail = null)
{
    public bool IsValid => Status == AuthenticodeStatus.Valid;

    public static AuthenticodeResult NotSupported(string detail) => new(AuthenticodeStatus.NotSupported, detail);
}

/// <summary>Verifies the Authenticode signature of a PE file (exe/dll/msi).</summary>
public interface IAuthenticodeVerifier
{
    AuthenticodeResult Verify(string filePath);
}

/// <summary>Placeholder that refuses every file with <see cref="AuthenticodeStatus.NotSupported"/>.</summary>
public sealed class UnimplementedAuthenticodeVerifier : IAuthenticodeVerifier
{
    public AuthenticodeResult Verify(string filePath) =>
        AuthenticodeResult.NotSupported("Authenticode verification is not implemented in this build.");
}

/// <summary>
/// <c>WinVerifyTrust</c> (WINTRUST_ACTION_GENERIC_VERIFY_V2, whole-chain revocation check, no UI) on Windows;
/// <see cref="AuthenticodeStatus.NotSupported"/> everywhere else – it never reports <c>Valid</c> for a file it
/// did not verify. Publisher pinning (expected signer subject/thumbprint) is a follow-up.
/// </summary>
public sealed class PlatformAuthenticodeVerifier : IAuthenticodeVerifier
{
    public AuthenticodeResult Verify(string filePath)
    {
        ArgumentException.ThrowIfNullOrEmpty(filePath);
        if (!File.Exists(filePath))
        {
            return new AuthenticodeResult(AuthenticodeStatus.Error, $"File not found: {filePath}");
        }

        if (OperatingSystem.IsWindows())
        {
            return WinTrust.Verify(Path.GetFullPath(filePath));
        }

        return AuthenticodeResult.NotSupported("Authenticode verification requires Windows (WinVerifyTrust).");
    }
}

[SupportedOSPlatform("windows")]
internal static unsafe partial class WinTrust
{
    private const uint WtdUiNone = 2;
    private const uint WtdRevokeWholeChain = 1;
    private const uint WtdChoiceFile = 1;
    private const uint WtdStateActionVerify = 1;
    private const uint WtdStateActionClose = 2;
    private const uint WtdRevocationCheckChainExcludeRoot = 0x00000080;

    private const int TrustENoSignature = unchecked((int)0x800B0100);
    private const int TrustESubjectNotTrusted = unchecked((int)0x800B0004);
    private const int TrustEProviderUnknown = unchecked((int)0x800B0001);
    private const int TrustEExplicitDistrust = unchecked((int)0x800B0111);
    private const int CertEUntrustedRoot = unchecked((int)0x800B0109);
    private const int CryptEFileError = unchecked((int)0x80092003);

    /// <summary>WINTRUST_ACTION_GENERIC_VERIFY_V2 {00AAC56B-CD44-11d0-8CC2-00C04FC295EE}.</summary>
    private static readonly Guid GenericVerifyV2 = new("00AAC56B-CD44-11d0-8CC2-00C04FC295EE");

    public static AuthenticodeResult Verify(string fullPath)
    {
        var action = GenericVerifyV2;
        fixed (char* path = fullPath)
        {
            var file = new WintrustFileInfo
            {
                CbStruct = (uint)sizeof(WintrustFileInfo),
                FilePath = path,
            };
            var data = new WintrustData
            {
                CbStruct = (uint)sizeof(WintrustData),
                UiChoice = WtdUiNone,
                RevocationChecks = WtdRevokeWholeChain,
                UnionChoice = WtdChoiceFile,
                File = &file,
                StateAction = WtdStateActionVerify,
                ProvFlags = WtdRevocationCheckChainExcludeRoot,
            };

            var hr = WinVerifyTrust(0, &action, &data);
            data.StateAction = WtdStateActionClose;
            _ = WinVerifyTrust(0, &action, &data);
            return Map(hr);
        }
    }

    private static AuthenticodeResult Map(int hr) => hr switch
    {
        0 => new AuthenticodeResult(AuthenticodeStatus.Valid),
        TrustENoSignature => new AuthenticodeResult(AuthenticodeStatus.NotSigned, "TRUST_E_NOSIGNATURE"),
        TrustESubjectNotTrusted => new AuthenticodeResult(AuthenticodeStatus.Untrusted, "TRUST_E_SUBJECT_NOT_TRUSTED"),
        TrustEExplicitDistrust => new AuthenticodeResult(AuthenticodeStatus.Untrusted, "TRUST_E_EXPLICIT_DISTRUST"),
        CertEUntrustedRoot => new AuthenticodeResult(AuthenticodeStatus.Untrusted, "CERT_E_UNTRUSTEDROOT"),
        TrustEProviderUnknown => new AuthenticodeResult(AuthenticodeStatus.Error, "TRUST_E_PROVIDER_UNKNOWN"),
        CryptEFileError => new AuthenticodeResult(AuthenticodeStatus.Error, "CRYPT_E_FILE_ERROR"),
        _ => new AuthenticodeResult(AuthenticodeStatus.Invalid, $"WinVerifyTrust returned 0x{hr:X8}"),
    };

    [LibraryImport("wintrust.dll")]
    private static partial int WinVerifyTrust(nint hwnd, Guid* actionId, WintrustData* data);

    [StructLayout(LayoutKind.Sequential)]
    private struct WintrustFileInfo
    {
        public uint CbStruct;
        public char* FilePath;
        public nint FileHandle;
        public Guid* KnownSubject;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct WintrustData
    {
        public uint CbStruct;
        public nint PolicyCallbackData;
        public nint SipClientData;
        public uint UiChoice;
        public uint RevocationChecks;
        public uint UnionChoice;
        public WintrustFileInfo* File;
        public uint StateAction;
        public nint StateData;
        public nint UrlReference;
        public uint ProvFlags;
        public uint UiContext;
        public nint SignatureSettings;
    }
}
