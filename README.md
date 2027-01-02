# Open Publisher

A free, open-source (**MIT**) desktop publishing application built as a modern, local-first replacement for **Microsoft Publisher**.

Designed for **small businesses, non-profits, churches, schools, and everyday creators** who need to lay out newsletters, tri-fold brochures, flyers, postcards, greeting cards, certificates, and booklets—without wrestling a word processor, paying for pro prepress suites, or locking files behind a cloud subscription.

---

## Download (Windows x64 — v0.7.0)

- **[Download Open Publisher v0.7.0 — Setup Installer (`.exe`, 6.6 MB)](https://github.com/cybersecllc/open-publisher-releases/releases/download/v0.7.0/open-publisher_0.7.0_x64-setup.exe)** *(Recommended — installs for your user, no admin prompt required)*
- **[Download Open Publisher v0.7.0 — MSI Installer (`.msi`, 7.2 MB)](https://github.com/cybersecllc/open-publisher-releases/releases/download/v0.7.0/open-publisher_0.7.0_x64_en-US.msi)** *(Standard Windows Installer package for machine-wide / IT deployment)*

[All Releases](https://github.com/cybersecllc/open-publisher-releases/releases) · [Install, Update & Fork Guide](INSTALLERS.md)

> **Windows SmartScreen notice (not code-signed yet):**
> The Windows installers (`.exe` and `.msi`) are **not Authenticode code-signed yet**. When you run one, Windows SmartScreen will show an *"Unknown publisher"* warning once—click **More info → Run anyway** to install.
> Full Authenticode signing is on the roadmap; in-app update checks already verify a cryptographically signed manifest (`latest.json`) pinned into the binary.

- **Platform:** Windows 10 / 11 (64-bit) only.
- **Updates:** Starting with `v0.3.1`, Open Publisher checks for newer releases automatically at startup and shows a dismissible notice when an update is available. *(If you installed `v0.1.0` or `v0.3.0`, install `v0.7.0` manually once; from `v0.3.1` onward the app updates itself.)*
- **File association:** Installing registers `.opub` files so double-clicking a document opens it directly in Open Publisher.

---

## What You Can Build

- **Everyday print & digital layouts:** Start from **built-in templates** (newsletters, brochures, flyers, postcards, greeting cards, certificates, name badges, address labels, booklets) or custom page sizes and facing-page spreads.
- **Layout-first editing:** Text frames, linked story chains across columns and pages, master pages, automatic page numbers, tables, image cropping, smart alignment guides, and layers.
- **Mail merge & brand profiles:** Merge CSV data into letters, postcards, and certificates, and reuse business/organization info across templates.
- **Screen-to-PDF accuracy:** A single deterministic layout engine drives both the interactive canvas and the PDF exporter—what you see on screen is what prints, with **bleed, crop/registration marks, booklet imposition, N-up sheets**, and **72 / 96 / 150 / 300 DPI PNG/JPEG export**.
- **Local-first, zero subscription:** Your `.opub` documents stay on your machine with autosave and crash recovery. No account, no internet connection required, no monthly fee.

---

## FAQ & Feedback

- **Can it open existing Microsoft Publisher (`.pub`) files?**
  Yes, as a best-effort import: **File → Import Microsoft Publisher (.pub)…** converts the file's pages, text, page size and frame placement into a new `.opub` document, then shows an import report listing everything it could **not** carry over. Per-run character formatting is still approximated, so imported text keeps its words and its position but not its original bold/italic, font size or font face; the limits and the warnings that announce them are recorded in [docs/M10-GATE.md](docs/M10-GATE.md).
- **Is the source code open?**
  Yes—the full MIT-licensed source snapshot lives right here in `apps/`, `packages/`, and `tests/`.
- **Found a bug or missing a workflow you relied on in Publisher?**
  [Open an issue](https://github.com/cybersecllc/open-publisher-releases/issues) and describe what you're trying to lay out or print. Real-world feedback from small businesses and non-profits directly guides the roadmap.
- **Want to fork or redistribute?**
  You're welcome to under the MIT License—see [INSTALLERS.md](INSTALLERS.md#forks-and-re-distribution) for how to swap the update endpoint and signing key.

---

## Development (Building From Source)

New here? [CONTRIBUTING.md](CONTRIBUTING.md) covers contributor setup and conventions.

**Prerequisites:** **Node 22+** (`engines.node`), **pnpm 12.15.0** (`corepack enable`), and **Rust** (only needed for `cargo tauri` desktop builds).

```bash
pnpm install --frozen-lockfile
pnpm fonts:verify                # verifies bundled font binaries against their manifest
pnpm typecheck                   # tsc --noEmit across every workspace
pnpm lint
pnpm format:check
pnpm test                        # Vitest unit, layout, PDF & documentation contract suites
pnpm build                       # production web build
```

Optional commands:

```bash
pnpm dev                         # run the web editor locally
pnpm test:e2e                    # Playwright end-to-end tests (Chromium)
```

---

## Documentation

| Document | Purpose |
| --- | --- |
| [INSTALLERS.md](INSTALLERS.md) | Windows installer instructions, auto-update verification, and fork guidance |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Contributor setup, conventions, and verification workflow |
| [docs/SPEC.md](docs/SPEC.md) | Product requirements, v1 feature scope, explicit non-goals, and UX behavior |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | System architecture, tech stack, screen-to-PDF parity design, and verification harness |
| [docs/DOCUMENT_SCHEMA.md](docs/DOCUMENT_SCHEMA.md) | `.opub` file format, TypeScript/Zod schema, and state invariants |
| [docs/LAYOUT_CONTRACT.md](docs/LAYOUT_CONTRACT.md) | The `LayoutResult` contract the canvas and the PDF exporter both consume |
| [docs/MILESTONES.md](docs/MILESTONES.md) | Phased implementation plan and verification gates |
| [docs/SHORTCUTS.md](docs/SHORTCUTS.md) | Keyboard and pointer map |
| [docs/ACCESSIBILITY.md](docs/ACCESSIBILITY.md) | Accessibility audit and open items |
| [docs/MSI-INSTALL-VERIFICATION.md](docs/MSI-INSTALL-VERIFICATION.md) | Windows MSI clean install, launch, file-association, and uninstall verification |

---

## License

Open Publisher is released under the [MIT License](LICENSE) — Copyright (c) 2026 Scott (cybersecllc).

The bundled fonts in `packages/templates/fonts/` ship under the **SIL Open Font License** (each family's `OFL-*.txt` license file sits alongside its font binaries). Those terms govern the font binaries, not the application code.
