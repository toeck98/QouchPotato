#Requires -Version 5.1
<#
.SYNOPSIS
    Turns on the automatic Windows sign-in. Called by the Inno Setup installer (installed as
    {app}\scripts\qp-autologon.ps1) when the user asked for it in an interactive system-mode setup.

.DESCRIPTION
    The password is stored as the LSA secret "DefaultPassword" (LsaStorePrivateData, the same place Sysinternals
    Autologon uses), never as a registry value. There is no plaintext fallback: if the secret cannot be stored,
    AutoAdminLogon is not set. A plaintext Winlogon\DefaultPassword left by an earlier setup is removed.

    Input comes from environment variables, so that the password is neither on a command line (process list,
    audit log) nor in a file. They are removed from this process before anything else is started:
      QP_AUTOLOGON_USER      account name
      QP_AUTOLOGON_DOMAIN    computer or domain name; may be empty for a user name of the form user@domain
      QP_AUTOLOGON_PASSWORD  password of that account (required, a PIN does not work)

    Exit code 0: done. 1: failed. 2: user or password missing, nothing was changed.
    Needs administrator rights.
#>
[CmdletBinding()]
param()

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

$user = [string]$env:QP_AUTOLOGON_USER
$domain = [string]$env:QP_AUTOLOGON_DOMAIN
$password = [string]$env:QP_AUTOLOGON_PASSWORD
# Before Add-Type: it starts a compiler process, which would inherit the variables.
foreach ($name in @('QP_AUTOLOGON_USER', 'QP_AUTOLOGON_DOMAIN', 'QP_AUTOLOGON_PASSWORD')) {
    [Environment]::SetEnvironmentVariable($name, $null)
}

if ([string]::IsNullOrWhiteSpace($user) -or [string]::IsNullOrEmpty($password)) {
    Write-Warning 'qp-autologon.ps1: user or password missing, nothing was changed.'
    exit 2
}

# C# 5 only: Windows PowerShell 5.1 compiles this with the .NET Framework compiler.
$LsaSource = @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class QpLsaSecret
{
    [StructLayout(LayoutKind.Sequential)]
    private struct LsaString
    {
        public ushort Length;
        public ushort MaximumLength;
        public IntPtr Buffer;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct LsaObjectAttributes
    {
        public int Length;
        public IntPtr RootDirectory;
        public IntPtr ObjectName;
        public uint Attributes;
        public IntPtr SecurityDescriptor;
        public IntPtr SecurityQualityOfService;
    }

    [DllImport("advapi32.dll")]
    private static extern uint LsaOpenPolicy(IntPtr systemName, ref LsaObjectAttributes attributes, uint access, out IntPtr policy);

    [DllImport("advapi32.dll")]
    private static extern uint LsaStorePrivateData(IntPtr policy, ref LsaString keyName, ref LsaString privateData);

    [DllImport("advapi32.dll")]
    private static extern uint LsaClose(IntPtr handle);

    [DllImport("advapi32.dll")]
    private static extern int LsaNtStatusToWinError(uint status);

    private const uint PolicyCreateSecret = 0x20;

    private static LsaString Wrap(IntPtr buffer, int chars)
    {
        LsaString value = new LsaString();
        value.Buffer = buffer;
        value.Length = (ushort)(chars * 2);
        value.MaximumLength = (ushort)((chars + 1) * 2);
        return value;
    }

    private static void Check(uint status)
    {
        if (status != 0) { throw new Win32Exception(LsaNtStatusToWinError(status)); }
    }

    public static void Store(string key, string secret)
    {
        LsaObjectAttributes attributes = new LsaObjectAttributes();
        attributes.Length = Marshal.SizeOf(typeof(LsaObjectAttributes));
        IntPtr policy = IntPtr.Zero;
        IntPtr keyBuffer = IntPtr.Zero;
        IntPtr secretBuffer = IntPtr.Zero;
        try
        {
            Check(LsaOpenPolicy(IntPtr.Zero, ref attributes, PolicyCreateSecret, out policy));
            keyBuffer = Marshal.StringToHGlobalUni(key);
            secretBuffer = Marshal.StringToHGlobalUni(secret);
            LsaString keyName = Wrap(keyBuffer, key.Length);
            LsaString data = Wrap(secretBuffer, secret.Length);
            Check(LsaStorePrivateData(policy, ref keyName, ref data));
        }
        finally
        {
            if (secretBuffer != IntPtr.Zero) { Marshal.ZeroFreeGlobalAllocUnicode(secretBuffer); }
            if (keyBuffer != IntPtr.Zero) { Marshal.FreeHGlobal(keyBuffer); }
            if (policy != IntPtr.Zero) { LsaClose(policy); }
        }
    }
}
'@

try {
    Add-Type -TypeDefinition $LsaSource -IgnoreWarnings
    # The secret first: if it fails, the registry stays as it was.
    [QpLsaSecret]::Store('DefaultPassword', $password)
    $password = $null

    $winlogon = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
    New-ItemProperty -LiteralPath $winlogon -Name 'DefaultUserName' -Value $user -PropertyType String -Force | Out-Null
    New-ItemProperty -LiteralPath $winlogon -Name 'DefaultDomainName' -Value $domain -PropertyType String -Force | Out-Null
    # DefaultPassword (plaintext) would take precedence over the secret, AutoLogonCount would end the automatic
    # sign-in after that many starts, AutoLogonSID may belong to the previous account.
    $values = Get-Item -LiteralPath $winlogon
    foreach ($name in @('DefaultPassword', 'AutoLogonCount', 'AutoLogonSID')) {
        if ($values.GetValueNames() -contains $name) { Remove-ItemProperty -LiteralPath $winlogon -Name $name }
    }
    New-ItemProperty -LiteralPath $winlogon -Name 'AutoAdminLogon' -Value '1' -PropertyType String -Force | Out-Null
    Write-Host 'Automatic sign-in turned on (password stored as LSA secret).'
    exit 0
} catch {
    Write-Warning ('qp-autologon.ps1 failed: {0}' -f $_.Exception.Message)
    exit 1
}
