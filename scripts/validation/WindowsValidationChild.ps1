param(
    [Parameter(Mandatory = $true)][string]$Repository,
    [Parameter(Mandatory = $true)][string]$OutputDirectory,
    [ValidateSet('probe', 'targeted', 'full')][string]$Mode
)
$ErrorActionPreference = 'Stop'
$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$probeDirectory = Join-Path $OutputDirectory 'created-by-child'
$probeFile = Join-Path $probeDirectory 'probe.txt'
try {
    New-Item -ItemType Directory -Path $probeDirectory | Out-Null
    [System.IO.File]::WriteAllText($probeFile, 'fixture')
    $directoryAcl = [System.IO.Directory]::GetAccessControl($probeDirectory)
    $fileAcl = [System.IO.File]::GetAccessControl($probeFile)
    $user = $identity.User.Value
    $allowed = @($user, 'S-1-5-18', 'S-1-5-32-544')
    $broad = @(@($directoryAcl, $fileAcl) | ForEach-Object {
        $_.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | Where-Object {
            $_.AccessControlType -eq 'Allow' -and ($_.PropagationFlags -band 2) -eq 0 -and $allowed -notcontains $_.IdentityReference.Value
        }
    })
    $probe = @{
        TokenOwnerIsCurrentUser = ($identity.Owner.Value -eq $user)
        DirectoryOwnerIsCurrentUser = ($directoryAcl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -eq $user)
        FileOwnerIsCurrentUser = ($fileAcl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -eq $user)
        BroadAllowRuleCount = $broad.Count
    }
    $probe | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $OutputDirectory 'probe.json')
    if (-not $probe.TokenOwnerIsCurrentUser -or -not $probe.DirectoryOwnerIsCurrentUser -or
        -not $probe.FileOwnerIsCurrentUser -or $probe.BroadAllowRuleCount -ne 0) { throw 'Child privacy prerequisites failed' }
} finally {
    $identity.Dispose()
    if ([System.IO.File]::Exists($probeFile)) { Remove-Item -LiteralPath $probeFile }
    if ([System.IO.Directory]::Exists($probeDirectory)) { Remove-Item -LiteralPath $probeDirectory }
}
if ($Mode -eq 'probe') { exit 0 }
Set-Location -LiteralPath $Repository
$log = Join-Path $OutputDirectory 'validation.log'
# Windows PowerShell represents redirected native stderr as nonterminating
# errors. Preserve it in the log and decide success from the actual exit code.
$ErrorActionPreference = 'Continue'
$global:LASTEXITCODE = -1
if ($Mode -eq 'targeted') {
    & node .\node_modules\vitest\vitest.mjs run --maxWorkers=1 LocalOrchestrationServiceControl.test.ts LocalOrchestrationServiceControlRace.test.ts *> $log
} else {
    & npm.cmd run typecheck *> $log
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    $global:LASTEXITCODE = -1
    & npm.cmd test -- --maxWorkers=1 *>> $log
}
exit $LASTEXITCODE
