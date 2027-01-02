# Security model

What this document is: the threat model, the controls that enforce it, where each control is
proven, and the risks we accept on purpose. It is written so a reviewer can falsify a claim rather
than trust it — every control names a test or a command.

Last full review: **2026-12-28** (operator request: "do a security and hardening review"). Findings
and the fixes made in that pass are at the bottom.

## Assets, in the order they matter

1. **The user's documents.** Losing or corrupting a `.opub` is the worst outcome this product can
   produce; nothing else here outweighs it.
2. **The user's filesystem.** The app may touch exactly the paths the user picked in a native
   dialog, and the app's own profile directory. Nothing else.
3. **The bytes the user runs.** Installers, update payloads and the fonts/assets embedded in
   documents.
4. **The user's attention.** A document that renders one thing on screen and another in the PDF is
   a security problem for a print workflow, which is why the single-layout-engine rule is here and
   not only in the architecture doc.

## Trust boundaries

```
 untrusted            │  boundary                     │ trusted
 ─────────────────────┼───────────────────────────────┼──────────────────────────
 document bytes       │  readers: schema + caps        │  document model (zod)
 (.opub/.pub/.docx/   │  packages/core, apps/web/src/io│
 CSV/placed PDF/      │                               │
 SVG/fonts)           │                               │
 ─────────────────────┼───────────────────────────────┼──────────────────────────
 web page (the app's  │  IPC: command allowlist +      │  Rust shell
 own webview)         │  AuthorizedPaths + caps        │
 ─────────────────────┼───────────────────────────────┼──────────────────────────
 the internet         │  update manifest: minisign     │  installed binary
 (update endpoint)    │  verify with a pinned pubkey   │
 ─────────────────────┼───────────────────────────────┼──────────────────────────
 the filesystem       │  native dialogs grant paths;   │  reads/writes
                     │  canonical resolution          │
```

The webview is treated as **hostile even though we wrote it**: a document can reach the DOM through
text, an embedded SVG, an icon body or a placed PDF, so every one of those goes through a sanitizer
or an allowlist rather than being "obviously safe because we control it".

## Controls, and where each is proven

| Control | What it prevents | Evidence |
| --- | --- | --- |
| Path allowlist (`AuthorizedPaths`) populated only by native dialogs and the recent-documents list; resolution is canonical | A page asking the shell to read or write an arbitrary path | `tests/desktop-hardening.test.ts` (23 tests) asserts the set's only sources, that an unauthorized path and a wrong extension are refused before touching disk, and that writes go through a sibling temp file and an atomic replace |
| Extension separation for `.opub` vs `.opub-template` | Reading a template through the document command (and vice versa) | same file; `authorize_template_read` is a separate chokepoint |
| Byte caps on every read and write (`MAX_DOCUMENT_BYTES`, `read_capped` regular-file-only) | A huge or special file exhausting memory, a device file hanging the runtime | `tests/desktop-hardening.test.ts` |
| Import ceilings: 64 MiB `.docx`, per-entry and archive-wide ZIP limits, 20 000 paragraphs, entry-count and directory ceilings for `.pub` | ZIP bombs and adversarial structure | `packages/core/test/*import*`, `packages/core/test/pub-real-fixtures.test.ts`, and the fuzz suites from #652 |
| Structured refusals instead of exceptions for every reader | A malformed file turning into a crash or an unhandled render error | #652's seeded mutation suites (`.opub`, `.pub`, `.docx`, CSV) |
| Tauri capabilities: exactly `core:event:allow-listen`, `allow-unlisten`, `core:window:allow-set-title` | A page invoking plugin commands we never intended | `tests/desktop-hardening.test.ts` ("drops the blanket core:default / dialog:default grants") |
| CSP with no `unsafe-eval`, `object-src 'none'`, `frame-ancestors 'none'`, `base-uri 'none'`, `form-action 'none'` | Script injection, plugin content, framing, form exfiltration | `tests/desktop-hardening.test.ts` ("locks down the CSP directives…"); `style-src 'unsafe-inline'` remains because React sets inline styles |
| Print through `WebviewWindow::print()`, never `window.eval` | Handing a string of code to the page's own context | `tests/desktop-hardening.test.ts` ("prints through the webview, not by evaluating script") |
| Icon bodies pass a fail-closed geometry allowlist before becoming markup | Script, event handlers or attribute break-outs smuggled through icon geometry | `sanitizeIconBody` in `apps/web/src/lib/icons.ts`, pinned by `tests/icon-library.test.ts` for every bundled icon |
| Update manifests verified with a pinned minisign public key; the download URL and signature never leave Rust | Endpoint substitution, a page redirecting the updater, an unsigned payload | `plugins.updater.pubkey` in `tauri.conf.json`; the development repository's updater-capability test; `UpdateInfo` exposes only version/notes |
| The shipped update endpoint is fetched anonymously in the release gate | Shipping an endpoint that 404s for users (a silent, permanent "no updates") | `windows-ci.yml` step "the shipped update endpoint answers an anonymous client"; verified 200 + `"version": "0.6.0"` on 2026-12-29 |
| Secrets scan over full history, plus a tree scan | Committed credentials | `gitleaks git` → 461 commits, no leaks (2026-12-28); the SAST job runs the same on every push |
| Dependency audits: `pnpm audit --audit-level high`, `cargo audit` with a bounded ignore list | Known-vulnerable dependencies | `pnpm audit` → no known vulnerabilities (2026-12-28); `cargo audit` → exit 0 with four allowed warnings (three unmaintained crates, a yanked `field-offset`) on the zbus 5.19.3 lock (2027-01-01); the #650 ignore was removed and `.cargo/audit.toml` now holds an empty list, guarded by `tests/cargo-audit-ignores.test.ts` — see residual risk 3 |
| Every workflow action pinned to a 40-hex SHA with a version comment | A mutable tag pointing at new code | the development repository's ci-contract test |
| Public snapshot export runs a leak gate over the tree before anything is pushed | Internal hostnames, runner names, tailnet ranges reaching the public repo | the development repository's publish-snapshot script (fail-closed), re-scanned on the pushed clone |

## Residual risks we accept, with the reason

1. **Installers are unsigned.** SmartScreen warns once. Update payloads are minisign-verified, so the
   *update* path is authenticated; the *first* install is protected only by TLS. Accepted for v1
   (#231); the signing step stays wired and secret-gated so a certificate enables it with no code
   change.
2. **`style-src 'unsafe-inline'`.** React sets element styles inline throughout the editor. Removing
   it would mean a nonce-based rewrite of every component for no gain against our actual injection
   surface (text and SVG, both sanitized at the boundary).
3. **Linux-only dependency advisory (`RUSTSEC-2026-0724`, zbus).** Reachable only through
   `tauri-plugin-single-instance` on `cfg(target_os = "linux")`; the product ships MSI/NSIS. Scoped
   in `.cargo/audit.toml` with a review date and a test that fails if the list grows. Since #695
   (2026-12-29) the lock resolves zbus 5.19.2 — the 5.x fix for the later `RUSTSEC-2026-0740` — and
   `cargo audit --file apps/desktop/src-tauri/Cargo.lock` no longer reports `RUSTSEC-2026-0724` at
   all, and the ignore entry was removed with its pinned list — the list in `.cargo/audit.toml` is
   empty, so the audit gate blocks every reported vulnerability again. The later
   `RUSTSEC-2026-0752` (zbus, 2027-01-01) was fixed the same way and without an entry: the lock now
   resolves zbus 5.19.3, its first patched 5.x release.
4. **Three unmaintained crates** (`zbus_names`, `zvariant`, `zvariant_derive`) and a yanked
   `field-offset` ride the same Linux dependency; the audit reports them as warnings, not
   vulnerabilities (four allowed warnings, 2026-12-30).
5. **A user who opens a hostile document in the browser build** (no Rust shell) is bounded by the same
   readers but not by the path allowlist, because there is no filesystem access to bound. Downloads go
   through the browser's own sandbox.
6. **No third-party penetration test and no bug bounty.** The controls above are tested, not
   adversarially verified by an outsider. That is a real gap in assurance, stated rather than implied.

## Findings from the 2026-12-28 review

Verified clean:

- `gitleaks git` over 461 commits — no leaks. A tree scan reported three hits, all false positives in
  untracked artefacts (`apps/web/dist/**` build output, which is gitignored, and `graphify-out/cache`
  content hashes); nothing in a tracked file matched.
- `pnpm audit --audit-level high` — no known vulnerabilities.
- `cargo audit` — exit 0 with the one scoped ignore.
- Desktop hardening suite — 23/23 pass; every control above that names it.

Fixed in this pass:

- **No disclosure channel existed.** Added `SECURITY.md` (report privately, supported versions, what
  is in and out of scope) and this model. A public product with no stated way to report a
  vulnerability receives them as public issues, which is worse for everyone.
- **No written threat model** — the reasoning lived in commit messages and tests. It is now a page a
  reviewer can argue with.
- **Three `unsafe-formatstring` findings** (semgrep `p/default`, the only blocking rule that fired
  over `apps/web/src`, `packages/*/src` and the Rust crate): `console.warn` calls interpolated a
  variable into the format string — `EditingLayer.tsx` twice with the shortcut action, `session.ts`
  once with the close action. A crafted value containing `%s`/`%c` could forge the log line. Fixed by
  passing the value as an argument (`console.warn("… %s:", action, error)`); `semgrep --error` now
  exits 0 over those trees.

Open, for the operator:

- **Second-machine validation.** One person has installed and used the build. Nothing here proves the
  installer behaves the same on a machine with different security software, policies or an older
  Windows build.
- **Update path has never been observed end to end** by a person: an installed copy noticing a newer
  manifest and installing it. The gate proves the manifest is reachable, signed and parses; it cannot
  prove the running app's own install step succeeds on a user's machine.
