# Open Publisher

An open-source, approachable desktop publishing (DTP) application designed as a modern replacement for **Microsoft Publisher**.

Built for everyday print and digital layouts—newsletters, tri-fold brochures, flyers, greeting cards, postcards, certificates, and booklets—sitting in the sweet spot between a word processor and pro-grade print software.

## Documentation

| Document | Purpose |
| --- | --- |
| [docs/SPEC.md](docs/SPEC.md) | Product requirements, v1 feature scope, explicit non-goals, and UX behavior |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | System architecture, tech stack, screen-to-PDF parity design, and verification harness |
| [docs/DOCUMENT_SCHEMA.md](docs/DOCUMENT_SCHEMA.md) | `.opub` file format, TypeScript/Zod schema, and state invariants |
| [docs/LAYOUT_CONTRACT.md](docs/LAYOUT_CONTRACT.md) | The `LayoutResult` contract the canvas and the PDF exporter both consume |
| [docs/MILESTONES.md](docs/MILESTONES.md) | Phased, software-factory-ready implementation plan with automated verification gates |
| [docs/SHORTCUTS.md](docs/SHORTCUTS.md) | Keyboard and pointer map, with each binding's status marked against the code that implements it |
| [docs/ACCESSIBILITY.md](docs/ACCESSIBILITY.md) | Accessibility audit of the editor as it is — keyboard reachability, focus, ARIA, contrast, with open items |
| [docs/MSI-INSTALL-VERIFICATION.md](docs/MSI-INSTALL-VERIFICATION.md) | What the CI install/launch/uninstall check proves, its exit codes, and the one command that repeats it on a real machine |

## Design Principles

1. **Print-accurate by default:** Every measurement is stored in typographic points (`1 in = 72 pt`). What you see on the canvas is what exports to PDF.
2. **Approachable over encyclopedic:** Clean ribbons/inspectors, smart alignment guides, and ready-to-use templates instead of 400 buried prepress dialogs.
3. **Single layout engine for screen and PDF:** Both the interactive canvas and the PDF exporter consume the exact same deterministic layout output so text wrapping never shifts on export.
4. **Factory-friendly modularity:** Pure TypeScript core packages (`@opub/core`, `@opub/layout`, `@opub/pdf`) decoupled from UI and desktop shells, backed by unit tests and visual regression diffs.

## Status

`M0` (workspace, tooling, bundled fonts), `M1` (document model, command engine, `.opub` I/O),
`M2` (the deterministic layout engine: measurement, line breaking, styles, columns, linked chains,
text wrap, tokens, snapping, guides, layout contract) and `M3` (`@opub/pdf`: LayoutResult renderer,
objects and master pages in z-order, bleed/crop/registration marks, booklet imposition, N-up sheets,
SVG images, structural + raster parity gate) are complete and merged to `main`.

`M4` is complete: the web editor renders the SVG canvas from `LayoutResult`, with selection and smart
guides, undo/redo and clipboard through one command engine, `.opub` open/save with autosave and crash
recovery, PDF export, pages/spreads/ruler guides, image crop with a Layers panel, object lifecycle,
the text-editing overlay and the linked-frame UI (#27, #28, #29); **Gate #33 is closed**.

`M5` is complete: `@opub/templates` ships twelve built-in template documents with a picker (#35),
master pages and page-number tokens (#34), and the mail-merge engine and preview/export UI (#36);
**Gate #37 is closed**.

Still open:

- **M6** — #53 (real Windows install/upgrade/uninstall smoke), #40 (accessibility pass) and #146
  (scope desktop IPC file access and capabilities).

Gate definitions live in [docs/MILESTONES.md](docs/MILESTONES.md).

## Development

New here? [CONTRIBUTING.md](CONTRIBUTING.md) covers the full setup, the gate chain, and the
worktree/PR workflow.

Prerequisites: **Node 22** or newer (`engines.node` in `package.json`) and **pnpm 12.15.0**
(`packageManager`). Enable Corepack (`corepack enable`) instead of installing a global pnpm, so your
pnpm version matches the lockfile. `tests/quickstart.test.ts` fails when this paragraph and those two
fields disagree.

The quickstart — the exact commands a clean clone runs, in CI order:

```bash
pnpm install --frozen-lockfile   # the same install CI runs: refuses to drift from pnpm-lock.yaml
pnpm fonts:verify                # hashes the 28 vendored faces against their manifest
pnpm typecheck                   # tsc --noEmit across every workspace
pnpm lint
pnpm format:check
pnpm test                        # Vitest (unit + font golden values + the documentation contract)
pnpm build                       # apps/web production build
```

`tests/quickstart.test.ts` pins that block to `scripts/pre-push-check.mjs --list --full` and to CI's
install line: a step added to one and forgotten in the other is a red build, not a README that
quietly stops working. Every command above was run end to end from a bare `git archive` checkout
before this block was written.

Before a push, and for the optional lanes:

```bash
pnpm pre-push        # format:check -> typecheck -> test: the fast lane, mirroring CI order
pnpm pre-push --full # the quickstart's six gates, with preflight warnings
pnpm fonts:fetch     # vendored fonts are committed; only needed to restore/upgrade them
pnpm test:e2e        # Playwright (Chromium); needs `pnpm exec playwright install chromium`
```

`pnpm pre-push` (#159) is the same three checks that caused every Linux CI failure in the
2026-12-22 audit window, run in CI order, and it warns first when the tree is dirty or the branch
has no upstream.

Both workflows run, in order: format check → font-hash verification → typecheck → lint → unit tests
→ the two calibrated perf guards (layout shaping and a real `exportToPdf`) → web build. The format
check is first so a formatting miss fails in seconds instead of after the tests (#228). The Linux
workflow then has a **separate Playwright job** and, on a pull request, the supply-chain lanes below;
the Linux lane is the one that runs the **full** suite — every package's tests, every Playwright
spec, both perf guards — so "the suite passes" means it passed there.

The Linux workflow also carries two supply-chain lanes, each its own required context:

- `SAST (gitleaks + semgrep)` — a sha256-pinned gitleaks binary scanning only the ref under test,
  then semgrep over `p/javascript`, `p/typescript`, `p/owasp-top-ten` and `p/secrets`.
- `Dependency audit (pnpm audit, blocking on high/critical)` — any severity blocks on production
  deps, high/critical blocks on the full tree.

## License

Open Publisher is released under the [MIT License](LICENSE) — Copyright (c) 2026 Scott (cybersecllc).
The same identifier is declared in the root `package.json`, every workspace manifest and the desktop
crate's `apps/desktop/src-tauri/Cargo.toml`, and `tests/license.test.ts` fails when any of them drifts.

The bundled fonts and any other vendored assets carry their own licenses: the four families in
`packages/templates/fonts/` ship under the SIL Open Font License, and each family's license text is
the `OFL-*.txt` file beside it, catalogued in
[`packages/templates/fonts/README.md`](packages/templates/fonts/README.md). Those terms govern the
font binaries, not the application code.

## Downloads

Windows installers and the signed update manifest are attached to the [releases page](https://github.com/cybersecllc/open-publisher-releases/releases). Install, update and SmartScreen details are in [INSTALLERS.md](INSTALLERS.md).
