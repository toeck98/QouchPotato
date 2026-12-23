#Requires -Version 7.2
<#
.SYNOPSIS
    Signs a file through the SignPath REST API and replaces it with the signed version (release.yml, optional).

.DESCRIPTION
    Only used when the SIGNPATH_API_TOKEN and SIGNPATH_ORGANIZATION_ID secrets are configured; without them the
    release workflow publishes unsigned and emits a notice. Flow (https://about.signpath.io/documentation/build-system-integration):
      POST https://app.signpath.io/Api/v1/<org>/SigningRequests/SubmitWithArtifact (multipart: projectSlug,
           signingPolicySlug, [artifactConfigurationSlug], artifact, description) -> 201 + Location header
      GET  <Location> until isFinalStatus; status must be "Completed"
      GET  signedArtifactLink -> signed file; its Authenticode signature must be valid before it replaces the input
    The API token is read from the environment only and never written to the output.

.PARAMETER Path
    File to sign (e.g. artifacts/packaging/dist/QouchPotato-Setup-<version>-x64.exe).
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Path,
    [string]$ProjectSlug = $env:SIGNPATH_PROJECT_SLUG,
    [string]$SigningPolicySlug = $env:SIGNPATH_SIGNING_POLICY_SLUG,
    [string]$ArtifactConfigurationSlug = $env:SIGNPATH_ARTIFACT_CONFIGURATION_SLUG,
    [int]$TimeoutMinutes = 30
)

# 1.0: API responses may omit optional properties (strict mode >= 2 would throw on access).
Set-StrictMode -Version 1.0
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$token = $env:SIGNPATH_API_TOKEN
$org = $env:SIGNPATH_ORGANIZATION_ID
if (-not $token -or -not $org) { throw 'SIGNPATH_API_TOKEN and SIGNPATH_ORGANIZATION_ID must be set' }
if ($org -notmatch '^[0-9a-fA-F-]{36}$') { throw 'SIGNPATH_ORGANIZATION_ID must be a GUID' }
if (-not $ProjectSlug) { $ProjectSlug = 'QouchPotato' }
if (-not $SigningPolicySlug) { $SigningPolicySlug = 'release-signing' }
$file = (Resolve-Path -LiteralPath $Path).Path

$base = 'https://app.signpath.io/Api/v1/{0}' -f $org
$headers = @{ Authorization = ('Bearer {0}' -f $token) }

function Assert-SignPathUrl {
    param([string]$Url)
    if (-not $Url.StartsWith($base + '/', [StringComparison]::OrdinalIgnoreCase)) {
        throw ('Unexpected SignPath URL: {0}' -f $Url)
    }
}

$form = @{
    projectSlug = $ProjectSlug
    signingPolicySlug = $SigningPolicySlug
    artifact = Get-Item -LiteralPath $file
    description = ('{0} ({1} {2})' -f (Split-Path -Leaf $file), $env:GITHUB_REPOSITORY, $env:GITHUB_SHA)
}
if ($ArtifactConfigurationSlug) { $form.artifactConfigurationSlug = $ArtifactConfigurationSlug }

Write-Host ('Submitting {0} to SignPath (project {1}, policy {2})' -f $file, $ProjectSlug, $SigningPolicySlug)
$submit = Invoke-WebRequest -Method Post -Uri "$base/SigningRequests/SubmitWithArtifact" -Headers $headers -Form $form
if ($submit.StatusCode -ne 201) { throw ('SignPath submit returned HTTP {0}' -f $submit.StatusCode) }
$location = [string]($submit.Headers['Location'] | Select-Object -First 1)
Assert-SignPathUrl $location
Write-Host ('Signing request: {0}' -f $location)

$deadline = (Get-Date).AddMinutes($TimeoutMinutes)
do {
    Start-Sleep -Seconds 10
    $request = Invoke-RestMethod -Method Get -Uri $location -Headers $headers
    Write-Host ('  status {0} / {1}' -f $request.status, $request.workflowStatus)
} until ($request.isFinalStatus -or (Get-Date) -gt $deadline)

if (-not $request.isFinalStatus) { throw ('SignPath signing request did not finish within {0} minutes' -f $TimeoutMinutes) }
if ($request.status -ne 'Completed') { throw ('SignPath signing request ended with status {0} ({1})' -f $request.status, $request.workflowStatus) }

$signedUrl = [string]$request.signedArtifactLink
Assert-SignPathUrl $signedUrl
$signed = Join-Path ([System.IO.Path]::GetTempPath()) ('signed-' + [guid]::NewGuid().ToString('N') + [System.IO.Path]::GetExtension($file))
Invoke-WebRequest -Method Get -Uri $signedUrl -Headers $headers -OutFile $signed

$signature = Get-AuthenticodeSignature -LiteralPath $signed
if ($signature.Status -ne 'Valid') {
    Remove-Item -LiteralPath $signed -Force
    throw ('Signed artifact has no valid Authenticode signature ({0}: {1})' -f $signature.Status, $signature.StatusMessage)
}
Move-Item -LiteralPath $signed -Destination $file -Force
Write-Host ('Signed: {0} ({1})' -f $file, $signature.SignerCertificate.Subject)
