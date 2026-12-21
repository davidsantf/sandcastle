<#
.SYNOPSIS
Starts a rootless Podman machine on Windows if it is not running.

.DESCRIPTION
Run by the per-user scheduled task that Register-PodmanMachineSupervisor.ps1
creates, at logon and every few minutes, so the Podman machine (a WSL
distribution) comes back after Windows sign-in, after WSL stops it while idle,
or after it is terminated. It never creates, removes or reconfigures machines.
Only actions and failures are logged.

Exit codes: 0 running (or started), 1 start failed, 2 machine or podman.exe
not found.
#>
[CmdletBinding()]
param(
  [string]$MachineName = 'podman-machine-default',
  [string]$Podman = '',
  [string]$LogPath = (Join-Path $env:LOCALAPPDATA 'sandcastle\podman-machine-supervisor.log')
)

# Windows PowerShell 5.1 turns redirected native stderr into terminating errors
# under 'Stop'; exit codes are checked explicitly instead.
$ErrorActionPreference = 'Continue'

function Write-SupervisorLog([string]$Message) {
  $directory = Split-Path -Parent $LogPath
  if (-not (Test-Path -LiteralPath $directory)) {
    New-Item -ItemType Directory -Path $directory -Force | Out-Null
  }
  if ((Test-Path -LiteralPath $LogPath) -and (Get-Item -LiteralPath $LogPath).Length -gt 1MB) {
    Move-Item -LiteralPath $LogPath -Destination "$LogPath.1" -Force
  }
  $line = '{0} {1} {2}' -f (Get-Date).ToString('o'), $MachineName, $Message
  Add-Content -LiteralPath $LogPath -Value $line -Encoding utf8
}

function Get-MachineState([string]$PodmanPath) {
  $output = & $PodmanPath machine inspect $MachineName --format '{{.State}}' 2>&1
  if ($LASTEXITCODE -ne 0) {
    throw "podman machine inspect failed ($LASTEXITCODE): $output"
  }
  return ([string]($output | Select-Object -Last 1)).Trim().ToLowerInvariant()
}

if (-not $Podman) {
  $default = Join-Path $env:LOCALAPPDATA 'Programs\Podman\podman.exe'
  if (Test-Path -LiteralPath $default) {
    $Podman = $default
  } else {
    $command = Get-Command podman.exe -ErrorAction SilentlyContinue
    if ($command) { $Podman = $command.Source }
  }
}
if (-not $Podman -or -not (Test-Path -LiteralPath $Podman)) {
  Write-SupervisorLog 'error: podman.exe not found'
  exit 2
}

try {
  $state = Get-MachineState $Podman
} catch {
  Write-SupervisorLog "error: $($_.Exception.Message)"
  exit 2
}
if ($state -eq 'running' -or $state -eq 'starting') { exit 0 }

Write-SupervisorLog "state=$state; starting"
$output = & $Podman machine start $MachineName --quiet 2>&1
$startExit = $LASTEXITCODE
try {
  $state = Get-MachineState $Podman
} catch {
  $state = "unknown ($($_.Exception.Message))"
}
if ($state -eq 'running') {
  Write-SupervisorLog 'started'
  exit 0
}
Write-SupervisorLog "error: start exit=$startExit state=$state output=$output"
exit 1
