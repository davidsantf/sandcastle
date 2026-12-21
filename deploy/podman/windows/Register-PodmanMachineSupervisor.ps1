<#
.SYNOPSIS
Registers (or removes) a per-user scheduled task that keeps a Podman machine
running on Windows.

.DESCRIPTION
Copies Ensure-PodmanMachine.ps1 to %LOCALAPPDATA%\sandcastle\podman and
registers a scheduled task for the current user only. The task runs at this
user's logon and then every -IntervalMinutes, plus immediately on
registration, and starts the machine whenever it is not running (for example
after WSL stops it while idle). It runs with limited rights only while the
user is signed in, needs no elevation, stores no password, and changes no
machine-wide, WSL (.wslconfig) or Podman settings. Use -Unregister to remove
the task and the copied script.
#>
[CmdletBinding()]
param(
  [string]$MachineName = 'podman-machine-default',
  [ValidateRange(1, 1440)]
  [int]$IntervalMinutes = 5,
  [string]$TaskName = 'Sandcastle Podman machine supervisor',
  [switch]$Unregister
)

$ErrorActionPreference = 'Stop'
$installDirectory = Join-Path $env:LOCALAPPDATA 'sandcastle\podman'
$installedScript = Join-Path $installDirectory 'Ensure-PodmanMachine.ps1'

if ($Unregister) {
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  }
  Remove-Item -LiteralPath $installedScript -ErrorAction SilentlyContinue
  Write-Output "Removed scheduled task '$TaskName'."
  return
}

New-Item -ItemType Directory -Path $installDirectory -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Ensure-PodmanMachine.ps1') -Destination $installedScript -Force

$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$conhost = Join-Path $env:SystemRoot 'System32\conhost.exe'
# conhost --headless keeps the periodic run from flashing a console window.
$arguments = '--headless "{0}" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{1}" -MachineName "{2}"' -f $powershell, $installedScript, $MachineName
$action = New-ScheduledTaskAction -Execute $conhost -Argument $arguments

$repetition = (New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes $IntervalMinutes)).Repetition
$atLogon = New-ScheduledTaskTrigger -AtLogOn -User $user
$atLogon.Repetition = $repetition
$now = New-ScheduledTaskTrigger -Once -At (Get-Date).AddSeconds(5) -RepetitionInterval (New-TimeSpan -Minutes $IntervalMinutes)

$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
  -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 10) `
  -StartWhenAvailable `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries

Register-ScheduledTask -TaskName $TaskName `
  -Description "Starts Podman machine '$MachineName' at logon and when it stops (Sandcastle deploy/podman/windows)." `
  -Action $action -Trigger @($atLogon, $now) -Principal $principal -Settings $settings -Force | Out-Null
Write-Output "Registered scheduled task '$TaskName' for $user (every $IntervalMinutes min and at logon)."
Write-Output "Log: $(Join-Path $env:LOCALAPPDATA 'sandcastle\podman-machine-supervisor.log')"
