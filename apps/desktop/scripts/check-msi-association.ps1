#Requires -Version 5.1
<#
.SYNOPSIS
  Assert that a built open-publisher MSI registers the .opub file association.

.DESCRIPTION
  Issue #38 asks for a .opub file association and issue #53 Part B asks for the packaged
  behaviour to be verified on Windows. The MSI is the only artifact that can register the
  association, and nothing in CI looked inside it: the Windows job built the package and ran
  the standalone release binary, so a bundle that silently dropped `bundle.fileAssociations`
  would still have gone green.

  This script opens the MSI's own database (read-only, in-process through msi.dll) and scans
  the association tables for a row that registers `opub`: the Extension table's bare `opub`,
  a ProgId/MIME/Verb row, or a Registry key path ending in `\.opub`. Issue #146 tightened what
  counts as evidence:

    * A match only counts when it is found in an association table ($AssociationTables). The
      earlier version counted a match in ANY table, so the string `opub` sitting in a Feature,
      CustomAction or Property row satisfied the check while nothing wired the extension to a
      program. Every table is still scanned for the diagnostics dump; only the association
      tables can produce a hit.
    * Table names come from `_Tables`, and they are interpolated into MSI SQL. A name that is
      not a plain identifier is skipped with a diagnostic instead of being queried: `[` and `"
      in a table name turn the query into a different statement.
    * The UpgradeCode property is compared against `bundle.windows.wix.upgradeCode` in
      `tauri.conf.json` and the check fails on a mismatch. Printing the value asserted nothing;
      a changed upgrade code installs a duplicate product beside the old one instead of
      upgrading it. Both sides are parsed as GUIDs before they are compared: the MSI stores the
      value in braces and upper case (`{B423...}`) while the config declares it lower case and
      unbraced, so a raw string comparison failed a package that was correct (#153).
    * The database and installer COM objects are released in a `finally` block, so a failing
      check (the case that matters) does not leave a COM apartment open on the runner.

  Opening the database does NOT need the Windows Installer service (that is what `light.exe`
  ICE validation needs and what the service-account runner cannot reach), so this check runs
  where the ICE pass cannot.

  How rows are read, and why (this is the part that took three Windows runs to see):

    * The MSI automation object model can report a Record's FieldCount as zero even though the
      record has fields. The first version trusted FieldCount, so every record was read as
      zero fields; a row of zero values is indistinguishable from an empty table, and the check
      reported "0 tables in the package" for a package whose Property table is never empty.
      Fields are now probed with StringData/IntegerData until the record runs out, and
      FieldCount is only used as an upper bound when it is positive.
    * `View.Execute` takes an optional record for parameterised queries. A query with no
      parameters is executed both ways (no argument, then an explicit $null) before the script
      believes a table is empty, and both outcomes are printed.
    * Reading the record's text is never silently swallowed: a StringData failure falls back to
      IntegerData, and anything still unreadable is reported with its exception message
      instead of becoming an empty string.
    * Tables are enumerated from `_Tables`, and the known association tables are always scanned
      as well, so an enumeration that comes back empty cannot hide a real association row.

  If the table scan finds nothing, the script also counts the `.opub` literals in the file's
  string pool (ANSI and UTF-16). That evidence is weaker than the SQL scan: it proves the
  literal is stored inside the package and mentions nothing about which table or component
  uses it, so it is printed as diagnostics and never decides the outcome. Reading the whole
  file costs 100+ MB of bytes, so it only happens on the failure path (#146).

  Pure ASCII on purpose: Windows PowerShell 5.1 decodes a BOM-less .ps1 with the ANSI code
  page, and a non-ASCII character can end a string literal early. tests/desktop-shell.test.ts
  enforces that rule for this file and for every `run:` block in the workflow.

.PARAMETER MsiPath
  Path to the .msi produced by `pnpm build:bundle:ci`.

.PARAMETER TauriConfig
  The `tauri.conf.json` the package was built from. Defaults to the one beside this script
  (`src-tauri/tauri.conf.json`); the upgrade code is asserted against it.

.EXAMPLE
  ./apps/desktop/scripts/check-msi-association.ps1 -MsiPath ./open-publisher_0.1.0_x64_en-US.msi
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$MsiPath,

    [string]$TauriConfig = ''
)

$ErrorActionPreference = 'Stop'

# A real MSI is an OLE compound file. A truncated download or an error page saved with an
# .msi name fails on the header instead of on a confusing COM error.
$CompoundFileSignature = 0xD0, 0xCF, 0x11, 0xE0

# msiOpenDatabaseModeReadOnly
$OpenReadOnly = 0

# FieldCount is used as a hint only; when it is unusable a record is probed this many fields
# deep. No table this script has to read has more than a few columns.
$MaxProbeFields = 24

# A view that never returns NULL must not hang the runner.
$MaxRecordsPerQuery = 200000

# Binary and stream tables cannot hold a text association, and fetching them copies megabytes
# of payload into strings for nothing.
$SkipTables = @('_Streams', '_Storages', '_StringPool', '_StringData', '_Columns', 'Binary', 'Icon')

# The tables Windows installer uses to wire an extension to a program. Only a hit in one of
# these counts as evidence (#146); the rest of the package is scanned for diagnostics, and is
# always scanned even if `_Tables` cannot name them.
$AssociationTables = @('Extension', 'ProgId', 'MIME', 'Verb', 'Class', 'AppId', 'Registry', 'TypeLib')

# A table row registers the association when a value is the bare extension (WiX's Extension
# table stores `opub`, without the dot) or a registry key path whose last segment is `.opub`
# (HKCR\SOFTWARE\Classes\.opub, written by the Registry table).
$AssociationPattern = '(?i)(^|[\\])\.?opub$'

# MSI SQL identifiers: a table name from `_Tables` is interpolated into a query, so anything
# else (backticks, quotes, brackets, spaces) is refused rather than parsed as new SQL.
$TableIdentifierPattern = '^[A-Za-z_][A-Za-z0-9_.]*$'

function Read-MsiTable {
    param(
        $Database,
        [string]$Query,
        [ValidateSet('Auto', 'NoRecord', 'Record')] [string]$ExecuteStyle = 'Auto'
    )

    # Rows come back as objects with a .Values string array. Returning the arrays directly
    # would make a one-row result look like a list of strings to `foreach` (PowerShell
    # unrolls one level), and a package with a single extension row is the normal case.
    $result = [pscustomobject]@{
        Query       = $Query
        ExecuteMode = ''
        FieldCount  = -1
        Rows        = @()
        Notes       = (New-Object System.Collections.ArrayList)
        Error       = ''
    }

    if ($ExecuteStyle -eq 'Auto') { $modes = @('NoRecord', 'Record') } else { $modes = @($ExecuteStyle) }

    foreach ($mode in $modes) {
        $view = $null
        $rows = New-Object System.Collections.ArrayList
        $declaredSeen = -1
        $failure = ''
        $guard = 0
        try {
            $view = $Database.OpenView($Query)
            # A parameterless query is executed with no argument; 'Record' passes an explicit
            # $null, which is what the C API documents for "no parameters". MSI's late-bound
            # COM wrapper differs between hosts here, so both are tried.
            if ($mode -eq 'Record') { [void]$view.Execute($null) } else { [void]$view.Execute() }
            while ($true) {
                $guard++
                if ($guard -gt $MaxRecordsPerQuery) {
                    [void]$result.Notes.Add("stopped after $MaxRecordsPerQuery records; the view never returned NULL")
                    break
                }
                $record = $view.Fetch()
                # COM returns NULL at the end of the result set. Test for null explicitly:
                # a truthiness test on a COM wrapper is not a documented contract.
                if ($null -eq $record) { break }

                $declared = -1
                try { $declared = [int]$record.FieldCount } catch { [void]$result.Notes.Add("FieldCount unreadable: $($_.Exception.Message)") }
                if ($declaredSeen -lt 0) { $declaredSeen = $declared }

                # Trusting a zero here is what made every table look empty: the row existed,
                # the value was never read, and the caller saw a record with no fields.
                if ($declared -gt 0) { $limit = $declared } else { $limit = $MaxProbeFields }

                $values = New-Object System.Collections.ArrayList
                for ($field = 1; $field -le $limit; $field++) {
                    $value = ''
                    $ok = $false
                    $why = ''
                    try {
                        $value = [string]$record.StringData($field)
                        $ok = $true
                    } catch {
                        $why = $_.Exception.Message
                        # Integer columns have no string form; read them as numbers rather
                        # than throwing the value away.
                        try {
                            $value = [string]$record.IntegerData($field)
                            $ok = $true
                        } catch {
                            $why = "$why / $($_.Exception.Message)"
                        }
                    }
                    if (-not $ok) {
                        if ($declared -gt 0) {
                            # The field exists; it is a stream column with no text form.
                            # Keep the row shape and record why the value is missing.
                            [void]$values.Add('')
                            [void]$result.Notes.Add("field $field has no text form ($why)")
                            continue
                        }
                        # Probing past the last field: this is where the row ends.
                        break
                    }
                    [void]$values.Add($value)
                }

                $flat = @()
                foreach ($value in $values) { $flat += [string]$value }
                [void]$rows.Add([pscustomobject]@{ Values = [string[]]$flat })
            }
        } catch {
            $failure = $_.Exception.Message
        } finally {
            # Closing the view releases its records; each Fetch returns a new Record and
            # PowerShell drops the previous reference when $record is reassigned.
            if ($null -ne $view) { try { $view.Close() } catch { } }
        }

        if ($failure) {
            [void]$result.Notes.Add("$mode failed: $failure")
            if (-not $result.Error) { $result.Error = $failure }
            continue
        }
        $result.ExecuteMode = $mode
        $result.FieldCount = $declaredSeen
        if ($rows.Count -eq 0) {
            # An empty ArrayList's ToArray() is $null in Windows PowerShell 5.1, and `,$null`
            # makes a one-element array holding $null, which made callers index a null row and
            # throw "Cannot index into a null array" on a package with an empty table.
            $result.Rows = @()
            [void]$result.Notes.Add("$mode returned 0 rows")
            continue
        }
        $result.Rows = [object[]]$rows.ToArray()
        return $result
    }

    return $result
}

function Write-MsiQueryDiagnostics {
    param($Result, [string]$Label)
    Write-Host "check-msi-association: DIAG $Label -> $($Result.Rows.Count) row(s), execute only via '$($Result.ExecuteMode)', record FieldCount $($Result.FieldCount)"
    foreach ($note in $Result.Notes) { Write-Host "check-msi-association: DIAG $Label note: $note" }
}

# String-pool evidence. MSI keeps every database string in the _StringPool/_StringData
# streams, stored in the package code page (ANSI here) or as UTF-16. Counting the literals
# says whether the package contains the extension at all; it cannot say which table or
# component references it, and it does not prove the installer would register anything, so it
# is printed as diagnostics and never used to pass this check. Only called on the failure path.
function Get-MsiStringEvidence {
    param([string]$Path, [string]$Literal, [string]$AnsiText, [string]$WideText)
    $escaped = [regex]::Escape($Literal)
    $ansi = ([regex]::Matches($AnsiText, $escaped, 'IgnoreCase')).Count
    $wide = ([regex]::Matches($WideText, $escaped, 'IgnoreCase')).Count
    Write-Host "check-msi-association: DIAG string pool '$Literal': $ansi ANSI / $wide UTF-16 occurrence(s)"
    return ($ansi + $wide)
}

# Identity properties are printed from the package, but the upgrade code is asserted: the
# property table's value has to equal the one the build config declares.
function Get-PropertyValue {
    param($Rows, [string]$Name)
    foreach ($row in $Rows) {
        if ($null -eq $row -or $null -eq $row.Values -or $row.Values.Length -lt 2) { continue }
        if ([string]$row.Values[0] -eq $Name) { return [string]$row.Values[1] }
    }
    return ''
}

# The MSI stores a GUID in braces and upper case ({B423...}); tauri.conf.json declares the same
# value lower case and unbraced (b423...). Comparing the raw strings rejected a correct package
# (#153), so both sides are parsed as GUIDs and compared by value. Anything that is not a GUID
# is an error rather than a pass: a typo in either file must not read as "different GUID".
function ConvertTo-NormalizedGuid {
    param([string]$Value, [string]$Source)
    $parsed = [guid]::Empty
    $text = ([string]$Value).Trim()
    if (-not [guid]::TryParse($text, [ref]$parsed)) {
        throw "check-msi-association: $Source is not a GUID: '$Value'"
    }
    return $parsed.ToString('D').ToUpperInvariant()
}

if (-not (Test-Path -LiteralPath $MsiPath)) {
    throw "check-msi-association: MSI not found: $MsiPath"
}

if (-not $TauriConfig) {
    $TauriConfig = Join-Path (Split-Path -Parent $PSScriptRoot) 'src-tauri/tauri.conf.json'
}
if (-not (Test-Path -LiteralPath $TauriConfig)) {
    throw "check-msi-association: tauri.conf.json not found: $TauriConfig (pass -TauriConfig)"
}
$config = Get-Content -LiteralPath $TauriConfig -Raw | ConvertFrom-Json
$expectedUpgradeCode = [string]$config.bundle.windows.wix.upgradeCode
if (-not $expectedUpgradeCode) {
    throw "check-msi-association: $TauriConfig declares no bundle.windows.wix.upgradeCode"
}
$expectedGuid = ConvertTo-NormalizedGuid -Value $expectedUpgradeCode -Source 'bundle.windows.wix.upgradeCode in tauri.conf.json'
Write-Host "check-msi-association: expecting UpgradeCode $expectedUpgradeCode from $TauriConfig"

$file = Get-Item -LiteralPath $MsiPath
$kib = [math]::Round($file.Length / 1KB)
Write-Host "check-msi-association: $($file.FullName) ($kib KiB)"

if ($file.Length -lt 1024) {
    throw "check-msi-association: $($file.Name) is only $($file.Length) bytes; that is not a built package"
}

$stream = [System.IO.File]::OpenRead($file.FullName)
try {
    $head = New-Object byte[] 4
    [void]$stream.Read($head, 0, 4)
} finally {
    $stream.Dispose()
}
for ($i = 0; $i -lt 4; $i++) {
    if ($head[$i] -ne $CompoundFileSignature[$i]) {
        $hex = ($head | ForEach-Object { $_.ToString('X2') }) -join ''
        throw "check-msi-association: $($file.Name) does not start with the OLE compound-file header (got $hex); it is not an MSI"
    }
}
Write-Host 'check-msi-association: OLE compound-file header OK'

$installer = $null
$database = $null
try {
    $installer = New-Object -ComObject WindowsInstaller.Installer
    $database = $installer.OpenDatabase($file.FullName, $OpenReadOnly)
    Write-Host 'check-msi-association: MSI database opened read-only'

    # MSI SQL quotes identifiers with backticks; unquoted, _Tables/Name can be parsed as keywords.
    $tableRead = Read-MsiTable -Database $database -Query 'SELECT `Name` FROM `_Tables`' -ExecuteStyle NoRecord
    if ($tableRead.Rows.Count -eq 0 -and $tableRead.Error) {
        # Execute() itself failed: report it and let the second form below decide.
        Write-MsiQueryDiagnostics -Result $tableRead -Label '_Tables'
    }
    if ($tableRead.Rows.Count -eq 0) {
        $retryRead = Read-MsiTable -Database $database -Query 'SELECT `Name` FROM `_Tables`' -ExecuteStyle Record
        if ($retryRead.Rows.Count -gt 0) {
            $tableRead = $retryRead
        } else {
            Write-MsiQueryDiagnostics -Result $tableRead -Label '_Tables'
            Write-MsiQueryDiagnostics -Result $retryRead -Label '_Tables'
        }
    }

    $tables = New-Object System.Collections.ArrayList
    foreach ($row in $tableRead.Rows) {
        if ($null -eq $row -or $null -eq $row.Values -or $row.Values.Length -lt 1) { continue }
        $name = [string]$row.Values[0]
        if (-not $name) { continue }
        if (-not $tables.Contains($name)) { [void]$tables.Add($name) }
    }
    Write-Host "check-msi-association: $($tables.Count) tables in the package"
    if ($tableRead.FieldCount -le 0 -and $tables.Count -gt 0) {
        Write-Host "check-msi-association: DIAG _Tables reported FieldCount $($tableRead.FieldCount); names were recovered by probing the record's fields"
    }

    # Everything the package claims, plus the tables that can carry the association, deduplicated.
    $scanList = New-Object System.Collections.ArrayList
    foreach ($name in $tables) {
        if ($SkipTables.Contains($name)) { continue }
        [void]$scanList.Add($name)
    }
    $addedFromCandidates = 0
    foreach ($name in $AssociationTables) {
        if ($scanList.Contains($name)) { continue }
        [void]$scanList.Add($name)
        $addedFromCandidates++
    }
    if ($addedFromCandidates -gt 0) {
        Write-Host "check-msi-association: DIAG adding $addedFromCandidates known association table(s) the _Tables listing did not name"
    }

    $hits = New-Object System.Collections.ArrayList
    $nearMisses = New-Object System.Collections.ArrayList
    $tableEvidence = New-Object System.Collections.ArrayList
    $associationRows = New-Object System.Collections.ArrayList
    $scanned = 0
    $unreadable = New-Object System.Collections.ArrayList
    $rowsRead = 0
    $rejectedNames = 0

    foreach ($table in $scanList) {
        $name = [string]$table
        # A name from _Tables goes straight into MSI SQL. Anything that is not an identifier is
        # not queried at all: `x` FROM `y` would be read as a second statement (#146).
        if ($name -notmatch $TableIdentifierPattern) {
            $rejectedNames++
            [void]$unreadable.Add("$name (not a table identifier; not queried)")
            continue
        }
        $read = Read-MsiTable -Database $database -Query "SELECT * FROM ``$name``"
        if ($read.Error) {
            [void]$unreadable.Add("$name ($($read.Error))")
            [void]$tableEvidence.Add("$name=no such table or unreadable")
            continue
        }
        $scanned++
        $rowsRead += $read.Rows.Count
        [void]$tableEvidence.Add("$name=$($read.Rows.Count)")
        $isAssociationTable = $AssociationTables.Contains($name)
        if ($isAssociationTable -and $read.Rows.Count -gt 0) {
            [void]$associationRows.Add([pscustomobject]@{ Table = $name; Rows = $read.Rows })
        }
        foreach ($row in $read.Rows) {
            if ($null -eq $row -or $null -eq $row.Values) { continue }
            $values = $row.Values
            for ($field = 0; $field -lt $values.Length; $field++) {
                $value = $values[$field]
                if (-not $value) { continue }
                if ($value -match $AssociationPattern) {
                    # Only an association table proves the installer registers the extension; the
                    # same string in Feature or Property is a label, not a wiring (#146).
                    if ($isAssociationTable) {
                        [void]$hits.Add("$name column $($field + 1) = '$value'")
                    } elseif ($nearMisses.Count -lt 15) {
                        [void]$nearMisses.Add("$name column $($field + 1) = '$value' (not an association table)")
                    }
                } elseif ($value -match '(?i)opub') {
                    if ($nearMisses.Count -lt 15) { [void]$nearMisses.Add("$name column $($field + 1) = '$value'") }
                }
            }
        }
    }
    Write-Host "check-msi-association: scanned $scanned tables, $rowsRead row(s)"
    Write-Host "check-msi-association: DIAG rows per table: $($tableEvidence -join ', ')"
    if ($rejectedNames -gt 0) {
        Write-Host "check-msi-association: DIAG $rejectedNames table name(s) were not identifiers and were not queried"
    }
    foreach ($entry in $unreadable) { Write-Host "check-msi-association: unreadable table: $entry" }

    # Identity properties: printed for the log, and the upgrade code is asserted against the
    # build config. A changed upgrade code installs a duplicate product beside the old one.
    $propertyRead = Read-MsiTable -Database $database -Query "SELECT Property, Value FROM ``Property``"
    if ($propertyRead.Error) {
        Write-Host "check-msi-association: property table unreadable ($($propertyRead.Error))"
    } else {
        foreach ($row in $propertyRead.Rows) {
            if ($row.Values.Length -ge 2) {
                Write-Host "check-msi-association: property $($row.Values[0]) = $($row.Values[1])"
            }
        }
        if ($propertyRead.Rows.Count -eq 0) {
            Write-MsiQueryDiagnostics -Result $propertyRead -Label 'Property'
        }
    }
    $actualUpgradeCode = [string](Get-PropertyValue -Rows $propertyRead.Rows -Name 'UpgradeCode')
    if (-not $actualUpgradeCode) {
        throw "check-msi-association: the package has no UpgradeCode property; the identity this installer upgrades by is missing"
    }
    $actualGuid = ConvertTo-NormalizedGuid -Value $actualUpgradeCode -Source 'the package UpgradeCode property'
    if ($actualGuid -ne $expectedGuid) {
        throw "check-msi-association: UpgradeCode in the package ($actualUpgradeCode) does not match tauri.conf.json ($expectedUpgradeCode); installing this build would add a second product instead of upgrading"
    }
    Write-Host "check-msi-association: UpgradeCode matches tauri.conf.json ($actualUpgradeCode)"

    if ($hits.Count -eq 0) {
        foreach ($entry in $nearMisses) { Write-Host "check-msi-association: DIAG value mentioning opub that did not match: $entry" }
        if ($scanned -eq 0) {
            Write-Host 'check-msi-association: DIAG the table reader returned no rows for any query; this red run is a reader failure, not a missing association'
        }
        if ($associationRows.Count -gt 0) {
            foreach ($group in $associationRows) {
                $shown = 0
                foreach ($row in $group.Rows) {
                    if ($shown -ge 5) { Write-Host "check-msi-association: DIAG $($group.Table): more rows not shown"; break }
                    Write-Host "check-msi-association: DIAG $($group.Table) row = $($row.Values -join ' | ')"
                    $shown++
                }
            }
        }
        $head = @()
        for ($i = 0; $i -lt $tables.Count -and $i -lt 30; $i++) { $head += $tables[$i] }
        $listing = ($head -join ', ')
        if ($tables.Count -gt 30) { $listing = "$listing, ... ($($tables.Count) total)" }

        # The string-pool evidence costs a full read of the package, so it is only produced on
        # the failure path, where it answers "was the association built in at all?" (#146).
        $bytes = [System.IO.File]::ReadAllBytes($file.FullName)
        # Latin-1 maps every byte to one character, so an ASCII literal matches its ANSI storage.
        $ansiText = [System.Text.Encoding]::GetEncoding(28591).GetString($bytes)
        $wideText = [System.Text.Encoding]::Unicode.GetString($bytes)
        $poolScore = Get-MsiStringEvidence -Path $file.FullName -Literal '.opub' -AnsiText $ansiText -WideText $wideText
        $poolScore += Get-MsiStringEvidence -Path $file.FullName -Literal 'open-publisher.opub' -AnsiText $ansiText -WideText $wideText
        $poolScore += Get-MsiStringEvidence -Path $file.FullName -Literal 'application/x-opub' -AnsiText $ansiText -WideText $wideText
        if ($poolScore -gt 0) {
            $poolNote = " The string pool does contain .opub ($poolScore occurrence(s)); that proves the literal is stored in this package but not that a table row wires it to a component."
        } else {
            $poolNote = ' The string pool does not contain .opub either, so this package was built without the association.'
        }
        throw "check-msi-association: no association table registers an .opub extension, so installing this MSI would NOT associate .opub files with open-publisher. Tables scanned ($scanned): $listing.$poolNote"
    }

    Write-Host "check-msi-association: .opub association present ($($hits.Count) matching value(s))"
    foreach ($hit in $hits) { Write-Host "check-msi-association: $hit" }
    Write-Host 'check-msi-association: OK'
} finally {
    # Release the COM objects on every path: the failing run is the one that matters, and a
    # leaked database keeps the MSI file mapped until the process exits.
    if ($null -ne $database) {
        try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($database) } catch { }
        $database = $null
    }
    if ($null -ne $installer) {
        try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($installer) } catch { }
        $installer = $null
    }
    [System.GC]::Collect()
    [System.GC]::WaitForPendingFinalizers()
}
