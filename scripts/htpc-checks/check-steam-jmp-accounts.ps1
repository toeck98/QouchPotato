<#
.SYNOPSIS
  Read-only diagnostics for Steam accounts and Jellyfin Media Player on the QouchPotato HTPC (Windows 11).

.DESCRIPTION
  Collects the facts needed for ADR 0003 (multi-account switching). The script only reads files and registry
  values; it never prints or stores passwords, tokens or auth data, and it changes nothing on the system.
  From loginusers.vdf only the SteamID64, account name, persona name and the flags
  RememberPassword/MostRecent are shown.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\check-steam-jmp-accounts.ps1
#>
[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Continue'

function Write-Section([string]$Title) {
  Write-Host ''
  Write-Host "=== $Title ===" -ForegroundColor Cyan
}

Write-Host 'QouchPotato HTPC check: Steam / Jellyfin Media Player accounts (read-only)'
Write-Host ("Host: {0}   User: {1}   Date: {2}" -f $env:COMPUTERNAME, $env:USERNAME, (Get-Date -Format 'yyyy-MM-dd HH:mm'))

# --- Steam path -------------------------------------------------------------
Write-Section 'Steam installation'
$steamPath = $null
$regSteam = Get-ItemProperty -Path 'HKCU:\Software\Valve\Steam' -ErrorAction SilentlyContinue
if ($regSteam -and $regSteam.PSObject.Properties.Name -contains 'SteamPath' -and $regSteam.SteamPath) {
  $steamPath = ($regSteam.SteamPath -replace '/', '\')
}
if (-not $steamPath) {
  foreach ($candidate in @("${env:ProgramFiles(x86)}\Steam", "$env:ProgramFiles\Steam")) {
    if ($candidate -and (Test-Path $candidate)) { $steamPath = $candidate; break }
  }
}
if ($steamPath -and (Test-Path $steamPath)) {
  Write-Host "SteamPath : $steamPath"
  $exe = Join-Path $steamPath 'steam.exe'
  Write-Host ("steam.exe : {0}" -f $(if (Test-Path $exe) { 'found' } else { 'MISSING' }))
} else {
  Write-Host 'Steam installation not found.' -ForegroundColor Yellow
}

# --- Registry: active / auto-login user -------------------------------------
Write-Section 'Steam registry (HKCU\Software\Valve\Steam)'
if ($regSteam) {
  $autoLogin = if ($regSteam.PSObject.Properties.Name -contains 'AutoLoginUser') { $regSteam.AutoLoginUser } else { '<not set>' }
  $rememberPw = if ($regSteam.PSObject.Properties.Name -contains 'RememberPassword') { $regSteam.RememberPassword } else { '<not set>' }
  Write-Host "AutoLoginUser    : $autoLogin"
  Write-Host "RememberPassword : $rememberPw"
} else {
  Write-Host 'Registry key not found.' -ForegroundColor Yellow
}
$activeProcess = Get-ItemProperty -Path 'HKCU:\Software\Valve\Steam\ActiveProcess' -ErrorAction SilentlyContinue
if ($activeProcess -and $activeProcess.PSObject.Properties.Name -contains 'ActiveUser') {
  $activeUser = [uint32]$activeProcess.ActiveUser
  $note = if ($activeUser -eq 0) { ' (0 = nobody logged in)' } else { '' }
  Write-Host "ActiveUser (AccountID): $activeUser$note"
} else {
  Write-Host 'ActiveUser (AccountID): <not set>'
}
$steamRunning = [bool](Get-Process -Name 'steam' -ErrorAction SilentlyContinue)
Write-Host "Steam process running: $steamRunning"

# --- loginusers.vdf ---------------------------------------------------------
Write-Section 'Steam accounts (config\loginusers.vdf, no secrets)'
$accounts = @()
if ($steamPath) {
  $vdf = Join-Path $steamPath 'config\loginusers.vdf'
  if (Test-Path $vdf) {
    $current = $null
    foreach ($line in (Get-Content -Path $vdf -ErrorAction SilentlyContinue)) {
      if ($line -match '^\s*"(\d{17})"\s*$') {
        if ($current) { $accounts += [pscustomobject]$current }
        $current = [ordered]@{ SteamID64 = $Matches[1]; AccountName = ''; PersonaName = ''; RememberPassword = ''; MostRecent = '' }
      } elseif ($current -and $line -match '^\s*"(AccountName|PersonaName|RememberPassword|MostRecent)"\s+"([^"]*)"\s*$') {
        # Only whitelisted keys are read; every other key (tokens, timestamps, ...) is ignored.
        $current[$Matches[1]] = $Matches[2]
      }
    }
    if ($current) { $accounts += [pscustomobject]$current }
    if ($accounts.Count -gt 0) {
      $accounts | Format-Table -AutoSize | Out-String | ForEach-Object { Write-Host $_ }
    } else {
      Write-Host 'No accounts found in loginusers.vdf.' -ForegroundColor Yellow
    }
  } else {
    Write-Host "loginusers.vdf not found: $vdf" -ForegroundColor Yellow
  }
}

# --- userdata/*/config/localconfig.vdf --------------------------------------
Write-Section 'Steam userdata (userdata\<AccountID>\config\localconfig.vdf)'
if ($steamPath) {
  $userdata = Join-Path $steamPath 'userdata'
  if (Test-Path $userdata) {
    Get-ChildItem -Path $userdata -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -match '^\d+$' } | ForEach-Object {
      $lc = Join-Path $_.FullName 'config\localconfig.vdf'
      $accountId = [uint64]$_.Name
      $steamId64 = [string](76561197960265728 + $accountId)
      $match = $accounts | Where-Object { $_.SteamID64 -eq $steamId64 } | Select-Object -First 1
      $label = if ($match) { $match.AccountName } else { '<not in loginusers.vdf>' }
      Write-Host ("- AccountID {0,-12} SteamID64 {1}  {2,-24} localconfig.vdf: {3}" -f $_.Name, $steamId64, $label, $(if (Test-Path $lc) { 'present' } else { 'MISSING' }))
    }
  } else {
    Write-Host "userdata directory not found: $userdata" -ForegroundColor Yellow
  }
}

# --- Jellyfin Media Player --------------------------------------------------
Write-Section 'Jellyfin Media Player'
$jmpCandidates = @(
  "$env:ProgramFiles\Jellyfin Media Player\JellyfinMediaPlayer.exe",
  "${env:ProgramFiles(x86)}\Jellyfin Media Player\JellyfinMediaPlayer.exe",
  "$env:LOCALAPPDATA\Programs\Jellyfin Media Player\JellyfinMediaPlayer.exe",
  "$env:LOCALAPPDATA\Jellyfin Media Player\JellyfinMediaPlayer.exe"
) | Where-Object { $_ }
$jmpExe = $jmpCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if ($jmpExe) {
  Write-Host "Executable   : $jmpExe"
  try { Write-Host ("FileVersion  : {0}" -f (Get-Item $jmpExe).VersionInfo.FileVersion) } catch { }
} else {
  Write-Host 'JellyfinMediaPlayer.exe not found in the usual locations.' -ForegroundColor Yellow
}
$jmpConfigCandidates = @(
  "$env:LOCALAPPDATA\Jellyfin Media Player",
  "$env:APPDATA\Jellyfin Media Player",
  "$env:LOCALAPPDATA\JellyfinMediaPlayer"
) | Where-Object { $_ }
$jmpConfig = $jmpConfigCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if ($jmpConfig) {
  Write-Host "Config dir   : $jmpConfig"
  # File names/sizes only: the contents (which may include session tokens) are not read or printed.
  Get-ChildItem -Path $jmpConfig -File -ErrorAction SilentlyContinue | Select-Object -First 15 | ForEach-Object {
    Write-Host ("  {0,-40} {1,10} bytes   {2}" -f $_.Name, $_.Length, $_.LastWriteTime.ToString('yyyy-MM-dd HH:mm'))
  }
} else {
  Write-Host 'No JMP configuration directory found (JMP never started under this user?).' -ForegroundColor Yellow
}
Write-Host ("JMP process running: {0}" -f [bool](Get-Process -Name 'JellyfinMediaPlayer' -ErrorAction SilentlyContinue))

Write-Host ''
Write-Host 'Done. Nothing was changed on this system; no passwords or tokens were read or printed.' -ForegroundColor Green
