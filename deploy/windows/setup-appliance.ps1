#Requires -Version 5.1
<#
.SYNOPSIS
    Provisions a Windows 11 machine as a QouchPotato HomeTheater appliance.

.DESCRIPTION
    Idempotent, parameterised provisioning (Windows PowerShell 5.1 and PowerShell 7+):

      a) AutoLogon          Winlogon registry values (or Sysinternals Autologon.exe -> LSA secret)
      b) Taskbar / toasts   Taskbar auto-hide (StuckRects3) and toast/notification suppression
      c) HDR preparation    HDR-for-playback / Auto HDR user settings + per-monitor status report
      d) Jellyfin + mpv     Deploys config\mpv.conf and config\jellyfinMediaPlayer.conf (with backup)
      e) NordVPN WireGuard  Creates C:\ProgramData\QouchPotato\vpn (+ hints, restricted ACL)
      f) Firewall           Inbound LAN rule for the daemon port (Private profile)
      g) Task Scheduler     'QouchPotato-Daemon' (+ optional Hyperion/HyperHDR) at logon
      h) -InstallWin32Koffi Adds 'koffi' to @qouchpotato/daemon and rebuilds the workspace

    Administrator rights are required. Instead of a hard '#Requires -RunAsAdministrator'
    (which would make Get-Command -Syntax / -WhatIf dry runs fail for non-elevated users),
    the script performs its own admin check at runtime; -WhatIf is allowed without elevation.

    No passwords are stored in the repository. If -AutoLogonPassword is omitted and
    Autologon.exe is not available, AutoAdminLogon is NOT enabled and a manual step is reported.

.PARAMETER RepoRoot
    Root of the QouchPotato checkout. Default: two levels above this script.
.PARAMETER DaemonPort
    TCP port of the daemon REST/WebSocket API (firewall rule). Default 8080.
.PARAMETER DaemonEntry
    Daemon entrypoint relative to RepoRoot (or absolute). Default packages\daemon\dist\index.js.
.PARAMETER NodePath
    Path to node.exe. Default: resolved from PATH.
.PARAMETER AutoLogonUser
    User for AutoLogon and for the scheduled tasks. Default: current user.
.PARAMETER AutoLogonDomain
    Domain / computer name of that user. Default: $env:USERDOMAIN.
.PARAMETER AutoLogonPassword
    SecureString password. Used with Autologon.exe if found (LSA secret), otherwise written
    to Winlogon\DefaultPassword (PLAINTEXT in the registry - not recommended).
.PARAMETER AutologonExePath
    Optional explicit path to Sysinternals Autologon.exe / Autologon64.exe.
.PARAMETER FirewallUseRfc1918
    Restrict the firewall rule to RFC1918 ranges instead of LocalSubnet.
.PARAMETER HyperionPath
    Optional explicit path to hyperiond.exe or HyperHDR.exe.
.PARAMETER InstallWin32Koffi
    Runs 'pnpm --filter @qouchpotato/daemon add koffi' and builds the workspace.
.PARAMETER Skip*
    Skip the corresponding step (AutoLogon, Taskbar, Hdr, JellyfinConfig, Vpn, Firewall,
    TaskScheduler, Hyperion).

.EXAMPLE
    .\setup-appliance.ps1 -WhatIf
    Dry run: shows everything that would change.
.EXAMPLE
    $pw = Read-Host 'Password' -AsSecureString
    .\setup-appliance.ps1 -AutoLogonUser htpc -AutoLogonPassword $pw
    Full setup including AutoLogon.
.EXAMPLE
    .\setup-appliance.ps1 -SkipAutoLogon -SkipTaskbar -SkipHdr -InstallWin32Koffi
    Partial setup: Jellyfin/mpv config, VPN dir, firewall, tasks, and koffi.
#>
[CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'Medium')]
param(
    [string]$RepoRoot = (Join-Path $PSScriptRoot '..\..'),
    [ValidateRange(1, 65535)]
    [int]$DaemonPort = 8080,
    [string]$DaemonEntry = 'packages\daemon\dist\index.js',
    [string]$NodePath,

    [string]$AutoLogonUser = $env:USERNAME,
    [string]$AutoLogonDomain = $env:USERDOMAIN,
    [System.Security.SecureString]$AutoLogonPassword,
    [string]$AutologonExePath,

    [switch]$FirewallUseRfc1918,
    [string]$HyperionPath,
    [switch]$InstallWin32Koffi,

    [switch]$SkipAutoLogon,
    [switch]$SkipTaskbar,
    [switch]$SkipHdr,
    [switch]$SkipJellyfinConfig,
    [switch]$SkipVpn,
    [switch]$SkipFirewall,
    [switch]$SkipTaskScheduler,
    [switch]$SkipHyperion
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

$script:Results = New-Object System.Collections.Generic.List[object]
$script:ManualSteps = New-Object System.Collections.Generic.List[string]

$DaemonTaskName = 'QouchPotato-Daemon'
$HyperionTaskName = 'QouchPotato-Hyperion-Ambilight'
$FirewallRuleName = ('QouchPotato Daemon LAN (TCP {0})' -f $DaemonPort)
$VpnDir = Join-Path $env:ProgramData 'QouchPotato\vpn'

# ----------------------------------------------------------------------------
# Helpers
# ----------------------------------------------------------------------------
function Add-Result {
    param([string]$Step, [string]$Status, [string]$Detail = '')
    $script:Results.Add([pscustomobject]@{ Step = $Step; Status = $Status; Detail = $Detail })
}

function Add-Manual {
    param([string]$Text)
    $script:ManualSteps.Add($Text)
}

function Test-IsAdministrator {
    try {
        $id = [Security.Principal.WindowsIdentity]::GetCurrent()
        $principal = New-Object Security.Principal.WindowsPrincipal($id)
        return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    } catch {
        return $false
    }
}

function Set-RegistryValue {
    [CmdletBinding(SupportsShouldProcess = $true)]
    param(
        [Parameter(Mandatory)][string]$Path,
        [Parameter(Mandatory)][string]$Name,
        [Parameter(Mandatory)]$Value,
        [string]$Type = 'DWord',
        [switch]$Mask
    )
    $current = $null
    try { $current = (Get-ItemProperty -LiteralPath $Path -Name $Name -ErrorAction Stop).$Name } catch { $current = $null }
    if ($null -ne $current -and ([string]$current) -eq ([string]$Value)) { return $false }
    $shown = if ($Mask) { '***' } else { [string]$Value }
    if ($PSCmdlet.ShouldProcess(('{0}\{1}' -f $Path, $Name), ('Set {0} = {1}' -f $Type, $shown))) {
        if (-not (Test-Path -LiteralPath $Path)) { New-Item -Path $Path -Force | Out-Null }
        New-ItemProperty -LiteralPath $Path -Name $Name -Value $Value -PropertyType $Type -Force | Out-Null
        return $true
    }
    return $false
}

function Copy-WithBackup {
    [CmdletBinding(SupportsShouldProcess = $true)]
    param([Parameter(Mandatory)][string]$Source, [Parameter(Mandatory)][string]$Destination)
    if (-not (Test-Path -LiteralPath $Source)) { throw ('Source file not found: {0}' -f $Source) }
    if (Test-Path -LiteralPath $Destination) {
        $srcHash = (Get-FileHash -LiteralPath $Source -Algorithm SHA256).Hash
        $dstHash = (Get-FileHash -LiteralPath $Destination -Algorithm SHA256).Hash
        if ($srcHash -eq $dstHash) { return 'unchanged' }
        $backup = '{0}.bak-{1}' -f $Destination, (Get-Date -Format 'yyyyMMdd-HHmmss')
        if ($PSCmdlet.ShouldProcess($Destination, ('Backup to {0}' -f $backup))) {
            Copy-Item -LiteralPath $Destination -Destination $backup -Force
        }
    }
    $dir = Split-Path -Parent $Destination
    if ($PSCmdlet.ShouldProcess($Destination, ('Copy from {0}' -f $Source))) {
        if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
        Copy-Item -LiteralPath $Source -Destination $Destination -Force
        return 'copied'
    }
    return 'whatif'
}

function ConvertFrom-SecureStringPlain {
    param([System.Security.SecureString]$Secure)
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Secure)
    try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}

function Resolve-Executable {
    param([string[]]$Candidates)
    foreach ($c in $Candidates) {
        if ([string]::IsNullOrWhiteSpace($c)) { continue }
        if (Test-Path -LiteralPath $c -PathType Leaf) { return (Resolve-Path -LiteralPath $c).Path }
    }
    return $null
}

# ----------------------------------------------------------------------------
# Steps
# ----------------------------------------------------------------------------
function Step-AutoLogon {
    [CmdletBinding(SupportsShouldProcess = $true)]
    param()
    $step = 'AutoLogon'
    $winlogon = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'

    $tool = Resolve-Executable -Candidates @(
        $AutologonExePath,
        (Join-Path $PSScriptRoot 'Autologon64.exe'),
        (Join-Path $PSScriptRoot 'Autologon.exe')
    )
    if (-not $tool) {
        foreach ($n in 'Autologon64.exe', 'Autologon.exe') {
            $cmd = Get-Command $n -ErrorAction SilentlyContinue
            if ($cmd) { $tool = $cmd.Source; break }
        }
    }

    if ($AutoLogonPassword -and $tool) {
        # Autologon.exe stores the password as an LSA secret (not readable via registry).
        # Note: the password is briefly visible on the child process command line.
        if ($PSCmdlet.ShouldProcess($AutoLogonUser, ('Configure AutoLogon via {0} (LSA secret)' -f $tool))) {
            $plain = ConvertFrom-SecureStringPlain -Secure $AutoLogonPassword
            try {
                & $tool /accepteula $AutoLogonUser $AutoLogonDomain $plain | Out-Null
                if ($LASTEXITCODE -ne 0) { throw ('Autologon exited with code {0}' -f $LASTEXITCODE) }
            } finally { $plain = $null }
            Add-Result $step 'Applied' ('Sysinternals Autologon (LSA secret) for {0}\{1}' -f $AutoLogonDomain, $AutoLogonUser)
        } else {
            Add-Result $step 'WhatIf' 'Would run Sysinternals Autologon'
        }
        return
    }

    if (-not $AutoLogonPassword) {
        $null = Set-RegistryValue -Path $winlogon -Name 'DefaultUserName' -Value $AutoLogonUser -Type String
        $null = Set-RegistryValue -Path $winlogon -Name 'DefaultDomainName' -Value $AutoLogonDomain -Type String
        Add-Result $step 'Partial' 'No password supplied: user/domain set, AutoAdminLogon NOT enabled'
        Add-Manual 'AutoLogon: re-run with -AutoLogonPassword (preferably with Sysinternals Autologon64.exe next to the script or on PATH), or run Autologon.exe manually.'
        return
    }

    Write-Warning 'Autologon.exe not found: the password will be stored in PLAINTEXT in HKLM Winlogon\DefaultPassword. Prefer Sysinternals Autologon (https://learn.microsoft.com/sysinternals/downloads/autologon).'
    $changed = $false
    $changed = (Set-RegistryValue -Path $winlogon -Name 'DefaultUserName' -Value $AutoLogonUser -Type String) -or $changed
    $changed = (Set-RegistryValue -Path $winlogon -Name 'DefaultDomainName' -Value $AutoLogonDomain -Type String) -or $changed
    $plain = ConvertFrom-SecureStringPlain -Secure $AutoLogonPassword
    try {
        $changed = (Set-RegistryValue -Path $winlogon -Name 'DefaultPassword' -Value $plain -Type String -Mask) -or $changed
    } finally { $plain = $null }
    $changed = (Set-RegistryValue -Path $winlogon -Name 'AutoAdminLogon' -Value '1' -Type String) -or $changed
    if ($changed) { Add-Result $step 'Applied' 'Winlogon registry AutoLogon (plaintext DefaultPassword!)' }
    else { Add-Result $step 'Unchanged' 'Already configured' }
    Add-Manual 'AutoLogon: consider replacing the plaintext DefaultPassword with Sysinternals Autologon.exe.'
}

function Step-Taskbar {
    [CmdletBinding(SupportsShouldProcess = $true)]
    param()
    $step = 'Taskbar/Notifications'
    $changed = $false

    # --- Taskbar auto-hide: StuckRects3\Settings byte[8], bit 0x01 = auto-hide ---
    $stuck = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\StuckRects3'
    try {
        $settings = [byte[]](Get-ItemProperty -LiteralPath $stuck -Name Settings -ErrorAction Stop).Settings
        if ($settings.Length -gt 8) {
            if (($settings[8] -band 0x01) -eq 0) {
                $settings[8] = [byte]($settings[8] -bor 0x01)
                if ($PSCmdlet.ShouldProcess($stuck, 'Patch Settings[8] (taskbar auto-hide)')) {
                    Set-ItemProperty -LiteralPath $stuck -Name Settings -Value $settings -Type Binary
                    $changed = $true
                    Add-Manual 'Taskbar: restart explorer.exe (or reboot) for auto-hide to take effect.'
                }
            }
        } else {
            Write-Warning 'StuckRects3\Settings has an unexpected length; taskbar auto-hide skipped.'
        }
    } catch {
        Write-Warning ('StuckRects3 not available ({0}); taskbar auto-hide skipped. Set it once manually (Settings > Personalization > Taskbar > Automatically hide).' -f $_.Exception.Message)
    }

    # --- Toasts / notifications / consumer tips ---
    $push = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\PushNotifications'
    $nocs = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Notifications\Settings'
    $cdm = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\ContentDeliveryManager'
    $changed = (Set-RegistryValue -Path $push -Name 'ToastEnabled' -Value 0) -or $changed
    $changed = (Set-RegistryValue -Path $nocs -Name 'NOC_GLOBAL_SETTING_TOASTS_ENABLED' -Value 0) -or $changed
    $changed = (Set-RegistryValue -Path $nocs -Name 'NOC_GLOBAL_SETTING_ALLOW_TOASTS_ABOVE_LOCK' -Value 0) -or $changed
    $changed = (Set-RegistryValue -Path $nocs -Name 'NOC_GLOBAL_SETTING_ALLOW_NOTIFICATION_SOUND' -Value 0) -or $changed
    foreach ($n in 'SubscribedContent-338389Enabled', 'SubscribedContent-310093Enabled', 'SoftLandingEnabled', 'SystemPaneSuggestionsEnabled') {
        $changed = (Set-RegistryValue -Path $cdm -Name $n -Value 0) -or $changed
    }

    if ($changed) { Add-Result $step 'Applied' 'Taskbar auto-hide + toasts/tips disabled (HKCU)' }
    else { Add-Result $step 'Unchanged' 'Already configured' }
    Add-Manual 'Optional: enable Focus Assist / Do Not Disturb "Alarms only" (stored in an opaque CloudStore blob, not scripted).'
}

function Step-Hdr {
    [CmdletBinding(SupportsShouldProcess = $true)]
    param()
    $step = 'HDR'
    $changed = $false

    # "Stream HDR video" (HDR for playback)
    $video = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\VideoSettings'
    $changed = (Set-RegistryValue -Path $video -Name 'EnableHDRForPlayback' -Value 1) -or $changed

    # Auto HDR: per-user DirectX global settings string, e.g. "AutoHDREnable=2097;"
    $dx = 'HKCU:\Software\Microsoft\DirectX\UserGpuPreferences'
    try {
        $existing = ''
        try { $existing = [string](Get-ItemProperty -LiteralPath $dx -Name DirectXUserGlobalSettings -ErrorAction Stop).DirectXUserGlobalSettings } catch { $existing = '' }
        $parts = @($existing -split ';' | Where-Object { $_ -and ($_ -notmatch '^\s*AutoHDREnable=') })
        $parts += 'AutoHDREnable=2097'
        $value = ($parts -join ';') + ';'
        $changed = (Set-RegistryValue -Path $dx -Name 'DirectXUserGlobalSettings' -Value $value -Type String) -or $changed
    } catch {
        Write-Warning ('Could not set Auto HDR preference: {0}' -f $_.Exception.Message)
    }

    # Per-monitor status report (best effort, never fatal)
    try {
        $store = 'HKLM:\SYSTEM\CurrentControlSet\Control\GraphicsDrivers\MonitorDataStore'
        $found = 0
        if (Test-Path -LiteralPath $store) {
            foreach ($key in Get-ChildItem -LiteralPath $store -ErrorAction SilentlyContinue) {
                try {
                    $props = Get-ItemProperty -LiteralPath $key.PSPath -ErrorAction Stop
                    $hdrProps = @($props.PSObject.Properties | Where-Object { $_.Name -match 'HDR|AdvancedColor|AutoColor' })
                    if ($hdrProps.Count -gt 0) {
                        $found++
                        $txt = ($hdrProps | ForEach-Object { '{0}={1}' -f $_.Name, $_.Value }) -join ', '
                        Write-Host ('  HDR monitor {0}: {1}' -f $key.PSChildName, $txt)
                    }
                } catch { Write-Verbose ('Skipping monitor key {0}' -f $key.PSChildName) }
            }
        }
        if ($found -eq 0) { Write-Host '  HDR status: no per-monitor HDR keys found (monitor key layout differs or HDR never toggled).' }
    } catch {
        Write-Warning ('HDR monitor status unavailable: {0}' -f $_.Exception.Message)
    }

    if ($changed) { Add-Result $step 'Applied' 'HDR playback + Auto HDR user preferences set' }
    else { Add-Result $step 'Unchanged' 'Already configured' }
    Add-Manual 'HDR: the per-display HDR switch cannot be set reliably by script. Enable it once in Settings > System > Display > HDR (or press Win+Alt+B) on the TV output.'
}

function Step-JellyfinConfig {
    [CmdletBinding(SupportsShouldProcess = $true)]
    param()
    $step = 'Jellyfin/mpv config'
    $target = Join-Path $env:LOCALAPPDATA 'JellyfinMediaPlayer'
    $r1 = Copy-WithBackup -Source (Join-Path $RepoRoot 'config\mpv.conf') -Destination (Join-Path $target 'mpv.conf')
    $r2 = Copy-WithBackup -Source (Join-Path $RepoRoot 'config\jellyfinMediaPlayer.conf') -Destination (Join-Path $target 'jellyfinmediaplayer.conf')
    $detail = 'mpv.conf: {0}, jellyfinmediaplayer.conf: {1}' -f $r1, $r2
    if (($r1 -eq 'unchanged') -and ($r2 -eq 'unchanged')) { Add-Result $step 'Unchanged' $detail }
    elseif (($r1 -eq 'whatif') -or ($r2 -eq 'whatif')) { Add-Result $step 'WhatIf' $detail }
    else { Add-Result $step 'Applied' $detail }
}

function Step-Vpn {
    [CmdletBinding(SupportsShouldProcess = $true)]
    param()
    $step = 'NordVPN WireGuard dir'
    $changed = $false
    if (-not (Test-Path -LiteralPath $VpnDir)) {
        if ($PSCmdlet.ShouldProcess($VpnDir, 'Create directory')) {
            New-Item -ItemType Directory -Path $VpnDir -Force | Out-Null
            $changed = $true
        }
    }
    if (Test-Path -LiteralPath $VpnDir) {
        # WireGuard profiles contain private keys: SYSTEM + Administrators only.
        if ($PSCmdlet.ShouldProcess($VpnDir, 'Restrict ACL to SYSTEM and Administrators')) {
            & icacls.exe $VpnDir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
            if ($LASTEXITCODE -ne 0) { Write-Warning ('icacls failed with exit code {0}' -f $LASTEXITCODE) }
        }
        $readme = Join-Path $VpnDir 'README.txt'
        if (-not (Test-Path -LiteralPath $readme)) {
            $lines = @(
                'QouchPotato - NordLynx (WireGuard) profiles',
                '',
                'Place one profile per country here, named:  nordlynx-<country>.conf',
                '  e.g. nordlynx-germany.conf, nordlynx-switzerland.conf',
                '',
                'Create them from your NordVPN WireGuard/NordLynx key (nordvpn.com > Manual setup).',
                'Keep LAN traffic outside the tunnel, i.e. in [Peer] use AllowedIPs that EXCLUDE',
                '192.168.0.0/16, 10.0.0.0/8 and 172.16.0.0/12 (Home Assistant, Jellyfin, WLED, PWA).',
                '',
                'The daemon installs a profile with:  wireguard.exe /installtunnelservice <file>',
                'and removes it with:                  wireguard.exe /uninstalltunnelservice nordlynx-<country>',
                'This folder is readable by SYSTEM and Administrators only (private keys).'
            )
            if ($PSCmdlet.ShouldProcess($readme, 'Write hint file')) {
                Set-Content -LiteralPath $readme -Value $lines -Encoding UTF8
                $changed = $true
            }
        }
    }
    if ($changed) { Add-Result $step 'Applied' $VpnDir } else { Add-Result $step 'Unchanged' $VpnDir }
    $profiles = @()
    if (Test-Path -LiteralPath $VpnDir) { $profiles = @(Get-ChildItem -LiteralPath $VpnDir -Filter 'nordlynx-*.conf' -ErrorAction SilentlyContinue) }
    if ($profiles.Count -eq 0) { Add-Manual ('NordVPN: place nordlynx-<country>.conf profiles in {0} and install WireGuard for Windows.' -f $VpnDir) }
    if (-not (Get-Command 'wireguard.exe' -ErrorAction SilentlyContinue) -and -not (Test-Path -LiteralPath (Join-Path $env:ProgramFiles 'WireGuard\wireguard.exe'))) {
        Add-Manual 'NordVPN: WireGuard for Windows (wireguard.exe) was not found - install it for silent tunnel mode.'
    }
}

function Step-Firewall {
    [CmdletBinding(SupportsShouldProcess = $true)]
    param()
    $step = 'Firewall'
    if ($FirewallUseRfc1918) { $remote = @('192.168.0.0/16', '10.0.0.0/8', '172.16.0.0/12') } else { $remote = @('LocalSubnet') }
    $existing = Get-NetFirewallRule -DisplayName $FirewallRuleName -ErrorAction SilentlyContinue
    if ($PSCmdlet.ShouldProcess($FirewallRuleName, ('Create/update inbound rule TCP {0}, Private profile, remote {1}' -f $DaemonPort, ($remote -join ',')))) {
        if ($existing) { $existing | Remove-NetFirewallRule }
        New-NetFirewallRule -DisplayName $FirewallRuleName `
            -Description 'QouchPotato daemon API: mobile PWA and Home Assistant (LAN only)' `
            -Direction Inbound -Action Allow -Protocol TCP -LocalPort $DaemonPort `
            -Profile Private -RemoteAddress $remote | Out-Null
        Add-Result $step 'Applied' ('{0} -> {1}' -f $FirewallRuleName, ($remote -join ','))
    } else {
        Add-Result $step 'WhatIf' $FirewallRuleName
    }
    try {
        $public = @(Get-NetConnectionProfile -ErrorAction Stop | Where-Object { $_.NetworkCategory -ne 'Private' -and $_.NetworkCategory -ne 'DomainAuthenticated' })
        if ($public.Count -gt 0) {
            Add-Manual ('Firewall: network "{0}" is not Private - set it to Private or the LAN rule will not apply.' -f $public[0].Name)
        }
    } catch { Write-Verbose 'Network profile check unavailable.' }
}

function Step-TaskScheduler {
    [CmdletBinding(SupportsShouldProcess = $true)]
    param()
    $step = 'Task Scheduler'
    $userId = if ($AutoLogonDomain) { '{0}\{1}' -f $AutoLogonDomain, $AutoLogonUser } else { $AutoLogonUser }

    $node = $NodePath
    if (-not $node) {
        $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
        if ($cmd) { $node = $cmd.Source }
    }
    $entry = $DaemonEntry
    if (-not [IO.Path]::IsPathRooted($entry)) { $entry = Join-Path $RepoRoot $entry }

    if (-not $node) {
        Add-Result $step 'Failed' 'node.exe not found (install Node.js >= 22 or pass -NodePath)'
        Add-Manual 'Install Node.js >= 22 LTS and re-run to register the daemon task.'
    } else {
        if (-not (Test-Path -LiteralPath $entry)) {
            Write-Warning ('Daemon entrypoint not found yet: {0} (run "pnpm install; pnpm -r build" or use -InstallWin32Koffi). Task is registered anyway.' -f $entry)
            Add-Manual 'Build the workspace (pnpm install; pnpm -r build) so the daemon entrypoint exists.'
        }
        $action = New-ScheduledTaskAction -Execute $node -Argument ('"{0}"' -f $entry) -WorkingDirectory $RepoRoot
        $trigger = New-ScheduledTaskTrigger -AtLogOn -User $userId
        $settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
            -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
            -StartWhenAvailable -MultipleInstances IgnoreNew
        # Interactive + Highest: Win32 window focus / SendInput need the user session; WireGuard needs elevation.
        $principal = New-ScheduledTaskPrincipal -UserId $userId -LogonType Interactive -RunLevel Highest
        if ($PSCmdlet.ShouldProcess($DaemonTaskName, ('Register scheduled task (AtLogOn, {0})' -f $userId))) {
            Register-ScheduledTask -TaskName $DaemonTaskName -Action $action -Trigger $trigger -Settings $settings `
                -Principal $principal -Description 'QouchPotato core daemon (starts at logon, restarts on failure)' -Force | Out-Null
            Add-Result $step 'Applied' ('{0}: {1} "{2}"' -f $DaemonTaskName, $node, $entry)
        } else {
            Add-Result $step 'WhatIf' $DaemonTaskName
        }
    }

    if ($SkipHyperion) { Add-Result 'Hyperion task' 'Skipped' '-SkipHyperion'; return }

    $pf = $env:ProgramFiles
    $pf86 = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
    if (-not $pf86) { $pf86 = $pf }
    $hyp = Resolve-Executable -Candidates @(
        $HyperionPath,
        (Join-Path $pf 'HyperHDR\bin\HyperHDR.exe'),
        (Join-Path $pf 'HyperHDR\HyperHDR.exe'),
        (Join-Path $pf 'Hyperion\bin\hyperiond.exe'),
        (Join-Path $pf 'Hyperion\hyperiond.exe'),
        (Join-Path $pf86 'Hyperion\bin\hyperiond.exe'),
        (Join-Path $env:LOCALAPPDATA 'Programs\HyperHDR\bin\HyperHDR.exe'),
        (Join-Path $env:LOCALAPPDATA 'Programs\Hyperion\bin\hyperiond.exe')
    )
    if (-not $hyp) {
        foreach ($n in 'HyperHDR.exe', 'hyperiond.exe') {
            $cmd = Get-Command $n -ErrorAction SilentlyContinue
            if ($cmd) { $hyp = $cmd.Source; break }
        }
    }
    if (-not $hyp) {
        Add-Result 'Hyperion task' 'Skipped' 'No local hyperiond.exe / HyperHDR.exe found (remote instance?)'
        return
    }
    $hAction = New-ScheduledTaskAction -Execute $hyp -WorkingDirectory (Split-Path -Parent $hyp)
    $hTrigger = New-ScheduledTaskTrigger -AtLogOn -User $userId
    $hTrigger.Delay = 'PT15S'
    $hSettings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew
    $hPrincipal = New-ScheduledTaskPrincipal -UserId $userId -LogonType Interactive -RunLevel Limited
    if ($PSCmdlet.ShouldProcess($HyperionTaskName, ('Register scheduled task for {0}' -f $hyp))) {
        Register-ScheduledTask -TaskName $HyperionTaskName -Action $hAction -Trigger $hTrigger -Settings $hSettings `
            -Principal $hPrincipal -Description 'Hyperion.NG / HyperHDR ambilight autostart' -Force | Out-Null
        Add-Result 'Hyperion task' 'Applied' ('{0}: {1}' -f $HyperionTaskName, $hyp)
    } else {
        Add-Result 'Hyperion task' 'WhatIf' $hyp
    }
}

function Step-InstallKoffi {
    [CmdletBinding(SupportsShouldProcess = $true)]
    param()
    $step = 'koffi'
    $pnpm = Get-Command pnpm -ErrorAction SilentlyContinue
    if (-not $pnpm) {
        Add-Result $step 'Failed' 'pnpm not found (npm i -g pnpm / corepack enable)'
        Add-Manual 'Install pnpm, then run: pnpm --filter @qouchpotato/daemon add koffi; pnpm -r build'
        return
    }
    if ($PSCmdlet.ShouldProcess($RepoRoot, 'pnpm install; pnpm --filter @qouchpotato/daemon add koffi; pnpm -r build')) {
        Push-Location -LiteralPath $RepoRoot
        try {
            & $pnpm.Source install
            if ($LASTEXITCODE -ne 0) { throw ('pnpm install failed ({0})' -f $LASTEXITCODE) }
            & $pnpm.Source --filter '@qouchpotato/daemon' add koffi
            if ($LASTEXITCODE -ne 0) { throw ('pnpm add koffi failed ({0})' -f $LASTEXITCODE) }
            & $pnpm.Source -r build
            if ($LASTEXITCODE -ne 0) { throw ('pnpm -r build failed ({0})' -f $LASTEXITCODE) }
        } finally { Pop-Location }
        Add-Result $step 'Applied' 'koffi added to @qouchpotato/daemon, workspace built'
    } else {
        Add-Result $step 'WhatIf' 'Would install koffi and build'
    }
}

function Invoke-Step {
    param([string]$Name, [switch]$Skip, [scriptblock]$Body)
    if ($Skip) { Add-Result $Name 'Skipped' 'switch'; return }
    Write-Host ('==> {0}' -f $Name)
    try { & $Body }
    catch {
        Add-Result $Name 'Failed' $_.Exception.Message
        Write-Warning ('{0} failed: {1}' -f $Name, $_.Exception.Message)
    }
}

# ----------------------------------------------------------------------------
# Main
# ----------------------------------------------------------------------------
if ($env:OS -ne 'Windows_NT') {
    throw 'setup-appliance.ps1 can only be run on Windows.'
}
if (-not (Test-IsAdministrator)) {
    if ($WhatIfPreference) {
        Write-Warning 'Not elevated: continuing because -WhatIf is set (nothing will be changed).'
    } else {
        throw 'Administrator rights required. Start an elevated PowerShell (Run as administrator) and re-run, or use -WhatIf for a dry run.'
    }
}
$RepoRoot = [IO.Path]::GetFullPath($RepoRoot)
if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot 'config\mpv.conf'))) {
    throw ('RepoRoot does not look like a QouchPotato checkout (config\mpv.conf missing): {0}' -f $RepoRoot)
}
Write-Host ('QouchPotato appliance setup - RepoRoot: {0}' -f $RepoRoot)

# Steps run via script blocks so that $WhatIfPreference / $ConfirmPreference propagate.
Invoke-Step 'AutoLogon' -Skip:$SkipAutoLogon { Step-AutoLogon }
Invoke-Step 'Taskbar/Notifications' -Skip:$SkipTaskbar { Step-Taskbar }
Invoke-Step 'HDR' -Skip:$SkipHdr { Step-Hdr }
Invoke-Step 'Jellyfin/mpv config' -Skip:$SkipJellyfinConfig { Step-JellyfinConfig }
Invoke-Step 'NordVPN WireGuard dir' -Skip:$SkipVpn { Step-Vpn }
Invoke-Step 'Firewall' -Skip:$SkipFirewall { Step-Firewall }
# koffi first so the build exists when the daemon task is registered
Invoke-Step 'koffi' -Skip:(-not $InstallWin32Koffi) { Step-InstallKoffi }
Invoke-Step 'Task Scheduler' -Skip:$SkipTaskScheduler { Step-TaskScheduler }

Write-Host ''
Write-Host '=== Summary ==='
$script:Results | Format-Table -AutoSize -Wrap | Out-String | Write-Host
if ($script:ManualSteps.Count -gt 0) {
    Write-Host 'Manual steps remaining:'
    foreach ($m in ($script:ManualSteps | Select-Object -Unique)) { Write-Host ('  - {0}' -f $m) }
}
if (@($script:Results | Where-Object { $_.Status -eq 'Applied' }).Count -gt 0) {
    Write-Host 'A restart (or at least sign-out/sign-in) is recommended for AutoLogon, taskbar and HDR changes.'
}
if (@($script:Results | Where-Object { $_.Status -eq 'Failed' }).Count -gt 0) { exit 1 }
