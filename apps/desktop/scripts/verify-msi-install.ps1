#Requires -Version 5.1
<#
.SYNOPSIS
  Install the built open-publisher MSI silently, prove it works, uninstall it, and prove it left
  nothing behind.

.DESCRIPTION
  Issue #170 asks for clean-machine verification of the v0.1.0 Windows installer, and issue #53
  Part B item 4 recorded it as the one gate CI never touched: every other desktop check reads the
  package or runs the loose release binary, so an MSI that installs nothing still went green.
  check-msi-association.ps1 answers "does the package carry the association row?". This script
  answers the next question, in the order a user meets it:

    1. `msiexec /i <msi> /qn` really installs the package.
    2. The product lands where the package says: the ARP entry exists, `InstallLocation` is
       readable, and the product's .exe is in that directory.
    3. The Start Menu shortcut exists, all-users, under `Programs\<product>\<product>.lnk` - the
       thing a user double-clicks, and the thing a previous build could have left pointing at a
       deleted file.
    4. The installed .exe reaches its startup path and queues a real `.opub` document named on the
       command line. This is the assembly an Explorer double-click produces (Windows launches
       `open-publisher.exe "C:\path\doc.opub"`), run against the binary in Program Files rather
       than the build tree, which is the part a `target/release` smoke test cannot cover.
    5. Windows really wrote the association: HKLM\SOFTWARE\Classes\.opub exists, lists this
       product's ProgId, and that ProgId's `shell\open\command` names the *installed* .exe.
    6. `msiexec /x <productCode> /qn` removes it, and afterwards the install directory, the Start
       Menu folder, the ARP entry, `.opub` and the ProgId key are all gone.

  The uninstall runs in a `finally` block. The Windows runners are shared, so a failed run that
  left the product installed would make the next run's "clean install" a lie, and the next run
  would fail on residue it did not cause. If the product is already installed when the script
  starts, it says so and uninstalls it first rather than silently verifying an upgrade.

  Exit codes, because "could not run" and "the package is broken" must never be confused:

    0   every step above passed
    1   the package or the installed product failed an assertion (a defect: file it against the MSI)
    3   this machine cannot install anything at all - the account is not elevated (the MSI is
        authored perMachine) or the Windows Installer service is unreachable. Nothing about the
        package was proven by this run. `-AllowUnavailableEnvironment` turns this into exit 3 for
        a caller that wants to report it as a warning; without the switch it exits 1, so a human
        running the script locally is never told "fine" by an empty result.

  PowerShell 5.1 only: the rig has no `pwsh`. The file is pure ASCII on purpose - a BOM-less .ps1
  is decoded with the ANSI code page, so one non-ASCII character can end a string literal early.
  `tests/windows-install-verify.test.ts` enforces that for this file.

.PARAMETER MsiPath
  The .msi to install. In CI this is the artifact the Windows job just built.

.PARAMETER Document
  A `.opub` file handed to the installed .exe on the launch check. Defaults to the golden fixture,
  resolved from the repository root; pass an absolute path elsewhere.

.PARAMETER AllowUnavailableEnvironment
  Return exit 3 (instead of 1) when this machine cannot run an install. Used by CI so an
  unelevated runner reports a warning with a reason instead of a red X that means nothing.

.PARAMETER KeepInstalled
  Leave the product installed after the checks. Debugging only - never in CI, or the next run
  starts from a dirty machine.

.PARAMETER LogDir
  Where the msiexec logs are written. Defaults to `$env:RUNNER_TEMP` (the runner) or the temp
  directory.

.EXAMPLE
  ./apps/desktop/scripts/verify-msi-install.ps1 -MsiPath ./open-publisher_0.1.0_x64_en-US.msi

.EXAMPLE
  # exactly what windows-ci.yml runs, on the artifact downloaded from the build job
  ./apps/desktop/scripts/verify-msi-install.ps1 -MsiPath ./msi-under-test/*.msi -AllowUnavailableEnvironment
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$MsiPath,

    [string]$Document = '',

    [switch]$AllowUnavailableEnvironment,

    [switch]$KeepInstalled,

    [string]$LogDir = ''
)

$ErrorActionPreference = 'Stop'

$ExitOk = 0
$ExitDefect = 1
$ExitEnvironment = 3

# A real MSI is an OLE compound file. A truncated download or an error page saved with an .msi
# name fails here instead of on a puzzling msiexec error code.
$CompoundFileSignature = 0xD0, 0xCF, 0x11, 0xE0

# msiexec's "I could not do this at all" codes for a package that never reached the install
# sequence: 1601 no Windows Installer service, 1625 the package is blocked by policy. A 1603 from
# an elevated shell is a real install failure and stays a defect.
$EnvironmentCodes = @(1601, 1625)

# Install and uninstall are synchronous, but a registry/file view can lag by a moment behind the
# service's return. Poll briefly rather than race it.
$SettleSeconds = 30

# A perMachine install needs the Administrators role. Checked before msiexec so the reason is
# named ("not elevated"), not inferred from an exit code.
$Identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$Principal = New-Object Security.Principal.WindowsPrincipal($Identity)
$Elevated = $Principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

if (-not $LogDir) {
    if ($env:RUNNER_TEMP) { $LogDir = $env:RUNNER_TEMP } else { $LogDir = [System.IO.Path]::GetTempPath() }
}

$RepoRoot = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))
if (-not $Document) {
    $Document = Join-Path $RepoRoot 'packages/core/test/fixtures/newsletter.opub'
}

Write-Host "verify-msi-install: account '$($Identity.Name)', elevated=$Elevated"
Write-Host "verify-msi-install: document '$Document'"

<#
  Registry access goes through .NET with an explicit 64-bit view. The Tauri WiX template writes its
  components with Win64 set, so the association lands in the 64-bit view of HKLM\SOFTWARE\Classes;
  the PowerShell registry provider's HKLM: drive follows the process bitness, and this script must
  not depend on how it was launched. HKCU is checked as well, because a perUser build would land
  there, and "the association is in the wrong scope" is worth seeing rather than reading as absent.
#>
$MachineHive = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, [Microsoft.Win32.RegistryView]::Registry64)
$UserHive = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryView]::Registry64)

function Get-RegKey {
    param([string]$Path)
    $key = $null
    try { $key = $MachineHive.OpenSubKey($Path) } catch { $key = $null }
    if ($null -ne $key) { return $key }
    try { $key = $UserHive.OpenSubKey($Path) } catch { $key = $null }
    return $key
}

function Get-RegValue {
    param([string]$Path, [string]$Name = '')
    $key = Get-RegKey -Path $Path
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
    param([string]$Path)
    $key = Get-RegKey -Path $Path
    if ($null -eq $key) { return @() }
    try {
        return @($key.GetValueNames())
    } finally {
        $key.Close()
    }
}

function Test-RegKeyExists {
    param([string]$Path)
    $key = Get-RegKey -Path $Path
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
    Write-Host "verify-msi-install: gave up waiting for $Description after $Seconds s"
    return $false
}

<#
  msiexec is a GUI-subsystem executable: invoking it with the call operator does not set
  $LASTEXITCODE, and `$null -ne 0` reads as true. Start-Process -Wait -PassThru gives a real
  process object, and its ExitCode is the only trustworthy answer.
#>
function Invoke-Msiexec {
    param([string[]]$Arguments, [string]$LogName, [string]$Label)
    $log = Join-Path $LogDir $LogName
    $full = @()
    $full += $Arguments
    $full += '/l*v'
    $full += "`"$log`""
    $full += 'REBOOT=ReallySuppress'
    Write-Host "verify-msi-install: $Label -> msiexec $($full -join ' ')"
    $proc = Start-Process -FilePath 'msiexec.exe' -ArgumentList $full -Wait -PassThru
    Write-Host "verify-msi-install: $Label exit code $($proc.ExitCode) (log: $log)"
    if ($proc.ExitCode -ne 0) {
        # The tail of the log names the failing action; without it a 1603 is an unreadable number.
        if (Test-Path -LiteralPath $log) {
            Get-Content -LiteralPath $log -Tail 40 | ForEach-Object { Write-Host "  msi: $_" }
        } else {
            Write-Host "  msi: no log was written to $log"
        }
    }
    return $proc.ExitCode
}

function Exit-EnvironmentUnavailable {
    param([string]$Reason)
    Write-Host "verify-msi-install: ENVIRONMENT this machine cannot install the package: $Reason"
    Write-Host 'verify-msi-install: nothing about the package was proven by this run'
    if ($AllowUnavailableEnvironment) {
        Write-Host 'verify-msi-install: reporting as exit 3 (environment), not a package defect'
        exit $ExitEnvironment
    }
    Write-Host 'verify-msi-install: exiting 1 - pass -AllowUnavailableEnvironment only where a missing Windows Installer service is expected'
    exit $ExitDefect
}

function Assert-True {
    param([bool]$Condition, [string]$Message)
    if (-not $Condition) { throw "verify-msi-install: $Message" }
    Write-Host "verify-msi-install: OK $Message"
}

function Read-MsiRows {
    # Read every row of one query. The calls go through InvokeMember with an explicit parameter list
    # because PowerShell's shorthand binding ($view.Execute(), $record.StringData(2)) hands a COM
    # method with an optional argument an empty parameter list, and MSI answers that with a view
    # that never executed - Fetch then returns null immediately, zero rows, no error. That reads
    # exactly like a package that declares no properties, which is what a run on the Windows runner
    # reported: "the package declares a ProductCode ()" against a package that carries one.
    param([object]$Database, [string]$Sql, [int]$Fields)
    $rows = @()
    $view = $Database.GetType().InvokeMember('OpenView', 'InvokeMethod', $null, $Database, @($Sql))
    if ($null -eq $view) { throw "verify-msi-install: MSI rejected the query ($Sql)" }
    try {
        [void]$view.GetType().InvokeMember('Execute', 'InvokeMethod', $null, $view, $null)
        while ($null -ne ($record = $view.GetType().InvokeMember('Fetch', 'InvokeMethod', $null, $view, $null))) {
            # One call per column, numbered from 1. A stream column cannot be read with StringData,
            # so the queries stay on the Property table's string columns.
            $values = @()
            for ($i = 1; $i -le $Fields; $i++) {
                $values += [string]$record.GetType().InvokeMember('StringData', 'GetProperty', $null, $record, @($i))
            }
            $rows += ,$values
        }
    } finally {
        if ($null -ne $view) { try { [void]$view.GetType().InvokeMember('Close', 'InvokeMethod', $null, $view, $null) } catch { } }
    }
    if ($rows.Count -eq 0) { return @() }
    return ,$rows
}

function Read-MsiPropertyTable {
    # The Property table is where the product identity lives. Reading it needs msi.dll only -
    # no Windows Installer service, so it works on the same runner the install cannot.
    param([string]$Path)
    $installer = $null
    $database = $null
    $properties = @{}
    $rowCount = 0
    try {
        $installer = New-Object -ComObject WindowsInstaller.Installer
        $database = $installer.GetType().InvokeMember('OpenDatabase', 'InvokeMethod', $null, $installer, @($Path, 0))
        # MSI SQL quotes identifiers with backticks; unquoted, Property/Value parse as keywords and
        # the query returns zero rows without an error.
        $rows = Read-MsiRows -Database $database -Sql 'SELECT `Property`, `Value` FROM `Property`' -Fields 2
        foreach ($row in $rows) {
            $name = [string]$row[0]
            if ($name) { $properties[$name] = [string]$row[1]; $rowCount++ }
        }
        Write-Host "verify-msi-install: Property table read $rowCount property rows"
        if (-not $properties['ProductCode']) {
            # A second, narrower query over the same table: if the enumeration above came back empty
            # but this one answers, the enumeration is what broke, not the package.
            $scalar = Read-MsiRows -Database $database -Sql "SELECT `Value` FROM `Property` WHERE `Property` = 'ProductCode'" -Fields 1
            Write-Host "verify-msi-install: targeted ProductCode query returned $($scalar.Count) row(s)"
            if ($scalar.Count -gt 0 -and [string]$scalar[0][0]) { $properties['ProductCode'] = [string]$scalar[0][0] }
        }
    } finally {
        if ($null -ne $database) { try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($database) } catch { } }
        if ($null -ne $installer) { try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($installer) } catch { } }
        [System.GC]::Collect()
        [System.GC]::WaitForPendingFinalizers()
    }
    return $properties
}

function Get-InstallDirFromArp {
    param([string]$ProductCode, [string]$ProductName)
    $arpPath = "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\$ProductCode"
    $location = [string](Get-RegValue -Path $arpPath -Name 'InstallLocation')
    if (-not $location) {
        # Older/other authors leave InstallLocation empty; the app's own HKLM key carries the same
        # path (the WiX template writes InstallDir there), so fall back rather than fail on ARP.
        $manufacturer = [string](Get-RegValue -Path $arpPath -Name 'Publisher')
        if ($manufacturer) {
            $location = [string](Get-RegValue -Path "SOFTWARE\$manufacturer\$ProductName" -Name 'InstallDir')
        }
    }
    return $location.TrimEnd('\')
}

function Get-StartMenuShortcut {
    param([string]$ProductName)
    $programs = Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs'
    $expected = Join-Path (Join-Path $programs $ProductName) "$ProductName.lnk"
    return $expected
}

function Get-AssociationState {
    <#
      Reads the association the way Windows resolves it: the extension key, the ProgIds it lists
      for "Open with", and the command line behind the ProgId. Returns a plain object so the
      caller can assert and print the same values instead of re-reading the registry five times.
    #>
    param([string]$ProgId, [string]$ExePath)
    $extPath = 'SOFTWARE\Classes\.opub'
    $progPath = "SOFTWARE\Classes\$ProgId"
    $commandPath = "SOFTWARE\Classes\$ProgId\shell\open\command"
    $openWithNames = @(Get-RegValueNames -Path "$extPath\OpenWithProgids")

    return [pscustomobject]@{
        ExtensionKey        = Test-RegKeyExists -Path $extPath
        ContentType         = [string](Get-RegValue -Path $extPath -Name 'Content Type')
        OpenWithProgids     = $openWithNames
        ListsProgId         = ($openWithNames -contains $ProgId)
        ProgIdKey           = Test-RegKeyExists -Path $progPath
        Command             = [string](Get-RegValue -Path $commandPath)
        CommandNamesExe     = ($ExePath -and ([string](Get-RegValue -Path $commandPath)) -match [regex]::Escape($ExePath))
    }
}

# ---------------------------------------------------------------------------------------------
# 0. Preconditions: the artifact, the privilege level and the installer service.
# ---------------------------------------------------------------------------------------------

if (-not (Test-Path -LiteralPath $MsiPath)) {
    throw "verify-msi-install: MSI not found: $MsiPath"
}
$msi = Get-Item -LiteralPath $MsiPath
Write-Host "verify-msi-install: MSI $($msi.FullName) ($([math]::Round($msi.Length / 1MB, 2)) MiB, sha256 $((Get-FileHash -LiteralPath $msi.FullName -Algorithm SHA256).Hash))"

$stream = [System.IO.File]::OpenRead($msi.FullName)
try {
    $head = New-Object byte[] 4
    [void]$stream.Read($head, 0, 4)
} finally {
    $stream.Dispose()
}
for ($i = 0; $i -lt 4; $i++) {
    if ($head[$i] -ne $CompoundFileSignature[$i]) {
        $hex = ($head | ForEach-Object { $_.ToString('X2') }) -join ''
        throw "verify-msi-install: $($msi.Name) does not start with the OLE compound-file header (got $hex); that is a truncated download, not a package"
    }
}

$identity = Read-MsiPropertyTable -Path $msi.FullName
$productCode = [string]$identity['ProductCode']
$productName = [string]$identity['ProductName']
$productVersion = [string]$identity['ProductVersion']
$upgradeCode = [string]$identity['UpgradeCode']
Assert-True -Condition ([bool]$productCode) -Message "the package declares a ProductCode ($productCode)"
Assert-True -Condition ([bool]$productName) -Message "the package declares a ProductName ($productName)"
Write-Host "verify-msi-install: package is $productName $productVersion, UpgradeCode $upgradeCode"

# The ProgId the Tauri WiX template emits: <productName>.<extension>. Read from the package's own
# names rather than hard-coded, so a rename surfaces here as a mismatched association instead of a
# hard-coded string that silently stops matching.
$expectedProgId = "$productName.opub"
Write-Host "verify-msi-install: expecting ProgId '$expectedProgId'"

if (-not $Elevated) {
    Exit-EnvironmentUnavailable 'the account is not a member of Administrators and the MSI is authored perMachine (InstallScope="perMachine"), so msiexec /qn would be refused before touching the package'
}

# The service's *name* is msiserver; 'msi' is not an alias, so Get-Service -Name msi returns
# nothing and would report "not present" on a healthy machine.
$service = Get-Service -Name 'msiserver' -ErrorAction SilentlyContinue
if ($null -eq $service) {
    Exit-EnvironmentUnavailable 'the Windows Installer service (msiserver) is not present on this machine'
}
if ($service.Status -ne 'Running') {
    Write-Host "verify-msi-install: Windows Installer service is $($service.Status); starting it"
    try {
        Start-Service -Name 'msiserver' -ErrorAction Stop
        Write-Host 'verify-msi-install: Windows Installer service started'
    } catch {
        Exit-EnvironmentUnavailable "the Windows Installer service is $($service.Status) and could not be started ($($_.Exception.Message))"
    }
}

# ---------------------------------------------------------------------------------------------
# 1. Start from a clean machine: an install left by an earlier run is residue, not a fixture.
# ---------------------------------------------------------------------------------------------

$arpPath = "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\$productCode"
if (Test-RegKeyExists -Path $arpPath) {
    Write-Warning "verify-msi-install: $productName is already installed - a previous run left it behind. Uninstalling before the clean-install check."
    $existing = Invoke-Msiexec -Arguments @('/x', $productCode, '/qn') -LogName 'verify-msi-install-preclean.log' -Label 'pre-clean uninstall'
    if ($existing -ne 0) {
        throw "verify-msi-install: could not remove the pre-existing install (msiexec exit $existing); uninstall it by hand before trusting a clean-install result"
    }
    if (-not (Wait-For -Description 'the previous product registration to disappear' -Condition { -not (Test-RegKeyExists -Path $arpPath) })) {
        throw "verify-msi-install: $productName is still registered after uninstalling it; this machine is not a clean starting point"
    }
}

$installed = $false
$failure = $null
# Declared before the try so the uninstall in `finally` can tell "not reached yet" from a path
# worth asserting on: a failure before the install directory is known must still uninstall, but
# it must not assert that an empty path disappeared.
$installDir = ''
$exePath = ''
$shortcut = ''

try {
    # -----------------------------------------------------------------------------------------
    # 2. The install itself.
    # -----------------------------------------------------------------------------------------

    $installCode = Invoke-Msiexec -Arguments @('/i', "`"$($msi.FullName)`"", '/qn') -LogName 'verify-msi-install-install.log' -Label 'install'
    if ($EnvironmentCodes -contains $installCode) {
        Exit-EnvironmentUnavailable "msiexec /i returned $installCode, which means the Windows Installer service could not be used at all (not a package defect)"
    }
    # 3010 is "success, reboot required": the app runs without one, and a runner is never rebooted.
    if ($installCode -ne 0 -and $installCode -ne 3010) {
        throw "verify-msi-install: msiexec /i exited $installCode; the package did not install (see the log above)"
    }
    $installed = $true

    Assert-True -Condition (Wait-For -Description 'the ARP entry to appear' -Condition { Test-RegKeyExists -Path $arpPath }) -Message "the install registered $productName in Add/Remove Programs"

    $displayName = [string](Get-RegValue -Path $arpPath -Name 'DisplayName')
    $displayVersion = [string](Get-RegValue -Path $arpPath -Name 'DisplayVersion')
    Assert-True -Condition ($displayName -eq $productName) -Message "Add/Remove Programs shows '$displayName'"
    Assert-True -Condition ($displayVersion -eq $productVersion) -Message "Add/Remove Programs shows version $displayVersion"

    # -----------------------------------------------------------------------------------------
    # 3. The install directory and the Start Menu entry a user actually uses.
    # -----------------------------------------------------------------------------------------

    $installDir = Get-InstallDirFromArp -ProductCode $productCode -ProductName $productName
    Assert-True -Condition ([bool]$installDir) -Message "the ARP entry declares an InstallLocation ($installDir)"
    Assert-True -Condition (Wait-For -Description 'the install directory' -Condition { Test-Path -LiteralPath $installDir }) -Message "the install directory exists ($installDir)"

    $exeName = "$productName.exe"
    $exePath = Join-Path $installDir $exeName
    if (-not (Test-Path -LiteralPath $exePath)) {
        # The bundler renames the crate binary to productName; accept the crate name too so a
        # bundler change reports "wrong name" with the directory contents instead of "missing".
        $fallback = Join-Path $installDir 'opub-desktop.exe'
        if (Test-Path -LiteralPath $fallback) {
            Write-Warning "verify-msi-install: expected $exeName, found opub-desktop.exe; the packaged binary keeps the crate name"
            $exePath = $fallback
        }
    }
    Assert-True -Condition (Test-Path -LiteralPath $exePath) -Message "the packaged binary is installed ($exePath)"
    Write-Host "verify-msi-install: installed files: $((Get-ChildItem -LiteralPath $installDir -File | ForEach-Object { $_.Name }) -join ', ')"

    $shortcut = Get-StartMenuShortcut -ProductName $productName
    Assert-True -Condition (Wait-For -Description 'the Start Menu shortcut' -Condition { Test-Path -LiteralPath $shortcut }) -Message "the Start Menu shortcut exists ($shortcut)"
    $uninstallShortcut = Join-Path (Split-Path -Parent $shortcut) "Uninstall $productName.lnk"
    if (Test-Path -LiteralPath $uninstallShortcut) {
        Write-Host "verify-msi-install: OK the Start Menu also carries '$productName\\Uninstall $productName.lnk'"
    } else {
        Write-Warning "verify-msi-install: no 'Uninstall $productName.lnk' beside the app shortcut; the template writes one, so this is a packaging change worth knowing about"
    }

    # -----------------------------------------------------------------------------------------
    # 4. The installed binary reaches its startup path with a real document (the double-click
    #    assembly, run from Program Files instead of target/release).
    # -----------------------------------------------------------------------------------------

    Assert-True -Condition (Test-Path -LiteralPath $Document) -Message "the golden document exists ($Document)"
    $stdout = Join-Path $LogDir 'verify-msi-install-launch-stdout.txt'
    $stderr = Join-Path $LogDir 'verify-msi-install-launch-stderr.txt'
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
    # 5. The association Windows actually resolves.
    # -----------------------------------------------------------------------------------------

    $association = Get-AssociationState -ProgId $expectedProgId -ExePath $exePath
    Assert-True -Condition $association.ExtensionKey -Message 'HKLM\SOFTWARE\Classes\.opub exists'
    Assert-True -Condition $association.ListsProgId -Message "'.opub' lists the ProgId '$expectedProgId' under OpenWithProgids"
    Assert-True -Condition $association.ProgIdKey -Message "the ProgId key '$expectedProgId' exists"
    Assert-True -Condition $association.CommandNamesExe -Message "the ProgId's open command names the installed binary ($($association.Command))"
    if ($association.ContentType) {
        Write-Host "verify-msi-install: '.opub' Content Type = $($association.ContentType)"
        if ($association.ContentType -ne 'application/x-opub') {
            Write-Warning "verify-msi-install: '.opub' Content Type is '$($association.ContentType)', not 'application/x-opub' from tauri.conf.json"
        }
    } else {
        Write-Host "verify-msi-install: '.opub' declares no Content Type (the extension key exists; Explorer does not need it)"
    }
} catch {
    $failure = $_
    Write-Host "verify-msi-install: FAILED $($_.Exception.Message)"
} finally {
    # -------------------------------------------------------------------------------------------
    # 6. Always uninstall - on success to prove removal, on failure so the runner stays clean.
    # -------------------------------------------------------------------------------------------

    if ($installed -and -not $KeepInstalled) {
        try {
            $uninstallCode = Invoke-Msiexec -Arguments @('/x', $productCode, '/qn') -LogName 'verify-msi-install-uninstall.log' -Label 'uninstall'
            if ($uninstallCode -ne 0 -and $uninstallCode -ne 3010) {
                throw "msiexec /x exited $uninstallCode"
            }
            Assert-True -Condition (Wait-For -Description 'the ARP entry to disappear' -Condition { -not (Test-RegKeyExists -Path $arpPath) }) -Message 'the uninstall removed the Add/Remove Programs entry'
            if ($installDir) {
                Assert-True -Condition (Wait-For -Description 'the install directory to disappear' -Condition { -not (Test-Path -LiteralPath $installDir) }) -Message 'the uninstall removed the install directory'
            }
            if ($shortcut) {
                Assert-True -Condition (Wait-For -Description 'the Start Menu folder to disappear' -Condition { -not (Test-Path -LiteralPath (Split-Path -Parent $shortcut)) }) -Message 'the uninstall removed the Start Menu folder'
            }
            Assert-True -Condition (-not (Test-RegKeyExists -Path "SOFTWARE\Classes\$expectedProgId")) -Message 'the uninstall removed the ProgId key'
            $after = Get-AssociationState -ProgId $expectedProgId -ExePath $exePath
            if ($after.ExtensionKey) {
                Assert-True -Condition (-not $after.ListsProgId) -Message "'.opub' no longer lists '$expectedProgId'"
            } else {
                Write-Host "verify-msi-install: OK the uninstall removed the .opub extension key"
            }
        } catch {
            # An uninstall that cannot run is a defect of its own, and it also means this run
            # cannot claim "leaves nothing behind".
            Write-Host "verify-msi-install: UNINSTALL FAILED $($_.Exception.Message)"
            if ($null -eq $failure) { $failure = $_ }
        }
    } elseif ($installed) {
        Write-Warning "verify-msi-install: -KeepInstalled was passed; $productName is still installed on this machine"
    }
}

if ($null -ne $failure) {
    exit $ExitDefect
}

Write-Host 'verify-msi-install: OK install, launch, .opub association, uninstall and removal all verified'
exit $ExitOk
