#Requires -Version 5.1
<#
.SYNOPSIS
    Registers, stops or removes the QouchPotato scheduled tasks. Called by the Inno Setup installer
    (installed as {app}\scripts\qp-tasks.ps1); can also be run by hand to repair the tasks.

.DESCRIPTION
    \QouchPotato\Daemon   bin\qp-splash.exe --daemon (launch screen + hidden node.exe packages\daemon\dist\main.js),
                          at logon, NOT elevated (RunLevel Limited), no execution time limit, restarted on failure.
                          system mode: any interactive user (BUILTIN\Users group principal)
                          user mode:   the current user only
    \QouchPotato\Updater  system mode only: daily "qp-updater.exe check --current <version>" (not elevated)

    Stop ends running task instances through the Task Scheduler (used before upgrades / uninstall so the
    installer can replace node.exe). No process-tree kill is used anywhere.

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File qp-tasks.ps1 -Action Register -Mode user -AppDir "$env:LOCALAPPDATA\Programs\QouchPotato" -Version 0.2.6
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('Register', 'Stop', 'Unregister')]
    [string]$Action,

    [ValidateSet('system', 'user')]
    [string]$Mode = 'user',

    [string]$AppDir,

    # Passed to "qp-updater check --current"; restricted to SemVer characters (no argument injection).
    [ValidatePattern('^[0-9A-Za-z.+-]{1,64}$')]
    [string]$Version = '0.0.0'
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

$TaskPath = '\QouchPotato\'
$DaemonTask = 'Daemon'
$UpdaterTask = 'Updater'
$UsersSid = 'S-1-5-32-545'

function Get-QpTask {
    param([string]$Name)
    return Get-ScheduledTask -TaskPath $TaskPath -TaskName $Name -ErrorAction SilentlyContinue
}

function Stop-QpTasks {
    foreach ($name in @($DaemonTask, $UpdaterTask)) {
        $task = Get-QpTask $name
        if ($task -and $task.State -eq 'Running') {
            Write-Host ('Stopping scheduled task {0}{1}' -f $TaskPath, $name)
            Stop-ScheduledTask -TaskPath $TaskPath -TaskName $name -ErrorAction SilentlyContinue
        }
    }
}

function Unregister-QpTasks {
    Stop-QpTasks
    foreach ($name in @($DaemonTask, $UpdaterTask)) {
        if (Get-QpTask $name) {
            Write-Host ('Removing scheduled task {0}{1}' -f $TaskPath, $name)
            Unregister-ScheduledTask -TaskPath $TaskPath -TaskName $name -Confirm:$false
        }
    }
    try {
        $service = New-Object -ComObject 'Schedule.Service'
        $service.Connect()
        $folder = $service.GetFolder($TaskPath.TrimEnd('\'))
        if ($folder.GetTasks(1).Count -eq 0 -and $folder.GetFolders(0).Count -eq 0) {
            $service.GetFolder('\').DeleteFolder('QouchPotato', 0)
        }
    } catch {
        Write-Verbose ('Task folder cleanup skipped: {0}' -f $_.Exception.Message)
    }
}

function Register-QpTasks {
    if ([string]::IsNullOrWhiteSpace($AppDir)) { throw '-AppDir is required for -Action Register' }
    $node = Join-Path $AppDir 'node.exe'
    $entry = Join-Path $AppDir 'packages\daemon\dist\main.js'
    foreach ($f in @($node, $entry)) {
        if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { throw ('Missing file: {0}' -f $f) }
    }

    # qp-splash is a window program: it covers the start with the launch screen, runs node.exe without a console
    # window, ends it when the task is stopped and passes its exit code on (restart on failure).
    $splash = Join-Path $AppDir 'bin\qp-splash.exe'
    if (Test-Path -LiteralPath $splash -PathType Leaf) {
        $action = New-ScheduledTaskAction -Execute $splash -Argument '--daemon' -WorkingDirectory $AppDir
    } else {
        $action = New-ScheduledTaskAction -Execute $node -Argument ('"{0}"' -f $entry) -WorkingDirectory $AppDir
    }
    $settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
        -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
        -StartWhenAvailable -MultipleInstances IgnoreNew
    if ($Mode -eq 'system') {
        # Appliance: whoever logs on interactively (e.g. the auto-logon TV account) runs the daemon, never elevated.
        $users = (New-Object System.Security.Principal.SecurityIdentifier($UsersSid)).Translate([System.Security.Principal.NTAccount]).Value
        $trigger = New-ScheduledTaskTrigger -AtLogOn
        $principal = New-ScheduledTaskPrincipal -GroupId $users -RunLevel Limited
    } else {
        $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
        $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
        $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    }
    Register-ScheduledTask -TaskPath $TaskPath -TaskName $DaemonTask -Action $action -Trigger $trigger `
        -Settings $settings -Principal $principal -Force `
        -Description 'QouchPotato core daemon (starts at logon, not elevated, restarts on failure)' | Out-Null
    Write-Host ('Registered scheduled task {0}{1} ({2} mode)' -f $TaskPath, $DaemonTask, $Mode)

    if ($Mode -eq 'system') {
        $updater = Join-Path $AppDir 'bin\qp-updater.exe'
        if (-not (Test-Path -LiteralPath $updater -PathType Leaf)) { throw ('Missing file: {0}' -f $updater) }
        $uAction = New-ScheduledTaskAction -Execute $updater -Argument ('check --current {0}' -f $Version) -WorkingDirectory $AppDir
        $uTrigger = New-ScheduledTaskTrigger -Daily -At '04:00' -RandomDelay (New-TimeSpan -Hours 1)
        $uSettings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 30) -AllowStartIfOnBatteries `
            -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew
        Register-ScheduledTask -TaskPath $TaskPath -TaskName $UpdaterTask -Action $uAction -Trigger $uTrigger `
            -Settings $uSettings -Principal $principal -Force `
            -Description 'QouchPotato update check (qp-updater check, not elevated)' | Out-Null
        Write-Host ('Registered scheduled task {0}{1}' -f $TaskPath, $UpdaterTask)
    }
}

try {
    switch ($Action) {
        'Register' { Register-QpTasks }
        'Stop' { Stop-QpTasks }
        'Unregister' { Unregister-QpTasks }
    }
    exit 0
} catch {
    Write-Warning ('qp-tasks.ps1 -Action {0} failed: {1}' -f $Action, $_.Exception.Message)
    exit 1
}
