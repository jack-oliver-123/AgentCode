param(
  [string]$ProbeUser = $env:AGENTCODE_ACL_PROBE_USER,
  [string]$ProbePassword = $env:AGENTCODE_ACL_PROBE_PASSWORD
)

$ErrorActionPreference = 'Stop'

if ($env:OS -ne 'Windows_NT') {
  Write-Output (@{ status = 'blocked'; reason = 'windows_required' } | ConvertTo-Json -Compress)
  exit 2
}

$hasProbeCredentials = -not [string]::IsNullOrWhiteSpace($ProbeUser) -and
  -not [string]::IsNullOrWhiteSpace($ProbePassword)

$repoRoot = Resolve-Path (Join-Path $PSScriptRoot '..\..\..')
$modulePath = Join-Path $repoRoot 'dist\shared\windowsAcl.js'
$probeScript = Join-Path $PSScriptRoot 'acl-probe.mjs'
if (-not (Test-Path -LiteralPath $modulePath -PathType Leaf)) {
  throw 'Build output is missing. Run npm run build before the ACL smoke test.'
}

$smokeRoot = Join-Path $env:TEMP ("agentcode-acl-smoke-{0}" -f [guid]::NewGuid().ToString('N'))
$secretPath = Join-Path $smokeRoot 'private.txt'
$probeStdout = Join-Path $env:TEMP ("agentcode-acl-probe-{0}.out" -f [guid]::NewGuid().ToString('N'))
$probeStderr = Join-Path $env:TEMP ("agentcode-acl-probe-{0}.err" -f [guid]::NewGuid().ToString('N'))

try {
  New-Item -ItemType Directory -Path $smokeRoot | Out-Null
  $env:AGENTCODE_ACL_SMOKE_ROOT = $smokeRoot
  $env:AGENTCODE_ACL_SMOKE_FILE = $secretPath
  $env:AGENTCODE_ACL_SMOKE_MODULE = $modulePath
  node --input-type=module -e @'
const modulePath = new URL(`file:///${process.env.AGENTCODE_ACL_SMOKE_MODULE.replaceAll('\\', '/')}`);
const { createWindowsAclPort } = await import(modulePath.href);
const { writeFile } = await import('node:fs/promises');
await createWindowsAclPort().secureRoot(process.env.AGENTCODE_ACL_SMOKE_ROOT);
await writeFile(process.env.AGENTCODE_ACL_SMOKE_FILE, 'private', { mode: 0o600 });
await createWindowsAclPort().verifyChild(process.env.AGENTCODE_ACL_SMOKE_ROOT, process.env.AGENTCODE_ACL_SMOKE_FILE);
'@
  if ($LASTEXITCODE -ne 0) { throw 'AgentCode ACL setup helper failed.' }

  $ownerSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $acl = Get-Acl -LiteralPath $smokeRoot
  $childAcl = Get-Acl -LiteralPath $secretPath
  if (-not $acl.AreAccessRulesProtected) {
    throw 'The private root ACL must disable inheritance.'
  }
  if (@($acl.Access | Where-Object { $_.IsInherited }).Count -ne 0) {
    throw 'The private root ACL must not contain inherited rules.'
  }
  if (@($acl.Access | Where-Object { -not $_.IsInherited }).Count -ne 2) {
    throw 'The private root ACL must contain exactly two explicit rules.'
  }
  if ($childAcl.AreAccessRulesProtected) {
    throw 'Private children must inherit the protected root ACL.'
  }
  if (@($childAcl.Access | Where-Object { -not $_.IsInherited }).Count -ne 0) {
    throw 'Private children must not add explicit ACL rules.'
  }
  if (@($childAcl.Access | Where-Object { $_.IsInherited }).Count -ne 2) {
    throw 'Private children must inherit exactly the two root ACL rules.'
  }
  if (-not $hasProbeCredentials) {
    Write-Output (@{
        status = 'blocked'
        reason = 'probe_credentials_missing'
        ownerSid = $ownerSid
        required = @('AGENTCODE_ACL_PROBE_USER', 'AGENTCODE_ACL_PROBE_PASSWORD')
        acl = @{
          owner = $acl.Owner
          protected = $acl.AreAccessRulesProtected
          access = @($acl.Access | ForEach-Object {
              @{
                identity = $_.IdentityReference.Value
                type = $_.AccessControlType.ToString()
                rights = $_.FileSystemRights.ToString()
                inherited = $_.IsInherited
              }
            })
        }
        childAcl = @{
          owner = $childAcl.Owner
          protected = $childAcl.AreAccessRulesProtected
          access = @($childAcl.Access | ForEach-Object {
              @{
                identity = $_.IdentityReference.Value
                type = $_.AccessControlType.ToString()
                rights = $_.FileSystemRights.ToString()
                inherited = $_.IsInherited
              }
            })
        }
      } | ConvertTo-Json -Compress -Depth 6)
    exit 2
  }

  $securePassword = ConvertTo-SecureString $ProbePassword -AsPlainText -Force
  $credential = [System.Management.Automation.PSCredential]::new($ProbeUser, $securePassword)
  $probe = Start-Process node `
    -ArgumentList @($probeScript, $secretPath) `
    -Credential $credential `
    -WindowStyle Hidden `
    -RedirectStandardOutput $probeStdout `
    -RedirectStandardError $probeStderr `
    -Wait `
    -PassThru

  $probeSid = ([System.Security.Principal.NTAccount]::new($ProbeUser)).Translate(
    [System.Security.Principal.SecurityIdentifier]
  ).Value
  $result = @{
    status = if ($probe.ExitCode -eq 13) { 'passed' } else { 'failed' }
    ownerSid = $ownerSid
    probeIdentity = $ProbeUser
    probeIdentityEvidence = $probeSid
    probeExitCode = $probe.ExitCode
    probeOutput = (Get-Content -Raw -LiteralPath $probeStdout -ErrorAction SilentlyContinue)
    acl = @{
      owner = $acl.Owner
      protected = $acl.AreAccessRulesProtected
      access = @($acl.Access | ForEach-Object {
          @{
            identity = $_.IdentityReference.Value
            type = $_.AccessControlType.ToString()
            rights = $_.FileSystemRights.ToString()
            inherited = $_.IsInherited
          }
        })
    }
    childAcl = @{
      owner = $childAcl.Owner
      protected = $childAcl.AreAccessRulesProtected
      access = @($childAcl.Access | ForEach-Object {
          @{
            identity = $_.IdentityReference.Value
            type = $_.AccessControlType.ToString()
            rights = $_.FileSystemRights.ToString()
            inherited = $_.IsInherited
          }
        })
    }
  }
  Write-Output ($result | ConvertTo-Json -Compress -Depth 6)
  if ($probe.ExitCode -ne 13) { exit 1 }
} finally {
  Remove-Item Env:AGENTCODE_ACL_SMOKE_ROOT -ErrorAction SilentlyContinue
  Remove-Item Env:AGENTCODE_ACL_SMOKE_FILE -ErrorAction SilentlyContinue
  Remove-Item Env:AGENTCODE_ACL_SMOKE_MODULE -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $smokeRoot -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $probeStdout -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $probeStderr -Force -ErrorAction SilentlyContinue
}
