# Security policy

Open Publisher is a local-first desktop document editor. It has no server, no account and no
telemetry; the security surface is the files you open, the installer you run, and the update
manifest it checks.

## Reporting a vulnerability

Report privately, not in a public issue:

- Open a [private security advisory](https://github.com/cybersecllc/open-publisher-releases/security/advisories/new)
  on the public downloads repository, or
- email the maintainer listed in the repository profile.

Please include what you did, what happened, what you expected, and the release version shown in
**Help → About**. If the report involves a document, attach the smallest file that reproduces it —
malformed `.opub`, `.pub`, `.docx` and CSV inputs are in scope and welcome.

What to expect: an acknowledgement within a few days, an assessment with a severity and a fix plan,
and credit in the release notes if you want it. There is one maintainer, so please allow for that.

## Supported versions

The latest release is the supported one. Fixes ship in a new tag; older installers keep working but
do not receive patches. Installs from **v0.3.1 onward** update themselves from the signed manifest.

## What is in scope

- A crafted document (`.opub`, legacy `.pub`, `.docx`, CSV/TSV, placed PDF, SVG or icon geometry)
  that crashes the app, escapes its frame, executes script, reads or writes files outside the
  document, or exhausts memory/CPU beyond the documented budgets.
- Anything that lets a web page, a document, or a font cause the desktop shell to read or write a
  path the user did not choose.
- Weaknesses in the update path: endpoint substitution, signature acceptance, downgrade, or an
  install the user did not confirm.
- Leaked secrets or supply-chain issues in the build.

## What is out of scope (deliberate)

- **Installers are unsigned.** Authenticode is declined for v1 (#231): SmartScreen warns once on
  first run. Update payloads _are_ authenticated — `latest.json` is minisign-signed and the public
  key is pinned in the binary — so an update cannot be substituted, but a first install can be
  replaced in transit by anyone who can already intercept your TLS.
- **Windows x64 only.** macOS and Linux bundles are out of scope for v1 (#473); a Linux-only
  dependency advisory therefore does not describe a shipped artifact (see the scoped entry in
  `.cargo/audit.toml`).
- **No cloud features.** There is no sync, no account, no crash upload. A report about data leaving
  the machine should start by naming the exact network request you observed.
- **A local attacker with write access to your user profile** can already change the app's own
  files; that is not a boundary we claim to hold.

`docs/SECURITY-MODEL.md` records the trust boundaries, the controls that enforce them, where each
control is tested, and the residual risks we accept.
