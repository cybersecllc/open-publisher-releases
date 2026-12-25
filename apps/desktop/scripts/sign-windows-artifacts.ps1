#Requires -Version 5.1
<#
.SYNOPSIS
  Authenticode-sign the Windows desktop artifacts with signtool.exe, then read the signature back.

.DESCRIPTION
  Issue #231 asks for Authenticode signing of the desktop executable and the MSI in the release
  workflow, without making a certificate a hard requirement for every pull request.

  This script is the signing half only: the workflow's probe step decides whether a certificate
  and a signing tool exist, and the signing step calls this script only when both do. A PR build
  therefore ships an unsigned artifact and stays green, and a tagged run with no certificate says
  so with a warning instead of failing (see docs/RELEASE.md). The certificate material arrives
  through the environment (WINDOWS_CERT_PFX_BASE64, WINDOWS_CERT_PASSWORD) and is never passed on
  a command line: argv is visible to every process on the runner and shows up in a transcript.

  What it does, in order:

    1. Decodes the base64 PFX into a randomly named file under RUNNER_TEMP, and removes it in a
       `finally` block on every path (success, failure, Ctrl-C). A PFX left on a self-hosted
       runner's persistent temp directory is a private key left on disk.
    2. Locates signtool.exe: the path the probe published, then PATH, then the Windows SDK
       directories. signtool is not put on PATH by the SDK installer, so "not on PATH" is not
       "not installed".
    3. Signs every file with SHA-256 digest and an RFC 3161 timestamp (/fd SHA256 /td SHA256 /tr).
       The timestamp is what keeps an installer valid after its certificate expires; /tr (not /t)
       is the modern endpoint and needs an SDK 8.1-or-later signtool.
    4. Reads every signature back with Get-AuthenticodeSignature and fails when the status is not
       `Valid`. That is a self-check of this run's own signing operation on this machine only. It
       is not the end-user check: a signature the runner trusts is not a signature Windows
       SmartScreen accepts on a fresh machine, and nothing here proves that.

  Ordering caveat, stated so it cannot be mistaken for a signed payload: the MSI embeds the
  bundler's own copy of the executable, and these steps run after the bundle was linked, so the
  executable INSIDE the MSI is not the file this script signed. The MSI carries its own
  Authenticode signature, which is the signature Windows checks when the installer is run. See
  docs/RELEASE.md.

  Pure ASCII on purpose: Windows PowerShell 5.1 decodes a BOM-less .ps1 with the ANSI code page,
  and a non-ASCII character can end a string literal early.

.PARAMETER Files
  The artifacts to sign, in the order they are signed. Each must already exist; a missing path is
  an error, not a skip: an unsigned artifact that the log calls signed is worse than a red step.

.PARAMETER PfxBase64
  Base64 of the PKCS#12 (.pfx) code-signing certificate. Defaults to the environment variable
  WINDOWS_CERT_PFX_BASE64.

.PARAMETER PfxPassword
  The PFX password. Defaults to the environment variable WINDOWS_CERT_PASSWORD.

.PARAMETER SignToolPath
  signtool.exe to use. Defaults to the path the workflow probe published (SIGNTOOL_PATH), then a
  search of PATH and the Windows SDK directories.

.PARAMETER TimestampUrl
  RFC 3161 timestamp server. Defaults to the DigiCert endpoint signtool documents.

.PARAMETER Description
  The description embedded in the signature (Windows shows it in the UAC prompt).

.EXAMPLE
  ./apps/desktop/scripts/sign-windows-artifacts.ps1 -Files 'target/release/opub-desktop.exe','bundle.msi'
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string[]]$Files,

    [string]$PfxBase64 = $env:WINDOWS_CERT_PFX_BASE64,

    [string]$PfxPassword = $env:WINDOWS_CERT_PASSWORD,

    [string]$SignToolPath = $env:SIGNTOOL_PATH,

    [string]$TimestampUrl = 'http://timestamp.digicert.com',

    [string]$Description = 'Open Publisher'
)

$ErrorActionPreference = 'Stop'

# The SDK installs signtool under a versioned directory and never adds it to PATH, so the probe's
# published path is preferred and the same directories are searched as a fallback.
function Get-SignToolPath {
    param([string]$Published)

    if ($Published) {
        if (Test-Path -LiteralPath $Published) { return $Published }
        Write-Host "sign-windows-artifacts: the published signtool path does not exist ($Published); searching instead"
    }

    $command = Get-Command signtool.exe -ErrorAction SilentlyContinue
    if ($command) { return $command.Source }

    $found = New-Object System.Collections.ArrayList
    foreach ($base in @(${env:ProgramFiles(x86)}, $env:ProgramFiles)) {
        if (-not $base) { continue }
        $kits = Join-Path $base 'Windows Kits'
        # Test-Path on an unreadable path throws under ErrorActionPreference=Stop, and a service
        # account cannot read every profile on the host.
        try {
            if (-not (Test-Path -LiteralPath $kits -ErrorAction Stop)) { continue }
            foreach ($file in @(Get-ChildItem -LiteralPath $kits -Filter 'signtool.exe' -Recurse -File -ErrorAction Stop)) {
                [void]$found.Add($file.FullName)
            }
        } catch {
            Write-Host "sign-windows-artifacts: skipped unreadable path $kits ($($_.Exception.GetType().Name))"
        }
    }
    if ($found.Count -eq 0) { return $null }

    # Prefer an x64 tool (the binaries are x64), then the newest SDK by path string: the version
    # is a path segment, so a descending string sort puts 10.0.22621 above 10.0.19041.
    $x64 = @($found | Where-Object { $_.FullName -like '*\x64\signtool.exe' })
    $pool = if ($x64.Count -gt 0) { $x64 } else { @($found) }
    return ($pool | Sort-Object -Property FullName -Descending | Select-Object -First 1)
}

if (-not $PfxBase64) {
    throw 'sign-windows-artifacts: WINDOWS_CERT_PFX_BASE64 is empty; provisioning is documented in docs/RELEASE.md'
}
if (-not $PfxPassword) {
    throw 'sign-windows-artifacts: WINDOWS_CERT_PASSWORD is empty; a PFX with a password cannot be used without it'
}

$signTool = Get-SignToolPath -Published $SignToolPath
if (-not $signTool) {
    throw 'sign-windows-artifacts: signtool.exe not found; install the Windows SDK signing tools for the runner account (see docs/RELEASE.md)'
}
Write-Host "sign-windows-artifacts: signtool: $signTool"

foreach ($file in $Files) {
    if (-not (Test-Path -LiteralPath $file)) {
        throw "sign-windows-artifacts: artifact not found: $file (refusing to report a signature for a file that did not build)"
    }
}

# Base64 from a secret may be wrapped; FromBase64String tolerates whitespace, but an explicit
# strip also makes a copy-paste with CRLF work.
$encoded = ($PfxBase64 -replace '\s', '')
try {
    $pfxBytes = [Convert]::FromBase64String($encoded)
} catch {
    # Never echo the value: it is the private key.
    throw "sign-windows-artifacts: WINDOWS_CERT_PFX_BASE64 is not valid base64 ($($_.Exception.GetType().Name))"
}

$tempRoot = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [System.IO.Path]::GetTempPath() }
$pfxPath = Join-Path $tempRoot ("opub-signing-" + [guid]::NewGuid().ToString('N') + ".pfx")

try {
    [System.IO.File]::WriteAllBytes($pfxPath, $pfxBytes)
    Write-Host "sign-windows-artifacts: certificate material staged at $pfxPath ($($pfxBytes.Length) bytes), removed when this script exits"

    foreach ($file in $Files) {
        $resolved = (Resolve-Path -LiteralPath $file).Path
        Write-Host "sign-windows-artifacts: signing $resolved"
        & $signTool sign /fd SHA256 /td SHA256 /tr $TimestampUrl /f $pfxPath /p $PfxPassword /d $Description $resolved
        if ($LASTEXITCODE -ne 0) {
            throw "sign-windows-artifacts: signtool sign exited $LASTEXITCODE for $resolved"
        }
    }

    $unverified = New-Object System.Collections.ArrayList
    foreach ($file in $Files) {
        $signature = Get-AuthenticodeSignature -LiteralPath $file
        $thumbprint = ''
        if ($null -ne $signature.SignerCertificate) {
            $thumbprint = $signature.SignerCertificate.Thumbprint
        }
        $timestamped = [bool]($null -ne $signature.TimeStamperCertificate)
        Write-Host ("sign-windows-artifacts: Get-AuthenticodeSignature {0}: Status={1} StatusMessage='{2}' SignerThumbprint={3} Timestamped={4}" -f `
            $file, $signature.Status, $signature.StatusMessage, $thumbprint, $timestamped)
        if ($signature.Status -ne 'Valid') {
            [void]$unverified.Add("$file ($($signature.Status): $($signature.StatusMessage))")
        }
    }
    if ($unverified.Count -gt 0) {
        throw "sign-windows-artifacts: Get-AuthenticodeSignature did not report Valid for: $($unverified -join '; '). The files carry a signature but this host cannot verify it (untrusted root, missing intermediate or no timestamp) - fix the certificate chain before shipping them."
    }

    Write-Host 'sign-windows-artifacts: every artifact carries an Authenticode signature that this host reports as Valid'
} finally {
    # The PFX holds the private key. Removing it on every path matters more on a self-hosted
    # runner, whose temp directory survives the job.
    if (Test-Path -LiteralPath $pfxPath) {
        Remove-Item -LiteralPath $pfxPath -Force -ErrorAction SilentlyContinue
        if (Test-Path -LiteralPath $pfxPath) {
            Write-Warning "sign-windows-artifacts: could not remove $pfxPath; delete it by hand"
        }
    }
}
