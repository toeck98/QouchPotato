#Requires -Version 5.1
<#
.SYNOPSIS
    Self-test of the Windows packaging (no admin rights, no Inno Setup, no network needed).

.DESCRIPTION
    Plain PowerShell assertions (no Pester dependency), exit code 1 on failure:
      - node-runtime.json: HTTPS-only URLs, version / file name consistency, SHA-256 pin format
      - QouchPotato.iss: required [Setup] directives (dual mode, no restart manager, logging, compression),
        languages, AppId shared with test-installer.ps1, UTF-8 BOM, no process-tree kill
      - every packaging/**/*.ps1 parses (PowerShell AST) and contains no process-tree kill
      - SemVer validation and the 4-part numeric file version conversion
      - release version alignment: package.json == release-please manifest == native/Directory.Build.props
    Run: pwsh -File packaging/windows/tests/Packaging.Tests.ps1
#>
[CmdletBinding()]
param()

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

$WinDir = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$RepoRoot = (Resolve-Path -LiteralPath (Join-Path $WinDir '..\..')).Path
. (Join-Path $WinDir 'lib\QpPackaging.ps1')

$script:Passed = 0
$script:Failed = New-Object System.Collections.Generic.List[string]

function It {
    param([string]$Name, [scriptblock]$Body)
    try {
        & $Body
        $script:Passed++
        Write-Host ('  [ok]   {0}' -f $Name)
    } catch {
        $script:Failed.Add(('{0}: {1}' -f $Name, $_.Exception.Message))
        Write-Host ('  [FAIL] {0}: {1}' -f $Name, $_.Exception.Message)
    }
}

function Assert-True {
    param([bool]$Condition, [string]$Message)
    if (-not $Condition) { throw $Message }
}

function Assert-Equal {
    param($Expected, $Actual, [string]$Message = '')
    if ($Expected -cne $Actual) { throw ('{0} expected "{1}", got "{2}"' -f $Message, $Expected, $Actual) }
}

function Assert-Throws {
    param([scriptblock]$Body, [string]$Message)
    $threw = $false
    try { & $Body } catch { $threw = $true }
    if (-not $threw) { throw $Message }
}

Write-Host '== node-runtime.json'
It 'is valid, HTTPS-only and internally consistent' {
    $pin = Read-QpNodeRuntime (Join-Path $WinDir 'node-runtime.json')
    Assert-True ([string]$pin.version -match '^v24\.\d+\.\d+$') 'bundled runtime must be Node 24 LTS'
    Assert-Equal ('https://nodejs.org/dist/{0}/SHASUMS256.txt' -f $pin.version) ([string]$pin.shasums_url) 'shasums_url'
    Assert-Equal ('https://nodejs.org/dist/{0}/win-x64/node.exe' -f $pin.version) ([string]$pin.node_exe.url) 'node_exe.url'
    Assert-True ([string]$pin.zip.sha256 -ne [string]$pin.node_exe.sha256) 'zip and node.exe hashes must differ'
}
It 'rejects tampered pins (non-HTTPS URL, bad hash)' {
    $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('qp-pin-' + [guid]::NewGuid().ToString('N') + '.json')
    try {
        $good = Get-Content -LiteralPath (Join-Path $WinDir 'node-runtime.json') -Raw
        Set-Content -LiteralPath $tmp -Value ($good -replace 'https://nodejs.org/dist/v24.24.0/node-v24', 'http://nodejs.org/dist/v24.24.0/node-v24') -Encoding UTF8
        Assert-Throws { Read-QpNodeRuntime $tmp } 'http:// URL must be rejected'
        $pin = $good | ConvertFrom-Json
        Set-Content -LiteralPath $tmp -Value ($good -replace ([string]$pin.zip.sha256), 'ABC') -Encoding UTF8
        Assert-Throws { Read-QpNodeRuntime $tmp } 'malformed hash must be rejected'
    } finally {
        Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
    }
}

Write-Host '== QouchPotato.iss'
$issPath = Join-Path $WinDir 'QouchPotato.iss'
$iss = [System.IO.File]::ReadAllText($issPath)
$issLines = @($iss -split "`r?`n" | ForEach-Object { $_.Trim() })
foreach ($directive in @(
        'PrivilegesRequired=lowest',
        'PrivilegesRequiredOverridesAllowed=commandline dialog',
        'UsePreviousPrivileges=yes',
        'UsePreviousAppDir=yes',
        'DefaultDirName={autopf}\QouchPotato',
        'CloseApplications=no',
        'RestartApplications=no',
        'SetupLogging=yes',
        'Compression=lzma2/max',
        'SolidCompression=yes',
        'WizardStyle=modern',
        'ArchitecturesInstallIn64BitMode=x64compatible',
        'OutputBaseFilename=QouchPotato-Setup-{#AppVersion}-{#Arch}',
        'Name: "english"; MessagesFile: "compiler:Default.isl"',
        'Name: "german"; MessagesFile: "compiler:Languages\German.isl"'
    )) {
    It ('declares {0}' -f $directive) { Assert-True ($issLines -ccontains $directive) ('missing line: ' + $directive) }
}
It 'reads version and paths from QP_* environment variables' {
    foreach ($name in @('QP_APP_VERSION', 'QP_VERSION_NUMERIC', 'QP_ARCH', 'QP_SOURCE_DIR', 'QP_OUTPUT_DIR')) {
        Assert-True ($iss.Contains(('GetEnv("{0}")' -f $name))) ('{0} not used' -f $name)
    }
}
It 'is UTF-8 with BOM (German messages)' {
    $bytes = [System.IO.File]::ReadAllBytes($issPath)
    Assert-True ($bytes.Length -gt 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) 'UTF-8 BOM missing'
}
It 'shares its AppId with test-installer.ps1' {
    $m = [regex]::Match($iss, 'AppId=\{\{([0-9A-F-]{36})\}')
    Assert-True $m.Success 'AppId not found'
    $test = Get-Content -LiteralPath (Join-Path $WinDir 'test-installer.ps1') -Raw
    Assert-True ($test.Contains('{' + $m.Groups[1].Value + '}')) 'test-installer.ps1 uses a different AppId'
}
It 'writes every install.json field the daemon schema knows (schema_version 1)' {
    foreach ($field in @('"schema_version": 1', '"mode": "', '"data_dir": "', '"install_dir": "', '"installer_version": "', '"installed_at": "')) {
        Assert-True ($iss.Contains($field)) ('install.json field missing: ' + $field)
    }
}
It 'system mode: service, firewall (private/domain only), restrictive ACLs; uninstall keeps data unless /PURGEDATA' {
    foreach ($needle in @("'QouchPotatoBroker'", 'profile=private,domain', '/inheritance:r', "HasSwitch('PURGEDATA')", 'IsAdminInstallMode')) {
        Assert-True ($iss.Contains($needle)) ('missing: ' + $needle)
    }
    Assert-True (-not ($iss -match 'profile=(any|public)')) 'firewall rule must not cover the public profile'
}
It 'firewall rule is opt-in, LAN only and always removed on uninstall' {
    Assert-True ($iss -match '(?m)^Name: "firewall";.*Flags: unchecked; Check: IsAdminInstallMode\s*$') 'firewall task must be unchecked and system mode only'
    Assert-True ($iss -match "if WizardIsTaskSelected\('firewall'\) then\s+AddFirewallRule\(\);") 'the rule must depend on the task'
    Assert-True ([regex]::Matches($iss, '(?m)^\s*AddFirewallRule\(\);').Count -eq 1) 'no other call may add the rule'
    $adds = [regex]::Matches($iss, 'firewall add rule').Count
    Assert-True ($adds -eq 2) 'exactly two rules (API, discovery)'
    Assert-True ([regex]::Matches($iss, 'profile=private,domain remoteip=localsubnet').Count -eq $adds) 'every rule must be limited to the LAN'
    Assert-True ($iss -match "'delete ' \+ BrokerService, Code\);\s+RemoveFirewallRule\(\);\s+end\s+else\s+RemoveUserModeFirewallRule\(\);") 'uninstall must remove the rules in both modes'
}
It 'launcher and broker create the same firewall rules the uninstaller removes, never for public networks' {
    $root = (Resolve-Path -LiteralPath (Join-Path $WinDir '..\..')).Path
    foreach ($file in @('packages\daemon\src\services\lan-firewall.ts', 'native\src\Qp.Broker\FirewallRules.cs')) {
        $source = [System.IO.File]::ReadAllText((Join-Path $root $file))
        foreach ($name in @('QouchPotato Daemon (TCP 8080)', 'QouchPotato mDNS (UDP 5353)')) {
            Assert-True ($iss.Contains("'" + $name + "'") -and $source.Contains('"' + $name + '"')) ($file + ': other rule name than ' + $name)
        }
        Assert-True (-not ($source -match '(?i)-?profile[= ](any|public)')) ($file + ': must not cover the public profile')
        Assert-True ($source -match '(?i)remoteip=localsubnet|-RemoteAddress LocalSubnet') ($file + ': must be limited to the local subnet')
    }
}
It 'upgrades keep mode and data dir (self-update): previous install.json data_dir, no silent per-user shadow install' {
    foreach ($needle in @('PreviousInstallJsonDataDir()', "'SystemInstallExists'", 'WizardSilent and not IsAdminInstallMode', "'{param:DATADIR|}'")) {
        Assert-True ($iss.Contains($needle)) ('missing: ' + $needle)
    }
}

It 'shortcuts: start menu on, desktop icon off, both open the launcher with the logo' {
    Assert-True ($iss -match '(?m)^Name: "startmenu";(?!.*unchecked).*$') 'start menu task must be checked by default'
    Assert-True ($iss -match '(?m)^Name: "desktopicon";.*Flags: unchecked') 'desktop task must be unchecked by default'
    foreach ($target in @('{autoprograms}', '{autodesktop}')) {
        $line = @($issLines | Where-Object { $_.StartsWith('Name: "' + $target + '\', [StringComparison]::Ordinal) })
        Assert-True ($line.Count -eq 1) ('one shortcut in ' + $target)
        # qp-splash without arguments runs "main.js open" behind the launch screen.
        Assert-True ($line[0].Contains('Filename: "{app}\bin\qp-splash.exe";')) ($target + ': must start qp-splash.exe')
        Assert-True (-not $line[0].Contains('Parameters:')) ($target + ': arguments would change what qp-splash runs')
        Assert-True ($line[0].Contains('IconFilename: "{app}\qouchpotato.ico"')) ($target + ': icon missing')
    }
    Assert-True (Test-Path -LiteralPath (Join-Path $WinDir 'qouchpotato.ico') -PathType Leaf) 'qouchpotato.ico missing'
}

Write-Host '== Automatic sign-in (AutoLogon)'
$autoLogonPath = Join-Path $WinDir 'qp-autologon.ps1'
$autoLogon = [System.IO.File]::ReadAllText($autoLogonPath)
It 'ships qp-autologon.ps1 (publish, required files, [Files])' {
    $publish = Get-Content -LiteralPath (Join-Path $WinDir 'publish.ps1') -Raw
    Assert-True ($publish.Contains("'scripts\qp-autologon.ps1'")) 'publish.ps1 does not copy it'
    Assert-True ((Get-QpRequiredAppFiles) -ccontains 'scripts\qp-autologon.ps1') 'not a required app file'
    Assert-True ($issLines -ccontains 'Source: "{#SourceDir}\scripts\qp-autologon.ps1"; DestDir: "{app}\scripts"; Flags: ignoreversion') '[Files] entry missing'
}
It 'is offered only in an interactive system-mode setup, off by default and never remembered' {
    Assert-True ($iss -match 'if IsAdminInstallMode and not WizardSilent then\s+CreateAutoLogonPages\(\);') 'pages must be guarded'
    Assert-True ($iss -match 'if WizardSilent or not IsAdminInstallMode then\s+Exit;') 'AutoLogonRequested must refuse silent and user-mode setups'
    Assert-True ($iss -match 'if not AutoLogonRequested\(\) then\s+Exit;') 'ConfigureAutoLogon must check AutoLogonRequested'
    Assert-True ($issLines -ccontains 'AutoLogonPage.Values[0] := False;') 'must be unchecked by default'
    Assert-True (-not ($iss -match '(?m)^Name: "autologon')) 'no [Tasks] entry: Inno re-applies those on upgrades'
}
It 'keeps the password off command lines, logs, files and the registry' {
    # The only statements that touch the password field.
    $uses = @($issLines | Where-Object { $_.Contains('AutoLogonAccountPage.Values[1]') })
    $allowed = @(
        'Password := AutoLogonAccountPage.Values[1];',
        "SetProcessEnv('QP_AUTOLOGON_PASSWORD', AutoLogonAccountPage.Values[1]);",
        "AutoLogonAccountPage.Values[1] := '';"
    )
    Assert-Equal ($allowed -join "`n") ($uses -join "`n") 'uses of the password field'
    foreach ($statement in ($iss -split ';')) {
        if ($statement -match '\b(Log|RunHidden|Exec|SaveStringToFile|RegWriteStringValue)\(') {
            Assert-True (-not ($statement -match '\bPassword\b|Values\[1\]')) ('password passed to: ' + $statement.Trim())
        }
    }
    Assert-True (-not ($autoLogon -match "(New|Set)-ItemProperty[^\r\n]*'DefaultPassword'")) 'plaintext DefaultPassword written'
    Assert-True (-not ($autoLogon -match 'Write-\w+[^\r\n]*\$password')) 'password written to the output'
}
It 'stores the LSA secret before AutoAdminLogon and drops the variables before starting the compiler' {
    $cleared = $autoLogon.IndexOf('[Environment]::SetEnvironmentVariable($name, $null)')
    $compile = $autoLogon.IndexOf('Add-Type -TypeDefinition $LsaSource')
    $store = $autoLogon.IndexOf("[QpLsaSecret]::Store('DefaultPassword', `$password)")
    $enable = $autoLogon.IndexOf("-Name 'AutoAdminLogon' -Value '1'")
    Assert-True ($cleared -ge 0 -and $compile -gt $cleared) 'variables must be removed before Add-Type'
    Assert-True ($store -gt $compile -and $enable -gt $store) 'AutoAdminLogon must come after the secret'
}
It 'changes nothing without a password (exit code 2)' {
    $env:QP_AUTOLOGON_USER = 'qp-test'
    $env:QP_AUTOLOGON_DOMAIN = 'qp-test'
    $env:QP_AUTOLOGON_PASSWORD = ''
    try {
        & $autoLogonPath 3>$null
        Assert-Equal 2 $LASTEXITCODE 'exit code'
        Assert-True (-not $env:QP_AUTOLOGON_USER) 'variables not removed'
    } finally {
        foreach ($name in @('QP_AUTOLOGON_USER', 'QP_AUTOLOGON_DOMAIN', 'QP_AUTOLOGON_PASSWORD')) {
            Remove-Item -LiteralPath ('Env:' + $name) -ErrorAction SilentlyContinue
        }
    }
}
It 'the LSA helper of qp-autologon.ps1 compiles' {
    $m = [regex]::Match($autoLogon, "(?s)\`$LsaSource = @'\r?\n(.*?)\r?\n'@")
    Assert-True $m.Success 'C# source not found'
    Add-Type -TypeDefinition $m.Groups[1].Value -IgnoreWarnings
}

Write-Host '== PowerShell sources'
$psFiles = @(Get-ChildItem -LiteralPath (Join-Path $RepoRoot 'packaging') -Recurse -File -Filter '*.ps1')
It ('all {0} packaging scripts parse' -f $psFiles.Count) {
    Assert-True ($psFiles.Count -ge 6) 'expected at least 6 .ps1 files under packaging/'
    foreach ($f in $psFiles) {
        $tokens = $null
        $errors = $null
        [void][System.Management.Automation.Language.Parser]::ParseFile($f.FullName, [ref]$tokens, [ref]$errors)
        if ($errors -and $errors.Count -gt 0) {
            throw ('{0}:{1}: {2}' -f $f.Name, $errors[0].Extent.StartLineNumber, $errors[0].Message)
        }
    }
}
It 'packaging/ contains no process-tree kill' {
    $pattern = Get-QpProcessTreeKillPattern
    $hits = @(Get-ChildItem -LiteralPath (Join-Path $RepoRoot 'packaging') -Recurse -File | Select-String -Pattern $pattern)
    Assert-True ($hits.Count -eq 0) ('found in ' + (($hits | ForEach-Object { '{0}:{1}' -f $_.Path, $_.LineNumber }) -join ', '))
}
It 'the guard pattern does catch a process-tree kill' {
    $pattern = Get-QpProcessTreeKillPattern
    $sample = 'task' + 'kill /F /T /PID 42'
    Assert-True ($sample -match $pattern) 'pattern does not match'
    Assert-True (-not ('task' + 'kill /F /PID 42' -match $pattern)) 'pattern matches a single-process kill'
}
It 'qp-tasks.ps1 rejects argument injection through -Version' {
    $tasks = Join-Path $WinDir 'qp-tasks.ps1'
    Assert-Throws { & $tasks -Action Stop -Version '1.0.0 --evil;calc' } 'invalid -Version accepted'
}

Write-Host '== Versions'
It 'accepts SemVer and converts to the 4-part file version' {
    $cases = [ordered]@{
        '0.2.6' = '0.2.6.0'
        '0.0.1-ci' = '0.0.1.0'
        '1.2.3-beta.4+build.5' = '1.2.3.0'
        '10.20.30' = '10.20.30.0'
        '65535.0.1' = '65535.0.1.0'
    }
    foreach ($k in $cases.Keys) { Assert-Equal $cases[$k] (ConvertTo-QpNumericVersion $k) $k }
}
It 'rejects invalid versions' {
    foreach ($bad in @('', 'v1.2.3', '1.2', '01.2.3', '1.2.3.4', '1.2.3-', '1.2.3 ', '1.2.3-ci;x')) {
        Assert-True (-not (Test-QpSemVer $bad)) ('accepted as SemVer: "' + $bad + '"')
        Assert-Throws { ConvertTo-QpNumericVersion $bad } ('converted: "' + $bad + '"')
    }
    # Valid SemVer, but does not fit the 16-bit Windows VERSIONINFO fields.
    Assert-True (Test-QpSemVer '70000.0.0') '70000.0.0 is valid SemVer'
    Assert-Throws { ConvertTo-QpNumericVersion '70000.0.0' } 'converted 70000.0.0'
}
It 'names the artifacts like the release workflow expects' {
    Assert-Equal 'QouchPotato-Setup-0.2.6-x64.exe' (Get-QpInstallerFileName -Version '0.2.6')
    Assert-Equal 'QouchPotato-0.2.6-win-x64.zip' (Get-QpPortableZipName -Version '0.2.6')
}
It 'package.json, release-please manifest and native/Directory.Build.props carry the same version' {
    $pkg = [string](Get-Content -LiteralPath (Join-Path $RepoRoot 'package.json') -Raw | ConvertFrom-Json).version
    $manifest = [string](Get-Content -LiteralPath (Join-Path $RepoRoot '.github\.release-please-manifest.json') -Raw | ConvertFrom-Json).'.'
    $props = Get-Content -LiteralPath (Join-Path $RepoRoot 'native\Directory.Build.props') -Raw
    $m = [regex]::Match($props, '<Version>([^<]+)</Version>\s*<!-- x-release-please-version -->')
    Assert-True $m.Success 'Directory.Build.props: <Version> with x-release-please-version marker not found'
    Assert-Equal $pkg $manifest 'manifest'
    Assert-Equal $pkg $m.Groups[1].Value 'Directory.Build.props'
}

Write-Host ''
if ($script:Failed.Count -gt 0) {
    Write-Host ('Packaging tests: {0} passed, {1} FAILED' -f $script:Passed, $script:Failed.Count)
    $script:Failed | ForEach-Object { Write-Host ('  - {0}' -f $_) }
    exit 1
}
Write-Host ('Packaging tests: {0} passed' -f $script:Passed)
exit 0
