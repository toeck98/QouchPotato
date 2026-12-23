#Requires -Version 5.1
<#
.SYNOPSIS
    Compiles packaging\windows\QouchPotato.iss with Inno Setup 6 (ISCC.exe).

.DESCRIPTION
    Validates the SemVer version, derives the 4-part numeric file version, checks the app tree produced by
    publish.ps1 and runs ISCC with the QP_* environment variables the script expects:
      QP_APP_VERSION      e.g. 0.2.6 or 0.0.1-ci
      QP_VERSION_NUMERIC  e.g. 0.2.6.0
      QP_ARCH             x64
      QP_SOURCE_DIR       app tree (default <OutputRoot>\app)
      QP_OUTPUT_DIR       installer output (default <OutputRoot>\dist)
    Output: <OutputDir>\QouchPotato-Setup-<version>-x64.exe

.PARAMETER Version
    Default: $env:QP_APP_VERSION, else the root package.json version.
.PARAMETER IsccPath
    Default: $env:ISCC, else "Inno Setup 6\ISCC.exe" under Program Files (x86) / Program Files.
#>
[CmdletBinding()]
param(
    [string]$Version = $env:QP_APP_VERSION,
    [string]$OutputRoot,
    [string]$SourceDir,
    [string]$OutputDir,
    [string]$IsccPath = $env:ISCC
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'lib\QpPackaging.ps1')

$RepoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
if (-not $OutputRoot) { $OutputRoot = Join-Path $RepoRoot 'artifacts\packaging' }
if (-not $SourceDir) { $SourceDir = Join-Path $OutputRoot 'app' }
if (-not $OutputDir) { $OutputDir = Join-Path $OutputRoot 'dist' }
$SourceDir = [System.IO.Path]::GetFullPath($SourceDir)
$OutputDir = [System.IO.Path]::GetFullPath($OutputDir)
if (-not $Version) { $Version = [string](Get-Content -LiteralPath (Join-Path $RepoRoot 'package.json') -Raw | ConvertFrom-Json).version }

$numeric = ConvertTo-QpNumericVersion $Version

if (-not $IsccPath) {
    $candidates = @()
    foreach ($pf in @(${env:ProgramFiles(x86)}, $env:ProgramFiles)) {
        if ($pf) { $candidates += (Join-Path $pf 'Inno Setup 6\ISCC.exe') }
    }
    foreach ($c in $candidates) {
        if (Test-Path -LiteralPath $c -PathType Leaf) { $IsccPath = $c; break }
    }
    if (-not $IsccPath) {
        $cmd = Get-Command 'ISCC.exe' -ErrorAction SilentlyContinue
        if ($cmd) { $IsccPath = $cmd.Source }
    }
}
if (-not $IsccPath -or -not (Test-Path -LiteralPath $IsccPath -PathType Leaf)) {
    throw 'ISCC.exe not found: install Inno Setup 6.7.1 (choco install innosetup --version 6.7.1) or set $env:ISCC'
}
Write-Host ('ISCC: {0} (Inno Setup {1})' -f $IsccPath, (Get-Item -LiteralPath $IsccPath).VersionInfo.ProductVersion)

$missing = @(Get-QpRequiredAppFiles | Where-Object { -not (Test-Path -LiteralPath (Join-Path $SourceDir $_) -PathType Leaf) })
if ($missing.Count -gt 0) {
    throw ('App tree {0} is incomplete (run publish.ps1 first): {1}' -f $SourceDir, ($missing -join ', '))
}
New-Item -ItemType Directory -Path $OutputDir -Force | Out-Null

$setupName = Get-QpInstallerFileName -Version $Version -Arch 'x64'
$setupPath = Join-Path $OutputDir $setupName
if (Test-Path -LiteralPath $setupPath) { Remove-Item -LiteralPath $setupPath -Force }

$env:QP_APP_VERSION = $Version
$env:QP_VERSION_NUMERIC = $numeric
$env:QP_ARCH = 'x64'
$env:QP_SOURCE_DIR = $SourceDir
$env:QP_OUTPUT_DIR = $OutputDir
Write-Host ('Building {0} (file version {1}) from {2}' -f $setupName, $numeric, $SourceDir)

Invoke-QpNative -FilePath $IsccPath -ArgumentList @('/Qp', (Join-Path $PSScriptRoot 'QouchPotato.iss'))

if (-not (Test-Path -LiteralPath $setupPath -PathType Leaf)) { throw ('Expected installer not found: {0}' -f $setupPath) }
$info = Get-Item -LiteralPath $setupPath
Write-Host ('Installer: {0} ({1:N1} MB, SHA-256 {2})' -f $setupPath, ($info.Length / 1MB),
    (Get-FileHash -LiteralPath $setupPath -Algorithm SHA256).Hash.ToLowerInvariant())
