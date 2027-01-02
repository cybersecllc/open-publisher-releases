# Contributing to Open Publisher

## Prerequisites

- **Node 22** or newer. The root `package.json` sets `"engines": { "node": ">=22" }` and CI runs on
  `NODE_VERSION: "22"`; older majors fail the workspace build.
- **pnpm 12.15.0**, pinned by the root `packageManager` field. Enable Corepack rather than installing
  a global pnpm, so your version matches the lockfile:

  ```bash
  corepack enable
  ```

- **Git**. Windows, Linux and macOS are all supported; CI runs the gate chain on both Linux and
  Windows runners.

## Set up

```bash
git clone https://github.com/cybersecllc/open-publisher.git
cd open-publisher
pnpm install --frozen-lockfile
pnpm fonts:verify
```

`pnpm fonts:verify` hashes the 28 vendored font files against
[`packages/templates/fonts/manifest.json`](packages/templates/fonts/manifest.json). The layout engine's
line breaking is only reproducible if Node and the browser receive byte-identical glyph data, so a
drifting or corrupted TTF is a hard failure, not a warning. If you need to restore or upgrade the
fonts, run `pnpm fonts:fetch` and commit the regenerated files and manifest together.

Start the editor with `pnpm dev` (Vite, `http://127.0.0.1:5178`). It copies the bundled fonts into
the development repository's fonts on every dev/build start, so there is nothing to symlink by hand.

## The gate chain

Run the same gates CI runs, in the same order, before you open a PR:

```bash
pnpm fonts:verify
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test
pnpm build
pnpm test:e2e
```

The five cheap steps are wrapped by one command, so the formatting/type/unit misses that caused
every Linux CI failure in the 2026-12-22 audit cost one local run instead of a runner:

```bash
pnpm pre-push          # pnpm format:check && typecheck && test, in CI order, fail-fast
pnpm pre-push --full   # adds fonts:verify, lint and build
pnpm pre-push --list   # the gate list as JSON; runs nothing
```

`node scripts/pre-push-check.mjs` is the same command without pnpm. Plain Node, repo-root relative,
no shell syntax, so it runs on Windows as well. It does **not** run the supply-chain lanes (`audit`,
`gitleaks`, `semgrep`) or Playwright, because those need a tool this repo does not vendor or a
browser — CI remains the only honest place for them. Before the gates it prints a preflight warning
when the working tree has uncommitted paths or the branch has no upstream: CI cannot test what you
never pushed, and a green gate on an unpushed branch is the failure this exists to catch.

What each one actually does:

| Gate    | Command                                                                                                                      | What it proves                                                                                                  |
| ------- | ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Fonts   | `pnpm fonts:verify`                                                                                                          | The vendored binaries match their manifest hashes                                                               |
| Types   | `pnpm typecheck`                                                                                                             | `tsc -p tsconfig.json --noEmit` across every package                                                            |
| Lint    | `pnpm lint`                                                                                                                  | ESLint, including the workspace boundary rules                                                                  |
| Format  | `pnpm format:check`                                                                                                          | Prettier (`printWidth` 100, double quotes, semicolons); fix with `pnpm format`                                  |
| Unit    | `pnpm test`                                                                                                                  | Vitest: core, layout, PDF, templates, plus the documentation contract                                           |
| Build   | `pnpm build`                                                                                                                 | `vite build` for `@opub/web`                                                                                    |
| E2E     | `pnpm test:e2e`                                                                                                              | Playwright smoke in Chromium; install the browser once with `pnpm exec playwright install --with-deps chromium` |
| Audit   | `pnpm audit --audit-level=high`                                                                                              | Known vulnerabilities: any severity blocks on production deps, high/critical on the full tree                   |
| Secrets | `gitleaks detect --config .gitleaks.toml --redact -v`                                                                        | Committed credentials; CI runs the pinned binary and scans only the ref under test                              |
| SAST    | `semgrep scan --config p/javascript --config p/typescript --config p/owasp-top-ten --config p/secrets --metrics=off --error` | Static analysis for the TypeScript/React surface; the baseline is zero findings, so a new one is a regression   |

The last three are the supply-chain lanes (`sast` and `dependency-audit` jobs). They are required
contexts, so a PR cannot merge on a green unit suite alone. Two of them need a tool this repo does
not vendor — install `gitleaks` and `semgrep` locally, or let CI be the place they run. Suppressions
are per-site and justified in place (`# nosemgrep: <rule> -- <reason>`, `.gitleaks.toml` for
allowlists) — a rule switched off for the whole repo is a review conversation, not a commit.

Two details that look like CI quirks but are deliberate:

- `pnpm test` in CI excludes `packages/layout/test/performance.test.ts` from the parallel run and
  executes it separately with `pnpm exec vitest run packages/layout/test/performance.test.ts --no-file-parallelism`.
  The 50 ms / 16-page budget is measured in a bare Node child; twenty parallel workers on one host
  can triple the wall time and fail a healthy engine. If you touch layout performance, run that
  isolated command, not the parallel suite.
- `tests/docs.test.ts` is a real gate, not housekeeping. It fails when a relative link in `README.md`
  or `docs/` does not resolve, when a document in `docs/` is not linked from the README, or when a
  `pnpm <script>` command quoted in any doc is not a script in the root `package.json`. Documentation
  that tells the reader to run something that does not exist is a red build.

## How work is done

### Branch and worktree

One issue per branch, branched from an up-to-date `main`:

```bash
git fetch origin
git worktree add ../worktrees/opub-<issue> -b <issue-slug> origin/main
```

A worktree per task keeps parallel work from stashing over each other and lets you run the gates in
one checkout while reviewing another. Name branches after the milestone or issue (`m2-layout`,
`m4-editor-selection`, `docs-shortcuts`), not after yourself.

### Commits

Small, coherent slices; each one should build and pass its gates on its own. Subject lines follow the
history's convention — a type, an optional scope, an imperative summary, and the issue number:

```text
feat(layout): linked frame chains with cycle rejection (#12)
fix(pdf): carry fontSizePt on LayoutRun and delete fontkit re-measurement (#58)
docs: add an accurate shortcut map for the current editor (#40)
```

The types used in this history are `feat`, `fix`, `docs` and `ci`; stay within that vocabulary
rather than inventing new prefixes. The body should say **what changed and what you ran**, not
restate the diff:

```text
feat(core): named style cascade, style commands and star shape (#51 core slice)

resolveRunStyle is now the single source of run text style; layout, PDF and the
editor read it instead of re-deriving the order. Added CreateStyle/DeleteStyle/
UpdateNamedStyle commands with inverse patches.

Gates: pnpm fonts:verify, typecheck, lint, format:check, test, build — all green.
```

Do not mix a refactor with a behaviour change, and do not reformat a file you are otherwise not
touching: a diff nobody can read is a diff nobody reviews.

### Pull requests

Before opening one:

1. Rebase on `origin/main` and rerun the chain — a green branch that no longer applies is not green.
2. Paste the actual gate output in the PR body (or say which gate you could not run and why). A
   claim that tests pass is not evidence; the output is.
3. If the PR changes behaviour, change the docs in the same PR. Docs are read as instructions, so a
   stale one is a defect, not a follow-up.

### Licensing of contributions

Open Publisher is MIT-licensed — see [`LICENSE`](LICENSE) — and contributions are accepted under the
same terms: by opening a pull request you agree that your contribution is licensed under MIT. Do not
paste code you cannot license that way. A vendored asset keeps its own license and must ship its
license text beside it, as the OFL font pack does (catalogued in
[`packages/templates/fonts/README.md`](packages/templates/fonts/README.md)).

## Documentation rules

## Architecture walkthrough

The package graph, in dependency order — an arrow means "is imported by":

`packages/core` -> `packages/layout` -> `packages/pdf`, with `packages/templates` (bundled documents
and fonts) alongside them, `apps/web` (the React editor) consuming all four, and `apps/desktop` (the
Tauri v2 shell) wrapping the built web app. `packages/core` holds the document model, validation and
undoable commands; `packages/layout` turns a document into a deterministic `LayoutResult`;
`packages/pdf` renders that result; `apps/web` paints it and never re-derives it.

Three rules shape almost every change:

- **There is exactly one layout engine.** Measurement, line breaking and positioning live in
  `packages/layout/src/`; the canvas and the PDF exporter both consume its `LayoutResult`. A line
  height computed in a React component or a line re-broken in the exporter is the bug, not the fix.
- **Points are canonical: 1 in = 72 pt.** Every stored length, offset, font size and page dimension
  in the document is a typographic point; zoom and DPI are presentation only. Pixels exist at the
  edges (pointer coordinates in, raster out) and are converted there, so an export cannot drift from
  the screen.
- **Zod validates, typed Commands mutate.** `packages/core/src/schema.ts` parses untrusted input
  (`.opub` files, clipboard, templates) with Zod, and every change to a document is a named command
  in `packages/core/src/commands.ts` with an inverse, executed through the store's engine. Nothing
  assigns into the document tree directly; undo, redo, save and collaboration all depend on that.

A typical UI change touches three files, in this order: the **component** under `apps/web/src/`
that draws the control, a **selector** in `apps/web/src/state/documentStore.ts` for the state it
reads, and a **command** in `packages/core/src/commands.ts` for what it changes — dispatched with
`store.executeCommand(...)` so undo comes for free. If the change needs a new document field, add it
to the Zod schema first and let `typecheck` find every place that must handle it.

The gate list — `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm test`, `pnpm build`,
`pnpm test:e2e` and `pnpm fonts:verify` — is spelled out with its gates under
[The gate chain](#the-gate-chain) below, which is also the CI order; `pnpm pre-push --full` runs the
six that need no browser. The branch, commit and pull-request flow follows it in
[How work is done](#how-work-is-done): one issue per worktree cut from `origin/main`, one commit per
slice, and the real gate output in the PR body.

## Where a change belongs

The rule that decides most placement questions was stated above — **one layout engine**: text
measurement and line breaking live in `@opub/layout`, and the canvas and the PDF exporter both
consume its `LayoutResult` and never wrap, measure or position text themselves. If you find yourself
computing a line height in a React component or re-breaking a line in the exporter, the change
belongs in `packages/layout` instead. This table says which file a change of each kind belongs in.

| Kind of change                          | Package / file                                                               |
| --------------------------------------- | ---------------------------------------------------------------------------- |
| Document fields, validation, invariants | `packages/core/src/schema.ts`, `invariants.ts`                               |
| A new mutation (with undo)              | `packages/core/src/commands.ts`                                              |
| Measurement, wrapping, chains, snapping | `packages/layout/src/`                                                       |
| PDF drawing, marks, imposition          | `packages/pdf/src/`                                                          |
| Bundled fonts, templates                | `packages/templates/`                                                        |
| Editor UI, key bindings, sessions       | `apps/web/src/`                                                              |
| `.opub` read/write                      | `packages/core/src/opub.ts` (format documented in `docs/DOCUMENT_SCHEMA.md`) |

The full walkthrough, including the package map and the contract between layers, is in
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md#3-repository-structure).

## Reporting bugs

Include the exact gate output, the OS, the Node and pnpm versions (`node -v`, `pnpm -v`), and the
smallest `.opub` fixture that reproduces the problem. A layout bug without its document is not
reproducible, and a screenshot without the document only proves that something looks wrong.
