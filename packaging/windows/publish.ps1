#Requires -Version 7.2
<#
.SYNOPSIS
    Builds the self-contained Windows app tree (installer source) and the portable ZIP.

.DESCRIPTION
    1. Downloads the pinned Node.js runtime (packaging/windows/node-runtime.json) over HTTPS, verifies the ZIP
       and the extracted node.exe against the pinned SHA-256 values (hard failure on mismatch).
    2. Builds the workspace (pnpm build) and installs the production dependencies in a clean staging workspace
       (same importer layout as the release bundle: package.json, pnpm-workspace.yaml, pnpm-lock.yaml and
       packages/<name>/{package.json,dist}) with "pnpm install --prod --frozen-lockfile --ignore-scripts" and the
       hoisted node linker, so node_modules holds real directories (no pnpm store links).
    3. Assembles <OutputRoot>\app with the workspace layout the daemon expects (config\default.yaml,
       packages\daemon\dist\main.js, packages\ui-*\dist, install.json next to them); workspace links are
       materialised as real copies and the tree is checked to contain no reparse points.
    4. Publishes the NativeAOT programs (qp-winhelper, qp-broker, qp-updater, qp-splash; win-x64) into app\bin.
    5. Smoke-tests "node.exe packages\daemon\dist\main.js --help" with the bundled node.exe.
    6. Writes <OutputRoot>\dist\QouchPotato-<version>-win-x64.zip (single top-level folder; also the update
       package format expected by qp-updater).

.PARAMETER Version
    Release version (SemVer, no "v"). Default: version of the root package.json.
.PARAMETER SkipZip
    Do not create the portable ZIP.
.PARAMETER SkipNativeAot
    Do not run "dotnet publish"; reuse native\out\<Project>\qp-*.exe from an earlier publish instead.
.PARAMETER OutputRoot
    Output root (default: <repo>\artifacts\packaging). Contains cache\, work\, app\ and dist\.

.EXAMPLE
    pwsh packaging/windows/publish.ps1 -Version 0.0.1-ci
#>
[CmdletBinding()]
param(
    [string]$Version,
    [switch]$SkipZip,
    [switch]$SkipNativeAot,
    [string]$OutputRoot
)

Set-StrictMode -Version 3.0
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

. (Join-Path $PSScriptRoot 'lib\QpPackaging.ps1')

if (-not $IsWindows) { throw 'publish.ps1 builds the Windows (win-x64) package and must run on Windows.' }

$RepoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
if (-not $OutputRoot) { $OutputRoot = Join-Path $RepoRoot 'artifacts\packaging' }
$OutputRoot = [System.IO.Path]::GetFullPath($OutputRoot)
if (-not $Version) { $Version = [string](Get-Content -LiteralPath (Join-Path $RepoRoot 'package.json') -Raw | ConvertFrom-Json).version }
if (-not (Test-QpSemVer $Version)) { throw ('Invalid -Version "{0}" (SemVer without leading "v" expected)' -f $Version) }
$null = ConvertTo-QpNumericVersion $Version

$CacheDir = Join-Path $OutputRoot 'cache'
$WorkDir = Join-Path $OutputRoot 'work'
$AppDir = Join-Path $OutputRoot 'app'
$DistDir = Join-Path $OutputRoot 'dist'

function Reset-Directory {
    param([Parameter(Mandatory = $true)][string]$Path)
    $full = [System.IO.Path]::GetFullPath($Path)
    if (-not $full.StartsWith($OutputRoot + [System.IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
        throw ('Refusing to reset {0}: outside of {1}' -f $full, $OutputRoot)
    }
    if (Test-Path -LiteralPath $full) { Remove-Item -LiteralPath $full -Recurse -Force }
    New-Item -ItemType Directory -Path $full -Force | Out-Null
}

function Copy-Dereferenced {
    <#
    .SYNOPSIS
        Copies a directory tree; directory junctions / symlinks are replaced by real copies of their targets
        (cycle-safe), so the result contains no reparse points.
    #>
    param(
        [Parameter(Mandatory = $true)][string]$Source,
        [Parameter(Mandatory = $true)][string]$Destination,
        [System.Collections.Generic.HashSet[string]]$Active
    )
    if ($null -eq $Active) { $Active = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase) }
    $real = $Source
    $item = Get-Item -LiteralPath $Source -Force
    if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
        $target = [System.IO.Directory]::ResolveLinkTarget($Source, $true)
        if ($null -eq $target) { throw ('Cannot resolve link {0}' -f $Source) }
        $real = $target.FullName
    }
    if (-not $Active.Add($real)) { throw ('Link cycle detected at {0} -> {1}' -f $Source, $real) }
    try {
        New-Item -ItemType Directory -Path $Destination -Force | Out-Null
        foreach ($child in Get-ChildItem -LiteralPath $real -Force) {
            $dest = Join-Path $Destination $child.Name
            if ($child.PSIsContainer) {
                Copy-Dereferenced -Source $child.FullName -Destination $dest -Active $Active
            } elseif ($child.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
                $fileTarget = [System.IO.File]::ResolveLinkTarget($child.FullName, $true)
                if ($null -eq $fileTarget) { throw ('Cannot resolve link {0}' -f $child.FullName) }
                Copy-Item -LiteralPath $fileTarget.FullName -Destination $dest -Force
            } else {
                Copy-Item -LiteralPath $child.FullName -Destination $dest -Force
            }
        }
    } finally {
        $null = $Active.Remove($real)
    }
}

function Copy-RepoFile {
    param([Parameter(Mandatory = $true)][string]$Relative, [Parameter(Mandatory = $true)][string]$DestinationRoot)
    $src = Join-Path $RepoRoot $Relative
    if (-not (Test-Path -LiteralPath $src -PathType Leaf)) { throw ('Missing file: {0}' -f $src) }
    $dest = Join-Path $DestinationRoot $Relative
    New-Item -ItemType Directory -Path (Split-Path -Parent $dest) -Force | Out-Null
    Copy-Item -LiteralPath $src -Destination $dest -Force
}

function Copy-RepoDir {
    param([Parameter(Mandatory = $true)][string]$Relative, [Parameter(Mandatory = $true)][string]$DestinationRoot)
    $src = Join-Path $RepoRoot $Relative
    if (-not (Test-Path -LiteralPath $src -PathType Container)) { throw ('Missing directory: {0} (run pnpm build?)' -f $src) }
    Copy-Dereferenced -Source $src -Destination (Join-Path $DestinationRoot $Relative)
}

Write-Host ('== QouchPotato Windows publish {0} -> {1}' -f $Version, $OutputRoot)
New-Item -ItemType Directory -Path $OutputRoot, $CacheDir -Force | Out-Null
Reset-Directory $WorkDir
Reset-Directory $AppDir
New-Item -ItemType Directory -Path $DistDir -Force | Out-Null

# --- 1. Node.js runtime ---------------------------------------------------------------------------------------
$pin = Read-QpNodeRuntime (Join-Path $PSScriptRoot 'node-runtime.json')
$nodeZip = Join-Path $CacheDir ([string]$pin.zip.file)
$zipOk = $false
if (Test-Path -LiteralPath $nodeZip) {
    try { Assert-QpFileSha256 -Path $nodeZip -Expected ([string]$pin.zip.sha256) -Label ('cached ' + $pin.zip.file); $zipOk = $true }
    catch { Write-Warning ('Discarding cached Node.js ZIP: {0}' -f $_.Exception.Message); Remove-Item -LiteralPath $nodeZip -Force }
}
if (-not $zipOk) {
    $url = [string]$pin.zip.url
    if (-not $url.StartsWith('https://', [StringComparison]::Ordinal)) { throw ('Refusing non-HTTPS download: {0}' -f $url) }
    Write-Host ('Downloading {0}' -f $url)
    $partial = $nodeZip + '.partial'
    Invoke-WebRequest -Uri $url -OutFile $partial -MaximumRedirection 5
    Assert-QpFileSha256 -Path $partial -Expected ([string]$pin.zip.sha256) -Label $pin.zip.file
    Move-Item -LiteralPath $partial -Destination $nodeZip -Force
}
Add-Type -AssemblyName System.IO.Compression.FileSystem
$nodeExe = Join-Path $AppDir 'node.exe'
$archive = [System.IO.Compression.ZipFile]::OpenRead($nodeZip)
try {
    $entry = $archive.GetEntry([string]$pin.node_exe.zip_entry)
    if ($null -eq $entry) { throw ('{0} not found in {1}' -f $pin.node_exe.zip_entry, $pin.zip.file) }
    [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $nodeExe, $true)
} finally {
    $archive.Dispose()
}
Assert-QpFileSha256 -Path $nodeExe -Expected ([string]$pin.node_exe.sha256) -Label ('node.exe ' + $pin.version)

# --- 2. Workspace build + production dependencies -------------------------------------------------------------
Push-Location -LiteralPath $RepoRoot
try { Invoke-QpNative -FilePath 'pnpm' -ArgumentList @('build') } finally { Pop-Location }

$Stage = Join-Path $WorkDir 'pnpm'
New-Item -ItemType Directory -Path $Stage -Force | Out-Null
foreach ($f in @('package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml')) { Copy-RepoFile $f $Stage }
# Every importer of pnpm-lock.yaml must exist, or "pnpm install --frozen-lockfile" fails.
foreach ($pkg in @('daemon', 'protocol', 'ui-core', 'ui-launcher', 'ui-remote')) {
    Copy-RepoFile "packages\$pkg\package.json" $Stage
    Copy-RepoDir "packages\$pkg\dist" $Stage
}
Copy-RepoDir 'packages\protocol\schema' $Stage
# Only development dependencies, nothing of it is installed.
Copy-RepoFile 'e2e\package.json' $Stage

Push-Location -LiteralPath $Stage
try {
    Invoke-QpNative -FilePath 'pnpm' -ArgumentList @(
        'install', '--prod', '--frozen-lockfile', '--ignore-scripts', '--config.node-linker=hoisted'
    )
} finally { Pop-Location }

# --- 3. App tree ----------------------------------------------------------------------------------------------
Copy-Dereferenced -Source (Join-Path $Stage 'node_modules') -Destination (Join-Path $AppDir 'node_modules')
foreach ($junk in @('.bin', '.pnpm', '.modules.yaml', '.pnpm-workspace-state.json', '.package-lock.json')) {
    $p = Join-Path $AppDir "node_modules\$junk"
    if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Recurse -Force }
}
$daemonDst = Join-Path $AppDir 'packages\daemon'
New-Item -ItemType Directory -Path $daemonDst -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $Stage 'packages\daemon\package.json') -Destination $daemonDst
Copy-Dereferenced -Source (Join-Path $Stage 'packages\daemon\dist') -Destination (Join-Path $daemonDst 'dist')
# Edge extension of the YouTube kiosk.
Copy-RepoDir 'packages\daemon\assets' $AppDir
# Daemon-local modules (workspace link to @qouchpotato/protocol, nested version conflicts) as real copies.
$daemonModules = Join-Path $Stage 'packages\daemon\node_modules'
if (Test-Path -LiteralPath $daemonModules) {
    Copy-Dereferenced -Source $daemonModules -Destination (Join-Path $daemonDst 'node_modules')
    $bin = Join-Path $daemonDst 'node_modules\.bin'
    if (Test-Path -LiteralPath $bin) { Remove-Item -LiteralPath $bin -Recurse -Force }
}
foreach ($ui in @('ui-launcher', 'ui-remote')) {
    Copy-Dereferenced -Source (Join-Path $Stage "packages\$ui\dist") -Destination (Join-Path $AppDir "packages\$ui\dist")
}
Copy-RepoDir 'config' $AppDir
Copy-RepoDir 'deploy' $AppDir
foreach ($f in @('LICENSE', 'THIRD_PARTY_NOTICES.md', 'README.md', 'CHANGELOG.md')) {
    if (Test-Path -LiteralPath (Join-Path $RepoRoot $f)) { Copy-RepoFile $f $AppDir }
}
New-Item -ItemType Directory -Path (Join-Path $AppDir 'scripts') -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'qp-tasks.ps1') -Destination (Join-Path $AppDir 'scripts\qp-tasks.ps1')
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'qp-autologon.ps1') -Destination (Join-Path $AppDir 'scripts\qp-autologon.ps1')

# --- 4. NativeAOT helpers -------------------------------------------------------------------------------------
$binDir = Join-Path $AppDir 'bin'
New-Item -ItemType Directory -Path $binDir -Force | Out-Null
$natives = [ordered]@{ 'Qp.WinHelper' = 'qp-winhelper.exe'; 'Qp.Broker' = 'qp-broker.exe'; 'Qp.Updater' = 'qp-updater.exe'; 'Qp.Splash' = 'qp-splash.exe' }
foreach ($project in $natives.Keys) {
    $out = Join-Path $RepoRoot "native\out\$project"
    if (-not $SkipNativeAot) {
        # From native\ so native\global.json pins the .NET 10 SDK; the version comes from native\Directory.Build.props.
        Push-Location -LiteralPath (Join-Path $RepoRoot 'native')
        try {
            Invoke-QpNative -FilePath 'dotnet' -ArgumentList @(
                'publish', "src\$project\$project.csproj", '-c', 'Release', '-r', 'win-x64', '-p:PublishAot=true',
                '--nologo', '-o', $out
            )
        } finally { Pop-Location }
    }
    $exe = Join-Path $out $natives[$project]
    if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) {
        throw ('{0} not found (publish without -SkipNativeAot, or run dotnet publish first)' -f $exe)
    }
    Copy-Item -LiteralPath $exe -Destination $binDir -Force
}

# --- 5. Verification ------------------------------------------------------------------------------------------
$links = @(Get-ChildItem -LiteralPath $AppDir -Recurse -Force -Attributes ReparsePoint -ErrorAction SilentlyContinue)
if ($links.Count -gt 0) { throw ('App tree still contains links: {0}' -f (($links | Select-Object -First 5 | ForEach-Object FullName) -join ', ')) }
foreach ($rel in Get-QpRequiredAppFiles) {
    if (-not (Test-Path -LiteralPath (Join-Path $AppDir $rel) -PathType Leaf)) { throw ('App tree is missing {0}' -f $rel) }
}
$killPattern = Get-QpProcessTreeKillPattern
$hits = @(Get-ChildItem -LiteralPath (Join-Path $AppDir 'scripts') -File | Select-String -Pattern $killPattern)
if ($hits.Count -gt 0) { throw 'Forbidden process-tree kill in packaged scripts' }

$help = & $nodeExe (Join-Path $AppDir 'packages\daemon\dist\main.js') --help 2>&1
if ($LASTEXITCODE -ne 0 -or -not (($help | Out-String) -match 'qouchpotato-daemon repair')) {
    throw ('Bundled daemon smoke test failed (exit {0}): {1}' -f $LASTEXITCODE, ($help | Out-String))
}
Write-Host 'Bundled daemon smoke test passed (node.exe packages\daemon\dist\main.js --help).'
$koffi = & $nodeExe -e (Get-QpKoffiProbe) (Join-Path $AppDir 'packages\daemon\dist\main.js') 2>&1
if ($LASTEXITCODE -ne 0 -or -not (($koffi | Out-String) -match 'koffi ok')) {
    throw ('Bundled koffi does not work (exit {0}): {1}' -f $LASTEXITCODE, ($koffi | Out-String))
}
Write-Host 'Bundled koffi can call Windows.'
$nodeVersion = (& $nodeExe --version).Trim()
if ($nodeVersion -ne [string]$pin.version) { throw ('Bundled node.exe reports {0}, expected {1}' -f $nodeVersion, $pin.version) }

# --- 6. Portable ZIP ------------------------------------------------------------------------------------------
if (-not $SkipZip) {
    $zipName = Get-QpPortableZipName $Version
    $zipPath = Join-Path $DistDir $zipName
    $top = [System.IO.Path]::GetFileNameWithoutExtension($zipName)
    if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }
    $zip = [System.IO.Compression.ZipFile]::Open($zipPath, [System.IO.Compression.ZipArchiveMode]::Create)
    try {
        $prefixLength = $AppDir.TrimEnd('\').Length + 1
        foreach ($file in Get-ChildItem -LiteralPath $AppDir -Recurse -File -Force) {
            $rel = $file.FullName.Substring($prefixLength).Replace('\', '/')
            [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
                $zip, $file.FullName, "$top/$rel", [System.IO.Compression.CompressionLevel]::Optimal)
        }
    } finally {
        $zip.Dispose()
    }
    Write-Host ('Portable ZIP: {0} ({1:N1} MB)' -f $zipPath, ((Get-Item -LiteralPath $zipPath).Length / 1MB))
}

$fileCount = @(Get-ChildItem -LiteralPath $AppDir -Recurse -File -Force).Count
Write-Host ('App tree: {0} ({1} files)' -f $AppDir, $fileCount)
Write-Host ('Next: packaging\windows\build-installer.ps1 -Version {0}' -f $Version)
