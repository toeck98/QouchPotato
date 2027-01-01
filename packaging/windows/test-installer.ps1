#Requires -Version 5.1
<#
.SYNOPSIS
    End-to-end test of the Inno Setup installer: silent install, checks, repair, silent uninstall.

.DESCRIPTION
    User mode (default, no admin rights needed):
      1. /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /CURRENTUSER /DIR=<temp>\app /DATADIR=<temp>\data /LOG=<log>
      2. install.json parses, mode == "user", data_dir / install_dir / installer_version / installed_at are right
      3. bundled node.exe runs packages\daemon\dist\main.js --help; qp-winhelper/qp-broker/qp-updater/qp-splash exist
      4. data directories exist, the last-good installer copy exists
      5. "repair --json" (resolves the data dir from install.json) is ok; after deleting a data sub directory and
         corrupting settings.json, repair recreates the directory and moves settings.json aside
      6. unins000.exe /VERYSILENT /SUPPRESSMSGBOXES /NORESTART: app dir cleaned, scheduled task removed,
         data dir (incl. secrets) NOT deleted
      7. the temp dir is removed (unless -KeepTemp)
    -TestSystemMode (elevated only): the same with /ALLUSERS plus service, tasks and ACL checks; no firewall rule by
    default, a second setup with /MERGETASKS="firewall" adds it. The uninstall runs with /PURGEDATA and verifies that
    the data dir is deleted and the firewall rules are gone.

.PARAMETER InstallerPath
    Default: <OutputRoot>\dist\QouchPotato-Setup-<Version>-x64.exe
#>
[CmdletBinding()]
param(
    [string]$InstallerPath,
    [string]$Version = $env:QP_APP_VERSION,
    [string]$OutputRoot,
    [switch]$TestSystemMode,
    [switch]$KeepTemp,
    # Run even if QouchPotato is already installed for this user / machine (the test install replaces its registration).
    [switch]$Force,
    [int]$TimeoutSeconds = 300
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'lib\QpPackaging.ps1')

$AppId = '{B0FDAF43-5E4B-4527-A7AE-1A84C483EBD1}'
$TaskPath = '\QouchPotato\'
$ServiceName = 'QouchPotatoBroker'
$FirewallRule = 'QouchPotato Daemon (TCP 8080)'
$DiscoveryRule = 'QouchPotato mDNS (UDP 5353)'

$RepoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
if (-not $OutputRoot) { $OutputRoot = Join-Path $RepoRoot 'artifacts\packaging' }
if (-not $Version) { $Version = [string](Get-Content -LiteralPath (Join-Path $RepoRoot 'package.json') -Raw | ConvertFrom-Json).version }
if (-not $InstallerPath) { $InstallerPath = Join-Path $OutputRoot ('dist\' + (Get-QpInstallerFileName -Version $Version)) }
if (-not (Test-Path -LiteralPath $InstallerPath -PathType Leaf)) { throw ('Installer not found: {0}' -f $InstallerPath) }
$InstallerPath = (Resolve-Path -LiteralPath $InstallerPath).Path

$script:Failures = New-Object System.Collections.Generic.List[string]
function Check {
    param([bool]$Condition, [string]$Message)
    if ($Condition) { Write-Host ('  [ok]   {0}' -f $Message) }
    else { Write-Host ('  [FAIL] {0}' -f $Message); $script:Failures.Add($Message) }
}

function Test-IsAdministrator {
    $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Get-UninstallKey {
    param([bool]$System)
    $root = if ($System) { 'HKLM:' } else { 'HKCU:' }
    return ('{0}\Software\Microsoft\Windows\CurrentVersion\Uninstall\{1}_is1' -f $root, $AppId)
}

function Get-QpTask {
    param([string]$Name)
    return Get-ScheduledTask -TaskPath $TaskPath -TaskName $Name -ErrorAction SilentlyContinue
}

function Same-Path {
    param([string]$A, [string]$B)
    if (-not $A -or -not $B) { return $false }
    $na = [System.IO.Path]::GetFullPath($A).TrimEnd('\')
    $nb = [System.IO.Path]::GetFullPath($B).TrimEnd('\')
    return [string]::Equals($na, $nb, [StringComparison]::OrdinalIgnoreCase)
}

function Invoke-Daemon {
    param([string]$AppDir, [string[]]$Arguments)
    $node = Join-Path $AppDir 'node.exe'
    $main = Join-Path $AppDir 'packages\daemon\dist\main.js'
    # stdout only (JSON for "repair --json"); stderr goes to the console.
    $out = & $node $main @Arguments | Out-String
    return [pscustomobject]@{ ExitCode = $LASTEXITCODE; Output = $out }
}

# The automatic sign-in settings a silent setup must leave alone (values are compared, never printed).
function Get-AutoLogonState {
    $key = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
    return (@('AutoAdminLogon', 'DefaultUserName', 'DefaultDomainName', 'DefaultPassword') | ForEach-Object {
            $property = $key.PSObject.Properties[$_]
            if ($property) { '{0}={1}' -f $_, $property.Value } else { '{0} absent' -f $_ }
        }) -join "`n"
}

function Wait-Until {
    param([scriptblock]$Condition, [int]$Seconds)
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $deadline) {
        if (& $Condition) { return $true }
        Start-Sleep -Milliseconds 500
    }
    return [bool](& $Condition)
}

function Show-Log {
    param([string]$Path)
    if (Test-Path -LiteralPath $Path) {
        Write-Host ('----- {0} (last 80 lines) -----' -f $Path)
        Get-Content -LiteralPath $Path -Tail 80 | ForEach-Object { Write-Host $_ }
    }
}

$system = [bool]$TestSystemMode
if ($system -and -not (Test-IsAdministrator)) { throw '-TestSystemMode requires an elevated (Administrator) PowerShell' }
$modeName = if ($system) { 'system' } else { 'user' }
if ((Test-Path -LiteralPath (Get-UninstallKey -System $system)) -and -not $Force) {
    throw ('QouchPotato is already installed in {0} mode on this machine; the test would replace its registration. Use -Force to run anyway.' -f $modeName)
}

# Environment overrides would point the daemon elsewhere than install.json.
Get-ChildItem Env: | Where-Object { $_.Name -like 'QOUCHPOTATO_*' } | ForEach-Object { Remove-Item -LiteralPath ('Env:' + $_.Name) }

$temp = Join-Path ([System.IO.Path]::GetTempPath()) ('qp-installer-test-' + [guid]::NewGuid().ToString('N').Substring(0, 12))
$appDir = Join-Path $temp 'app'
$dataDir = Join-Path $temp 'data'
$installLog = Join-Path $temp 'install.log'
$uninstallLog = Join-Path $temp 'uninstall.log'
New-Item -ItemType Directory -Path $temp -Force | Out-Null
$installed = $false

Write-Host ('== Installer test ({0} mode): {1}' -f $modeName, $InstallerPath)
Write-Host ('   app dir {0}, data dir {1}' -f $appDir, $dataDir)
try {
    # --- install ------------------------------------------------------------------------------------------
    $modeSwitch = if ($system) { '/ALLUSERS' } else { '/CURRENTUSER' }
    $installArgs = '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART {0} /DIR="{1}" /DATADIR="{2}" /LOG="{3}"' -f $modeSwitch, $appDir, $dataDir, $installLog
    Write-Host ('> setup {0}' -f $installArgs)
    $autoLogonBefore = Get-AutoLogonState
    $p = Start-Process -FilePath $InstallerPath -ArgumentList $installArgs -Wait -PassThru
    $installed = $true
    if ($p.ExitCode -ne 0) { Show-Log $installLog; throw ('Setup exited with code {0}' -f $p.ExitCode) }
    Check (Test-Path -LiteralPath (Get-UninstallKey -System $system)) ('uninstall entry registered ({0})' -f $modeName)
    Check ((Get-AutoLogonState) -ceq $autoLogonBefore) 'silent setup left the automatic sign-in unchanged'
    Check (Test-Path -LiteralPath (Join-Path $appDir 'scripts\qp-autologon.ps1') -PathType Leaf) 'scripts\qp-autologon.ps1 installed'

    # --- install.json -------------------------------------------------------------------------------------
    $installJsonPath = Join-Path $appDir 'install.json'
    Check (Test-Path -LiteralPath $installJsonPath -PathType Leaf) 'install.json exists'
    $raw = [System.IO.File]::ReadAllBytes($installJsonPath)
    Check ($raw.Length -gt 0 -and $raw[0] -eq [byte][char]'{') 'install.json has no BOM and starts with "{"'
    $rawText = [System.Text.Encoding]::UTF8.GetString($raw)
    $ij = $rawText | ConvertFrom-Json
    Check ($ij.schema_version -eq 1) 'install.json schema_version == 1'
    Check ($ij.mode -eq $modeName) ('install.json mode == "{0}" (got "{1}")' -f $modeName, $ij.mode)
    Check (Same-Path $ij.data_dir $dataDir) ('install.json data_dir == {0} (got {1})' -f $dataDir, $ij.data_dir)
    Check (Same-Path $ij.install_dir $appDir) ('install.json install_dir == {0} (got {1})' -f $appDir, $ij.install_dir)
    Check ($ij.installer_version -ceq $Version) ('install.json installer_version == {0}' -f $Version)
    # Match raw JSON text because PowerShell ConvertFrom-Json auto-parses ISO-8601 strings into [datetime].
    Check ($rawText -match '"installed_at"\s*:\s*"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ"') ('install.json installed_at is ISO-8601 UTC ({0})' -f $ij.installed_at)

    # --- payload ------------------------------------------------------------------------------------------
    foreach ($exe in @('node.exe', 'bin\qp-winhelper.exe', 'bin\qp-broker.exe', 'bin\qp-updater.exe', 'bin\qp-splash.exe')) {
        Check (Test-Path -LiteralPath (Join-Path $appDir $exe) -PathType Leaf) ('{0} installed' -f $exe)
    }
    foreach ($exe in @('bin\qp-broker.exe', 'bin\qp-updater.exe')) {
        $null = & (Join-Path $appDir $exe) --version 2>&1
        Check ($LASTEXITCODE -eq 0) ('{0} --version exits 0' -f $exe)
    }
    $help = Invoke-Daemon -AppDir $appDir -Arguments @('--help')
    Check ($help.ExitCode -eq 0 -and $help.Output -match 'qouchpotato-daemon repair') 'node.exe packages\daemon\dist\main.js --help'
    $koffi = & (Join-Path $appDir 'node.exe') -e (Get-QpKoffiProbe) (Join-Path $appDir 'packages\daemon\dist\main.js') 2>&1
    Check ($LASTEXITCODE -eq 0 -and ($koffi | Out-String) -match 'koffi ok') 'installed koffi can call Windows'
    foreach ($d in @('config', 'state', 'secrets', 'cache\images', 'cache\steam', 'cache\immich', 'cache\trailers', 'cache\yt-dlp', 'tools', 'logs', 'updates', 'vpn')) {
        Check (Test-Path -LiteralPath (Join-Path $dataDir $d) -PathType Container) ('data dir {0} created' -f $d)
    }
    Check (Test-Path -LiteralPath (Join-Path $dataDir 'updates\last-good\QouchPotato-Setup-last-good.exe') -PathType Leaf) 'last-good installer copy saved'

    # Default tasks: start menu shortcut yes, desktop icon no.
    $programs = [Environment]::GetFolderPath($(if ($system) { 'CommonPrograms' } else { 'Programs' }))
    $desktop = [Environment]::GetFolderPath($(if ($system) { 'CommonDesktopDirectory' } else { 'DesktopDirectory' }))
    $startMenuLink = Join-Path $programs 'QouchPotato.lnk'
    Check (Test-Path -LiteralPath $startMenuLink -PathType Leaf) 'start menu shortcut created'
    Check (-not (Test-Path -LiteralPath (Join-Path $desktop 'QouchPotato.lnk'))) 'no desktop icon by default'
    Check (Test-Path -LiteralPath (Join-Path $appDir 'qouchpotato.ico') -PathType Leaf) 'qouchpotato.ico installed'

    $daemonTask = Get-QpTask 'Daemon'
    if ($daemonTask) {
        Check ($daemonTask.Principal.RunLevel -eq 'Limited') 'scheduled task \QouchPotato\Daemon is not elevated (RunLevel Limited)'
        Check (Same-Path $daemonTask.Actions[0].Execute (Join-Path $appDir 'bin\qp-splash.exe')) 'scheduled task runs qp-splash.exe'
        Check ($daemonTask.Actions[0].Arguments -eq '--daemon') 'scheduled task runs qp-splash.exe --daemon'
    } elseif ($system) {
        Check $false 'scheduled task \QouchPotato\Daemon registered'
    } else {
        Write-Warning 'Scheduled task \QouchPotato\Daemon was not registered (allowed in user mode on restricted accounts).'
    }

    if ($system) {
        $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
        Check ($null -ne $svc) ('service {0} registered' -f $ServiceName)
        if ($svc) { Check ($svc.Status -eq 'Running') ('service {0} running (status {1})' -f $ServiceName, $svc.Status) }
        Check ($null -eq (Get-NetFirewallRule -DisplayName $FirewallRule -ErrorAction SilentlyContinue)) 'no firewall rule by default (opt-in)'
        Check ($null -eq (Get-NetFirewallRule -DisplayName $DiscoveryRule -ErrorAction SilentlyContinue)) 'no discovery firewall rule by default (opt-in)'
        Check ($null -ne (Get-QpTask 'Updater')) 'scheduled task \QouchPotato\Updater registered'
        foreach ($d in @('secrets', 'updates', 'vpn')) {
            $acl = Get-Acl -LiteralPath (Join-Path $dataDir $d)
            Check $acl.AreAccessRulesProtected ('{0}: inheritance disabled' -f $d)
            $sids = @($acl.Access | ForEach-Object { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value })
            Check ($sids -contains 'S-1-5-18' -and $sids -contains 'S-1-5-32-544') ('{0}: SYSTEM + Administrators' -f $d)
            if ($d -ne 'updates') { Check (-not ($sids -contains 'S-1-5-32-545')) ('{0}: no BUILTIN\Users access' -f $d) }
        }
    } elseif (-not (Test-Path -LiteralPath (Get-UninstallKey -System $true))) {
        # Only meaningful if no system-mode install (which owns the rule) exists on this machine.
        Check ($null -eq (Get-NetFirewallRule -DisplayName $FirewallRule -ErrorAction SilentlyContinue)) 'user mode did not add a firewall rule'
    }

    # --- repair ---------------------------------------------------------------------------------------------
    $repair = Invoke-Daemon -AppDir $appDir -Arguments @('repair', '--json')
    Check ($repair.ExitCode -eq 0) ('repair exits 0 (got {0})' -f $repair.ExitCode)
    $summary = $repair.Output | ConvertFrom-Json
    Check ($summary.ok -eq $true -and $summary.mode -eq $modeName) ('repair resolved mode {0} from install.json' -f $modeName)
    Check (Same-Path $summary.dataDir $dataDir) 'repair resolved the data dir from install.json'

    $secretMarker = Join-Path $dataDir 'secrets\installer-test.txt'
    Set-Content -LiteralPath $secretMarker -Value 'keep' -Encoding ASCII
    Remove-Item -LiteralPath (Join-Path $dataDir 'cache\trailers') -Recurse -Force
    Set-Content -LiteralPath (Join-Path $dataDir 'state\settings.json') -Value '{ broken' -Encoding ASCII
    $repair2 = Invoke-Daemon -AppDir $appDir -Arguments @('repair', '--json')
    $summary2 = $repair2.Output | ConvertFrom-Json
    Check ($repair2.ExitCode -eq 0 -and $summary2.ok -eq $true) 'repair after damage exits 0'
    Check (@($summary2.createdDirs | Where-Object { $_ -like '*trailers' }).Count -eq 1) 'repair recreated cache\trailers'
    Check (@(Get-ChildItem -LiteralPath (Join-Path $dataDir 'state') -Filter 'settings.json.bak-*').Count -eq 1) 'repair moved the corrupt settings.json aside'
    Check (Test-Path -LiteralPath $secretMarker) 'repair left secrets\ untouched'

    # --- firewall (opt-in) ----------------------------------------------------------------------------------
    if ($system) {
        # Installing again with the task selected, so that the uninstaller has rules to remove.
        $p = Start-Process -FilePath $InstallerPath -ArgumentList ($installArgs + ' /MERGETASKS="firewall"') -Wait -PassThru
        Check ($p.ExitCode -eq 0) ('setup with the firewall task exits 0 (got {0})' -f $p.ExitCode)
        foreach ($name in @($FirewallRule, $DiscoveryRule)) {
            $rule = @(Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue)
            Check ($rule.Count -eq 1) ('firewall rule added with the task: {0}' -f $name)
            if ($rule.Count -eq 1) {
                Check ([string]$rule[0].Profile -eq 'Domain, Private') ('{0}: private and domain networks only (got {1})' -f $name, $rule[0].Profile)
                Check (($rule[0] | Get-NetFirewallAddressFilter).RemoteAddress -eq 'LocalSubnet') ('{0}: local subnet only' -f $name)
            }
        }
    }

    # --- uninstall ----------------------------------------------------------------------------------------
    $uninstaller = Join-Path $appDir 'unins000.exe'
    Check (Test-Path -LiteralPath $uninstaller -PathType Leaf) 'unins000.exe exists'
    $uninstallArgs = '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /LOG="{0}"' -f $uninstallLog
    if ($system) { $uninstallArgs += ' /PURGEDATA' }
    Write-Host ('> unins000 {0}' -f $uninstallArgs)
    $u = Start-Process -FilePath $uninstaller -ArgumentList $uninstallArgs -Wait -PassThru
    Check ($u.ExitCode -eq 0) ('uninstaller exit code 0 (got {0})' -f $u.ExitCode)
    # The uninstaller re-launches itself from %TEMP%; wait for the real work to finish.
    $gone = Wait-Until -Seconds $TimeoutSeconds -Condition {
        -not (Test-Path -LiteralPath (Get-UninstallKey -System $system)) -and -not (Test-Path -LiteralPath (Join-Path $appDir 'node.exe'))
    }
    $installed = -not $gone
    Check $gone 'uninstall finished (registration and payload removed)'
    $null = Wait-Until -Seconds 30 -Condition { -not (Test-Path -LiteralPath $appDir) -or @(Get-ChildItem -LiteralPath $appDir -Recurse -Force -File).Count -eq 0 }
    $leftovers = @()
    if (Test-Path -LiteralPath $appDir) { $leftovers = @(Get-ChildItem -LiteralPath $appDir -Recurse -Force -File) }
    Check ($leftovers.Count -eq 0) ('app dir cleaned ({0} files left)' -f $leftovers.Count)
    Check ($null -eq (Get-QpTask 'Daemon')) 'scheduled task \QouchPotato\Daemon removed'
    Check (-not (Test-Path -LiteralPath $startMenuLink)) 'start menu shortcut removed'
    if ($system) {
        Check ($null -eq (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue)) ('service {0} removed' -f $ServiceName)
        Check ($null -eq (Get-NetFirewallRule -DisplayName $FirewallRule -ErrorAction SilentlyContinue)) 'firewall rule removed'
        Check ($null -eq (Get-NetFirewallRule -DisplayName $DiscoveryRule -ErrorAction SilentlyContinue)) 'discovery firewall rule removed'
        Check ($null -eq (Get-QpTask 'Updater')) 'scheduled task \QouchPotato\Updater removed'
        Check (-not (Test-Path -LiteralPath $dataDir)) 'data dir deleted with /PURGEDATA'
    } else {
        Check (Test-Path -LiteralPath $secretMarker) 'data dir (incl. secrets) NOT deleted by uninstall'
        Check (Test-Path -LiteralPath (Join-Path $dataDir 'state') -PathType Container) 'data dir state\ kept'
    }
} catch {
    $script:Failures.Add($_.Exception.Message)
    Write-Host ('  [FAIL] {0}' -f $_.Exception.Message)
} finally {
    if ($installed) {
        # Leave no registration behind after a failed run.
        $uninstaller = Join-Path $appDir 'unins000.exe'
        if (Test-Path -LiteralPath $uninstaller) {
            Write-Warning 'Cleaning up the test installation'
            $null = Start-Process -FilePath $uninstaller -ArgumentList '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART' -Wait -PassThru
            $null = Wait-Until -Seconds 120 -Condition { -not (Test-Path -LiteralPath (Get-UninstallKey -System $system)) }
        }
    }
    if ($script:Failures.Count -gt 0) {
        Show-Log $installLog
        Show-Log $uninstallLog
    }
    if ($KeepTemp) {
        Write-Host ('Kept {0}' -f $temp)
    } elseif (Test-Path -LiteralPath $temp) {
        Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

if ($script:Failures.Count -gt 0) {
    Write-Host ('Installer test FAILED ({0} problem(s)):' -f $script:Failures.Count)
    $script:Failures | ForEach-Object { Write-Host ('  - {0}' -f $_) }
    exit 1
}
Write-Host ('Installer test passed ({0} mode).' -f $modeName)
exit 0
