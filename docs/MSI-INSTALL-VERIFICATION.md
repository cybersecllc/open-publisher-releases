# MSI install verification (issue #170)

> **Closed 2026-12-25 by the operator.** The released v0.3.0 MSI was installed on a clean Windows
> machine, launched, opened a `.opub` document through the association and uninstalled cleanly — the
> checks this document describes, performed by a person because the CI runner is an unelevated
> `NetworkService`. The script and the `install-verify` job remain, so a future run that *can* install
> (an elevated runner) still proves it automatically.
>
> **Re-confirmed on the next release: v0.4.0 installed and ran for the operator on 2026-12-26** —
> a deliberately repeated human check, because the installer is rebuilt on every tag. Same verdict:
> installs, launches, opens a document, works.
>
> **v0.5.0 (2026-12-27) and v0.6.0 (2026-12-28, the current release) have not had the operator pass
> yet.** v0.5.0 ships the M8/M9/M10 features (53 commits on top of v0.4.0) and v0.6.0 the M11 hardening,
> so the latest human evidence is the v0.4.0 run above — CI's `install-verify` job still cannot install
> the perMachine MSI on the unelevated `NetworkService` runner.

Windows CI built, inspected and smoke-tested the `.msi` but could not **install** it. Nothing proved
that `msiexec` lays the product down, that the Start Menu entry works, that Windows writes the
`.opub` association keys, or that an uninstall leaves nothing behind — the development repository's RELEASE page carried all
three as human checks.

`apps/desktop/scripts/verify-msi-install.ps1` answers those questions, and `windows-ci.yml` runs it
in the `install-verify` job against the MSI the `verify` job of the same run just built.

## What the script checks, in the order a user meets it

| # | Check | Registry / disk evidence |
| --- | --- | --- |
| 1 | `msiexec /i <msi> /qn` really installs the package | exit 0 or 3010 (`success, reboot required`); 1601/1625 means the machine, not the package |
| 2 | The product registers in Add/Remove Programs | `HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\<ProductCode>` with `DisplayName` = ProductName and `DisplayVersion` = ProductVersion |
| 3 | The files land where the package says | `InstallLocation` readable, the directory exists, the product `.exe` is inside it |
| 4 | The Start Menu entry exists | `%ProgramData%\Microsoft\Windows\Start Menu\Programs\<Product>\<Product>.lnk` |
| 5 | The **installed** binary starts and queues a document | the same argv assembly Explorer produces (`<product>.exe "<path>.opub"`), run from Program Files, exit 0, and the `smoke-test: document queued for the web layer:` line |
| 6 | Windows wrote the association | `HKLM\SOFTWARE\Classes\.opub` exists, lists this package's ProgId under `OpenWithProgids`, that ProgId key exists, and its `shell\open\command` names the installed `.exe` |
| 7 | Uninstall removes all of it | `msiexec /x <ProductCode> /qn` exits 0, then the ARP entry, install directory, Start Menu folder, ProgId key and the `.opub` ProgId listing are gone |

The uninstall runs in a `finally` block, on the failure path too. The Windows runners are shared: a
failed run that left the product installed would make the next run's "clean install" a lie, and the
next run would fail on residue it did not cause. If the product is already installed when the script
starts, it says so, uninstalls it first and only then measures.

## Exit codes

| Code | Meaning | What CI does |
| --- | --- | --- |
| 0 | Every step above passed | the job passes and says so |
| 1 | The package or the installed product failed an assertion — a defect in the MSI | the job fails; the release gate has nothing to publish |
| 3 | This machine cannot install anything at all: the account is not elevated (the MSI is authored `perMachine`) or the Windows Installer service is unreachable | the job emits `::warning title=MSI install unverified::` and stops there |

`-AllowUnavailableEnvironment` is what turns "cannot install here" into exit 3. Without it the script
exits 1, so a human running it locally is never told "fine" by an empty result. CI always passes it.

## The runner is expected to report exit 3, not a pass

The Windows runners run as a **NetworkService service account with no interactive desktop**. The same
account cannot reach the Windows Installer service, which is why `light.exe` ICE validation is
skipped there (`apps/desktop/README.md`). `msiexec /i` needs that service, so a silent install on the
runner fails for a reason that has nothing to do with the package.

That is why exit 3 is a warning and not a pass: a green step that never installed anything would be
worse than no step. The warning names the reason and the one-command check below, so the gap is
visible in every run's log instead of sitting in a document.

## The NSIS half: a per-user install the runner can actually run (#170)

Tauri builds a second installer beside the MSI — the NSIS `*-setup.exe` — and its template is
compiled with `installMode "currentUser"`: `RequestExecutionLevel user`, install into
`%LOCALAPPDATA%`, `SetShellVarContext current` (so the Start Menu shortcut and every registry write go
to the per-user folders and HKCU), and the `.opub` association registered with NSIS's own
`APP_ASSOCIATE` macro rather than MSI rows. NSIS never touches the Windows Installer service, so the
unelevated runner account **can** install it. `apps/desktop/scripts/verify-nsis-install.ps1` proves
exactly that, in the same order a user meets it:

| # | Check | Evidence |
| --- | --- | --- |
| 1 | `<setup>.exe /S` really installs the product as this account | the process object's `ExitCode` is 0 (a GUI-subsystem installer leaves `$LASTEXITCODE` null) |
| 2 | The product lands under the per-user location | `%LOCALAPPDATA%\<Product>\` exists and the product `.exe` is inside it |
| 3 | The Start Menu entry exists | `<Product>.lnk` in the per-user Programs folder (`%APPDATA%\Microsoft\Windows\Start Menu\Programs`) |
| 4 | The **installed** binary starts and queues a document | Explorer's argv (`<product>.exe "<path>.opub"`) plus `--smoke-test`, exit 0, `smoke-test: document queued` printed |
| 5 | Windows resolves the association | `.opub` names a ProgId in HKCU (or HKLM, recorded from the run), that ProgId exists, and its `shell\open\command` names the installed `.exe` |
| 6 | `uninstall.exe /S` removes it | the install directory, the shortcut, the Add/Remove Programs registration and the ProgId key are gone, and no hive's `.opub` association still resolves to the removed binary. The `.opub` extension key itself may survive with its previous default restored — `FileAssociation.nsh`'s `APP_UNASSOCIATE` restores rather than deletes the key, so that is recorded in the log and NOT asserted as a removal |

Same exit-code contract as the MSI script: **0** verified, **1** package defect, **3** this machine
cannot install (no writable per-user profile, or the setup exe will not start). CI passes
`-AllowUnavailableEnvironment`, so exit 3 becomes `::warning title=NSIS install unverified::` and the
job continues; exit 1 fails the job. Uninstall runs in a `finally` block for the same reason as the
MSI path — a shared runner must not carry residue into the next run.

Unlike the MSI, this path is expected to **pass** on the rig. If a run reports the NSIS warning
instead, the runner's per-user profile is the thing to look at, not the package.

## The one-command check on a real machine

Run on any elevated Windows 10/11 prompt, against the `opub-desktop-msi` artifact from the run:

```powershell
# from the repository root, with the downloaded MSI beside you
powershell -NoProfile -ExecutionPolicy Bypass -File apps/desktop/scripts/verify-msi-install.ps1 `
  -MsiPath .\open-publisher_0.3.1_x64_en-US.msi -AllowUnavailableEnvironment
```

Same script, same assertions, same exit codes as CI. `-KeepInstalled` leaves the product on the
machine afterwards (debugging only — the next CI run would then start from a dirty machine, and the
script's own pre-clean uninstall is what keeps that from mattering). `-LogDir` puts the `msiexec`
logs somewhere other than `%TEMP%`; every failing install prints the tail of its log.

Record the exit code, the `assoc .opub` line and a screenshot of the window on the PR: that is the
evidence a visible window and an association at install time exist, which no headless check can
substitute for.

The NSIS setup exe takes the same shape and needs **no elevation** (it is a per-user installer):

```powershell
# from the repository root, with the downloaded *-setup.exe beside you
powershell -NoProfile -ExecutionPolicy Bypass -File apps/desktop/scripts/verify-nsis-install.ps1 `
  -SetupPath .\open-publisher_0.3.1_x64-setup.exe -AllowUnavailableEnvironment
```

Same three exit codes; `-KeepInstalled` and `-LogDir` behave as in the MSI script.

## What this still does not prove

- **A visible window.** The launch check uses `--smoke-test`, so the app reaches its startup path and
  exits without opening a window. A rendering WebView2 surface needs an interactive session.
- **An upgrade over a previous version.** The script starts from a clean machine on purpose; the
  upgrade path (the rules WiX's ICE checks would have covered) is `apps/desktop/README.md`'s manual
  step.
- **That this VPS ran it.** PowerShell 5.1, `msiexec` and the registry are Windows-only; the
  Linux host that reviews and merges this change can only pin the contract statically
  (the development repository's windows-install-verify test). The Windows runner lane is the gate of record.
- **The MSI itself, on the per-user path.** The NSIS install passing says nothing about the WiX
  package: the two installers share a binary and a `.opub` association but not an install mechanism.
  The MSI stays an exit-3 warning on this runner until it is installed on an elevated machine.
- **The released v0.3.1 artifact on a clean machine.** CI verifies the setup exe it built in that
  run; the published release asset is the same build by construction, but nothing has installed that
  exact file on a fresh VM. The one-command check above on a clean VM is what closes it.
