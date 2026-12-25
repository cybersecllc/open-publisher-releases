# MSI install verification (issue #170)

Windows CI built, inspected and smoke-tested the `.msi` but never **installed** it. Nothing proved
that `msiexec` lays the product down, that the Start Menu entry works, that Windows writes the
`.opub` association keys, or that an uninstall leaves nothing behind — `docs/RELEASE.md` carried all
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

## The one-command check on a real machine

Run on any elevated Windows 10/11 prompt, against the `opub-desktop-msi` artifact from the run:

```powershell
# from the repository root, with the downloaded MSI beside you
powershell -NoProfile -ExecutionPolicy Bypass -File apps/desktop/scripts/verify-msi-install.ps1 `
  -MsiPath .\open-publisher_0.1.0_x64_en-US.msi -AllowUnavailableEnvironment
```

Same script, same assertions, same exit codes as CI. `-KeepInstalled` leaves the product on the
machine afterwards (debugging only — the next CI run would then start from a dirty machine, and the
script's own pre-clean uninstall is what keeps that from mattering). `-LogDir` puts the `msiexec`
logs somewhere other than `%TEMP%`; every failing install prints the tail of its log.

Record the exit code, the `assoc .opub` line and a screenshot of the window on the PR: that is the
evidence a visible window and an association at install time exist, which no headless check can
substitute for.

## What this still does not prove

- **A visible window.** The launch check uses `--smoke-test`, so the app reaches its startup path and
  exits without opening a window. A rendering WebView2 surface needs an interactive session.
- **An upgrade over a previous version.** The script starts from a clean machine on purpose; the
  upgrade path (the rules WiX's ICE checks would have covered) is `apps/desktop/README.md`'s manual
  step.
- **That this VPS ran it.** PowerShell 5.1, `msiexec` and the registry are Windows-only; the
  Linux host that reviews and merges this change can only pin the contract statically
  (`tests/windows-install-verify.test.ts`). The Windows runner lane is the gate of record.
