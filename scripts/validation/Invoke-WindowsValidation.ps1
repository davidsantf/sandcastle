param(
    [ValidateSet('probe', 'targeted', 'full')][string]$Mode = 'probe'
)
$ErrorActionPreference = 'Stop'
$repository = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$paths = @($repository, [System.IO.Path]::GetTempPath(), (Join-Path $env:SystemRoot 'Temp')) | Select-Object -Unique
function Read-Security([string]$Path) {
    (Get-Acl -LiteralPath $Path).GetSecurityDescriptorSddlForm(
        [System.Security.AccessControl.AccessControlSections]::Owner -bor
        [System.Security.AccessControl.AccessControlSections]::Group -bor
        [System.Security.AccessControl.AccessControlSections]::Access)
}
$before = @{}
foreach ($path in $paths) { $before[$path] = Read-Security $path }
$output = Join-Path ([System.IO.Path]::GetTempPath()) ('sandcastle-token-validation-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $output | Out-Null
$fixtureTemp = Join-Path $output 'temp'
New-Item -ItemType Directory -Path $fixtureTemp | Out-Null
$code = 1
$attemptedRun = $false
function Remove-OwnedTree([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force
    if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
        Remove-Item -LiteralPath $Path -Force
    } elseif ($item.PSIsContainer) {
        foreach ($child in Get-ChildItem -LiteralPath $Path -Force) { Remove-OwnedTree $child.FullName }
        Remove-Item -LiteralPath $Path -Force
    } else {
        Remove-Item -LiteralPath $Path -Force
    }
}
try {
    Add-Type -Path (Join-Path $PSScriptRoot 'WindowsTokenLauncher.cs')
    if (-not [WindowsTokenLauncher]::HasLaunchPrivilege()) {
        throw 'unsupported: SeImpersonatePrivilege is not already enabled; no privilege changes attempted'
    }
    $timeout = if ($Mode -eq 'probe') { 60 } elseif ($Mode -eq 'targeted') { 300 } else { 3600 }
    $attemptedRun = $true
    $code = [WindowsTokenLauncher]::Run($powershell, (Join-Path $PSScriptRoot 'WindowsValidationChild.ps1'), $repository, $output, $Mode, $timeout)
    foreach ($name in @('probe.json', 'validation.log')) {
        $file = Join-Path $output $name
        if (Test-Path -LiteralPath $file) { Get-Content -LiteralPath $file }
    }
    if ($code -ne 0) { throw "Owned validation child failed with exit code $code" }
    $probeFile = Join-Path $output 'probe.json'
    if (-not (Test-Path -LiteralPath $probeFile)) { throw 'Child probe evidence missing' }
    $probe = Get-Content -Raw -LiteralPath $probeFile | ConvertFrom-Json
    if (-not $probe.TokenOwnerIsCurrentUser -or -not $probe.DirectoryOwnerIsCurrentUser -or
        -not $probe.FileOwnerIsCurrentUser -or $probe.BroadAllowRuleCount -ne 0) { throw 'Child privacy prerequisites failed' }
} finally {
    $unchanged = $true
    try {
        foreach ($path in $paths) {
            if ((Read-Security $path) -cne $before[$path]) { $unchanged = $false }
        }
        @{ UnrelatedPathSecurityUnchanged = $unchanged } | ConvertTo-Json -Compress
    } finally {
        if ($attemptedRun -and -not [WindowsTokenLauncher]::CleanupVerified) {
            throw 'Owned descendant cleanup unconfirmed; fixture evidence retained without deletion'
        }
        # This unique run directory owns TEMP/TMP; never follow fixture reparse points.
        Remove-OwnedTree $output
    }
    if (-not $unchanged) { throw 'Unrelated path security changed' }
}
exit $code
