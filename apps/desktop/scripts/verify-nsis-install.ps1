#Requires -Version 5.1
<#
.SYNOPSIS
  Install the built open-publisher NSIS setup exe silently as an ordinary user, prove it works,
  uninstall it, and prove it left nothing behind.

.DESCRIPTION
  Issue #170 recorded the one gate CI never touched: no installer had ever been INSTALLED in this
  pipeline. apps/desktop/scripts/verify-msi-install.ps1 closed half of that gap for the WiX MSI,
  but on this rig it can only report exit 3: the MSI is authored perMachine, and the Windows
  runners are an unelevated NetworkService service account that cannot reach the Windows Installer
  service at all.

  The NSIS setup exe Tauri builds beside the MSI (#437) does not use that service. Its template is
  compiled with installMode "currentUser", which makes it:
    - RequestExecutionLevel user - no elevation prompt, no administrator role needed;
    - install into $LOCALAPPDATA\<productName> instead of Program Files;
    - SetShellVarContext current, so the Start Menu shortcut and every registry write go to the
      per-user shell folders and HKCU rather than HKLM;
    - register the .opub association with NSIS's own APP_ASSOCIATE macro, not with MSI rows.
  So an unelevated account CAN install, launch and uninstall it. This script proves that in CI, in
  the order a user meets it:

    1. `<setup>.exe /S` really installs the product as this account.
    2. The product lands under %LOCALAPPDATA% - the per-user location, which is what makes the
       install possible here - and the product's .exe is inside it.
    3. The Start Menu shortcut exists in the per-user Programs folder.
    4. The installed .exe reaches its startup path and queues a real .opub document named on the
       command line, with the argv Explorer produces: `open-publisher.exe "C:\path\doc.opub"`.
    5. Windows resolves the association: the .opub extension key names a ProgId, that ProgId key
       exists, and its shell\open\command names the INSTALLED .exe.
    6. `uninstall.exe /S` removes it: the install directory, the shortcut, the Add/Remove Programs
       registration and the ProgId key are gone, and `.opub` no longer resolves to the removed
       binary. The `.opub` extension key ITSELF may survive with its default value restored - that
       is `FileAssociation.nsh`'s `APP_UNASSOCIATE` restoring the previous association, not a leak,
       so its removal is deliberately not asserted.

  The uninstall runs in a `finally` block. The Windows runners are shared, so a failed run that
  left the product installed would make the next run's "clean install" a lie, and the next run
  would fail on residue it did not cause. If the product is already installed when the script
  starts, it says so and uninstalls it first rather than silently verifying an upgrade.

  Exit codes, because "could not run" and "the package is broken" must never be confused:

    0   every step above passed
    1   the package or the installed product failed an assertion (a defect: file it against the
        NSIS bundle)
    3   this machine cannot install anything at all - there is no per-user profile to install
        into, the profile is not writable, or the setup executable cannot be started. Nothing
        about the package was proven by this run. `-AllowUnavailableEnvironment` turns this into
        exit 3 for a caller that wants to report it as a warning; without the switch it exits 1,
        so a human running the script locally is never told "fine" by an empty result.

  Unlike the MSI path, "not elevated" is NOT an environment failure here: a per-user install is
  the whole point, so the script records the elevation state and keeps going.

  PowerShell 5.1 only: the rig has no `pwsh`. The file is pure ASCII on purpose - a BOM-less .ps1
  is decoded with the ANSI code page, so one non-ASCII character can end a string literal early.
  `tests/windows-install-verify.test.ts` enforces that for this file.

.PARAMETER SetupPath
  The `*-setup.exe` to install. In CI this is the artifact the Windows job just built.

.PARAMETER Document
  A `.opub` file handed to the installed .exe on the launch check. Defaults to the golden fixture,
  resolved from the repository root; pass an absolute path elsewhere.

.PARAMETER AllowUnavailableEnvironment
  Return exit 3 (instead of 1) when this machine cannot run an install. Used by CI so a runner
  without a writable per-user profile reports a warning with a reason instead of a red X that
  means nothing.

.PARAMETER KeepInstalled
  Leave the product installed after the checks. Debugging only - never in CI, or the next run
  starts from a dirty machine.

.PARAMETER LogDir
  Where the launch stdout/stderr captures are written. Defaults to `$env:RUNNER_TEMP` (the runner)
  or the temp directory.

.EXAMPLE
  ./apps/desktop/scripts/verify-nsis-install.ps1 -SetupPath ./open-publisher_0.3.0_x64-setup.exe

.EXAMPLE
  # exactly what windows-ci.yml runs, on the artifact downloaded from the build job
  ./apps/desktop/scripts/verify-nsis-install.ps1 -SetupPath ./nsis-under-test/*-setup.exe -AllowUnavailableEnvironment
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$SetupPath,

    [string]$Document = '',

    [switch]$AllowUnavailableEnvironment,

    [switch]$KeepInstalled,

    [string]$LogDir = ''
)

$ErrorActionPreference = 'Stop'

$ExitOk = 0
$ExitDefect = 1
$ExitEnvironment = 3

# An NSIS setup executable is a Windows PE image: it must start with 'MZ'. A truncated download or
# an HTML error page saved with an .exe name fails here instead of on a puzzling NSIS exit code.
$PeSignature = 0x4D, 0x5A

# Install and uninstall are synchronous, but the shell's registry and Start Menu views can lag a
# moment behind them, and an NSIS uninstaller re-executes itself from %TEMP% before doing the
# work, so the launched process can return before the files are gone. Poll rather than race.
$SettleSeconds = 60

# The uninstall path gets its own budget: it has to delete the whole directory tree.
$UninstallSeconds = 90

# A per-user install needs no elevation, so the state is reported, never enforced.
$Identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$Principal = New-Object Security.Principal.WindowsPrincipal($Identity)
$Elevated = $Principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

if (-not $LogDir) {
    if ($env:RUNNER_TEMP) { $LogDir = $env:RUNNER_TEMP } else { $LogDir = [System.IO.Path]::GetTempPath() }
}

$RepoRoot = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))
$ConfigPath = Join-Path $RepoRoot 'apps/desktop/src-tauri/tauri.conf.json'
if (-not (Test-Path -LiteralPath $ConfigPath)) {
    throw "verify-nsis-install: cannot read the bundle identity: $ConfigPath does not exist (run this from a repository checkout)"
}
$Config = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
$ProductName = "$($Config.productName)"
$ProductVersion = "$($Config.version)"
$BundleId = "$($Config.identifier)"
if (-not $ProductName) {
    throw 'verify-nsis-install: tauri.conf.json declares no productName; the install directory and shortcut names are derived from it'
}

if (-not $Document) {
    $Document = Join-Path $RepoRoot 'packages/core/test/fixtures/newsletter.opub'
}

Write-Host "verify-nsis-install: account '$($Identity.Name)', elevated=$Elevated (a per-user install needs no elevation)"
Write-Host "verify-nsis-install: product is $ProductName $ProductVersion ($BundleId)"
Write-Host "verify-nsis-install: document '$Document'"

<#
  Registry access goes through .NET with an explicit 64-bit view, because the NSIS template calls
  `SetRegView 64` for an x64 installer. The PowerShell registry provider's HKCU:/HKLM: drives
  follow the process bitness, and this script must not depend on how it was launched.

  Two hives are probed, in this order: HKCU, then HKLM. installMode is "currentUser" in
  tauri.conf.json, so NSIS writes with SetShellVarContext current and SHCTX resolves to HKCU - but
  the script reads whichever hive the run actually shows and records it, instead of asserting the
  hive it expects. A per-user installer that wrote to HKLM would be worth seeing, not inferring.
#>
$MachineHive = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, [Microsoft.Win32.RegistryView]::Registry64)
$UserHive = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryView]::Registry64)

$Hives = @('HKCU', 'HKLM')

function Get-HiveRoot {
    param([string]$Hive)
    if ($Hive -eq 'HKLM') { return $MachineHive }
    return $UserHive
}

function Get-RegKey {
    param([string]$Hive, [string]$Path)
    $root = Get-HiveRoot -Hive $Hive
    try {
        return $root.OpenSubKey($Path)
    } catch {
        return $null
    }
}

function Get-RegValue {
    param([string]$Hive, [string]$Path, [string]$Name = '')
    $key = Get-RegKey -Hive $Hive -Path $Path
    if ($null -eq $key) { return $null }
    try {
        return $key.GetValue($Name)
    } catch {
        return $null
    } finally {
        $key.Close()
    }
}

function Get-RegValueNames {
    param([string]$Hive, [string]$Path)
    $key = Get-RegKey -Hive $Hive -Path $Path
    if ($null -eq $key) { return @() }
    try {
        return @($key.GetValueNames())
    } finally {
        $key.Close()
    }
}

function Test-RegKeyExists {
    param([string]$Hive, [string]$Path)
    $key = Get-RegKey -Hive $Hive -Path $Path
    if ($null -eq $key) { return $false }
    $key.Close()
    return $true
}

function Wait-For {
    param([scriptblock]$Condition, [string]$Description, [int]$Seconds = $SettleSeconds)
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $deadline) {
        if (& $Condition) { return $true }
        Start-Sleep -Milliseconds 500
    }
    Write-Host "verify-nsis-install: gave up waiting for $Description after $Seconds s"
    return $false
}

function Assert-True {
    param([bool]$Condition, [string]$Message)
    if (-not $Condition) { throw "verify-nsis-install: $Message" }
    Write-Host "verify-nsis-install: OK $Message"
}

function Exit-EnvironmentUnavailable {
    param([string]$Reason)
    Write-Host "verify-nsis-install: ENVIRONMENT this machine cannot install the package: $Reason"
    Write-Host 'verify-nsis-install: nothing about the package was proven by this run'
    if ($AllowUnavailableEnvironment) {
        Write-Host 'verify-nsis-install: reporting as exit 3 (environment), not a package defect'
        exit $ExitEnvironment
    }
    Write-Host 'verify-nsis-install: exiting 1 - pass -AllowUnavailableEnvironment only where a missing per-user profile is expected'
    exit $ExitDefect
}

<#
  The install location. The NSIS template's .onInit sets, for installMode "currentUser":

      StrCpy $INSTDIR "$LOCALAPPDATA\\${PRODUCTNAME}"

  and the directory page lets a user override it. The candidates below are the template's own value
  plus the two shapes a bundler change would plausibly produce (a Programs\ subdirectory, and the
  bundle identifier in place of the product name). The assertion that matters is not which one
  exists but that the install sits UNDER %LOCALAPPDATA% - that is what makes it per-user, and what
  a machine-wide install could never claim.
#>
function Get-InstallDirCandidates {
    $dirs = @()
    if ($env:LOCALAPPDATA) {
        $dirs += (Join-Path $env:LOCALAPPDATA $ProductName)
        $dirs += (Join-Path (Join-Path $env:LOCALAPPDATA 'Programs') $ProductName)
        if ($BundleId) { $dirs += (Join-Path $env:LOCALAPPDATA $BundleId) }
    }
    return $dirs
}

<#
  The Start Menu entry. With bundle.windows.nsis.installMode currentUser and no startMenuFolder,
  the template's shortcuts.nsh creates "$SMPROGRAMS\\${PRODUCTNAME}.lnk" under
  SetShellVarContext current, i.e. the per-user Programs folder in Roaming AppData. The
  <product>\\<product>.lnk folder shape (what the WiX MSI uses) is accepted too, because the point
  of the check is that a user can find and launch the thing, not which of the two layouts the
  template chose.
#>
function Get-ShortcutCandidates {
    $shortcuts = @()
    if ($env:APPDATA) {
        $programs = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'
        $shortcuts += (Join-Path $programs "$ProductName.lnk")
        $shortcuts += (Join-Path (Join-Path $programs $ProductName) "$ProductName.lnk")
    }
    return $shortcuts
}

function Find-ExistingShortcut {
    foreach ($path in @(Get-ShortcutCandidates)) {
        if ($path -and (Test-Path -LiteralPath $path)) { return $path }
    }
    return ''
}

<#
  The Add/Remove Programs registration. NSIS writes `${UNINSTKEY}` = "Software\\Microsoft\\
  Windows\\CurrentVersion\\Uninstall\\${PRODUCTNAME}" into SHCTX, so for a per-user install that is
  HKCU. The key NAME is not asserted: the subkeys under Uninstall are enumerated and matched on
  DisplayName, which is what a user sees in Settings and what survives a template rename of the
  key. Returns every match, so a stale duplicate from an earlier run is visible rather than picked
  arbitrarily.
#>
function Find-UninstallRegistration {
    $found = @()
    $parent = 'Software\Microsoft\Windows\CurrentVersion\Uninstall'
    foreach ($hive in $Hives) {
        $root = Get-RegKey -Hive $hive -Path $parent
        if ($null -eq $root) { continue }
        try {
            foreach ($name in @($root.GetSubKeyNames())) {
                $sub = $null
                try {
                    $sub = $root.OpenSubKey($name)
                } catch {
                    $sub = $null
                }
                if ($null -eq $sub) { continue }
                try {
                    $display = [string]$sub.GetValue('DisplayName')
                    if (-not $display) { continue }
                    if ($display -eq $ProductName -or $display -like "$ProductName*") {
                        $found += [pscustomobject]@{
                            Hive            = $hive
                            Key             = "$parent\\$name"
                            DisplayName     = $display
                            DisplayVersion  = [string]$sub.GetValue('DisplayVersion')
                            InstallLocation = ([string]$sub.GetValue('InstallLocation')).Trim('"').TrimEnd('\')
                            UninstallString = ([string]$sub.GetValue('UninstallString')).Trim('"')
                        }
                    }
                } finally {
                    $sub.Close()
                }
            }
        } finally {
            $root.Close()
        }
    }
    return $found
}

<#
  The association, read the way Windows resolves it: the extension key's default value names the
  ProgId, and that ProgId's shell\\open\\command is the command line Explorer runs. The ProgId
  string is not hard-coded because the NSIS path and the WiX path derive it differently
  (FileAssociation.nsh builds it from the association name; the WiX template uses
  <productName>.opub) - reading it from the key proves what the package actually wrote without a
  second guess in this script.
#>
function Get-AssociationInHive {
    param([string]$Hive, [string]$ExePath)
    $extPath = 'Software\Classes\.opub'
    $exists = Test-RegKeyExists -Hive $Hive -Path $extPath
    $progId = ''
    $openWith = @()
    $progIdKey = $false
    $command = ''
    $contentType = ''
    if ($exists) {
        $progId = [string](Get-RegValue -Hive $Hive -Path $extPath)
        $contentType = [string](Get-RegValue -Hive $Hive -Path $extPath -Name 'Content Type')
        $openWith = @(Get-RegValueNames -Hive $Hive -Path "$extPath\OpenWithProgids")
        if (-not $progId -and $openWith.Count -gt 0) { $progId = [string]$openWith[0] }
        if ($progId) {
            $progIdKey = Test-RegKeyExists -Hive $Hive -Path "Software\Classes\$progId"
            $command = [string](Get-RegValue -Hive $Hive -Path "Software\Classes\$progId\shell\open\command")
        }
    }
    $namesExe = $false
    if ($ExePath -and $command) { $namesExe = ($command -match [regex]::Escape($ExePath)) }
    return [pscustomobject]@{
        Hive            = $Hive
        ExtensionKey    = $exists
        ProgId          = $progId
        ProgIdKey       = $progIdKey
        Command         = $command
        CommandNamesExe = $namesExe
        OpenWithProgids = $openWith
        ListsProgId     = ($openWith -contains $progId)
        ContentType     = $contentType
    }
}

function Get-AssociationState {
    param([string]$ExePath)
    $present = @()
    $chosen = $null
    foreach ($hive in $Hives) {
        $state = Get-AssociationInHive -Hive $hive -ExePath $ExePath
        if ($state.ExtensionKey) {
            $present += $hive
            if ($null -eq $chosen) { $chosen = $state }
        }
    }
    return [pscustomobject]@{
        PresentHives = $present
        Chosen       = $chosen
    }
}

<#
  The uninstaller. An NSIS uninstaller with /S does its work and, when it had to copy itself to
  %TEMP%, the process that was launched can exit before the directory is gone - so the state is the
  assertion and the exit code is reported, not trusted. `-Wait` still keeps the common case
  synchronous, and the caller polls for the removal afterwards.
#>
function Invoke-Uninstaller {
    param([string]$UninstallerPath, [string]$Label)
    if (-not (Test-Path -LiteralPath $UninstallerPath)) {
        throw "verify-nsis-install: no uninstaller at $UninstallerPath"
    }
    Write-Host "verify-nsis-install: $Label -> `"$UninstallerPath`" /S"
    $proc = Start-Process -FilePath $UninstallerPath -ArgumentList '/S' -Wait -PassThru -NoNewWindow
    Write-Host "verify-nsis-install: $Label exit code $($proc.ExitCode)"
    if ($proc.ExitCode -ne 0) {
        Write-Warning "verify-nsis-install: the uninstaller exited $($proc.ExitCode); NSIS reports uninstall failures this way only sometimes, so the removal checks below decide the verdict"
    }
    return $proc.ExitCode
}

# ---------------------------------------------------------------------------------------------
# 0. Preconditions: the artifact, and a per-user profile the installer can actually write to.
# ---------------------------------------------------------------------------------------------

if (-not (Test-Path -LiteralPath $SetupPath)) {
    throw "verify-nsis-install: setup executable not found: $SetupPath"
}
$setup = Get-Item -LiteralPath $SetupPath
Write-Host "verify-nsis-install: setup exe $($setup.FullName) ($([math]::Round($setup.Length / 1MB, 2)) MiB, sha256 $((Get-FileHash -LiteralPath $setup.FullName -Algorithm SHA256).Hash))"

$stream = [System.IO.File]::OpenRead($setup.FullName)
try {
    $head = New-Object byte[] 2
    [void]$stream.Read($head, 0, 2)
} finally {
    $stream.Dispose()
}
for ($i = 0; $i -lt 2; $i++) {
    if ($head[$i] -ne $PeSignature[$i]) {
        $hex = ($head | ForEach-Object { $_.ToString('X2') }) -join ''
        throw "verify-nsis-install: $($setup.Name) does not start with the PE header 'MZ' (got $hex); that is a truncated download, not an installer"
    }
}
Assert-True -Condition ($setup.Name -match [regex]::Escape($ProductVersion)) -Message "the setup exe's name carries the version in tauri.conf.json ($ProductVersion)"

if (-not $env:LOCALAPPDATA -or -not (Test-Path -LiteralPath $env:LOCALAPPDATA)) {
    Exit-EnvironmentUnavailable "this account has no usable %LOCALAPPDATA% ('$env:LOCALAPPDATA'), and the NSIS installer is authored installMode=currentUser, which installs there"
}
if (-not $env:APPDATA -or -not (Test-Path -LiteralPath $env:APPDATA)) {
    Exit-EnvironmentUnavailable "this account has no usable %APPDATA% ('$env:APPDATA'), so the per-user Start Menu folder the installer writes does not exist"
}
$probe = Join-Path $env:LOCALAPPDATA ("verify-nsis-install-probe-" + [Guid]::NewGuid().ToString('N') + ".tmp")
$probeOk = $true
$probeError = ''
try {
    Set-Content -LiteralPath $probe -Value 'probe' -Encoding ascii
} catch {
    $probeOk = $false
    $probeError = $_.Exception.Message
}
if (Test-Path -LiteralPath $probe) { Remove-Item -LiteralPath $probe -Force }
if (-not $probeOk) {
    Exit-EnvironmentUnavailable "the per-user profile is not writable ($probeError); a per-user install would fail for a reason that has nothing to do with the package"
}
Write-Host "verify-nsis-install: the per-user profile is writable: $env:LOCALAPPDATA"
Write-Host "verify-nsis-install: expecting the install under $(@(Get-InstallDirCandidates)[0]) or a sibling candidate"

# ---------------------------------------------------------------------------------------------
# 1. Start from a clean machine: an install left by an earlier run is residue, not a fixture.
# ---------------------------------------------------------------------------------------------

$existingDirs = @(@(Get-InstallDirCandidates) | Where-Object { $_ -and (Test-Path -LiteralPath $_) })
$existingRegs = @(Find-UninstallRegistration)
if ($existingDirs.Count -gt 0 -or $existingRegs.Count -gt 0) {
    Write-Warning "verify-nsis-install: $ProductName is already installed - a previous run left it behind. Uninstalling before the clean-install check."
    foreach ($dir in $existingDirs) {
        $stale = Join-Path $dir 'uninstall.exe'
        if (Test-Path -LiteralPath $stale) {
            [void](Invoke-Uninstaller -UninstallerPath $stale -Label 'pre-clean uninstall')
        } else {
            Write-Warning "verify-nsis-install: $dir has no uninstall.exe; removing the directory so the run starts clean"
            # A binary from a previous run can still be running on this persistent runner and hold
            # its own image open, which makes the directory delete fail with an IOException
            # ("opub-desktop.exe is being used by another process") and turns a clean-machine check
            # into a red tag. Stop the product's own processes first, then delete with retries.
            Get-Process -Name $ProductName -ErrorAction SilentlyContinue | ForEach-Object {
                Write-Warning "verify-nsis-install: stopping a leftover $($_.ProcessName) (pid $($_.Id)) from a previous run"
                try { $_ | Stop-Process -Force -ErrorAction Stop } catch { }
            }
            $removed = $false
            foreach ($attempt in 1..10) {
                try {
                    Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction Stop
                    $removed = $true
                    break
                } catch {
                    Start-Sleep -Milliseconds 500
                }
            }
            if (-not $removed) {
                Write-Warning "verify-nsis-install: could not delete $dir (still locked); the installer will be asked to replace it"
                Remove-Item -LiteralPath (Join-Path $dir '*') -Force -ErrorAction SilentlyContinue
            }
        }
    }
    foreach ($reg in $existingRegs) {
        if ($reg.UninstallString -and (Test-Path -LiteralPath $reg.UninstallString)) {
            [void](Invoke-Uninstaller -UninstallerPath $reg.UninstallString -Label 'pre-clean uninstall (registered path)')
        }
    }
    $cleared = Wait-For -Description 'the previous install to disappear' -Condition {
        $left = @(@(Get-InstallDirCandidates) | Where-Object { $_ -and (Test-Path -LiteralPath $_) })
        ($left.Count -eq 0 -and @(Find-UninstallRegistration).Count -eq 0)
    }
    if (-not $cleared) {
        throw "verify-nsis-install: $ProductName is still on this machine after uninstalling it; this machine is not a clean starting point"
    }
}

$installed = $false
$failure = $null
# Declared before the try so the uninstall in `finally` can tell "not reached yet" from a path worth
# asserting on: a failure before the install directory is known must still try to uninstall, but it
# must not assert that an empty path disappeared.
$installDir = ''
$exePath = ''
$shortcut = ''
$associationHive = ''
$logName = ''

try {
    # -----------------------------------------------------------------------------------------
    # 2. The install itself, as this account. NSIS /S runs the whole install with no UI.
    # -----------------------------------------------------------------------------------------

    $logName = Join-Path $LogDir 'verify-nsis-install-install.txt'
    Write-Host "verify-nsis-install: install -> `"$($setup.FullName)`" /S"
    try {
        # `& $setup /S` would return before a GUI-subsystem installer finished and leaves
        # $LASTEXITCODE null, which reads as success. Start-Process -Wait -PassThru gives a real
        # process object whose ExitCode is the installer's own verdict.
        $installProc = Start-Process -FilePath $setup.FullName -ArgumentList '/S' -Wait -PassThru -NoNewWindow `
            -RedirectStandardOutput $logName -RedirectStandardError ($logName + '.err')
    } catch {
        Exit-EnvironmentUnavailable "the setup executable could not be started at all ($($_.Exception.Message))"
    }
    Write-Host "verify-nsis-install: install exit code $($installProc.ExitCode)"
    foreach ($capture in @($logName, ($logName + '.err'))) {
        if (Test-Path -LiteralPath $capture) {
            Get-Content -LiteralPath $capture | ForEach-Object { Write-Host "  setup: $_" }
        }
    }
    if ($installProc.ExitCode -ne 0) {
        throw "verify-nsis-install: the setup exe exited $($installProc.ExitCode); the package did not install"
    }
    $installed = $true

    # -----------------------------------------------------------------------------------------
    # 3. Where it landed. Under %LOCALAPPDATA% is the point: that is what made a per-user install
    #    possible on a runner that cannot reach the Windows Installer service.
    # -----------------------------------------------------------------------------------------

    $found = @()
    [void](Wait-For -Description 'the install directory' -Condition {
            @(@(Get-InstallDirCandidates) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }).Count -gt 0
        })
    $found = @(@(Get-InstallDirCandidates) | Where-Object { $_ -and (Test-Path -LiteralPath $_) })
    Assert-True -Condition ($found.Count -gt 0) -Message "the install directory exists under %LOCALAPPDATA% ($($found -join ', '))"
    $installDir = $found[0]
    if ($found.Count -gt 1) {
        Write-Warning "verify-nsis-install: more than one install directory candidate exists ($($found -join ', ')); measuring the first"
    }
    $localAppData = ([string]$env:LOCALAPPDATA).TrimEnd('\')
    Assert-True -Condition ($installDir.StartsWith($localAppData, [System.StringComparison]::OrdinalIgnoreCase)) -Message "the install is per-user, under %LOCALAPPDATA% ($installDir)"

    $exeName = "$ProductName.exe"
    $exePath = Join-Path $installDir $exeName
    if (-not (Test-Path -LiteralPath $exePath)) {
        # The bundler renames the crate binary to productName; accept the crate name too so a
        # bundler change reports "wrong name" with the directory contents instead of "missing".
        $fallback = Join-Path $installDir 'opub-desktop.exe'
        if (Test-Path -LiteralPath $fallback) {
            Write-Warning "verify-nsis-install: expected $exeName, found opub-desktop.exe; the packaged binary keeps the crate name"
            $exePath = $fallback
        }
    }
    Assert-True -Condition (Test-Path -LiteralPath $exePath) -Message "the packaged binary is installed ($exePath)"
    Write-Host "verify-nsis-install: installed files: $((Get-ChildItem -LiteralPath $installDir -File | ForEach-Object { $_.Name }) -join ', ')"

    $uninstaller = Join-Path $installDir 'uninstall.exe'
    Assert-True -Condition (Test-Path -LiteralPath $uninstaller) -Message "the installer wrote an uninstaller ($uninstaller)"

    # The Add/Remove Programs registration is what lets a user remove the product later; without it
    # the only way out is hunting for the directory.
    $regs = @(Find-UninstallRegistration)
    Assert-True -Condition ($regs.Count -ge 1) -Message "the install registered $ProductName for removal ('$($regs[0].Hive)\$($regs[0].Key)', DisplayName '$($regs[0].DisplayName)', version $($regs[0].DisplayVersion))"
    if ($regs[0].DisplayVersion -and $regs[0].DisplayVersion -ne $ProductVersion) {
        Write-Warning "verify-nsis-install: Add/Remove Programs shows version $($regs[0].DisplayVersion), not $ProductVersion from tauri.conf.json"
    }
    if ($regs[0].InstallLocation) {
        Write-Host "verify-nsis-install: the registration's InstallLocation is $($regs[0].InstallLocation)"
    }

    # -----------------------------------------------------------------------------------------
    # 4. The Start Menu entry a user actually double-clicks.
    # -----------------------------------------------------------------------------------------

    Assert-True -Condition (Wait-For -Description 'the Start Menu shortcut' -Condition { [bool](Find-ExistingShortcut) }) -Message "the Start Menu shortcut exists in the per-user Programs folder"
    $shortcut = Find-ExistingShortcut
    $roaming = ([string]$env:APPDATA).TrimEnd('\')
    Assert-True -Condition ($shortcut.StartsWith($roaming, [System.StringComparison]::OrdinalIgnoreCase)) -Message "the shortcut is per-user, under %APPDATA% ($shortcut)"
    $desktopShortcut = ''
    if ([Environment]::GetFolderPath('Desktop')) {
        $desktopShortcut = Join-Path ([Environment]::GetFolderPath('Desktop')) "$ProductName.lnk"
    }
    if ($desktopShortcut -and (Test-Path -LiteralPath $desktopShortcut)) {
        Write-Host "verify-nsis-install: the installer also created a desktop shortcut ($desktopShortcut)"
    } else {
        Write-Host "verify-nsis-install: no desktop shortcut at $desktopShortcut (the template creates one on a silent install; the Start Menu entry above is the assertion)"
    }

    # -----------------------------------------------------------------------------------------
    # 5. The installed binary reaches its startup path with a real document - the double-click
    #    assembly, run from the install directory rather than the build tree.
    # -----------------------------------------------------------------------------------------

    Assert-True -Condition (Test-Path -LiteralPath $Document) -Message "the golden document exists ($Document)"
    $stdout = Join-Path $LogDir 'verify-nsis-install-launch-stdout.txt'
    $stderr = Join-Path $LogDir 'verify-nsis-install-launch-stderr.txt'
    Write-Host "verify-nsis-install: launch $exePath --smoke-test `"$Document`""
    $proc = Start-Process -FilePath $exePath -ArgumentList @('--smoke-test', "`"$Document`"") -Wait -PassThru -NoNewWindow `
        -RedirectStandardOutput $stdout -RedirectStandardError $stderr
    if (Test-Path -LiteralPath $stdout) { Get-Content -LiteralPath $stdout | ForEach-Object { Write-Host "  app: $_" } }
    if (Test-Path -LiteralPath $stderr) { Get-Content -LiteralPath $stderr | ForEach-Object { Write-Host "  app!: $_" } }
    Assert-True -Condition ($proc.ExitCode -eq 0) -Message "the installed binary exited 0 from --smoke-test (got $($proc.ExitCode))"
    $expectedLine = "smoke-test: document queued for the web layer: $Document"
    $queued = $false
    if (Test-Path -LiteralPath $stdout) {
        $queued = [bool](Get-Content -LiteralPath $stdout | Select-String -SimpleMatch -Pattern $expectedLine -Quiet)
    }
    Assert-True -Condition $queued -Message "the installed binary queued the document ('$expectedLine')"

    # -----------------------------------------------------------------------------------------
    # 6. The association Windows resolves, in whichever hive the installer wrote it.
    # -----------------------------------------------------------------------------------------

    $state = Get-AssociationState -ExePath $exePath
    Assert-True -Condition ($state.PresentHives.Count -gt 0) -Message "the installer registered the .opub extension (hive: $($state.PresentHives -join ', '))"
    $association = $state.Chosen
    $associationHive = $association.Hive
    Write-Host "verify-nsis-install: the association is in $associationHive (hives carrying .opub: $($state.PresentHives -join ', '))"
    Assert-True -Condition ([bool]$association.ProgId) -Message "'.opub' names a ProgId ($($association.ProgId))"
    Assert-True -Condition $association.ProgIdKey -Message "the ProgId key '$($association.ProgId)' exists in $associationHive"
    Assert-True -Condition $association.CommandNamesExe -Message "the ProgId's open command names the installed binary ($($association.Command))"
    if ($association.OpenWithProgids.Count -gt 0) {
        Assert-True -Condition $association.ListsProgId -Message "'.opub' lists '$($association.ProgId)' under OpenWithProgids"
    } else {
        Write-Host "verify-nsis-install: '.opub' carries no OpenWithProgids key; the default ProgId above is what Explorer resolves"
    }
    if ($association.ContentType) {
        Write-Host "verify-nsis-install: '.opub' Content Type = $($association.ContentType)"
        if ($association.ContentType -ne 'application/x-opub') {
            Write-Warning "verify-nsis-install: '.opub' Content Type is '$($association.ContentType)', not 'application/x-opub' from tauri.conf.json"
        }
    } else {
        Write-Host "verify-nsis-install: '.opub' declares no Content Type (the extension key exists; Explorer does not need it)"
    }
} catch {
    $failure = $_
    Write-Host "verify-nsis-install: FAILED $($_.Exception.Message)"
} finally {
    # -------------------------------------------------------------------------------------------
    # 7. Always uninstall - on success to prove removal, on failure so the runner stays clean.
    # -------------------------------------------------------------------------------------------

    if ($installed -and -not $KeepInstalled) {
        try {
            $uninstaller = ''
            if ($installDir) { $uninstaller = Join-Path $installDir 'uninstall.exe' }
            if (-not $uninstaller -or -not (Test-Path -LiteralPath $uninstaller)) {
                $regs = @(Find-UninstallRegistration)
                foreach ($reg in $regs) {
                    if ($reg.UninstallString -and (Test-Path -LiteralPath $reg.UninstallString)) {
                        $uninstaller = $reg.UninstallString
                        break
                    }
                }
            }
            [void](Invoke-Uninstaller -UninstallerPath $uninstaller -Label 'uninstall')

            if ($installDir) {
                Assert-True -Condition (Wait-For -Seconds $UninstallSeconds -Description 'the install directory to disappear' -Condition { -not (Test-Path -LiteralPath $installDir) }) -Message 'the uninstall removed the install directory'
            }
            $remainingDirs = @(@(Get-InstallDirCandidates) | Where-Object { $_ -and (Test-Path -LiteralPath $_) })
            Assert-True -Condition ($remainingDirs.Count -eq 0) -Message "no install directory candidate survives the uninstall ($($remainingDirs -join ', '))"
            if ($shortcut) {
                Assert-True -Condition (Wait-For -Seconds $UninstallSeconds -Description 'the Start Menu shortcut to disappear' -Condition { -not (Test-Path -LiteralPath $shortcut) }) -Message 'the uninstall removed the Start Menu shortcut'
            }
            Assert-True -Condition (-not (Find-ExistingShortcut)) -Message 'no Start Menu shortcut for the product survives the uninstall'
            Assert-True -Condition (Wait-For -Seconds $UninstallSeconds -Description 'the Add/Remove Programs registration to disappear' -Condition { @(Find-UninstallRegistration).Count -eq 0 }) -Message 'the uninstall removed the Add/Remove Programs registration'

            # The association, read the way `FileAssociation.nsh`'s `APP_UNASSOCIATE` actually behaves:
            # it deletes the ProgId key and restores the extension key's default value to whatever it
            # was before the install (often empty). The `.opub` key ITSELF legitimately survives, so
            # asserting its deletion would fail a correct uninstaller - the invariant is that Windows
            # no longer resolves `.opub` to the binary we just removed.
            $after = Get-AssociationState -ExePath $exePath
            $stillNamesExe = @()
            foreach ($hive in $Hives) {
                $stateAfter = Get-AssociationInHive -Hive $hive -ExePath $exePath
                if ($stateAfter.CommandNamesExe) { $stillNamesExe += $hive }
            }
            Assert-True -Condition ($stillNamesExe.Count -eq 0) -Message "no hive still resolves .opub to the uninstalled binary (hives: $($stillNamesExe -join ', '))"
            if ($associationHive) {
                $progIdAfter = [string](Get-RegValue -Hive $associationHive -Path 'Software\Classes\.opub')
                Assert-True -Condition ($progIdAfter -ne $association.ProgId) -Message "'.opub' no longer names our ProgId '$($association.ProgId)' in $associationHive (now: '$progIdAfter')"
                if ($association.ProgId) {
                    $progIdKeyAfter = Test-RegKeyExists -Hive $associationHive -Path "Software\Classes\$($association.ProgId)"
                    Assert-True -Condition (-not $progIdKeyAfter) -Message "the uninstall deleted the ProgId key 'Software\Classes\$($association.ProgId)' in $associationHive"
                }
                $openWithAfter = @(Get-RegValueNames -Hive $associationHive -Path 'Software\Classes\.opub\OpenWithProgids')
                Assert-True -Condition (-not ($openWithAfter -contains $association.ProgId)) -Message "no OpenWithProgids entry names our ProgId '$($association.ProgId)' after the uninstall"
                if ($after.PresentHives.Count -gt 0) {
                    Write-Host "verify-nsis-install: the .opub extension key itself survives in $($after.PresentHives -join ', ') by design - APP_UNASSOCIATE restores the previous association instead of deleting the key, so its removal is NOT asserted"
                }
            }
        } catch {
            # An uninstall that cannot run is a defect of its own, and it also means this run cannot
            # claim "leaves nothing behind".
            Write-Host "verify-nsis-install: UNINSTALL FAILED $($_.Exception.Message)"
            if ($null -eq $failure) { $failure = $_ }
        }
    } elseif ($installed) {
        Write-Warning "verify-nsis-install: -KeepInstalled was passed; $ProductName is still installed on this machine (under $installDir)"
    }
}

if ($null -ne $failure) {
    exit $ExitDefect
}

Write-Host 'verify-nsis-install: OK per-user install, launch, .opub association, uninstall and removal all verified'
exit $ExitOk
