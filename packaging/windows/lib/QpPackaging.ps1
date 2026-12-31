# Shared helpers of the Windows packaging scripts (dot-sourced by publish.ps1, build-installer.ps1,
# test-installer.ps1 and tests/Packaging.Tests.ps1). Windows PowerShell 5.1 compatible, no side effects
# (only function definitions; strict mode / error preference are set by the callers).

function Get-QpSemVerPattern {
    # SemVer 2.0.0 (https://semver.org), no leading "v".
    return '^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)' +
        '(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?' +
        '(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$'
}

function Test-QpSemVer {
    param([AllowEmptyString()][AllowNull()][string]$Version)
    if ([string]::IsNullOrWhiteSpace($Version)) { return $false }
    return [bool]($Version -cmatch (Get-QpSemVerPattern))
}

function ConvertTo-QpNumericVersion {
    <#
    .SYNOPSIS
        Converts a SemVer string to the 4-part numeric Windows file version (MAJOR.MINOR.PATCH.0).
        Pre-release / build metadata only appear in the text version (AppVersion); every part must fit
        into 16 bits (Windows VERSIONINFO).
    #>
    param([Parameter(Mandatory = $true)][AllowEmptyString()][string]$Version)
    if (-not (Test-QpSemVer $Version)) {
        throw ('Invalid version "{0}": expected SemVer MAJOR.MINOR.PATCH[-PRERELEASE][+BUILD]' -f $Version)
    }
    $m = [regex]::Match($Version, (Get-QpSemVerPattern))
    $parts = @($m.Groups[1].Value, $m.Groups[2].Value, $m.Groups[3].Value)
    foreach ($p in $parts) {
        if ($p.Length -gt 5 -or [int]$p -gt 65535) {
            throw ('Invalid version "{0}": numeric parts must be <= 65535 for the Windows file version' -f $Version)
        }
    }
    return ('{0}.{1}.{2}.0' -f [int]$parts[0], [int]$parts[1], [int]$parts[2])
}

function Read-QpNodeRuntime {
    <# .SYNOPSIS Reads and validates packaging/windows/node-runtime.json (HTTPS-only URLs, SHA-256 pins). #>
    param([Parameter(Mandatory = $true)][string]$Path)
    $pin = Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json
    $v = [string]$pin.version
    if ($v -notmatch '^v\d+\.\d+\.\d+$') { throw ('node-runtime.json: invalid version "{0}"' -f $v) }
    if ([string]$pin.platform -ne 'win-x64') { throw 'node-runtime.json: platform must be win-x64' }
    $prefix = 'https://nodejs.org/dist/{0}/' -f $v
    foreach ($url in @([string]$pin.shasums_url, [string]$pin.zip.url, [string]$pin.node_exe.url)) {
        if (-not $url.StartsWith($prefix, [StringComparison]::Ordinal)) {
            throw ('node-runtime.json: URL "{0}" must start with {1} (HTTPS only)' -f $url, $prefix)
        }
    }
    if ([string]$pin.zip.file -cne ('node-{0}-win-x64.zip' -f $v)) { throw 'node-runtime.json: zip.file does not match version' }
    if ([string]$pin.zip.url -cne ($prefix + [string]$pin.zip.file)) { throw 'node-runtime.json: zip.url does not match zip.file' }
    if ([string]$pin.node_exe.zip_entry -cne ('node-{0}-win-x64/node.exe' -f $v)) { throw 'node-runtime.json: node_exe.zip_entry does not match version' }
    foreach ($h in @([string]$pin.zip.sha256, [string]$pin.node_exe.sha256)) {
        if ($h -cnotmatch '^[0-9a-f]{64}$') { throw ('node-runtime.json: "{0}" is not a lower-case SHA-256 hex digest' -f $h) }
    }
    return $pin
}

function Assert-QpFileSha256 {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Expected,
        [string]$Label = $Path
    )
    $actual = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actual -cne $Expected.ToLowerInvariant()) {
        throw ('SHA-256 mismatch for {0}: expected {1}, got {2}' -f $Label, $Expected, $actual)
    }
    Write-Host ('SHA-256 verified: {0} ({1})' -f $Label, $actual)
}

function Get-QpProcessTreeKillPattern {
    # Windows tree-kill command followed by its tree switch; built from parts so it never matches itself
    # (same pattern as the CI guard in .github/workflows/ci.yml).
    return '(?i)task' + 'kill\b[^\r\n]*[\s"''`]/t\b'
}

function Invoke-QpNative {
    <# .SYNOPSIS Runs an external program (argument array, no shell string) and throws on a non-zero exit code. #>
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string[]]$ArgumentList = @()
    )
    Write-Host ('> {0} {1}' -f $FilePath, ($ArgumentList -join ' '))
    & $FilePath @ArgumentList | Out-Host
    if ($LASTEXITCODE -ne 0) { throw ('{0} exited with code {1}' -f $FilePath, $LASTEXITCODE) }
}

function Get-QpInstallerFileName {
    param([Parameter(Mandatory = $true)][string]$Version, [string]$Arch = 'x64')
    return ('QouchPotato-Setup-{0}-{1}.exe' -f $Version, $Arch)
}

function Get-QpPortableZipName {
    param([Parameter(Mandatory = $true)][string]$Version)
    return ('QouchPotato-{0}-win-x64.zip' -f $Version)
}

function Get-QpKoffiProbe {
    # For "node.exe -e <probe> <path of the daemon's main.js>": koffi loads from there and can call Windows. Without it
    # the daemon starts, but controls no window, sends no key and keeps its secrets unencrypted.
    return "const koffi = require('module').createRequire(process.argv[1])('koffi');" +
        "const id = koffi.load('kernel32.dll').func('uint32 __stdcall GetCurrentThreadId()')();" +
        "console.log(id > 0 ? 'koffi ok' : 'koffi failed');"
}

function Get-QpRequiredAppFiles {
    # Files every installer source tree (QP_SOURCE_DIR) must contain; checked by publish.ps1 and build-installer.ps1.
    return @(
    'node.exe',
    'packages\daemon\package.json',
    'packages\daemon\dist\main.js',
    'packages\daemon\assets\youtube-bridge\manifest.json',
    'packages\daemon\assets\youtube-bridge\page-state.js',
    'packages\daemon\assets\youtube-bridge\content.js',
    'packages\daemon\assets\youtube-bridge\background.js',
    'packages\daemon\assets\youtube-bridge\kiosk.css',
    'packages\daemon\node_modules\@qouchpotato\protocol\package.json',
    'packages\daemon\node_modules\@qouchpotato\protocol\dist\index.js',
    'packages\daemon\node_modules\@qouchpotato\protocol\schema\daemon-state.json',
    'packages\ui-launcher\dist\index.html',
    'packages\ui-remote\dist\index.html',
    'node_modules\fastify\package.json',
    'node_modules\koffi\package.json',
    'node_modules\@koromix\koffi-win32-x64\package.json',
    'bin\qp-winhelper.exe',
    'bin\qp-broker.exe',
    'bin\qp-updater.exe',
    'bin\qp-splash.exe',
    'config\default.yaml',
    'scripts\qp-tasks.ps1',
    'scripts\qp-autologon.ps1',
    'LICENSE',
    'THIRD_PARTY_NOTICES.md',
    'README.md'
    )
}
