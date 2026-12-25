# Open Publisher — installers and updates

Windows installers for **Open Publisher**, an open-source desktop publishing app.
The source is in this repository under `apps/`, `packages/` and `tests/`; the
[Releases](../../releases) page carries the built installers.

## v0.3.0 (Windows x64) — latest

**Download:** [open-publisher_0.3.0_x64_en-US.msi](https://github.com/cybersecllc/open-publisher-releases/releases/download/v0.3.0/open-publisher_0.3.0_x64_en-US.msi) (6.6 MB)

Open Publisher targets **Windows 10/11 (64-bit) only** — the `.msi` installer is
the supported package. macOS and Linux desktop bundles are not planned.

### Install (PowerShell)

```powershell
curl.exe -L -o "$env:TEMP\opub.msi" https://github.com/cybersecllc/open-publisher-releases/releases/download/v0.3.0/open-publisher_0.3.0_x64_en-US.msi
Start-Process msiexec.exe -ArgumentList '/i',"$env:TEMP\opub.msi" -Wait
```

Or open the [v0.3.0 release page](https://github.com/cybersecllc/open-publisher-releases/releases/tag/v0.3.0)
and run the `.msi`.

### Updating

Each release attaches a signed `latest.json`. A build installed from v0.1.0 or
later checks it at launch and offers the newer version; the signature is
verified against the key pinned in the binary, so a corrupted or tampered
installer is refused rather than installed.

### Notes

- Windows 10/11 x64.
- The installer is **not Authenticode-signed yet**, so SmartScreen may warn:
  choose *More info → Run anyway*. The *update* signature (above) is separate
  and already in place.
- Installing registers the `.opub` document association; double-clicking a
  `.opub` file opens it in the editor.

## What is Open Publisher?

A layout-driven desktop publishing editor — text frames, linked stories, master
pages, tables, templates, mail merge, and one layout engine shared by the
on-screen canvas and the PDF exporter.

## License

**MIT** — see [LICENSE](LICENSE). You may use, modify, redistribute and sell
this software, provided the copyright notice and permission notice are included.

Bundled fonts keep their own licences: the shipping font pack is composed of
OFL-licensed faces, which remain under the OFL (including its attribution
requirement) rather than MIT.

## Forks and re-distribution

This build is MIT, so you may fork it, rebrand it and ship it. Two things a fork
must change to avoid fighting the original:

- **Update endpoint.** `apps/desktop/src-tauri/tauri.conf.json` points the
  updater at this repository's releases
  (`releases/latest/download/latest.json`). Point yours at your own releases, or
  your users will be offered this project's builds.
- **Update signing key.** The shipped binary pins the minisign **public** key of
  this project, and it only installs updates signed by the matching private key.
  Generate your own keypair (`pnpm dlx @tauri-apps/cli@2 signer generate`), put
  your public key in the config, and sign your own manifests. Without that,
  auto-update stays disabled for your users.

## Building from source

```bash
pnpm install --frozen-lockfile
pnpm typecheck && pnpm test
pnpm tauri build          # needs Rust and WiX (Windows)
```
