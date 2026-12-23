<#
.SYNOPSIS
  Read-only diagnostics for the QouchPotato HTPC (Windows 11): GPUs, displays, HDR, audio, ffmpeg and yt-dlp.

.DESCRIPTION
  Collects the facts needed for ADR 0002 (trailer acquisition) in a 4K / dual-GPU setup. The script changes
  nothing on the system: it only reads WMI/registry values and runs `--version`/`-hwaccels`-style queries.
  No credentials, cookies or accounts are used.

.PARAMETER RunYtDlpSample
  Additionally runs a short metadata/format check with yt-dlp (`--simulate`, no download, no cookies, no account)
  against a public URL. Without this switch no network request is made.

.PARAMETER SampleUrl
  URL for -RunYtDlpSample. Defaults to a public yt-dlp test video.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\check-4k-dual-gpu.ps1
  powershell -NoProfile -ExecutionPolicy Bypass -File .\check-4k-dual-gpu.ps1 -RunYtDlpSample
#>
[CmdletBinding()]
param(
  [switch]$RunYtDlpSample,
  [string]$SampleUrl = 'https://www.youtube.com/watch?v=BaW_jenozKc'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Continue'

function Write-Section([string]$Title) {
  Write-Host ''
  Write-Host "=== $Title ===" -ForegroundColor Cyan
}

function Get-ToolVersion([string]$Name, [string[]]$VersionArgs) {
  $cmd = Get-Command $Name -ErrorAction SilentlyContinue
  if (-not $cmd) {
    Write-Host ("{0,-10} NOT FOUND in PATH" -f $Name) -ForegroundColor Yellow
    return $null
  }
  try {
    $out = & $cmd.Source @VersionArgs 2>&1 | Select-Object -First 1
    Write-Host ("{0,-10} {1}  ({2})" -f $Name, $out, $cmd.Source)
  } catch {
    Write-Host ("{0,-10} found at {1}, version query failed: {2}" -f $Name, $cmd.Source, $_.Exception.Message) -ForegroundColor Yellow
  }
  return $cmd
}

Write-Host 'QouchPotato HTPC check: 4K / dual GPU (read-only)'
Write-Host ("Host: {0}   OS: {1}   Date: {2}" -f $env:COMPUTERNAME, [System.Environment]::OSVersion.VersionString, (Get-Date -Format 'yyyy-MM-dd HH:mm'))

# --- GPUs -------------------------------------------------------------------
Write-Section 'GPUs and drivers'
try {
  Get-CimInstance -ClassName Win32_VideoController | ForEach-Object {
    Write-Host ("- {0}" -f $_.Name)
    Write-Host ("    Driver: {0} ({1})   Status: {2}" -f $_.DriverVersion, $_.DriverDate, $_.Status)
    $res = if ($_.CurrentHorizontalResolution) { "{0}x{1} @ {2} Hz" -f $_.CurrentHorizontalResolution, $_.CurrentVerticalResolution, $_.CurrentRefreshRate } else { 'no active output' }
    Write-Host ("    Output: {0}   PNPDeviceID: {1}" -f $res, $_.PNPDeviceID)
  }
} catch {
  Write-Host "GPU query failed: $($_.Exception.Message)" -ForegroundColor Yellow
}

# --- Displays ---------------------------------------------------------------
Write-Section 'Displays'
try {
  $monitors = Get-CimInstance -Namespace root\wmi -ClassName WmiMonitorID -ErrorAction Stop
  foreach ($m in $monitors) {
    $name = -join ($m.UserFriendlyName | Where-Object { $_ -ne 0 } | ForEach-Object { [char]$_ })
    $mfr = -join ($m.ManufacturerName | Where-Object { $_ -ne 0 } | ForEach-Object { [char]$_ })
    Write-Host ("- {0} {1}   Instance: {2}" -f $mfr, $name, $m.InstanceName)
  }
} catch {
  Write-Host "Monitor query failed: $($_.Exception.Message)" -ForegroundColor Yellow
}
try {
  Add-Type -AssemblyName System.Windows.Forms
  foreach ($s in [System.Windows.Forms.Screen]::AllScreens) {
    Write-Host ("- {0}  {1}x{2}  Primary: {3}" -f $s.DeviceName, $s.Bounds.Width, $s.Bounds.Height, $s.Primary)
  }
} catch {
  Write-Host "Screen enumeration failed: $($_.Exception.Message)" -ForegroundColor Yellow
}

# --- HDR --------------------------------------------------------------------
Write-Section 'HDR (Windows setting, per display)'
$hdrKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\VideoSettings'
$hdrValue = Get-ItemProperty -Path $hdrKey -ErrorAction SilentlyContinue
if ($hdrValue -and $hdrValue.PSObject.Properties.Name -contains 'EnableHDRForPlayback') {
  Write-Host "EnableHDRForPlayback = $($hdrValue.EnableHDRForPlayback)"
} else {
  Write-Host 'EnableHDRForPlayback not set (default)'
}
$monRoot = 'HKLM:\SYSTEM\CurrentControlSet\Control\GraphicsDrivers\MonitorDataStore'
if (Test-Path $monRoot) {
  Get-ChildItem $monRoot -ErrorAction SilentlyContinue | ForEach-Object {
    $p = Get-ItemProperty -Path $_.PSPath -ErrorAction SilentlyContinue
    if ($p -and $p.PSObject.Properties.Name -contains 'AdvancedColorSupported') {
      Write-Host ("- {0}: AdvancedColorSupported={1}" -f $_.PSChildName, $p.AdvancedColorSupported)
    }
  }
} else {
  Write-Host 'No MonitorDataStore found (HDR state can only be checked in Settings > Display > HDR).'
}

# --- Audio endpoints --------------------------------------------------------
Write-Section 'Audio endpoints (render devices)'
try {
  Get-CimInstance -ClassName Win32_SoundDevice | ForEach-Object {
    Write-Host ("- {0}   Status: {1}   Manufacturer: {2}" -f $_.Name, $_.Status, $_.Manufacturer)
  }
} catch {
  Write-Host "Audio query failed: $($_.Exception.Message)" -ForegroundColor Yellow
}
$renderRoot = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio\Render'
if (Test-Path $renderRoot) {
  Get-ChildItem $renderRoot -ErrorAction SilentlyContinue | ForEach-Object {
    $props = Get-ItemProperty -Path (Join-Path $_.PSPath 'Properties') -ErrorAction SilentlyContinue
    if ($props) {
      $friendly = $props.'{a45c254e-df1c-4efd-8020-67d146a850e0},2'
      $state = (Get-ItemProperty -Path $_.PSPath -ErrorAction SilentlyContinue).DeviceState
      # DeviceState 1 = active, 2 = disabled, 4 = not present, 8 = unplugged
      Write-Host ("- {0}   DeviceState={1}" -f $friendly, $state)
    }
  }
}

# --- ffmpeg -----------------------------------------------------------------
Write-Section 'ffmpeg'
$ffmpeg = Get-ToolVersion 'ffmpeg' @('-version')
if ($ffmpeg) {
  Write-Host 'Hardware acceleration methods (ffmpeg -hwaccels):'
  & $ffmpeg.Source -hide_banner -hwaccels 2>&1 | ForEach-Object { Write-Host "  $_" }

  $encoders = & $ffmpeg.Source -hide_banner -encoders 2>&1 | Out-String
  $decoders = & $ffmpeg.Source -hide_banner -decoders 2>&1 | Out-String
  foreach ($probe in @(
      @{ Label = 'NVENC encoders'; Text = $encoders; Pattern = 'nvenc' },
      @{ Label = 'QSV encoders'; Text = $encoders; Pattern = '_qsv' },
      @{ Label = 'AV1 decoders'; Text = $decoders; Pattern = 'av1' },
      @{ Label = 'VP9 decoders'; Text = $decoders; Pattern = 'vp9' }
    )) {
    $hits = ($probe.Text -split "`r?`n") | Where-Object { $_ -match $probe.Pattern } | ForEach-Object { ($_ -split '\s+')[2] } | Where-Object { $_ }
    $summary = if ($hits) { ($hits -join ', ') } else { 'none' }
    Write-Host ("{0,-16} {1}" -f $probe.Label, $summary)
  }
}

# --- yt-dlp / deno ----------------------------------------------------------
Write-Section 'yt-dlp / deno'
$ytdlp = Get-ToolVersion 'yt-dlp' @('--version')
[void](Get-ToolVersion 'deno' @('--version'))

if ($RunYtDlpSample) {
  Write-Section 'yt-dlp sample (metadata/format check, no download, no cookies, no account)'
  if (-not $ytdlp) {
    Write-Host 'yt-dlp not found, sample skipped.' -ForegroundColor Yellow
  } else {
    Write-Host "URL: $SampleUrl"
    $ytArgs = @('--simulate', '--no-playlist', '--no-cookies', '--no-config', '--no-warnings',
      '--print', '%(title)s | %(duration_string)s | best: %(width)sx%(height)s %(vcodec)s',
      '-F', $SampleUrl)
    & $ytdlp.Source @ytArgs 2>&1 | Select-Object -First 40 | ForEach-Object { Write-Host "  $_" }
  }
} else {
  Write-Host 'Tip: run with -RunYtDlpSample for a short format check (network access, no account).'
}

Write-Host ''
Write-Host 'Done. Nothing was changed on this system.' -ForegroundColor Green
